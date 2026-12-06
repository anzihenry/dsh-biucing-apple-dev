# 插件全量体检（2026-11-21）

> 体检时版本 0.6.0（13 个工具）。0.7.0 新增 `apple_dev_performance_profile`（xctrace 录制与调用树）；0.8.0 新增 `apple_dev_run`、`apple_dev_test_results`、`apple_dev_logs action=stream` 与 `.xcresult` 读取，共 16 个工具；0.9.0 新增模拟器生命周期、`apple_dev_simulator_scenario`、视觉矩阵、真机 console/sysdiagnose/`.ipa` 安装；0.9.1 补上 `record_video`；0.10.0 新增 `apple_dev_performance_test`（XCTest 性能基线 gate）；0.11.0 增加设备矩阵、JSONL 历史和 `apple_dev_performance_trend`；1.0.0 增加签名 diagnose/repair、公证/stapling、ASC validate/upload 和 CI 契约，共 19 个工具；1.1.0 增加 SwiftPM filter/覆盖率/JSON、build-for-testing/test-without-building/clean、coverage gate/JUnit/flaky 历史、视觉 mask/SSIM、真机 device_stream/device_crashes 与 xctrace export/compare，共 20 个工具。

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

## macOS console 端到端验证（2026-12-06）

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

## 0.9.0 / 0.9.1 增量验证（2026-12-03）

在 iPhone 17 / iOS 27.2 模拟器上验证新增的模拟器链路（通过 Host 契约的本地 runner；插件 reload 后可在 Agent 里直接调用）：

| 链路 | 验证 | 结果 |
| --- | --- | --- |
| 模拟器生命周期 | create → rename → clone → delete（含 clone 清理） | ✅ 真实 `simctl` 全部成功 |
| `listapps` | 读取真实模拟器并解析 OpenStep plist | ✅ 找到已安装的 `com.demo.rundemo` |
| `apple_dev_simulator_scenario` | status_bar override、ui appearance dark、openurl、privacy reset all、location set | ✅ 全部成功 |
| `apple_dev_visual` matrix | 同一设备 dark 外观 capture → approve → compare | ✅ key `home@Biucing-0.8-Smoke-iOS-27.2-dark`，compare MATCH |
| `record_video`（0.9.1） | 3 秒 iOS 模拟器录屏 | ✅ 生成 14 KB `ISO Media, Apple QuickTime movie`，由固定 shell 包装器发 SIGINT finalize |
| 真机 console/sysdiagnose/.ipa | 无已签名真机 App，使用 fake runner 契约测试 | ⚠️ 代码路径已测，真实设备待有签名 App 后补 smoke |

视觉矩阵 capture 会自动设置并清理状态栏、设置并恢复 appearance；矩阵 key 含设备名/平台/OS/外观，不同设备不会互相覆盖。

## 0.10.0 增量验证（2026-12-03）

在 RunDemo 的 XCTest 里加入 `measure(metrics: [XCTClockMetric(), XCTMemoryMetric()])`，通过真实 `xcodebuild test` 生成 `.xcresult`，再由 `apple_dev_performance_test` 读取 metrics：

| 链路 | 验证 | 结果 |
| --- | --- | --- |
| XCTest metrics 解析 | Clock Monotonic Time / Memory Peak Physical / Memory Physical | ✅ 5 samples，单位 s / kB，median/stddev 正确 |
| 首次运行 | `update_baseline: true` | ✅ 写出 `PerfBaselines/RunDemo-Debug.json` |
| 第二次运行 | 同一环境、同一用例 | ✅ gate pass；Clock 0.405ms vs baseline 0.399ms（+1.4%），Memory Peak 18.66MB vs 18.73MB（-0.35%） |
| 回归路径 | 单元测试把 Clock 改为 +100% | ✅ gate regression，报告 delta/percent |
| 重复 result bundle | 已存在的 `result_bundle_path` | ✅ 在启动 xcodebuild 前返回 `result-bundle-exists` |

说明：真实 `xcodebuild test` 仍需要 pseudo-terminal，本次用 Host 契约的本地 runner 在 full access 下执行；插件 Host `subprocess` 路径此前已用 `apple_dev_test` 验证。

## 1.0.0 增量验证（2026-12-03）

| 链路 | 验证 | 结果 |
| --- | --- | --- |
| 签名 diagnose | fake app + codesign/plutil/verify runner | ✅ bundle/team/embedded profile 缺失被报告，status=warning |
| 签名 repair | dry_run | ✅ 返回 `-allowProvisioningUpdates` / 设备注册 flags，不执行 build |
| notarize / staple | notarytool + stapler fake runner | ✅ status/submissionId/staple 结果与 argv 正确 |
| validate / upload | altool API Key/Issuer fake runner | ✅ 无密码，argv 正确 |
| CI wrapper | 真实 RunDemo 两次 gate | ✅ 首次 update baseline、第二次 strict gate 均 exit 0；manifest 写入 `.apple-dev/ci/perf-manifest.json` |

