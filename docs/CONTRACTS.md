# Internal contracts (plugin contributors)

This file is the integration contract for the modules of `dsh-biucing-apple-dev`.
Read it before editing `lib/`.

## Runtime shape

- Plain ESM JavaScript, Node >= 22. No build step, no dependencies: import only
  `node:*` builtins and sibling files. The Host resolves this package from the
  profile; a bare import of `@deepseek-ai/*` fails at load time.
- The plugin is a Cordis **Host** bundle. `index.js` exports `inject` and
  `apply(ctx, config)`.
- Every child process goes through the `subprocess` service. One-shot
  commands go through `lib/runner.js` `createRunner(ctx, config)`; never use
  `node:child_process`.
- The one long-lived child is the Xcode MCP bridge (`lib/mcp.js`). It uses
  `subprocess.spawn` with `stdio: { stdin: 'pipe', stdout: 'pipe', ... }` — the
  service's documented protocol-framing mode — and speaks newline-delimited
  JSON-RPC 2.0. It is spawned lazily on the first MCP tool call and disposed by
  the `ctx.effect` registered in `index.js`.
- Register resources inside `apply` with `ctx.effect(() => disposer)`.
- The macOS-only guard lives in `lib/runner.js` `platformProblem()`; every tool
  returns a readable `{ ok: false, ... }` result instead of throwing when the
  Host is not macOS.

## Tool factories

Each `lib/tools-*.js` exports one factory that receives `(ctx, config,
runner)` and returns tool definitions:

```js
export function createXxxTools(ctx, config, runner) {
  return [toolDefinition, ...]
}

// MCP gateway only: a fourth argument carries the lazily-connected client.
export function createMcpTools(ctx, config, runner, mcp) { ... }
```

`ctx` is the plugin context, `config` is the normalized config object from
`resolveConfig()` (`lib/runner.js`), `runner` is
`(argv, options) => Promise<CommandResult>`.

A tool definition is a plain object (no `defineTool` import):

```js
{
  name: 'apple_dev_example',                 // snake_case, unique
  description: 'One paragraph the model reads.',
  parameters: {                              // JSON Schema, model-facing
    type: 'object',
    properties: { /* ... */ },
    required: ['action'],
    additionalProperties: false,
  },
  output: {
    schema: { type: 'object', additionalProperties: true },
    render: (args, value) => [{ type: 'text', text: formatResult(value) }],
  },
  timeoutMs: 900000,                         // optional framework cap
  async execute(args, exec) {                // args is `unknown`
    const input = args && typeof args === 'object' ? args : {}
    // ... return a plain JSON-serializable value; never a class instance
  },
  presentCall: (args) => ({ card: 'terminal', title: '...', description: '...', cwd: '...' }), // optional
  presentResult: (args, result) => ({ card: 'terminal', title: '...', output: '...', exitCode: 0 }), // optional
}
```

Rules:

- `execute` receives `unknown`; validate and default every field explicitly.
  Invalid arguments: throw `new Error('readable message')`.
- Results are JSON values. The plugin wraps every registered tool with
  `losslessTool()` (`index.js`), which runs `toLosslessJson()` (`lib/format.js`)
  over the result: the Harness rejects a value that JSON cannot represent
  losslessly, so `undefined` properties, `NaN`/`Infinity`, `-0`, `Date`
  instances and cycles are normalized centrally. Do not re-implement this in a
  tool; a result may still omit an optional field instead of setting it to
  `undefined`, which keeps logs and the UI tidy. Always include `ok: boolean`; on failure include
  `error: string`. A non-zero `xcodebuild` exit is a **result** (`ok: false`),
  not a thrown tool error.
- Model-facing text is capped (`lib/format.js` `clip`, `tailLines`). Persist full
  logs with `saveLog()` (`lib/runner.js`) and report the path.
- Honour `exec.signal` by passing it to `runner(argv, { signal: exec.signal })`.
- Resolve paths against `sessionDirectory(ctx, exec)` with `resolveUserPath`.
- Side-effect-free registration: no process spawning at `apply` time.

## CommandResult (`runner`)
`{ ok, command, argv, cwd, label, exitCode, signal, timedOut, cancelled,
spawnError, stdout, stderr, stdoutTruncated, stderrTruncated,
stdoutSpillPath?, stderrSpillPath?, truncated, durationMs }`.
`run()` never throws for exit codes; it does throw for invalid argv.

## Routes consumed by `client.js`

