# 已知限制（1.1.0）

本文是完整限制列表；[README](../README.md) 只保留最关键项。行为以工具实际结果为准。

## 签名与发布

- 真机通过 `apple_dev_device`（`devicectl`）支持列表、详情、应用、进程、安装/卸载、启动/终止与截屏；安装/启动仍需要可用签名。`apple_dev_signing diagnose` 只读检查，`repair` 用 Xcode 账号更新自动签名，不保存任何密码/证书；`notarize` 支持 keychain profile 或 ASC API Key（Key ID/Issuer + `.p8`），`upload` 使用 ASC API Key ID/Issuer + 可选 `.p8` 路径。
- `notarize` 接受 `.app`/`.zip`/`.dmg`/`.pkg`；`.app` 会自动用 `ditto -c -k --keepParent` 打包再提交，并在接受后对原始 `.app` 执行 staple。`.zip` 不能 staple，工具会明确提示解压后 staple `.app`。`validate`/`upload` 不接收密码，CI 里把 Key ID/Issuer 放在 secrets、`.p8` 放 secret file。

## 真机与诊断

- 真机 `terminate` 需要 PID（先用 action=processes 或 launch 返回的 pid 获取）。
- 崩溃符号化只处理 `.ips`（JSON）；旧式 `.crash` 文本报告只做内容读取，不走 `atos`。
- `apple_dev_logs` 的崩溃报告按“最新一份 + 路径”返回；需要逐帧符号化时用 `symbolicate`（或把报告和 dSYM 交给它）。真机 `device_stream` 依赖 `idevicesyslog`（libimobiledevice）且设备必须通过 USB/配对对 usbmuxd 可见；网络连接（CoreDevice `localNetwork`）的 iPhone 无法用 idevicesyslog 流式读 unified log，工具会明确报错并提示改用 USB。`device_crashes` 先试 `idevicecrashreport`，失败时自动回退到 devicectl 的 `systemCrashLogs` 文件复制，因此网络设备也能拉崩溃报告。
- 真机 `sysdiagnose` 可能生成很大的归档；`.ipa` 安装会解压 `Payload/*.app` 后交给 devicectl，签名/Provisioning 仍由项目决定。

## Xcode MCP

- Xcode MCP 的首次审批必须在 Xcode 界面点一次；无头模式需要 `sudo xcrun mcp-server enable`（插件不做提权）。
- MCP 工具依赖 Xcode 当前打开的 workspace/scheme/run destination，多工程并行时以 Xcode 的当前状态为准。

## 性能与 trace

- 性能剖析依赖 Instruments 分析核心：通过插件工具（Host subprocess）在 workspace-write 下可用；若在 bash/terminal 里直接跑 `xctrace`，文件沙箱会阻止其临时目录，需要切到 Auto / Full access。
- `xctrace` 不能 attach SIP 保护的 Apple 二进制；`show --summary` 只支持 text，call tree/list 支持 markdown。`export` 可写 TOC、XPath 选择或默认 XML；`compare` 只比较两个 trace 的 track/detail TOC 结构，不做逐样本数值 diff。
- `apple_dev_performance_test` 使用 XCTest `measure(metrics:)` 的 samples，不是 `xctrace`；默认 `Release`、`-enableCodeCoverage NO`、关闭并行。基线默认写到 App 仓库的 `PerfBaselines/<scheme>-<device>-<os>-<configuration>.json`，首次用 `update_baseline: true` 生成，之后 review 再提交。设备/OS/Xcode/架构变化会标记 environment mismatch，按 `strict_environment` 决定是否阻塞。
- 如果性能用例在 unit test 里用 `@testable import`，Release 默认关闭 testability；此时使用带 `ENABLE_TESTABILITY=YES` 的 Profile 配置，或把启动/滚动等用例放到 UI Test target（`configuration` 不要用 Debug，否则测到的是调试构建）。
- `devices` 矩阵按设备顺序执行，每个环境独立 baseline/result bundle；`baseline_path` 和 `result_bundle_path` 不能与多设备矩阵同时使用。矩阵目前面向模拟器；真机需要签名和显式 destination。
- `apple_dev_performance_test` 每次成功运行会往 `.apple-dev/perf-history/<env>.jsonl` 追加一条记录（默认），用 `apple_dev_performance_trend` 读取；历史是 artifact，不代替 App 仓库里的 `PerfBaselines/*.json`。

