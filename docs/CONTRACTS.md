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

## Module capabilities

Key exports only — not every helper. Treat this as the public contract surface of each module; update the row when its interface changes.

| Module | Key exports | Contract / purpose |
| --- | --- | --- |
| `lib/runner.js` | `resolveConfig`, `createRunner`, `resolveUserPath`, `sessionDirectory`, `saveLog`, `platformProblem` | Process/config/path plumbing; `resolveConfig()` owns the test artifact directories. |
| `lib/format.js` | `clip`, `tailLines`, `indent`, `plural`, `formatDuration`, `formatBytes`, `renderText`, `sections`, `errorMessage` | Bounded model-facing text and report formatting. |
| `lib/project.js`, `lib/build.js`, `lib/test.js` | project discovery/listing, `buildDestination`, `parseBuildOutput`, `parseTestOutput` | Xcode/SwiftPM project discovery, destination/build parsing and test-output parsing. |
| `lib/xcresult.js` | `readXcresult`, `parseXcresultSummary`, `parseXcresultTests`, `parseCoverageReport`, `parseAttachmentManifest`, argv builders | Authoritative `.xcresult` summary/tests/metrics/coverage/attachments. |
| `lib/env.js`, `lib/simulator.js` | `readToolchain`, `readXcodeVersion`, `listSimulators`, lifecycle actions, `resolveDevice` | Toolchain discovery and `simctl` lifecycle operations. |
| `lib/simulator-scenario.js` | `buildStatusBarArgv`, `buildRecordVideoArgv`, scenario operations and allowlists | Simulator scenario injection; `recordVideo` uses a fixed SIGINT-finalizer script with positional arguments. |
| `lib/device.js`, `lib/device-logs.js` | devicectl argv/parsers, `buildDeviceSyslogArgv`, `buildDeviceCrashReportArgv`, crash-copy helpers | Physical-device control; `device_stream` needs usbmuxd, crash pulls fall back to devicectl `systemCrashLogs`. |
| `lib/logs.js`, `lib/crash.js` | `showLogs`, `streamLogs`, `streamHostLogs`, `listCrashReports`, `readCrashReport`, `parseIps`, `symbolicateReport` | Simulator/host logs and `.ips` crash discovery/symbolication. |
| `lib/signing.js` | `readIdentities`, `readProvisioningProfiles`, `inspectApp`, `readEntitlements`, `verifyApp` | Keychain/profile inspection, codesign/entitlements, `spctl` assessment. |
| `lib/run.js` | `findBuiltApp`, `readBundleInfo`, simulator/devicectl/macOS launch argv, `waitFor` | Run orchestration; `readBundleInfo` falls back to `Contents/Info.plist` for macOS apps. |
| `lib/visual.js` | `compareRgb`, `computeSsim`, `normalizeIgnoreRegions`, `visualKey`, `visualPaths`, capture helpers | Screenshot baselines, masks, pixel diff and SSIM. |
| `lib/perf.js`, `lib/perf-history.js` | `summarizeSamples`, baseline build/read/write/compare, history append/read/trend | Reviewable `PerfBaselines/*.json` and JSONL performance history. |
| `lib/profile.js` | `buildTemplatesArgv`, `buildRecordArgv`, `buildTocArgv`, `buildShowArgv`, `buildExportArgv`, `compareTocs` | `xctrace` recordings, TOC/show and export/compare. |
| `lib/release.js` | archive/export/notarize/staple/altool/lane argv builders and parsers | Release pipeline; notarize uses a keychain profile, upload uses an ASC API Key, never a password. |
| `lib/mcp.js`, `lib/tools-mcp.js` | `XcodeMcpClient`, `McpLineDecoder`, `createMcpTools`, `MUTATING_TOOLS` | Xcode MCP stdio client and the three gateway tools. |
| `lib/junit.js`, `lib/test-history.js`, `lib/swift-test.js`, `lib/tools-test-history.js` | `buildJunitXml`, test history append/read/summarize, SwiftPM filter/coverage helpers | Test artifacts; JUnit is pure, history is JSONL, `apple_dev_test_history` is read-only. |
| `lib/tools-performance.js`, `lib/tools-performance-trend.js` | performance test tool and trend reader | XCTest metrics/baseline gate and read-only trend reporting. |
| `lib/tools-project.js` | tool factories plus `executeBuild` | `apple_dev_run` composes the same build implementation; test writes an auto-named `.xcresult`. |
| `lib/tools-*.js` | one `createXxxTools` factory per tool | Tool schema/execute/render definitions; follow the factory contract above. |
| `lib/ui.js`, `client.js`, `index.js` | `registerAppleDevRoutes`, settings page, `apply` | Host registration, settings routes and the client half. |

### Wrapped scripts

`RECORD_VIDEO_SCRIPT` and `MACOS_CAPTURE_SCRIPT` are fixed `/bin/sh` wrappers; every value is positional and never string-interpolated. `recordVideo` sends SIGINT to finalize the movie; macOS stdout capture uses `nohup` plus output files and a recorded PID.

## Testing

- Syntax: `for f in index.js client.js lib/*.js; do node --check "$f" || exit 1; done`.
- Full suite: `node --test` (`npm test` is the same command).
- `test/docs.test.mjs` guards the README capability table and MCP config documentation from drifting.
- `test/integration.test.mjs` checks registration and tool schemas; parser/tool tests use fake runners instead of a real Xcode toolchain.
- Fake-runner tests prove argv and contracts, not real hardware behavior. Record real simulator/device/signing evidence in [`docs/HEALTH-CHECK.md`](HEALTH-CHECK.md).
- When adding a tool or changing a public export, update the README and this file, then run the docs test.

## Module areas

These are file-area boundaries, not named owners. Use them to keep code, tests and docs together; add a `CODEOWNERS` file later if enforced ownership is needed.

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

Plugin Manager installation and HMR are outside the automated suite; see [CONTRIBUTING.md](CONTRIBUTING.md).