`registerAppleDevRoutes(scope, config, runner, mcp)` in `lib/ui.js` owns both
routes (`scope` is the `webServer` inject scope; `mcp` is the optional
lazily-connected Xcode MCP client). The Client module must not add routes.

- `GET /dsh-biucing-apple-dev/status` →
  `{ ok: true, generatedAt: string, platform: string, toolchain: {...},
     simulators: [...], signing: { count: number, identities: string[] },
     error?: string, xcodeMcp?: { state, server?, toolCount?, approval?, bridge?, error?, stale? } }`
  Simulators: `{ udid, name, platform, osVersion, state }`.
  `xcodeMcp` is present only when the route was registered with an MCP client.
  `state` is `connecting | ready | unavailable | disabled`; the route never
  waits for the bridge — it starts one bounded background probe (8 s) and
  serves the cached snapshot (15 s when ready, 30 s after a failure).
- `POST /dsh-biucing-apple-dev/action` simulator body
  `{ action: 'boot'|'shutdown'|'open'|'erase', device: string }` (device is a
  UDID or exact device name) →
  `{ ok: boolean, message: string, error?: string, simulators?: [...] }`.
  MCP actions share the same route: `{ action: 'mcp_reconnect' }` resets the
  bridge and starts a probe, and `{ action: 'mcp_open_workspace', path: string }`
  validates an absolute `.xcodeproj`/`.xcworkspace` path (or `~/...`), calls
  `XcodeOpenWorkspace` with a 120 s deadline, and returns the MCP status.
  Both are refused when `mcpEnabled` is false. Same-origin only; never expose a
  generic command endpoint.

## Shared functions

- `lib/runner.js`: `resolveConfig`, `createRunner`, `resolveUserPath`,
  `sessionDirectory`, `isInsideDirectory`, `resolveExecutable`, `hasExecutable`,
  `saveLog`, `assertSucceeded`, `summarizeResult`, `platformProblem`, `nowIso`.
- `lib/format.js`: `clip`, `tailLines`, `indent`, `plural`, `formatDuration`,
  `formatBytes`, `renderText`, `bulletList`, `sections`, `errorMessage`.
- `resolveConfig()` also owns test artifacts: `testResultsDirectory` (where
  `apple_dev_test` writes `.xcresult` and SwiftPM JSON/JUnit files),
  `testHistoryDirectory` (JSONL for `apple_dev_test_history`) and `xcresultHome`
  (the `CFFIXED_USER_HOME` used for `xcresulttool`'s `TestReport` cache, so a
  workspace-write sandbox does not need write access to `~/Library/Caches`).
- `lib/mcp.js` (owned by the Lead): `createXcodeMcp`, `XcodeMcpClient`,
  `McpLineDecoder`, `McpError`, `isApprovalRequired`, `approvalHint`,
  `normalizeCallResult`, `summarizeTool`, `requiredParameters`.
- `lib/tools-mcp.js` (owned by the Lead): `createMcpTools`, `MUTATING_TOOLS`,
  `shapeCatalog`, `parseWorkspaces`, and the three report formatters.
- `lib/device.js` (owned by the Lead): `DEVICE_ACTIONS`, devicectl argv builders,
  `parseDeviceList`, `parseDeviceDetails`, `parseApps`, `parseProcesses`,
  `selectDevice`, `filterApps`, `parseDevicectlJson`.
- `lib/crash.js` (owned by the Lead): `parseIps`, `crashFacts`,
  `collectThreads`, `collectDsymBinaries`, `symbolicateReport`,
  `formatSymbolicatedReport`, `readCrashText`.
- `lib/visual.js` (owned by the Lead): `parseBmp`, `encodeBmp`, `compareRgb`,
  `normalizeIgnoreRegions`, `computeSsim`, `visualKey`, `sanitizeVisualName`,
  `visualPaths`, `storeCapture`, `approveBaseline`, `listVisualEntries`,
  `readJsonFile`, `writeJsonFile`, `pngToBmp`, `bmpToPng`, `loadPngPixels`.
- `lib/release.js` (owned by the Lead): `buildArchiveArgv`, `buildExportArgv`,
  `buildExportOptionsPlist`, `buildNotarizeArgv`, `buildStaplerArgv`,
  `buildAltoolArgv`, `buildLaneArgv`, `parseReleaseOutput`, `parseLanes`,
  `findFastlaneRoot`, `latestArchive`, `findIpa`. Notarize uses a keychain
  profile; validate/upload uses an API Key ID/Issuer (optional `.p8` path),
  never a password.
