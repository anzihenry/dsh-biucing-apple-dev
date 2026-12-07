# dsh-biucing-apple-dev

一个 [DeepSeek Harness](https://github.com/deepseek-harness) 持久化插件，为 Apple 平台（iOS / iPadOS、macOS、tvOS、watchOS、visionOS）应用的**开发、调试、测试**提供一整套 Agent 工具与一个设置页。

插件把 Xcode 与 CoreSimulator 的能力交给 Agent：发现工具链、检查工程、构建、跑测试、管理模拟器与真机、抓日志与崩溃报告（含 dSYM 符号化）、检查代码签名，并通过 Xcode 内置 MCP 调用构建、Preview、设备交互、控制台与调试器。所有命令都通过 Host 的 `subprocess` 服务执行，插件本身零依赖、无需构建步骤。

## 目录

- [快速开始](#快速开始)
- [能力](#能力)
- [环境要求](#环境要求)
- [安装](#安装)
- [配置](#配置)
- [使用示例](#使用示例)
- [高级用法：Xcode MCP](#高级用法xcode-mcp)
- [设计约束](#设计约束)
- [开发与测试](#开发与测试)
- [已知限制](#已知限制)
- [License](#license)

## 快速开始

1. 安装 bundle：`plugin_manager(action: "install_bundle", target: "<本地仓库路径>")`
2. 确认 `xcodebuild -version` 可用；如果要用 Xcode MCP，先打开 Xcode。
3. 让 Agent 调 `apple_dev_env`，拿到 schemes、simulator 与签名身份。
4. 用 `apple_dev_project` → `apple_dev_build` → `apple_dev_run` 跑通第一个 App；测试用 `apple_dev_test`。

更完整的安装、配置和示例见下文。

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

## 环境要求

### 基础环境（必需）

| 依赖 | 要求 | 不满足时的影响 |
| --- | --- | --- |
| macOS + Xcode | Xcode 27.2 实测；Xcode 16+ 才有现代 `xcresulttool`，Xcode 26+ 才有 Xcode MCP / DeviceHub | 构建、测试、模拟器或 `.xcresult` 读取不可用/降级 |
| Node.js | `>=22`（见 `package.json` engines） | Host 无法加载插件 |
| DSH Host 服务 | `tools`、`subprocess`；设置页还需要 `webServer` 与 `slots`，`locale` 可选（缺失时英文回退） | 工具不注册，或设置页不可用 |
| 模拟器 runtime | 至少一个 iOS runtime；tvOS/watchOS/visionOS 按需安装 | 无法选择对应 destination，测试自动选设备会失败 |
| 真机 | 已配对、解锁/信任、Developer Mode 已开启 | 真机安装、启动、日志与崩溃操作不可用 |
| 签名资产 | keychain 中有效 signing identity + provisioning profile；发布还需要 ASC API Key + `.p8` | 真机安装/启动、`export`、`notarize`、`upload` 失败 |

### 功能依赖（按需）

| 依赖 | 需要的功能 | 说明 |
| --- | --- | --- |
| Xcode MCP（Xcode 26+，Xcode 正在运行） | `apple_dev_xcode_status/tools/call` | 首次调用必须在 Xcode GUI 点一次审批；无头模式需要 `sudo xcrun mcp-server enable` |
| `libimobiledevice` | 真机 `device_stream`、USB `device_crashes` | `brew install libimobiledevice`；网络设备的 `device_crashes` 可回退到 devicectl |
| Instruments / `xctrace` | 性能剖析 | 随 Xcode 提供；SIP 保护的二进制不能 attach |
| `fastlane` | `apple_dev_release lanes/lane` | 可选；其他 release 动作不依赖它 |
| `DeviceHub.app` 或 `Simulator.app` | `apple_dev_simulator` 的 `open` | Xcode 26+ 优先 DeviceHub，旧版使用 Simulator |
| 网络 | notarize / upload / TestFlight / fastlane | 本机工具与模拟器操作本身不需要网络 |

> `xcodegen` 只用于 `docs/HEALTH-CHECK.md` 里的临时示例工程，不是插件运行依赖。

插件通过 `xcrun` 使用 Xcode 的 `simctl`、`devicectl`、`xcresulttool`、`xccov`、`xctrace`、`notarytool`、`stapler`、`altool`、`atos`、`mcpbridge`；同时依赖 macOS 自带的 `codesign`、`security`、`spctl`、`plutil`、`sips`、`ditto`、`open`、`log`。这些随 macOS/Xcode 提供，不需要单独安装。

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

## 高级用法：Xcode MCP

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

## 设计约束

- **命令出口唯一**：所有子进程经 `lib/runner.js` → Host `subprocess`，统一超时、取消、输出上限与 spill；插件代码不使用 `node:child_process`。
- **零依赖**：只 import Node 内置模块与同目录文件；无构建步骤，`client.js` 是手写的单文件浏览器模块。
- **只读优先**：签名相关工具只读；设置页模拟器 action 只允许 `boot | shutdown | open | erase`，MCP 卡片另有 `mcp_reconnect | mcp_open_workspace`；所有 action 仅接受同源请求，没有通用命令通道。
- **macOS 守卫**：非 macOS Host 上工具返回可读错误而不是崩溃。
- **模型上下文有界**：每个工具渲染文本都会裁剪，完整日志落盘。

## 开发与测试

开发命令、HMR、无损 JSON 边界和模块目录见 [docs/CONTRIBUTING.md](docs/CONTRIBUTING.md)；内部工具、路由与共享函数契约见 [docs/CONTRACTS.md](docs/CONTRACTS.md)。

```bash
for f in index.js client.js lib/*.js; do node --check "$f" || exit 1; done
node --test
```

当前 1.1.0 验证状态与复跑入口见 [docs/HEALTH-CHECK.md](docs/HEALTH-CHECK.md)。

## 已知限制

- 签名、证书、Provisioning Profile、ASC 凭据：真实设备安装/启动、export、notarize、upload 的硬前提。
- Xcode MCP 首次审批必须在 Xcode GUI 点一次；无头模式需要 `sudo xcrun mcp-server enable`。
- 真机 `device_stream` 需要 libimobiledevice + USB/配对可见；网络-only 设备会报错，`device_crashes` 会回退到 devicectl `systemCrashLogs`。
- workspace-write 下直接跑 `xcodebuild test` 可能遇到 pseudo-terminal，`xctrace` 可能受 Instruments 临时目录限制；优先走插件 Host subprocess，必要时切 Full access。
- Xcode 16 以下/旧 `.xcresult`、SIP attach、旧式 `.crash` 符号化等边界见完整列表。

完整列表见 [docs/LIMITATIONS.md](docs/LIMITATIONS.md)。

## License

未声明许可证前，保留所有权利。
