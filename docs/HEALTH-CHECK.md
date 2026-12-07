# Apple Dev 验证状态（当前）

> 当前版本 1.1.0，20 个工具。本文件只保留当前验证状态、最近增量和复跑入口。
> 验证日期 2026-12-06 · 代码基线 `5b84aff`（P1 功能提交；后续文档提交见 git log）。
>
> **结论**：核心开发链路已验证；签名/ASC 凭据、Xcode MCP 首次审批和 SIP attach 仍受外部条件限制。

## 当前环境（2026-12-06）

| 项 | 值 |
| --- | --- |
| Xcode | 27.2（27B52） |
| Host | macOS 27.2.1（Mac Studio） |
| 真机 | Henry’s iPhone（iPhone 16 Pro Max，iOS 27.2.1，USB wired） |
| 模拟器 | iPhone 17（iOS 27.2） |
| libimobiledevice | 1.4.0 |
| 插件 | 1.1.0（20 个工具） |

## 1.1.0 P1 增量验证（2026-12-06）

本轮把 P1 的六组能力补齐，并保持 20 个工具。验证分三层：

| 链路 | 验证方式 | 结果 |
| --- | --- | --- |
| SwiftPM 测试 | 真实临时 package（XCTest + @testable import）经本地 runner 跑 apple_dev_test coverage=true | ✅ 1 test passed；llvm-cov JSON 解析出 62.5% 行覆盖率；写出 JUnit XML、结构化 JSON 与 test-history |
| SwiftPM filter/retry | 单测断言 --filter/--skip/--parallel/--maximum-repetitions 与 Xcode 标识符转换 | ✅ |
| build-for-testing / clean | 单测断言 xcodebuild argv 的末位 action；build.js 识别 TEST BUILD/CLEAN 成功标记 | ✅ |
| test-without-building | 单测断言命令为 test-without-building，并复用 derivedData | ✅ |
| coverage gate / JUnit / flaky | 单测覆盖 XML 转义、coverage_min、JSONL 历史与 flaky 判定 | ✅ |
| 视觉 mask/SSIM | 单测验证 ignore region 不计入 diff、SSIM=1；工具层接受 ignore_regions/ssim_min | ✅ |
| 真机崩溃 | 两种传输都真实跑过：localNetwork 时 `idevicecrashreport` 报 `No device found`，工具回退到 devicectl `systemCrashLogs` 复制 `ConsoleProbe-...ips`；USB 时 `idevicecrashreport -k -f ConsoleProbe` 真实复制 3 份 `Retired/ConsoleProbe-*.ips`，递归扫描后解析出 `EXC_BREAKPOINT/SIGTRAP` | ✅ 真实通过（`via: devicectl` 与 `via: idevicecrashreport` 两条路径） |
| 真机 syslog | 设备改为 USB（`transportType: wired`）后真实调用 `device_stream`；`idevicesyslog -u ...` 捕获 4s SpringBoard 日志（1214 行，tail 输出正常），工具识别到“有日志行”即成功；网络连接时则正确返回等待错误 | ✅ 真实通过（USB）；网络模式失败路径也已验证 |
| xctrace 录制/toc | 通过当前 Host 真实录制 Time Profiler（7 tracks）与 Activity Monitor（3 tracks）两个 `.trace`；`record` 返回 `ok:true`、`traceSaved:true`；`toc` 均真实读取成功 | ✅ 真实通过（`Allocations` 对 `/bin/sleep` 因 SIP 拒绝 attach，符合已知限制） |
| xctrace export | 通过当前 Host 对真实 `.trace` 执行 `action=export, toc=true`，写出 9,825 字节 `trace-toc` XML，含真实 device/process/start-date | ✅ 真实通过 |
| xctrace compare | 通过当前 Host 对两个真实 trace 执行 `compare`：同模板 Time Profiler 返回 `identical:true`；Time Profiler vs Activity Monitor 返回 `tracksAdded:[Activity Monitor]`、`tracksRemoved:[Time Profiler, Points of Interest, Hangs, CPU, Process/Thread]` 及 detail 增删 | ✅ 真实通过（同构与差异两种输入） |