- `lib/profile.js` (owned by the Lead): `buildTemplatesArgv`,
  `buildInstrumentsArgv`, `buildRecordArgv`, `buildExportArgv`, `buildTocArgv`,
  `buildShowArgv`, `compareTocs`, `parseTemplates`, `parseTocMarkdown`,
  `countInstruments`, `listTraces`, `normalizeTimeLimit`.
- `lib/env.js` (owned by the Lead): `readToolchain`, `readXcodeVersion`,
  parsing helpers, `listXcodes`, `parseSimulatorList`.
- `lib/simulator.js` (owned by the Lead): `listSimulators`, `boot`, `shutdown`,
  `erase`, `openSimulator`, `installApp`, `launchApp`, `terminateApp`,
  `screenshot`, `appContainer`, `resolveDevice`, `createSimulator`,
  `deleteSimulator`, `cloneSimulator`, `renameSimulator`, `uninstallApp`,
  `listApps`.
- `lib/simulator-scenario.js` (owned by the Lead): `buildStatusBarArgv`,
  `statusBar`, `getUiSetting`, `setUiSetting`, `openUrl`, `pushNotification`,
  `privacy`, `location`, `addMedia`, `recordVideo`, `diagnose`, `resetKeychain`,
  `buildRecordVideoArgv`, `RECORD_VIDEO_SCRIPT`, and the privacy/UI allowlists.
  `recordVideo` and macOS stdout capture are the two wrapped commands. The
  `recordVideo` script sends SIGINT to `simctl io recordVideo` after N seconds
  (the runner's own cancel is SIGTERM, which would leave an unfinalized .mov);
  `MACOS_CAPTURE_SCRIPT` launches the bundle executable with `nohup`, redirects
  stdout/stderr to files and records the PID. Both are fixed scripts and every
  value is a positional argument; the scripts contain no interpolation.
- `lib/logs.js` (owned by the Lead): `buildLogShowArgv`, `buildLogStreamArgv`,
  `buildHostLogStreamArgv`, `streamLogs`, `streamHostLogs`, `formatStreamOutput`,
  crash-report discovery/read helpers.
- `lib/run.js` (owned by the Lead): `buildSimulatorLaunchArgv`,
  `buildMacosCaptureArgv`, `MACOS_CAPTURE_SCRIPT`, `buildMacosLaunchArgv`,
  `simulatorChildEnvironment`, `buildSwiftRunArgv`, `productDirectoryMatches`,
  `findBuiltApp`, `readBundleInfo`, `resolvePhysicalDevice`, `installOnDevice`,
  `launchOnDevice`, `launchOnDeviceConsole`, `readBoundedFile`, `waitFor`.
  `readBundleInfo` tries the bundle-root Info.plist first and falls back to
  `Contents/Info.plist` for macOS apps.
- `lib/perf.js` (owned by the Lead): `summarizeSamples`,
  `flattenPerformanceMetrics`, `buildPerformanceBaseline`,
  `readPerformanceBaseline`, `writePerformanceBaseline`, `defaultAbsoluteFloor`,
  `comparePerformance`. It owns the reviewable `PerfBaselines/*.json` contract
  (schemaVersion 1, environment key, per-test/per-metric median/samples).
- `lib/tools-performance.js` (owned by the Lead): `apple_dev_performance_test`;
  it composes `executeTest()` with `include_metrics`, runs XCTest performance
  only, and gates on the baseline. `devices` runs a sequential matrix and
  `history_path` appends one JSONL record per environment. `xctrace` remains a
  separate investigation tool (`apple_dev_performance_profile`).
- `lib/perf-history.js` (owned by the Lead): `performanceEnvironmentKey`,
  `appendPerformanceHistory`, `readPerformanceHistory`,
  `summarizePerformanceTrend`. History is JSONL under
  `.apple-dev/perf-history` by default and is an artifact, not a committed
  baseline.
- `lib/test-history.js` (owned by the Lead): `testEnvironmentKey`,
  `appendTestHistory`, `readTestHistory`, `summarizeTestHistory`. Test history
  is JSONL under `.apple-dev/test-history`; `summarizeTestHistory` marks a test
  flaky when it has both passes and failures across the retained runs.
- `lib/junit.js` (owned by the Lead): `buildJunitXml` turns xcresult test cases
  or parsed `swift test` cases into one JUnit XML document. It is pure and has
  no Xcode dependency.
- `lib/swift-test.js` (owned by the Lead): `swiftTestFilterIdentifier`,
  `swiftCoveragePathFromOutput`, `parseSwiftCoverageJson`. SwiftPM coverage is
  llvm-cov JSON, not xccov JSON; the normalizer keeps the shared `coverage`
  shape (`percent`, `coveredLines`, `executableLines`, `targets`).
- `lib/device-logs.js` (owned by the Lead): `buildDeviceSyslogArgv`,
  `buildDeviceCrashReportArgv`, `filterDeviceSyslogOutput`,
  `buildDeviceCrashFilesArgv`, `buildDeviceCopyFromArgv`,
  `parseDeviceCrashFiles`, `selectCrashFiles`. `idevicesyslog` needs a
  usbmuxd-visible (USB/paired) device; crash pulls first use
  `idevicecrashreport` and fall back to devicectl `systemCrashLogs` copy for
  network-only devices, because devicectl has no live syslog command.
- `lib/tools-performance-trend.js` (owned by the Lead): read-only
  `apple_dev_performance_trend`, filters history by environment/metric and
  renders the latest series.
- `lib/tools-test-history.js` (owned by the Lead): read-only
  `apple_dev_test_history`. It reads the JSONL emitted by `apple_dev_test` and
  reports flaky tests/pass rates; it never runs or mutates tests.
- `lib/xcresult.js` (owned by the Lead): `buildXcresultSummaryArgv`,
  `buildXcresultTestsArgv`, `buildXcresultMetricsArgv`,
  `buildXcresultAttachmentsArgv`, `buildCoverageArgv`, `parseXcresultSummary`,
  `parseXcresultTests`, `parseCoverageReport`, `parseAttachmentManifest`,
  `readXcresult`, `listAttachmentFiles`, `normalizeMetrics`.
- `lib/tools-project.js` also exports `executeBuild` so `apple_dev_run` composes
  the same build implementation instead of forking it. `apple_dev_test` writes
  an auto-named `.xcresult` under `config.testResultsDirectory` and reads it
  through `lib/xcresult.js`.

## Module ownership

One owner per file, so concurrent changes never collide:

| Area | Files |
| --- | --- |
| Plugin shell, environment and simulators | `index.js`, `lib/runner.js`, `lib/format.js`, `lib/env.js`, `lib/simulator.js`, `lib/simulator-scenario.js`, `lib/tools-env.js`, `lib/tools-simulator-scenario.js`, `lib/ui.js`, `locale/*`, `icon.svg`, `README.md`, `package.json`, `cordis.patch.yml` |
| Xcode MCP gateway | `lib/mcp.js`, `lib/tools-mcp.js`, `test/mcp.test.mjs` |
| Physical devices | `lib/device.js`, `lib/tools-device.js`, `test/device.test.mjs` |
| Crash symbolication | `lib/crash.js`, `test/crash.test.mjs` |
| Visual regression | `lib/visual.js`, `lib/tools-visual.js`, `test/visual.test.mjs` |
| Release (archive/export/fastlane) | `lib/release.js`, `lib/tools-release.js`, `test/release.test.mjs` |
| Performance profiling | `lib/profile.js`, `lib/tools-profile.js`, `test/profile.test.mjs` |
| App performance tests | `lib/perf.js`, `lib/tools-performance.js`, `lib/perf-history.js`, `lib/tools-performance-trend.js`, `test/performance.test.mjs` |
| Project inspection, build and test | `lib/project.js`, `lib/build.js`, `lib/test.js`, `lib/tools-project.js` |
| Diagnostics: signing and logs | `lib/signing.js`, `lib/logs.js`, `lib/device-logs.js`, `lib/tools-diag.js`; `diagnose` cross-checks app/profile/device, `repair` builds with `-allowProvisioningUpdates`; physical logs use libimobiledevice |
| Test artifacts and history | `lib/junit.js`, `lib/test-history.js`, `lib/swift-test.js`, `lib/tools-test-history.js`; JUnit and JSONL history are artifacts, not baselines |
| Run orchestration | `lib/run.js`, `lib/tools-run.js`, `test/run.test.mjs` |
| Result bundles | `lib/xcresult.js`, `lib/tools-xcresult.js`, `test/xcresult.test.mjs` |
| Settings page (Client half) | `client.js` |
| CI contract | `scripts/apple-dev-ci.mjs`, `docs/CI.md` |

Installation and verification are Lead steps: contributors validate with
`node --check <file>` and `node --test` and do not run Plugin Manager
operations. After editing files of an already-installed bundle, a Plugin
Manager disable/enable of the row triggers an HMR recomposition that loads the
changed modules without restarting the Host.