## 测试与 xcresult

- `apple_dev_test` 默认写 `.xcresult` 并用 Xcode 16+ 的 `xcresulttool get test-results` 读取；更老的 Xcode 会退化为 stdout 解析并在 `notes` 里说明。覆盖率需要在测试时打开 `coverage: true`（`-enableCodeCoverage YES`）或设置 `coverage_min`。`xcresulttool` 会往 `~/Library/Caches` 写 `TestReport`，插件通过 `xcresultHome`（`CFFIXED_USER_HOME`）把它重定向到工作区；如果 Host 仍是更严格的沙箱，工具会在 `notes`/`warnings` 里给出可读错误。SwiftPM 测试支持 `--filter`/`--skip`（Xcode 风格 `Target/Class/test` 会转成 `Target.Class/test`）、`--enable-code-coverage`（读 llvm-cov JSON）、结构化 JSON 结果和 JUnit XML；`test_without_building` 需要先用 `apple_dev_build action=build-for-testing` 生成 `.xctestrun`。每次运行还会追加 `.apple-dev/test-history/*.jsonl`，用 `apple_dev_test_history` 查看 flaky；历史是 artifact，不是基线。
- 在 workspace-write 沙箱里直接跑 `xcodebuild test` 可能因 Xcode 测试运行器需要 pseudo-terminal 而报 `Pseudo Terminal Setup Error`；插件的 Host `subprocess` 路径可正常执行（0.8 体检已验证），若用终端/脚本直接跑请切到 Auto/Full access。
- 构建/测试日志解析覆盖常见 `xcodebuild` 与 `swift test` 输出（XCTest 与 Swift Testing 两种计数）；极端自定义 formatter 可能让部分错误行只出现在 `logPath` 中。

## 运行时、模拟器与 UI

- `apple_dev_run` 的控制台是**限时窗口**：模拟器 `console=stdout` 读 stdout/stderr、`console=oslog` 流式读 Logger/os_log；macOS 的 `stdout` 模式直接启动 `.app/Contents/MacOS/<exe>` 并用文件捕获（当前 macOS 的 `open --stdout` 不可靠，且会跳过 LaunchServices 激活），`oslog` 用 `open` 启动后走宿主 `log stream`（bash/terminal 直接跑 `log` 会报 "Cannot run while sandboxed"，需走 Host subprocess；该路径已实测可用）；真机用 `devicectl --console`。窗口结束后应用继续运行（真机可能被 devicectl 终止）。
- `apple_dev_simulator_scenario` 的场景注入要求模拟器已 boot；`delete` 必须显式 `confirm: true`；`status_bar` 在视觉矩阵 capture 结束后自动 clear（不会恢复你原来的自定义值）。`record_video` 用固定 `/bin/sh` 包装器在时长到达后发 SIGINT（simctl 只有 SIGINT 会 finalize 视频），设备/路径都以独立 positional 参数传入，脚本本身不含插值。
- `apple_dev_visual` 的 `ignore_regions` 使用截图像素坐标，capture 时写入 `meta.json`，compare 可覆盖；`ssim_min` 使用全局 SSIM（信息性指标，不是窗口化/感知 SSIM），适合做粗粒度兜底，精细回归仍应配合区域 mask。
- 设置页的视觉呈现（明暗主题、导航项排布）需在运行中的 GUI 里人工确认；本仓库的自动验证覆盖注册、路由契约与页面状态机。
- Xcode 工程路径经过真实 `xcodebuild` 构建验证；具体工程的签名/部署目标问题由工具如实报告，不做自动修复。
