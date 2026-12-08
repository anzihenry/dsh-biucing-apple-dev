# 开发、测试与模块结构

本文件面向修改插件代码的贡献者；用户安装与使用见 [README](../README.md)。

## 开发与验证

当前 1.1.0 验证状态与复跑入口见 [当前验证状态](HEALTH-CHECK.md)。App 性能测试（XCTest metrics、基线、设备矩阵、nightly/趋势）见 [性能测试指南](PERFORMANCE.md)。CI 的 JSON/退出码/manifest 契约见 [CI 契约](CI.md)。

```bash
cd dsh-biucing-apple-dev
for f in index.js client.js lib/*.js; do node --check "$f" || exit 1; done
node --test
```

修改已安装插件的文件后，不必重启 Harness：在 Plugin Manager 里把 `biucing-apple-dev` 这一行禁用再启用，会触发一次 profile 重组，HMR 会替换磁盘上已变化的模块（这正是本次交付自检时使用的热更新方式）。

结果边界：Harness 要求工具结果是「无损 JSON」，插件在 `index.js` 的注册边界统一调用 `toLosslessJson()` 清洗（去掉 `undefined`、把 `NaN/Infinity` 与 `-0` 归一、处理 `Date`/循环引用），工具实现本身不必逐处记得。

## 模块结构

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

内部契约见 [CONTRACTS.md](CONTRACTS.md)。

## 相关文档

- [内部契约](CONTRACTS.md)
- [当前验证状态](HEALTH-CHECK.md)
- [性能测试指南](PERFORMANCE.md)
- [Agent 工作规则](../AGENTS.md)
