# App performance testing with `apple_dev_performance_test`

This guide is about the **app under development**, not the plugin's own overhead. It uses XCTest `measure(metrics:)`, the `.xcresult` metric samples, a reviewable JSON baseline, and optional nightly history.

## Prerequisites

- macOS + Xcode; run `apple_dev_env` to confirm the active toolchain. Xcode 27.2 is the tested version.
- A dedicated performance test target that calls `measure(metrics:)`; keep functional tests separate.
- A booted simulator runtime and a fixed device/OS/appearance/Dynamic Type/locale/test data set. Pin the same destination across baseline, gate and nightly runs.
- A Release or Profile configuration. If the unit test target uses `@testable import`, enable testability or move the performance test to a UI test target.
- For a physical-device run: valid signing and an explicit destination; the `devices` matrix is simulator-only by default.
- Committed `PerfBaselines/*.json` for non-update gate runs; `.apple-dev/perf-history` is an artifact.

## 1. Add a performance test target

Create a dedicated `AppPerformanceTests` target (unit or UI test) and keep functional tests out of it. A small start:

~~~swift
final class LaunchPerformanceTests: XCTestCase {
    func testColdLaunch() {
        let app = XCUIApplication()
        measure(metrics: [
            XCTApplicationLaunchMetric(waitUntilApplicationBoardIsIdle: true)
        ]) {
            app.launch()
        }
    }
}

final class FeedPerformanceTests: XCTestCase {
    func testFeedScroll() {
        let app = XCUIApplication()
        app.launch()
        measure(metrics: [
            XCTClockMetric(),
            XCTMemoryMetric(application: app),
            XCTHitchMetric(application: app)
        ]) {
            app.swipeUp()
        }
    }
}
~~~

Use a fixed simulator model, OS, appearance, Dynamic Type, locale and test data. Run a **Release/Profile** build, not Debug. If the unit test target uses `@testable import`, Release testability is off by default; use a Profile configuration with `ENABLE_TESTABILITY=YES` or move launch/scroll tests to a UI test target.

### Common metrics

| Metric | Measures | Notes |
| --- | --- | --- |
| `XCTClockMetric()` | Wall-clock time of the measured block | Good for scroll/feature loops; unit is time as reported by XCTest. |
| `XCTMemoryMetric(application:)` | Peak/physical memory for the app | Memory floor in the gate is 2 MB. |
| `XCTApplicationLaunchMetric(...)` | App launch duration | Use from a UI/launch test; ideal for cold-launch baselines. |
| `XCTHitchMetric(application:)` | Scroll/render hitch metric | Compare only within the same environment; unit as reported by XCTest. |
| `XCTStorageMetric` / `XCTCPUMetric` | Disk writes / CPU work | Optional; use when the feature touches storage or CPU-heavy paths; units come from XCTest. |

## 2. Environment policy

Read this before creating the first baseline. Baselines are keyed by scheme, configuration, device, OS, platform, Xcode version and host architecture. A different device, Xcode version or architecture marks the baseline as environment-mismatch. Keep one baseline per environment; `strict_environment: true` turns the warning into a gate. Do not compare a simulator baseline with a physical-device baseline.

## 3. First run: create the baseline

~~~json
{
  "scheme": "MyApp",
  "configuration": "Release",
  "only_testing": ["MyAppPerformanceTests/LaunchPerformanceTests/testColdLaunch"],
  "baseline_directory": "PerfBaselines",
  "history_path": ".apple-dev/perf-history",
  "update_baseline": true
}
~~~

The baseline is written to `PerfBaselines/<scheme>-<device>-<os>-<configuration>.json`. **Commit that file** with the feature, after reviewing the numbers. `.apple-dev/perf-history` is an artifact and stays out of git.

## 4. Feature loop

~~~json
{
  "scheme": "MyApp",
  "configuration": "Release",
  "only_testing": ["MyAppPerformanceTests/FeedPerformanceTests/testFeedScroll"],
  "baseline_directory": "PerfBaselines",
  "tolerance_percent": 10,
  "strict_environment": true
}
~~~

The default gate is:

- median current > baseline by more than `tolerance_percent` **and**
- absolute delta above the unit floor (time 0.1ms, memory 2MB, hitches 1, bytes 2MB)

If the change is intentional, rerun with `update_baseline: true` and commit the baseline diff. If a regression is reported and you need a deep dive, use `apple_dev_performance_profile` (xctrace); do not use xctrace as the daily gate.

## 5. Device matrix

`devices` runs the same tests sequentially, one baseline per environment:

~~~json
{
  "scheme": "MyApp",
  "configuration": "Release",
  "only_testing": ["MyAppPerformanceTests/LaunchPerformanceTests/testColdLaunch"],
  "devices": ["iPhone 17", "iPad Pro 13-inch (M4)"],
  "baseline_directory": "PerfBaselines",
  "history_path": ".apple-dev/perf-history"
}
~~~

`baseline_path` and `result_bundle_path` cannot be combined with `devices`; each device gets its own generated bundle and per-environment baseline. Matrix runs are simulator-only by default; a physical-device run needs a valid signing setup and an explicit destination per run.

## 6. Nightly and history

A nightly run should use the same fixed environment as the baseline. Example DSH scheduled prompt:

~~~text
Run the app performance suite for /abs/MyApp:
apple_dev_performance_test with scheme=MyApp, configuration=Release,
only_testing=["MyAppPerformanceTests/LaunchPerformanceTests/testColdLaunch",
"MyAppPerformanceTests/FeedPerformanceTests/testFeedScroll"],
devices=["iPhone 17","iPad Pro 13-inch (M4)"],
baseline_directory="PerfBaselines",
history_path=".apple-dev/perf-history".
Do not update baselines. Report regressions and environment mismatches,
then call apple_dev_performance_trend and summarize the last 14 days.
~~~

Each run appends one JSONL record per environment to `.apple-dev/perf-history/<env>.jsonl`. Read it with:

~~~json
{
  "history_path": ".apple-dev/perf-history",
  "scheme": "MyApp",
  "device": "iPhone 17",
  "limit": 20
}
~~~

`apple_dev_performance_trend` is read-only and returns latest/previous/min/max/delta per test+metric. Upload the nightly artifacts:

- `.xcresult` bundles
- `.apple-dev/perf-history/`
- the current `PerfBaselines/` (to compare what CI used)

## 7. Common failures

- **No metrics**: the test did not call `measure(metrics:)`, or the selected test is functional only.
- **Release build/testability**: use a Profile configuration with testability enabled, or UI tests.
- **Pseudo-terminal**: direct `xcodebuild test` in workspace-write bash may need full access; the DSH Host `subprocess` path is the intended route.
- **Cold simulator**: boot it before the run; first boot is not part of app performance.
- **Result bundle path exists**: xcodebuild will not overwrite it; the tool rejects the path before running.

## 8. Trace export and compare

Use `apple_dev_performance_profile action=export` to write a trace's TOC, an XPath-selected table, or the default XML for external tooling:

~~~json
{ "action": "export", "trace": ".apple-dev/traces/Time Profiler-....trace", "toc": true }
~~~

`action=compare` diffs two trace TOCs by track and detail name, which is useful for checking that a recording template still captures the same instruments after a change:

~~~json
{ "action": "compare", "trace": ".apple-dev/traces/baseline.trace", "compare_trace": ".apple-dev/traces/candidate.trace" }
~~~

The comparison is structural (tracks/details), not a numeric sample diff. Use `show` or `export --xpath` for the underlying data.
