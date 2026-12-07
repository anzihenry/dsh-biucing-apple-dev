# CI contract

This document is the machine-facing contract for running the Apple Dev plugin in CI/nightly jobs. The DSH tools return JSON already; the standalone `scripts/apple-dev-ci.mjs` adds a process exit code and a manifest for schedulers that cannot read a tool result.

## Exit codes

| Code | Meaning |
| --- | --- |
| 0 | Gate passed (including "no baseline yet") |
| 1 | Gate failed: regression, test failure or environment mismatch |
| 2 | Usage error |
| 3 | Internal/runner error |

## Output

- stdout: one JSON document when `--json` is passed; otherwise a human report plus the manifest path
- stderr: diagnostics only
- manifest: `.apple-dev/ci/perf-manifest.json`

Manifest shape (schemaVersion 1):

~~~json
{
  "schemaVersion": 1,
  "generatedAt": "2026-12-03T15:00:00.000Z",
  "command": "perf",
  "project": "/abs/MyApp",
  "scheme": "MyApp",
  "configuration": "Release",
  "devices": ["iPhone 17"],
  "onlyTesting": ["MyAppPerformanceTests/LaunchTests/testColdLaunch"],
  "gate": "pass",
  "ok": true,
  "baseline": { "path": "...", "exists": true, "updated": false },
  "resultBundlePath": "...",
  "historyPaths": ["..."],
  "metrics": [],
  "regressions": [],
  "environmentMismatch": [],
  "error": null
}
~~~

Artifacts to upload:

- `.xcresult` bundles referenced by `resultBundlePath`
- `.apple-dev/test-results/` (SwiftPM JSON result + JUnit XML)
- `.apple-dev/test-history/` (JSONL test history)
- `.apple-dev/perf-history/` (JSONL performance history)
- `.apple-dev/ci/perf-manifest.json`
- logs under the configured `logDirectory`

For test jobs, `apple_dev_test` additionally returns `junitPath`, `resultJsonPath` (SwiftPM only), `coverageGate` and `testHistoryPath`. Upload the JUnit XML, `.apple-dev/test-results/`, `.apple-dev/test-history/` and logs; the test history is an artifact, not a baseline.

## Performance job

~~~bash
npm run ci:perf -- \
  --path "$PWD/MyApp" \
  --scheme MyApp \
  --configuration Release \
  --only-testing MyAppPerformanceTests/LaunchTests/testColdLaunch \
  --device "iPhone 17" \
  --baseline-directory PerfBaselines \
  --history-path .apple-dev/perf-history \
  --strict-environment
~~~

For a matrix, repeat `--device`:

~~~bash
npm run ci:perf -- \
  --path "$PWD/MyApp" --scheme MyApp \
  --only-testing MyAppPerformanceTests/LaunchTests/testColdLaunch \
  --device "iPhone 17" --device "iPad Pro 13-inch (M4)" \
  --baseline-directory PerfBaselines
~~~

The command is a **gate**, not a baseline updater. Create/update baselines in a controlled local run with `update_baseline: true` (or `--update-baseline`), review the diff, and commit `PerfBaselines/*.json`.

## GitHub Actions sketch

~~~yaml
name: performance
on:
  schedule:
    - cron: '0 3 * * *'
  workflow_dispatch:
jobs:
  perf:
    runs-on: macos-15
    steps:
      - uses: actions/checkout@v4
      - run: xcrun simctl boot "iPhone 17" || true
      - run: xcrun simctl bootstatus "iPhone 17" -b
      - run: |
          npm run ci:perf -- \
            --path "$PWD/MyApp" --scheme MyApp \
            --configuration Release \
            --only-testing MyAppPerformanceTests/LaunchTests/testColdLaunch \
            --device "iPhone 17" \
            --baseline-directory PerfBaselines \
            --history-path .apple-dev/perf-history
      - uses: actions/upload-artifact@v4
        if: always()
        with:
          name: perf-artifacts
          path: |
            MyApp/.apple-dev/ci/perf-manifest.json
            MyApp/.apple-dev/perf-history
            MyApp/.apple-dev/logs
~~~

The runner needs Xcode and a booted simulator; pin the Xcode version and the simulator OS so the baseline environment matches.

## Release / notarization / upload

The standalone CLI currently exposes the performance gate. Release remains a tool contract:

- `apple_dev_release action=archive|export`: `allow_provisioning_updates` and `allow_device_registration` are opt-in; credentials stay in the project/Xcode account.
- `apple_dev_release action=notarize`: use `keychain_profile` (a `xcrun notarytool store-credentials` profile) or `api_key` + `p8_file_path` (+ `api_issuer` for a Team API key) for App Store Connect API key auth. A `.app` is zipped automatically; no password is accepted.
- `apple_dev_release action=validate|upload`: `api_key` is the Key ID, `api_issuer` the Issuer ID, and `p8_file_path` is optional. Put the Key ID/Issuer in CI secrets and the `.p8` in a secret file; never echo it.
- `apple_dev_signing action=diagnose`: cross-checks app bundle/team/entitlements/embedded profile/device.
- `apple_dev_signing action=repair`: runs `xcodebuild build -allowProvisioningUpdates` (and optionally device registration). Use `dry_run: true` in CI to inspect flags without changing signing assets.

All release tool results carry `ok`, `error` and artifact paths; a CI wrapper can map `ok` to the same exit codes above.

## Security rules

- No passwords, Apple ID passwords, or API private key contents in plugin config, prompts, logs, or manifest.
- Use keychain profiles or API Key ID/Issuer + `.p8` path for notarytool, and API Key ID/Issuer + `.p8` path for altool.
- Baselines are committed; history is an artifact.