说明：本机只有 0 个有效签名身份，Profile 已过期，因此没有执行真实 notarize/upload；命令构造与工具行为由 fake runner 覆盖。真实发布需要先在 Xcode 登录有效账号、安装证书和 Profile，或提供 ASC API Key。

## 0.11.0 增量验证（2026-12-03）

| 链路 | 验证 | 结果 |
| --- | --- | --- |
| `devices` 矩阵 | fake-runner 两台设备（iPhone 17 / iPad Pro） | ✅ 两次独立 run、各自 environment/baseline/history，矩阵 gate pass |
| 性能历史 | 真实 RunDemo 一次性能运行 | ✅ 写入 `history/RunDemo__Debug__Biucing-0.8-Smoke__27.2__iOS.jsonl` |
| 趋势工具 | 读取同一真实历史 | ✅ 3 个 series（Clock/Memory Peak/Memory Physical），latest/pointCount 正确 |
| 设备矩阵真实多设备 | 本机只有一个已准备 iPhone 模拟器 | ⚠️ 代码用 fake-runner 覆盖，真实 iPad 矩阵待设备准备后补 |
| nightly | 文档化 matrix + history + trend 流程 | ✅ 见 `docs/PERFORMANCE.md` |

性能历史是 artifact（默认 `.apple-dev/perf-history`），baseline 仍然是 App 仓库中可 review 的 `PerfBaselines/*.json`。

## 0.8.0 增量验证（2026-12-03）

用 `xcodegen` 生成 `RunDemo`（SwiftUI App + XCTest，含一个故意失败并带 `XCTAttachment` 的用例），在 iPhone 17 / iOS 27.2 模拟器上验证新增链路：

| 链路 | 真实验证 | 结果 |
| --- | --- | --- |
| `apple_dev_run`（新模块 + 本地 runner） | build → install → launch → stdout/stderr | ✅ 构建 41.7s；启动返回 PID；捕获 `RUN_DEMO_STDOUT` / `RUN_DEMO_STDERR` |
| `apple_dev_logs action=stream` | 3s、level=debug、subsystem 过滤 | ✅ 11 行 `RUN_DEMO_TICK`；完整日志落盘 |
| `apple_dev_test`（Host 工具） | `coverage: true`、`.xcresult` | ✅ 2 tests / 1 failure；`.xcresult` 正常写出 |
| `readXcresult`（`apple_dev_test_results` 核心） | 读同一真实 bundle | ✅ summary failed=1/passed=1/total=2；用例树 2；行覆盖率 93.9%；失败附件 1 个（`--only-failures` 为空时自动回退导出全部附件） |
| `xcresulttool` 沙箱 | workspace-write 下读 bundle | ✅ 通过 `xcresultHome` + `CFFIXED_USER_HOME` 把 `TestReport` 缓存重定向进工作区后成功 |

已知边界：
- 直接在 workspace-write 的 bash/终端里跑 `xcodebuild test` 会因 Xcode 测试运行器需要 pseudo-terminal 报 `Pseudo Terminal Setup Error`；Host 的 `subprocess` 路径可正常执行。
- `xcresulttool get test-results` 会写 `~/Library/Caches/com.apple.dt.Xcode/TestReport`，插件已用 `xcresultHome` 重定向；若 Host 仍有更严格的 home 限制，会在结果的 `warnings` 里明确报错。
- App 的 stdout 可能被 libc 缓冲；0.8 体检用 `FileHandle.standardOutput` 验证，普通 `print` 在长驻 App 中可能晚于采集窗口。

一次覆盖全部 13 个 Agent 工具的真实执行记录：在本机 Xcode 27.2 上用 `xcodegen` 生成带单元测试与 `#Preview` 的示例应用，跑通「环境 → 工程 → 构建 → 测试 → 模拟器 → 日志/崩溃 → 签名 → MCP → 视觉回归 → 归档/导出」全链路，并记录受签名限制的部分。

## 环境

| 项 | 值 |
| --- | --- |
| Xcode | 27.2（27B52），`/Applications/Xcode-27.2.0.app` |
| Swift | 6.4.2（Xcode 自带） |
| SDK | iOS 27.2 / macOS 27.2 / tvOS 27.2 / watchOS 27.2 / visionOS 27.2 等 10 个 |
| 模拟器 | iPhone 18 Pro（iOS 27.2，UDID `6BF1D140-…`） |
| 真机 | Henry's iPhone（iPhone 16 Pro Max，iOS 27.2.1，UDID `00008140-001E38DA0EF3001C`，已配对） |
| 签名身份 | **0 个** |
| Provisioning Profile | 1 个，已过期（Pengcha，2019-04-24） |
| Xcode MCP | 已连接，`xcode-tools 25464`，54 个工具，审批已通过 |
| fastlane | 2.242.0（homebrew） |
| 插件版本 | 0.6.0（体检时） |

## 结果矩阵

