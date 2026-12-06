# dsh-biucing-apple-dev

一个 [DeepSeek Harness](https://github.com/deepseek-harness) 持久化插件，为 Apple 平台（iOS / iPadOS、macOS、tvOS、watchOS、visionOS）应用的**开发、调试、测试**提供一整套 Agent 工具与一个设置页。

插件把 Xcode 与 CoreSimulator 的能力交给 Agent：发现工具链、检查工程、构建、跑测试、管理模拟器与真机、抓日志与崩溃报告（含 dSYM 符号化）、检查代码签名，并通过 Xcode 内置 MCP 调用构建、Preview、设备交互、控制台与调试器。所有命令都通过 Host 的 `subprocess` 服务执行，插件本身零依赖、无需构建步骤。

## 能力

| 工具 | 作用 |
| --- | --- |
| `apple_dev_env` | Xcode 版本与活动 Developer 目录、已安装 Xcode、SDK、Swift 版本、模拟器运行时/设备、签名身份。Apple 项目第一步先调它。 |
| `apple_dev_project` | 发现 `.xcodeproj` / `.xcworkspace` / `Package.swift`；`xcodebuild -list -json` 的 schemes/targets/configurations；`swift package describe`；关键 build settings。 |
| `apple_dev_build` | `xcodebuild build` / `build-for-testing` / `clean`（Swift package 对应 `swift build` / `swift package clean`）：scheme、configuration、destination、DerivedData、额外参数；解析 `BUILD/TEST BUILD/CLEAN SUCCEEDED|FAILED`、错误行与警告数，完整日志落盘。 |
| `apple_dev_test` | `xcodebuild test` / `test-without-building`（或 `swift test`）：`only_testing`/`skip_testing`（SwiftPM 映射为 `--filter`/`--skip`）、test plan、重试、并行、覆盖率；自动写 `.xcresult`（SwiftPM 写结构化 JSON），读取权威计数、失败、附件与覆盖率；支持 `coverage_min` gate、JUnit XML 与 JSONL flaky 历史。 |
| `apple_dev_test_results` | 读取已有 `.xcresult`：测试摘要、失败信息、逐用例结果、XCTMetric、xccov 覆盖率与失败附件导出。 |
| `apple_dev_test_history` | 读取 `apple_dev_test` 写入的 JSONL 历史：按环境/测试过滤，报告 flaky（同一测试既有 pass 又有 fail）、pass rate 与最近运行。 |
| `apple_dev_run` | 一次完成 build → 定位产物 → 安装 → 启动 → 限时控制台：模拟器（stdout/stderr 或 oslog）、真机（`devicectl --console`）、macOS（stdout 直接启动 bundle executable 捕获；oslog 走 open + 宿主 `log stream`；支持 args/env）、Swift package（swift run）。 |
| `apple_dev_simulator` | 模拟器生命周期：list / create / delete / clone / rename / boot / shutdown / erase / open，安装/卸载 `.app`、`listapps`、按 bundle id 启动/终止、截图、打印 app 容器路径。`boot` 不传 `device` 时自动选最新的可用 iPhone。 |
| `apple_dev_simulator_scenario` | 模拟器场景注入：openurl、push、privacy、status_bar、ui（外观/动态字体/对比度）、location、addmedia、record_video（限时 .mov，SIGINT finalize）、diagnose、keychain reset。 |
| `apple_dev_device` | 真机（`devicectl`）：列出已配对设备、详情/已装应用/运行进程、安装 `.app`/`.ipa`、卸载、启动/终止、截屏、限时 console、sysdiagnose。 |
| `apple_dev_logs` | 模拟器日志：`show`（历史，按 process/subsystem/category/消息过滤，支持 info/debug 级别与原始 predicate）、`stream`（限时实时捕获并落盘）、最近的 `.ips` 崩溃报告，以及用 dSYM + `atos` 的崩溃符号化（`symbolicate`）。真机新增 `device_stream`（`idevicesyslog`，需 libimobiledevice + USB/配对可见）与 `device_crashes`（`idevicecrashreport -k`，可用 `filter` 只拉匹配报告；网络设备回退到 devicectl `systemCrashLogs`）。 |
| `apple_dev_signing` | 签名身份、Provisioning Profile（解码后的元数据）、`codesign -dv`、entitlements、`codesign --verify` / `spctl` 评估；`diagnose` 交叉检查 bundle/team/entitlements/embedded profile/device，`repair` 用 `-allowProvisioningUpdates` 让 Xcode 更新自动签名（可 dry_run）。 |
| `apple_dev_performance_profile` | 性能剖析（`xctrace`）：`templates`、`record`（host/模拟器/真机，attach/launch/all，时长上限 600s）、`toc`、`show`（call tree/summary/list，markdown/text）、`traces`、`export`（TOC/XPath/默认 XML）、`compare`（两个 trace 的 track/detail TOC diff）。SIP 保护的 Apple 二进制不可 attach；分析核心被文件沙箱阻止时会明确提示。 |
| `apple_dev_performance_test` | XCTest 性能测试：跑 `measure(metrics:)`、读 `.xcresult` 的 XCTMetric、与 App 仓库的 `PerfBaselines/*.json` 比 median，按百分比+绝对下限 gate；支持 `devices` 设备矩阵、`update_baseline` 和 JSONL 历史。`xctrace` 用于回归定位。 |
| `apple_dev_performance_trend` | 读 `.apple-dev/perf-history` 的 JSONL，按环境/测试/metric 输出最新趋势（latest/previous/min/max/delta）。 |
| `apple_dev_release` | 发布链路：`archive`（可选 `-allowProvisioningUpdates` / 设备注册）、`export`（ExportOptions 支持 `provisioning_profiles`、版本号管理、signingCertificate、iCloud 环境）、`notarize`（notarytool keychain profile 或 ASC API Key；`.app` 自动打包，支持时 staple）、`staple`、`validate`/`upload`（altool API Key ID/Issuer，不接收密码）、`lanes`/`lane`（fastlane 上传 lane）。 |
| `apple_dev_visual` | 截图基线与像素回归：`capture`（模拟器截图 / 现有 PNG / Xcode MCP Preview）、`approve`、`compare`（带容差的像素 diff、可选 `ignore_regions` 忽略区域与 `ssim_min` SSIM 下限，红色标注 diff 图）、`list`。模拟器支持 `matrix: true` 按设备/系统/外观分基线、`devices` 批量采集，以及固定状态栏/外观的确定性截图。 |
| `apple_dev_xcode_status` | Xcode 内置 MCP server 的连接状态：bridge、server 版本、工具数、打开的 workspace、是否待审批。 |
| `apple_dev_xcode_tools` | Xcode MCP 工具的紧凑目录（名称、必填参数、是否改工程文件、一句话说明），支持 `query` 过滤。 |
| `apple_dev_xcode_call` | 按名称调用任意 Xcode MCP 工具：构建、测试、Preview、模拟器点击/输入、控制台日志、LLDB、String Catalog 等。 |

外加一个 **Apple Dev** 设置页（`设置 → Apple Dev`）：显示工具链状态、**Xcode MCP 连接状态与工具数**、按平台分组的模拟器列表，可直接 Boot / Shutdown / Open / Erase；MCP 卡片还能**重新连接**，或输入 `.xcodeproj`/`.xcworkspace` 路径**打开工程**（触发 Xcode 的一次性审批）。设置页和 `apple_dev_simulator` 调用同一套 `lib/simulator.js` 实现，没有第二套逻辑。

## Xcode MCP（Xcode 26+）

Xcode 26 起自带 MCP server，Xcode 27 的工具面已经很完整：workspace/构建/测试/Preview、模拟器交互（点击、输入、截图、UI 层级）、控制台日志、LLDB、崩溃与性能问题、工程与 String Catalog 编辑、文档检索。插件通过 `xcrun mcpbridge` 的 stdio JSON-RPC 接入这些能力，但**不把 54 个工具原样注册**——实测原始 schema 约 151 KB（≈3.8 万 token），每个请求都要付。插件改为三个小工具做网关：

- `apple_dev_xcode_status`：连接状态与审批状态；
- `apple_dev_xcode_tools`：按需列出、过滤工具目录（约 9 KB，只在调用时进入上下文）；
- `apple_dev_xcode_call`：按名称透传参数调用任意 MCP 工具。

首次调用需要审批：Xcode 只对"被 agent 打开过 workspace"的客户端放行。所以第一次应调用：

```text
apple_dev_xcode_call { "tool": "XcodeOpenWorkspace", "arguments": { "path": "/abs/path/App.xcodeproj" } }
```

Xcode 会弹出审批（agent + 该目录访问权限），批准一次后其余工具复用。`apple_dev_xcode_status` 会把这条路径直接写在提示里。**改工程文件/构建设置的工具默认禁止**（`XcodeWrite`、`XcodeUpdate`、`XcodeRM`、`XcodeNewProject`、`AddInfoPlist`、`StringCatalogEdit` 等 13 个），需要显式打开 `mcpAllowMutations: true`。

MCP 返回的图片（Preview 截图、设备截图）落到 `.apple-dev/logs/mcp/`，工具只回路径与大小；超长文本落到 `.apple-dev/logs/mcp-*.log`。设置页的「Xcode MCP」卡片会显示连接状态、server 版本、工具数与审批状态，首次探测在后台完成，不会拖慢页面。

## 环境要求

- macOS，已安装 Xcode（含 Command Line Tools 与至少一个模拟器运行时）；Xcode MCP 需要 Xcode 26+ 且 Xcode 正在运行
- DeepSeek Harness 桌面版或 Web 版（Host 侧需要 `tools`、`subprocess`、`webServer` 服务）
- 模拟器 GUI：Xcode 26+ 使用 `DeviceHub.app`，旧版使用 `Simulator.app`；`apple_dev_simulator` 的 `open` 动作会按顺序尝试两者及其在 Xcode 内的路径

## 安装

插件是标准 DSH bundle，在插件工作区用 `plugin_manager` 安装：

```text
plugin_manager(action: "install_bundle", target: "/Users/xiejinheng/Coding/dsh-biucing-apple-dev")
```

安装会在当前 profile 的 `cordis.patch.yml` 中插入一行（id `biucing-apple-dev`），并链接本地目录；重启 Harness 或等待 HMR 后生效。卸载用 `remove_bundle`，临时禁用用 `set_plugin`。

## 配置

安装后可在 profile 的 `cordis.patch.yml` 覆盖插件配置（默认值见 `cordis.patch.yml`）：

```yaml
- id: biucing-apple-dev
  name: 'dsh-biucing-apple-dev'
  config:
    xcodebuild: /Applications/Xcode-27.2.0.app/Contents/Developer/usr/bin/xcodebuild
    developerDir: /Applications/Xcode-27.2.0.app/Contents/Developer
    derivedDataPath: .apple-dev/DerivedData
    logDirectory: .apple-dev/logs
    testResultsDirectory: .apple-dev/test-results
    testHistoryDirectory: .apple-dev/test-history
    xcresultHome: .apple-dev/cache/xcresult-home
    timeoutMs: 1200000
    maxOutputBytes: 8000000
```

| 键 | 默认值 | 说明 |
| --- | --- | --- |
| `xcodebuild` | `xcodebuild` | 可执行名或绝对路径。 |
| `developerDir` | 空 | 设置后作为 `DEVELOPER_DIR`，用于固定某个 Xcode。 |
| `derivedDataPath` | `.apple-dev/DerivedData` | 相对会话工作目录；留空用 Xcode 默认。 |
| `logDirectory` | `.apple-dev/logs` | 构建/测试/运行完整日志与运行控制台目录。 |
| `testResultsDirectory` | `.apple-dev/test-results` | `apple_dev_test` 自动写 `.xcresult`/SwiftPM JSON 的目录，也是 `apple_dev_test_results` 的默认查找位置；JUnit XML 默认写在旁边。 |
| `testHistoryDirectory` | `.apple-dev/test-history` | `apple_dev_test` 追加 JSONL 测试历史、`apple_dev_test_history` 读取 flaky 的目录。 |
| `xcresultHome` | `.apple-dev/cache/xcresult-home` | `xcresulttool` 的 `TestReport` 缓存目录；通过 `CFFIXED_USER_HOME` 重定向到这里，避免 workspace-write 沙箱拒绝写 `~/Library/Caches`。 |
| `timeoutMs` | `900000` | 单条命令墙钟上限。 |
| `maxOutputBytes` | `4000000` | 每个输出流保留字节；完整流另存 spill 文件。 |
| `mcpEnabled` | `true` | 是否注册三个 Xcode MCP 网关工具。 |
| `mcpCommand` / `mcpArgs` | `xcrun` / `[mcpbridge]` | MCP stdio bridge 的启动命令。 |
| `mcpStartupTimeoutMs` | `30000` | initialize + tools/list 的握手预算。 |
| `mcpToolCallTimeoutMs` | `600000` | 单次 MCP 调用预算（构建、测试、Preview 渲染可能很久）。 |
| `mcpAllowMutations` | `false` | 允许 MCP 修改工程文件与构建设置；默认只读。 |
| `visualDirectory` | `.apple-dev/visual` | 截图基线目录（每个 name 一个子目录）。 |
| `visualTolerance` | `12` | 像素比较的每通道容差（0-255）。 |
| `visualMaxDiffRatio` | `0.002` | 仍判定为一致的差异像素占比上限（0.2%）。 |
| `archiveDirectory` | `.apple-dev/archives` | `archive` 的输出目录（`.xcarchive`）。 |
| `exportDirectory` | `.apple-dev/exports` | `export` 的输出目录（IPA 与生成的 plist）。 |
| `traceDirectory` | `.apple-dev/traces` | `record` 的 `.trace` 输出目录，也是 `toc`/`show` 默认查找目录。 |

工作区已把 `.apple-dev/` 加入 `.gitignore`。

## 使用示例

- “看下这台机器能构建哪些目标” → `apple_dev_env`
- “检查 Runner.xcworkspace 有哪些 scheme，然后构建 Debug 到 iPhone 17 模拟器” → `apple_dev_project` → `apple_dev_build`
- “构建并直接跑起来，把应用 stdout 给我” → `apple_dev_run`（`console: "stdout"`）
- “复现这个问题时抓 5 秒 App 日志” → `apple_dev_logs`（`action: "stream"`, `duration_ms: 5000`）
- “在 iPhone 17 上跑单元测试，只跑 LoginTests” → `apple_dev_test`（`only_testing`）
- “先 build-for-testing，之后不重编再跑一次测试” → `apple_dev_build`（`action: "build-for-testing"`）→ `apple_dev_test`（`test_without_building: true`）
- “SwiftPM 只跑匹配的测试，给我覆盖率和 JUnit” → `apple_dev_test`（`only_testing` + `coverage: true` + `coverage_min`；自动写 JUnit/JSON/history）
- “这批测试哪些是 flaky” → `apple_dev_test_history`（`flaky_only: true`）
- “对比截图时忽略状态栏区域” → `apple_dev_visual`（`ignore_regions`，可选 `ssim_min`）
- “看下真机最近的 syslog/崩溃” → `apple_dev_logs`（`device_stream` / `device_crashes`，需 libimobiledevice）
- “把两个 trace 的结构对比一下” → `apple_dev_performance_profile`（`compare`）
- “看下 CI 产出的那个 .xcresult 为什么失败” → `apple_dev_test_results`（`path`）
- “这个 feature 有没有把冷启动/列表滚动做慢” → `apple_dev_performance_test`（`only_testing` + `PerfBaselines`）
- “在 iPhone/iPad 矩阵上跑同一组性能用例” → `apple_dev_performance_test`（`devices`）
- “看最近 14 天的启动耗时趋势” → `apple_dev_performance_trend`（`history_path` + `limit`）
- “这个签名到底哪里不对/能不能让 Xcode 修一下” → `apple_dev_signing`（`diagnose` / `repair`）
- “公证 DMG 或 .app 并 staple” → `apple_dev_release`（`notarize` + keychain profile 或 ASC API Key）
- “把 IPA 校验并上传到 TestFlight” → `apple_dev_release`（`validate` / `upload` + ASC API Key ID/Issuer）
- “把构建出来的 App 装到模拟器并启动，给我最近 5 分钟 App 的日志” → `apple_dev_simulator`（install/launch）→ `apple_dev_logs`
- “这个 App 为什么装不上？看下签名与 entitlements” → `apple_dev_signing`

日志、构建日志等大输出只把摘要返回给模型，完整内容落在 `.apple-dev/logs/`，路径随结果返回，可用 `read` / `read_image`（截图）继续查看。

## 设计约束

- **命令出口唯一**：所有子进程经 `lib/runner.js` → Host `subprocess`，统一超时、取消、输出上限与 spill；插件代码不使用 `node:child_process`。
- **零依赖**：只 import Node 内置模块与同目录文件；无构建步骤，`client.js` 是手写的单文件浏览器模块。
- **只读优先**：签名相关工具只读；设置页 action 路由只允许 `boot | shutdown | open | erase` 四个动作，且仅接受同源请求，没有通用命令通道。
- **macOS 守卫**：非 macOS Host 上工具返回可读错误而不是崩溃。
- **模型上下文有界**：每个工具渲染文本都会裁剪，完整日志落盘。

## 开发与测试

一次覆盖全部工具的真实执行记录（含受签名限制的项）见 [`docs/HEALTH-CHECK.md`](docs/HEALTH-CHECK.md)。App 性能测试（XCTest metrics、基线、设备矩阵、nightly/趋势）见 [`docs/PERFORMANCE.md`](docs/PERFORMANCE.md)。CI 的 JSON/退出码/manifest 契约见 [`docs/CI.md`](docs/CI.md)。

```bash
cd dsh-biucing-apple-dev
node --check index.js && node --check lib/*.js && node --check client.js
node --test
```

修改已安装插件的文件后，不必重启 Harness：在 Plugin Manager 里把 `biucing-apple-dev` 这一行禁用再启用，会触发一次 profile 重组，HMR 会替换磁盘上已变化的模块（这正是本次交付自检时使用的热更新方式）。

结果边界：Harness 要求工具结果是「无损 JSON」，插件在 `index.js` 的注册边界统一调用 `toLosslessJson()` 清洗（去掉 `undefined`、把 `NaN/Infinity` 与 `-0` 归一、处理 `Date`/循环引用），工具实现本身不必逐处记得。

| 目录 | 内容 |
| --- | --- |
| `index.js` | Host 入口：注册工具与设置页路由 |
| `lib/runner.js` | 子进程、配置、路径、会话目录 |
| `lib/env.js` | 工具链发现与解析器 |
| `lib/simulator.js` | `simctl` 生命周期操作（create/delete/clone/rename/boot/install/listapps…） |
| `lib/simulator-scenario.js` | 场景注入 argv 与校验（status_bar/ui/privacy/push/location…） |
| `lib/tools-simulator-scenario.js` | `apple_dev_simulator_scenario` 工具 |
| `lib/device.js` | `devicectl` 真机命令与 JSON 解析 |
| `lib/crash.js` | `.ips` 解析、dSYM 查找与 `atos` 符号化 |
| `lib/tools-device.js` | `apple_dev_device` 工具 |
| `lib/device-logs.js` | 真机 `idevicesyslog`/`idevicecrashreport` argv 与行过滤 |
| `lib/test.js` | XCTest / Swift Testing 输出解析与逐用例收集 |
| `lib/swift-test.js` | SwiftPM filter 转换、llvm-cov JSON 覆盖率归一化 |
| `lib/junit.js` | JUnit XML 生成 |
| `lib/test-history.js` | 测试 JSONL 历史与 flaky 汇总 |
| `lib/tools-test-history.js` | `apple_dev_test_history` 工具 |
| `lib/visual.js` | 截图基线存储、BMP 解析/编码与像素 diff |
| `lib/tools-visual.js` | `apple_dev_visual` 工具 |
| `lib/release.js` | 归档/导出 argv、ExportOptions.plist、fastlane lane 解析 |
| `lib/tools-release.js` | `apple_dev_release` 工具 |
| `lib/profile.js` | xctrace argv、模板/TOC 解析与 trace 列表 |
| `lib/tools-profile.js` | `apple_dev_performance_profile` 工具 |
| `lib/run.js` | run 的产物发现、bundle 元数据、simctl/devicectl/swift run argv |
| `lib/tools-run.js` | `apple_dev_run` 编排（build → install → launch → console） |
| `lib/xcresult.js` | `.xcresult` 摘要/用例/指标/覆盖率/附件读取 |
| `lib/perf.js` | XCTest 性能 metrics 的 median/baseline/环境对比 |
| `lib/perf-history.js` | 性能运行历史的 JSONL 追加/读取/趋势汇总 |
| `lib/tools-performance.js` | `apple_dev_performance_test` 工具（含 devices 矩阵） |
| `lib/tools-performance-trend.js` | `apple_dev_performance_trend` 工具 |
| `lib/tools-xcresult.js` | `apple_dev_test_results` 工具 |
| `lib/tools-*.js` | 其余工具的 schema / execute / render |
| `lib/mcp.js` | Xcode MCP stdio 客户端（JSON-RPC、懒连接、超时与重连） |
| `lib/tools-mcp.js` | 三个 MCP 网关工具与产物落盘 |
| `lib/ui.js` | `/dsh-biucing-apple-dev/status` 与 `/action` 路由 |
| `client.js` | Apple Dev 设置页（Client 模块） |
| `test/` | 解析器、工具、路由、MCP 协议与客户端字典测试 |

内部契约见 [`docs/CONTRACTS.md`](docs/CONTRACTS.md)。

## 已知限制

- 真机通过 `apple_dev_device`（`devicectl`）支持列表、详情、应用、进程、安装/卸载、启动/终止与截屏；安装/启动仍需要可用签名。`apple_dev_signing diagnose` 只读检查，`repair` 用 Xcode 账号更新自动签名，不保存任何密码/证书；`notarize` 支持 keychain profile 或 ASC API Key（Key ID/Issuer + `.p8`），`upload` 使用 ASC API Key ID/Issuer + 可选 `.p8` 路径。
- `notarize` 接受 `.app`/`.zip`/`.dmg`/`.pkg`；`.app` 会自动用 `ditto -c -k --keepParent` 打包再提交，并在接受后对原始 `.app` 执行 staple。`.zip` 不能 staple，工具会明确提示解压后 staple `.app`。`validate`/`upload` 不接收密码，CI 里把 Key ID/Issuer 放在 secrets、`.p8` 放 secret file。
- 真机 `terminate` 需要 PID（先用 action=processes 或 launch 返回的 pid 获取）。
- 崩溃符号化只处理 `.ips`（JSON）；旧式 `.crash` 文本报告只做内容读取，不走 `atos`。
- 性能剖析依赖 Instruments 分析核心：通过插件工具（Host subprocess）在 workspace-write 下可用；若在 bash/terminal 里直接跑 `xctrace`，文件沙箱会阻止其临时目录，需要切到 Auto / Full access。
- `xctrace` 不能 attach SIP 保护的 Apple 二进制；`show --summary` 只支持 text，call tree/list 支持 markdown。`export` 可写 TOC、XPath 选择或默认 XML；`compare` 只比较两个 trace 的 track/detail TOC 结构，不做逐样本数值 diff。
- Xcode MCP 的首次审批必须在 Xcode 界面点一次；无头模式需要 `sudo xcrun mcp-server enable`（插件不做提权）。
- MCP 工具依赖 Xcode 当前打开的 workspace/scheme/run destination，多工程并行时以 Xcode 的当前状态为准。
- `apple_dev_logs` 的崩溃报告按“最新一份 + 路径”返回；需要逐帧符号化时用 `symbolicate`（或把报告和 dSYM 交给它）。真机 `device_stream` 依赖 `idevicesyslog`（libimobiledevice）且设备必须通过 USB/配对对 usbmuxd 可见；网络连接（CoreDevice `localNetwork`）的 iPhone 无法用 idevicesyslog 流式读 unified log，工具会明确报错并提示改用 USB。`device_crashes` 先试 `idevicecrashreport`，失败时自动回退到 devicectl 的 `systemCrashLogs` 文件复制，因此网络设备也能拉崩溃报告。
- `apple_dev_run` 的控制台是**限时窗口**：模拟器 `console=stdout` 读 stdout/stderr、`console=oslog` 流式读 Logger/os_log；macOS 的 `stdout` 模式直接启动 `.app/Contents/MacOS/<exe>` 并用文件捕获（当前 macOS 的 `open --stdout` 不可靠，且会跳过 LaunchServices 激活），`oslog` 用 `open` 启动后走宿主 `log stream`（bash/terminal 直接跑 `log` 会报 "Cannot run while sandboxed"，需走 Host subprocess；该路径已实测可用）；真机用 `devicectl --console`。窗口结束后应用继续运行（真机可能被 devicectl 终止）。
- `apple_dev_simulator_scenario` 的场景注入要求模拟器已 boot；`delete` 必须显式 `confirm: true`；`status_bar` 在视觉矩阵 capture 结束后自动 clear（不会恢复你原来的自定义值）。`record_video` 用固定 `/bin/sh` 包装器在时长到达后发 SIGINT（simctl 只有 SIGINT 会 finalize 视频），设备/路径都以独立 positional 参数传入，脚本本身不含插值。
- `apple_dev_visual` 的 `ignore_regions` 使用截图像素坐标，capture 时写入 `meta.json`，compare 可覆盖；`ssim_min` 使用全局 SSIM（信息性指标，不是窗口化/感知 SSIM），适合做粗粒度兜底，精细回归仍应配合区域 mask。
- 真机 `sysdiagnose` 可能生成很大的归档；`.ipa` 安装会解压 `Payload/*.app` 后交给 devicectl，签名/Provisioning 仍由项目决定。
- `apple_dev_test` 默认写 `.xcresult` 并用 Xcode 16+ 的 `xcresulttool get test-results` 读取；更老的 Xcode 会退化为 stdout 解析并在 `notes` 里说明。覆盖率需要在测试时打开 `coverage: true`（`-enableCodeCoverage YES`）或设置 `coverage_min`。`xcresulttool` 会往 `~/Library/Caches` 写 `TestReport`，插件通过 `xcresultHome`（`CFFIXED_USER_HOME`）把它重定向到工作区；如果 Host 仍是更严格的沙箱，工具会在 `notes`/`warnings` 里给出可读错误。SwiftPM 测试支持 `--filter`/`--skip`（Xcode 风格 `Target/Class/test` 会转成 `Target.Class/test`）、`--enable-code-coverage`（读 llvm-cov JSON）、结构化 JSON 结果和 JUnit XML；`test_without_building` 需要先用 `apple_dev_build action=build-for-testing` 生成 `.xctestrun`。每次运行还会追加 `.apple-dev/test-history/*.jsonl`，用 `apple_dev_test_history` 查看 flaky；历史是 artifact，不是基线。
- `apple_dev_performance_test` 使用 XCTest `measure(metrics:)` 的 samples，不是 `xctrace`；默认 `Release`、`-enableCodeCoverage NO`、关闭并行。基线默认写到 App 仓库的 `PerfBaselines/<scheme>-<device>-<os>-<configuration>.json`，首次用 `update_baseline: true` 生成，之后 review 再提交。设备/OS/Xcode/架构变化会标记 environment mismatch，按 `strict_environment` 决定是否阻塞。
- 如果性能用例在 unit test 里用 `@testable import`，Release 默认关闭 testability；此时使用带 `ENABLE_TESTABILITY=YES` 的 Profile 配置，或把启动/滚动等用例放到 UI Test target（`configuration` 不要用 Debug，否则测到的是调试构建）。
- `devices` 矩阵按设备顺序执行，每个环境独立 baseline/result bundle；`baseline_path` 和 `result_bundle_path` 不能与多设备矩阵同时使用。矩阵目前面向模拟器；真机需要签名和显式 destination。
- `apple_dev_performance_test` 每次成功运行会往 `.apple-dev/perf-history/<env>.jsonl` 追加一条记录（默认），用 `apple_dev_performance_trend` 读取；历史是 artifact，不代替 App 仓库里的 `PerfBaselines/*.json`。
- 在 workspace-write 沙箱里直接跑 `xcodebuild test` 可能因 Xcode 测试运行器需要 pseudo-terminal 而报 `Pseudo Terminal Setup Error`；插件的 Host `subprocess` 路径可正常执行（0.8 体检已验证），若用终端/脚本直接跑请切到 Auto/Full access。
- 构建/测试日志解析覆盖常见 `xcodebuild` 与 `swift test` 输出（XCTest 与 Swift Testing 两种计数）；极端自定义 formatter 可能让部分错误行只出现在 `logPath` 中。
- 设置页的视觉呈现（明暗主题、导航项排布）需在运行中的 GUI 里人工确认；本仓库的自动验证覆盖注册、路由契约与页面状态机。
- Xcode 工程路径经过真实 `xcodebuild` 构建验证；具体工程的签名/部署目标问题由工具如实报告，不做自动修复。

## License

未声明许可证前，保留所有权利。