全量自动测试：node --test，251 tests / 0 failures。真实 xctrace 尝试还暴露了一个 bug：`record` 在 trace 已保存但 xctrace 以非零码退出时误报 `ok:false`；已改为“trace 目录存在且无 Run Issues 即成功”，并补了单测。已知边界：ssim_min 使用全局 SSIM（信息性指标）；compare 比较 TOC 结构而非逐样本数值；SwiftPM 覆盖率 JSON 依赖 swift test --show-codecov-path 返回的 llvm-cov 文件。

## 专项验证

### macOS console 端到端验证（2026-12-06）

用 XcodeGen 生成一个最小 macOS App `MacConsoleProbe`（`.apple-dev/verify/MacConsoleProbe`），真实 `xcodebuild` 构建后，先通过本地 runner、再通过 HMR 重载后的 Agent 工具（Host subprocess）执行：

| 执行路径 | 模式 | 真实证据 | 结果 |
| --- | --- | --- | --- |
| 本地 runner | `console=stdout` | App 写 stdout/stderr + heartbeat；PID 42035；`console.output` 含 `MAC_CONSOLE_PROBE_STDOUT`、`..._STDERR`、`..._TICK` | ✅ |
| 本地 runner | `console=oslog` | `open` 启动后宿主 `log stream` 捕获 4s；输出含 `..._OSLOG_START` 与多次 `..._TICK` | ✅（Terminal 非沙箱） |
| Agent 工具（Host subprocess） | `console=stdout` | full build 1.5s；PID 51384；输出含 stdout/stderr/TICK 标记 | ✅ |
| Agent 工具（Host subprocess） | `console=oslog` | full build 1.2s；输出含 `..._OSLOG_START` 与 12 次 `..._TICK` | ✅ |

验证中发现并修复：

- `readBundleInfo` 只读 `<app>/Info.plist`，macOS 实际在 `<app>/Contents/Info.plist`；修复后 bundle id/executable 正确，oslog predicate 不再回退到 `"App"`。
- macOS 27 上 `open --stdout/--stderr` 实际被忽略（fd 仍为 `/dev/null`）；`console=stdout` 改为直接启动 bundle executable，用固定 `/bin/sh` 包装器重定向到文件并记录 PID。
- oslog 流增加 `NOT (subsystem BEGINSWITH "com.apple.")` 过滤，避免系统日志把应用日志挤出裁剪窗口。
- 边界：`log` 在 workspace-write bash 中报 `Cannot run while sandboxed`，但 Host subprocess 路径可执行；本次 Agent 工具 oslog 已验证。

## 当前未覆盖 / 外部条件

- 签名、Provisioning Profile、ASC 凭据：本机没有有效签名身份，真实 export / notarize / upload 未验证；需要有效账号与证书。
- Xcode MCP 首次审批必须在 Xcode GUI 点一次；无头模式需要 `sudo xcrun mcp-server enable`。
- `xctrace` 不能 attach SIP 保护的 Apple 二进制；`Allocations` 对 `/bin/sleep` 的 attach 失败属于此类。
- 真机 `device_stream` 需要 USB/配对对 usbmuxd 可见；网络-only 设备会返回明确错误/hint，`device_crashes` 会回退到 devicectl `systemCrashLogs`。
- Xcode 16 以下 / 更老 `.xcresult` bundle 的 `xcresulttool` fallback 未在本机覆盖。

## 复跑入口

- 全量自动测试：`node --test`
- 真机日志/崩溃：`apple_dev_logs action=device_stream|device_crashes`（需 libimobiledevice；`device_crashes` 支持 `filter` 和 devicectl 回退）
- xctrace：`apple_dev_performance_profile action=record|toc|export|compare`
- 签名/发布：见 [README 已知限制](../README.md#已知限制)、[完整限制](LIMITATIONS.md) 与 [CI 发布约定](CI.md#L114)
