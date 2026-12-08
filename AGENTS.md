# AGENTS.md

Apple platform development plugin for DeepSeek Harness: 20 agent tools plus a settings page.
Host entry `index.js`; tool modules `lib/`; client settings page `client.js`.

## Read first

- [README](README.md) — user-facing behavior, configuration and known limitations.
- [docs/CONTRACTS.md](docs/CONTRACTS.md) — interfaces, routes, module capabilities and testing.
- [docs/CONTRIBUTING.md](docs/CONTRIBUTING.md) — development commands, HMR and module map.
- [docs/CI.md](docs/CI.md) / [docs/PERFORMANCE.md](docs/PERFORMANCE.md) when touching CI or performance tests.
- [docs/HEALTH-CHECK.md](docs/HEALTH-CHECK.md) before claiming real-device or real-toolchain verification.

## Commands

```bash
for f in index.js client.js lib/*.js; do node --check "$f" || exit 1; done
node --test
node --test test/docs.test.mjs
```

## Rules

- Keep the plugin **zero-dependency and build-free**: only Node built-ins and sibling files, unless the user asks otherwise.
- Plugin runtime must not import `node:child_process`; route every process through `lib/runner.js` → Host `subprocess`. `scripts/apple-dev-ci.mjs` is the standalone CI exception; tests may spawn local processes.
- Return `{ ok: false, error }` outside macOS; never throw from tool execution. Tool results pass through `toLosslessJson()`; keep schemas `additionalProperties: false` and action enums intact.
- Never persist secrets. Notarize/upload use keychain profiles or API Key + `.p8` paths. No generic command endpoint; MCP mutations stay off by default.
- Do not modify `.apple-dev/` artifacts or run Plugin Manager install/disable/enable unless asked. HMR is a user action.
- Commit or push only when requested. Use `feat:` / `fix:` / `docs:` commit messages.
- Fake-runner tests prove argv and contracts, not hardware. Record real simulator/device/signing evidence in `docs/HEALTH-CHECK.md`.

## Keep docs in sync

- New tool or changed tool schema: register in `index.js`, add it to the README capability table, and add tests.
- Public function, factory or route change: update `docs/CONTRACTS.md`.
- Test/CI result change: update `docs/CI.md`.
- Performance workflow change: update `docs/PERFORMANCE.md`.
- `test/docs.test.mjs` must pass after documentation edits.

## Dependencies and pitfalls

Required: macOS, Xcode, Node >= 22, DSH Host `tools` / `subprocess`; the settings page also needs `webServer` / `slots`. Optional: `libimobiledevice` for device syslog, `fastlane` for release lanes, Xcode MCP on Xcode 26+. `xcodegen` is only used by the HEALTH-CHECK examples.

- Reuse `executeBuild`; do not fork build logic.
- `client.js` UI strings live in `STRINGS`; `locale/*.json` only carries plugin metadata.
- Run `xctrace` and `xcodebuild test` through the Host subprocess; direct bash may hit sandbox limits.
- MCP images and long text land in `.apple-dev/logs`; return paths, not payloads.