| 工具 | 覆盖动作 | 结果 |
| --- | --- | --- |
| `apple_dev_env` | 工具链 | ✅ Xcode / SDK / Swift / 模拟器 / 0 身份 |
| `apple_dev_project` | `list` / `info` / `build_settings` | ✅ 1 scheme、2 targets（App + Tests）、Debug/Release |
| `apple_dev_build` | 模拟器构建 | ✅ 17.1s，`BUILD SUCCEEDED` |
| `apple_dev_test` | 单元测试 | ✅ 11.4s，1 test / 0 failures，输出 `.xcresult` |
| `apple_dev_simulator` | `list` `boot` `install` `launch` `screenshot` `app_container` `terminate` `shutdown` | ✅ 全部通过；`open` / `erase` 未跑（GUI / 破坏性） |
| `apple_dev_device` | `list` `info` `apps` `processes` `screenshot` | ✅ 真机信息、Safari、PID 78、1320×2868 截图；安装/启动/卸载/终止受签名阻塞 |
| `apple_dev_logs` | `show` `crashes` `symbolicate` | ✅ 2 分钟 516 行日志；真实 `.ips` 符号化出 Swift/XPC 栈；缺 dSYM 的镜像被明确点名 |
| `apple_dev_signing` | `identities` `profiles` `inspect` `entitlements` `verify` | ✅ 0 身份 / 1 过期 profile / adhoc 签名 / `codesign` PASS / `spctl` REJECTED |
| MCP 三件套 | `status` `tools` `call` | ✅ 54 工具，`XcodeListWorkspaces` 实际调用成功（当时无打开的工程） |
| `apple_dev_visual` | `capture` `approve` `compare` | ✅ 模拟器截图基线，**0 / 3,162,132 像素差异**（MATCH）；`source=preview` 本轮未重跑 |
| `apple_dev_release` | `lanes` `lane` `archive` `export` | ✅ lanes 2 个、lane `hello` 成功（ANSI 已剥离）；archive **3.1s 成功**；export ⚠️ 预期失败 `No Team Found in Archive` |

## 发现与处理

### 1. 签名是唯一硬门槛（未解决，需要人工配置）

0 个签名身份导致：真机 `install`/`launch`、`export` 出 IPA、TestFlight/App Store 上传全部不可用；归档可用 `CODE_SIGNING_ALLOWED=NO` 完成，但导出必然失败。

处理：在 Xcode → Settings → Accounts 添加 Apple ID 并生成 Apple Development 证书后，重跑 `apple_dev_signing identities`、`apple_dev_release export`、`apple_dev_device install` 即可。

### 2. `crashes` 输出过大（已修复）

体检中 `apple_dev_logs action=crashes` 会把最新一份 `.ips` 全文（截到 12k 字符）塞进结果，单次响应数万字符。

修复：默认只返回报告列表 + 最新报告的 **parsed summary**（app、版本、异常/信号、终止原因、线程数、崩溃线程）与 `path`；需要全文时显式传 `include_content: true`。

### 3. 真机连接状态表述误导（已修复）

`device list` 曾显示 `disconnected`，但随后 `apps`/`processes`/`screenshot` 全部成功——`connection` 是 CoreDevice 隧道状态，不是命令可用性。

修复：列表行改为分别显示 `paired` 与 `tunnel <state>`（如 `paired · tunnel disconnected`），工具描述也说明二者区别。

## 未覆盖项（及原因）

| 项 | 原因 |
| --- | --- |
| 模拟器 `open` / `erase` | 打开 GUI 窗口 / 抹掉数据，体检不做 |
| 真机 `install` `launch` `uninstall` `terminate` | 需要有效签名 |
| `apple_dev_visual source=preview` | 需要在 Xcode 中打开带 `#Preview` 的工程；该链路已在 MCP 接入阶段用真实 `RenderPreview` 验证 |
| fastlane 上传 lane | 无 App Store Connect 凭据；设计上由项目 Fastfile 负责 |
| MCP 变更类工具 | `mcpAllowMutations: false` 默认关闭（设计如此） |

## 复跑方式

1. 用 xcodegen（或已有工程）准备一个带单元测试与 `#Preview` 的 App；
2. 依次调用：`apple_dev_env` → `apple_dev_project` → `apple_dev_build` → `apple_dev_test`；
3. `apple_dev_simulator` 完成 `boot → install → launch → screenshot/app_container → terminate → shutdown`；
4. `apple_dev_logs show` 过滤 `process`，`crashes` 看摘要，`symbolicate` 传 `.ips` + `.dSYM`；
5. `apple_dev_signing` 五个动作跑一遍（空结果是正常结果）；
6. Xcode 运行时跑 MCP `status` / `tools` / `call`；
7. `apple_dev_visual` 对同一屏 `capture → approve → capture → compare`；
8. `apple_dev_release` 跑 `lanes` / `lane`，`archive`（未签名时加 `extra_args: ["CODE_SIGNING_ALLOWED=NO"]`），有证书后再 `export`。

## 清理

体检使用的临时工程、`/tmp/FastlaneDemo`、`.apple-dev/archives`、`.apple-dev/exports` 已删除；测试 App 已从模拟器卸载、模拟器已关机。构建缓存、截图与视觉基线保留在 `.apple-dev/`（已 gitignore）。
