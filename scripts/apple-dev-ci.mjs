#!/usr/bin/env node
/**
 * CI wrapper for the plugin's performance gate.
 *
 * The plugin runtime still uses the Host subprocess service. This standalone
 * CLI is for GitHub Actions/cron where a process exit code is the contract:
 *   0 = pass (or no baseline yet), 1 = gate failure, 2 = usage, 3 = internal.
 *
 * It prints one JSON document to stdout (or a human report without --json),
 * writes .apple-dev/ci/perf-manifest.json, and leaves logs/history as artifacts.
 */
import { spawn } from 'node:child_process'
import { mkdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { resolveConfig } from '../lib/runner.js'
import { createPerformanceTools, formatPerformanceReport } from '../lib/tools-performance.js'

function runner(argv, options = {}) {
  return new Promise((resolvePromise) => {
    const started = Date.now()
    let stdout = ''
    let stderr = ''
    const child = spawn(argv[0], argv.slice(1), { cwd: options.cwd, env: { ...process.env, ...(options.env || {}) }, stdio: ['ignore', 'pipe', 'pipe'] })
    const timer = setTimeout(() => child.kill('SIGTERM'), options.timeoutMs || 120000)
    child.stdout.on('data', (chunk) => { stdout += chunk.toString() })
    child.stderr.on('data', (chunk) => { stderr += chunk.toString() })
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      resolvePromise({ ok: code === 0, command: argv.join(' '), argv, cwd: options.cwd, exitCode: code, signal, timedOut: false, cancelled: false, spawnError: undefined, stdout, stderr, stdoutTruncated: false, stderrTruncated: false, truncated: false, durationMs: Date.now() - started })
    })
    child.on('error', (error) => {
      clearTimeout(timer)
      resolvePromise({ ok: false, command: argv.join(' '), argv, cwd: options.cwd, exitCode: null, signal: null, timedOut: false, cancelled: false, spawnError: String(error), stdout, stderr, durationMs: Date.now() - started })
    })
  })
}

function usage() {
  return [
    'Usage: node scripts/apple-dev-ci.mjs perf --path <project> --scheme <scheme> --only-testing <id> [options]',
    '',
    'Options:',
    '  --configuration <name>       Build configuration (default Release)',
    '  --device <name>              Repeat for a device matrix',
    '  --only-testing <id>          Repeat for multiple performance tests',
    '  --baseline-directory <dir>   Per-environment baseline directory',
    '  --history-path <dir>         History directory (default .apple-dev/perf-history)',
    '  --tolerance <percent>        Regression percentage (default 10)',
    '  --strict-environment         Fail on device/OS/configuration mismatch',
    '  --update-baseline            Write the current metrics as baseline (review before commit)',
    '  --json                       Print the full JSON result instead of the human report',
    '  --help                       Show this help',
  ].join('\n')
}

function fail(code, message) {
  process.stderr.write(message + '\n')
  process.exit(code)
}

let parsed
try {
  parsed = parseArgs({
    allowPositionals: true,
    options: {
      path: { type: 'string' },
      scheme: { type: 'string' },
      configuration: { type: 'string' },
      device: { type: 'string', multiple: true },
      'only-testing': { type: 'string', multiple: true },
      'baseline-directory': { type: 'string' },
      'history-path': { type: 'string' },
      tolerance: { type: 'string' },
      'strict-environment': { type: 'boolean' },
      'update-baseline': { type: 'boolean' },
      json: { type: 'boolean' },
      help: { type: 'boolean' },
    },
  })
} catch (error) {
  fail(2, String(error))
}

const { values, positionals } = parsed
if (values.help) {
  process.stdout.write(usage() + '\n')
  process.exit(0)
}
if (positionals[0] !== 'perf') {
  process.stderr.write(usage() + '\n')
  process.exit(2)
}
const root = resolve(values.path || process.cwd())
const scheme = values.scheme || ''
const onlyTesting = Array.isArray(values['only-testing']) ? values['only-testing'] : []
if (!values.path || !scheme || onlyTesting.length === 0) {
  process.stderr.write(usage() + '\n')
  process.exit(2)
}

const devices = Array.isArray(values.device) ? values.device.filter((device) => typeof device === 'string' && device.trim().length > 0) : []
const config = resolveConfig({
  derivedDataPath: join(root, '.apple-dev', 'DerivedData'),
  logDirectory: join(root, '.apple-dev', 'logs'),
  testResultsDirectory: join(root, '.apple-dev', 'test-results'),
  xcresultHome: join(root, '.apple-dev', 'cache', 'xcresult-home'),
  timeoutMs: 480000,
})
const ctx = { get(name) { if (name === 'workingDirectory') return { get: () => root, defaultDirectory: root }; return undefined } }
const tool = createPerformanceTools(ctx, config, runner)[0]
const input = {
  path: root,
  scheme,
  configuration: values.configuration || 'Release',
  only_testing: onlyTesting,
  baseline_directory: values['baseline-directory'] || undefined,
  history_path: values['history-path'] || '.apple-dev/perf-history',
  tolerance_percent: values.tolerance === undefined ? undefined : Number(values.tolerance),
  strict_environment: values['strict-environment'] === true,
  update_baseline: values['update-baseline'] === true,
  ...(devices.length > 1 ? { devices } : devices.length === 1 ? { device: devices[0] } : {}),
}

let result
try {
  result = await tool.execute(input, {})
} catch (error) {
  fail(3, JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }))
}

const manifest = {
  schemaVersion: 1,
  generatedAt: new Date().toISOString(),
  command: 'perf',
  project: root,
  scheme,
  configuration: input.configuration,
  devices,
  onlyTesting,
  gate: result.gate,
  ok: result.ok,
  baseline: result.baseline,
  resultBundlePath: result.resultBundlePath,
  historyPath: result.historyPath,
  historyPaths: Array.isArray(result.historyPaths) ? result.historyPaths : result.historyPath ? [result.historyPath] : [],
  metrics: result.metrics,
  regressions: result.regressions,
  environmentMismatch: result.environmentMismatch,
  error: result.error,
}
const manifestPath = join(root, '.apple-dev', 'ci', 'perf-manifest.json')
try {
  await mkdir(join(root, '.apple-dev', 'ci'), { recursive: true })
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8')
} catch (error) {
  process.stderr.write('Could not write CI manifest: ' + String(error) + '\n')
}

if (values.json) process.stdout.write(JSON.stringify(manifest, null, 2) + '\n')
else {
  process.stdout.write(formatPerformanceReport(result) + '\n')
  process.stdout.write('Manifest: ' + manifestPath + '\n')
}
process.exit(result.ok ? 0 : 1)
