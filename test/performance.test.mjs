/**
 * XCTest performance metrics: baseline math, environment keys and the
 * apple_dev_performance_test orchestration through a fake xcodebuild/xcresult.
 */
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  buildPerformanceBaseline,
  comparePerformance,
  flattenPerformanceMetrics,
  readPerformanceBaseline,
  summarizeSamples,
  writePerformanceBaseline,
} from '../lib/perf.js'
import { createPerformanceTools, formatPerformanceReport } from '../lib/tools-performance.js'
import { createPerformanceTrendTools, formatTrendReport } from '../lib/tools-performance-trend.js'
import { appendPerformanceHistory, readPerformanceHistory, summarizePerformanceTrend } from '../lib/perf-history.js'
import { resolveConfig } from '../lib/runner.js'

function metricsFixture(samples = [0.1, 0.1, 0.1]) {
  return [{
    testIdentifier: 'DemoTests/testPerformanceClock()',
    testIdentifierURL: 'test://x',
    testRuns: [{
      device: { deviceId: 'UDID-1', deviceName: 'iPhone 17' },
      metrics: [
        {
          displayName: 'Clock Monotonic Time',
          unitOfMeasurement: 's',
          identifier: 'com.apple.dt.XCTMetric_Clock.time.monotonic',
          polarity: 'prefers smaller',
          maxPercentRegression: 10,
          measurements: samples,
          baselineAverage: 0,
        },
        {
          displayName: 'Memory Peak Physical',
          unitOfMeasurement: 'kB',
          identifier: 'com.apple.dt.XCTMetric_Memory.physical_peak',
          polarity: 'prefers smaller',
          measurements: [18000, 18100, 18200],
        },
      ],
      testPlanConfiguration: { configurationId: '1', configurationName: 'Test Scheme Action' },
    }],
  }]
}

function normalizedMetrics(samples = [0.1, 0.1, 0.1]) {
  return { tests: [{ identifier: 'DemoTests/testPerformanceClock()', runs: [{ device: 'iPhone 17', configuration: 'Test Scheme Action', metrics: [
    { name: 'Clock Monotonic Time', unit: 's', measurements: samples, average: samples.reduce((a, b) => a + b, 0) / samples.length },
    { name: 'Memory Peak Physical', unit: 'kB', measurements: [18000, 18100, 18200], average: 18100 },
  ] }] }] }
}

function fakeContext(root) {
  return { get(name) { if (name === 'workingDirectory') return { get: () => root, defaultDirectory: root }; return undefined } }
}

async function makeTemp(t) {
  const root = await mkdtemp(join(tmpdir(), 'apple-dev-perf-'))
  t.after(async () => { await rm(root, { recursive: true, force: true }) })
  return root
}

test('summarizeSamples computes median, mean and population stddev', () => {
  const summary = summarizeSamples([1, 2, 3, 4])
  assert.equal(summary.count, 4)
  assert.equal(summary.mean, 2.5)
  assert.equal(summary.median, 2.5)
  assert.equal(summary.min, 1)
  assert.equal(summary.max, 4)
  assert.ok(summary.stddev > 1)
  assert.deepEqual(summarizeSamples([]), { count: 0 })
})

test('flattenPerformanceMetrics merges runs and keeps units', () => {
  const rows = flattenPerformanceMetrics(normalizedMetrics())
  assert.equal(rows.length, 2)
  const clock = rows.find((row) => row.metric === 'Clock Monotonic Time')
  assert.equal(clock.test, 'DemoTests/testPerformanceClock()')
  assert.equal(clock.unit, 's')
  assert.equal(clock.count, 3)
  assert.equal(clock.median, 0.1)
  assert.equal(rows.find((row) => row.metric === 'Memory Peak Physical').unit, 'kB')
})

test('baseline build/read/write round-trips and compares regressions', async (t) => {
  const root = await makeTemp(t)
  const rows = flattenPerformanceMetrics(normalizedMetrics())
  const baseline = buildPerformanceBaseline(rows, { scheme: 'Demo', configuration: 'Release', device: 'iPhone 17', os: '27.2' }, { createdAt: '2026-12-03T00:00:00.000Z' })
  assert.equal(baseline.schemaVersion, 1)
  assert.equal(baseline.tests['DemoTests/testPerformanceClock()']['Clock Monotonic Time'].median, 0.1)
  const path = join(root, 'PerfBaselines', 'Demo.json')
  const written = await writePerformanceBaseline(path, baseline)
  assert.equal(written.ok, true)
  const read = await readPerformanceBaseline(path)
  assert.equal(read.ok, true)
  assert.equal(JSON.parse(await readFile(path, 'utf8')).schemaVersion, 1)

  const same = comparePerformance(rows, baseline, { tolerancePercent: 10, environment: { scheme: 'Demo', configuration: 'Release', device: 'iPhone 17', os: '27.2' } })
  assert.equal(same.regressions.length, 0)
  assert.equal(same.comparisons[0].status, 'pass')

  const worseRows = flattenPerformanceMetrics(normalizedMetrics([0.2, 0.2, 0.2]))
  const worse = comparePerformance(worseRows, baseline, { tolerancePercent: 10, environment: { scheme: 'Demo', configuration: 'Release', device: 'iPhone 17', os: '27.2' } })
  assert.equal(worse.regressions.length, 1)
  assert.equal(worse.regressions[0].metric, 'Clock Monotonic Time')
  assert.equal(worse.regressions[0].deltaPercent, 100)

  const mismatch = comparePerformance(rows, baseline, { environment: { scheme: 'Demo', configuration: 'Release', device: 'iPad', os: '27.2' } })
  assert.ok(mismatch.environmentMismatch.includes('device'))

  const toolchainBaseline = buildPerformanceBaseline(rows, {
    scheme: 'Demo', configuration: 'Release', device: 'iPhone 17', os: '27.2', xcode: '27.2 (27B52)', arch: 'arm64',
  })
  const toolchainMismatch = comparePerformance(rows, toolchainBaseline, {
    environment: { scheme: 'Demo', configuration: 'Release', device: 'iPhone 17', os: '27.2', xcode: '28.0 (28A1)', arch: 'x86_64' },
  })
  assert.ok(toolchainMismatch.environmentMismatch.includes('xcode'))
  assert.ok(toolchainMismatch.environmentMismatch.includes('arch'))
})

function fakeRunner(state) {
  const calls = []
  const run = async (argv, options = {}) => {
    calls.push({ argv, options })
    const command = argv.join(' ')
    const base = { ok: true, command, argv, cwd: options.cwd, exitCode: 0, signal: null, timedOut: false, cancelled: false, stdout: '', stderr: '', durationMs: 1 }
    if (command === 'xcodebuild -version') return { ...base, stdout: 'Xcode 27.2\nBuild version 27B52\n' }
    if (command.includes('-list')) return { ...base, stdout: JSON.stringify({ project: { name: 'Demo', schemes: ['Demo'], configurations: ['Debug', 'Release'], targets: ['Demo'] } }) }
    if (command === 'xcrun simctl list devices --json') return { ...base, stdout: JSON.stringify({ devices: { 'com.apple.CoreSimulator.SimRuntime.iOS-27-2': [{ udid: 'UDID-1', name: 'iPhone 17', state: 'Booted', isAvailable: true }, { udid: 'UDID-2', name: 'iPad Pro', state: 'Booted', isAvailable: true }] } }) }
    if (argv[0] === 'xcodebuild' && argv.includes('test')) {
      const index = argv.indexOf('-resultBundlePath')
      if (index >= 0) await mkdir(argv[index + 1], { recursive: true })
      return { ...base, stdout: 'Test Suite \'All tests\' passed\nExecuted 1 test, with 0 failures (0 unexpected) in 0.1 seconds\n** TEST SUCCEEDED **\n' }
    }
    if (argv.includes('summary')) return { ...base, stdout: JSON.stringify({ result: 'Passed', totalTestCount: 1, passedTests: 1, failedTests: 0, skippedTests: 0, expectedFailures: 0, testFailures: [], devicesAndConfigurations: { device: { deviceName: 'iPhone 17', platform: 'iOS Simulator', osVersion: '27.2' } }, title: 'Demo' }) }
    if (argv.includes('tests')) return { ...base, stdout: JSON.stringify({ testNodes: [] }) }
    if (argv.includes('metrics')) return { ...base, stdout: JSON.stringify(metricsFixture(state.samples)) }
    return { ...base, ok: false, exitCode: 1, stderr: 'unexpected command: ' + command }
  }
  run.calls = calls
  return run
}

test('performance history appends, filters and summarizes a trend', async (t) => {
  const root = await makeTemp(t)
  const environment = { scheme: 'Demo', configuration: 'Release', device: 'iPhone 17', os: '27.2', platform: 'iOS' }
  const first = await appendPerformanceHistory(root, {
    recordedAt: '2026-12-01T00:00:00.000Z',
    environment,
    gate: 'pass',
    metrics: [{ test: 'DemoTests/testClock()', metric: 'Clock Monotonic Time', unit: 's', median: 0.1, status: 'pass' }],
  })
  const second = await appendPerformanceHistory(root, {
    recordedAt: '2026-12-02T00:00:00.000Z',
    environment,
    gate: 'pass',
    metrics: [{ test: 'DemoTests/testClock()', metric: 'Clock Monotonic Time', unit: 's', median: 0.12, status: 'regression' }],
  })
  assert.equal(first.ok, true)
  assert.equal(second.ok, true)
  const read = await readPerformanceHistory(root)
  assert.equal(read.ok, true)
  assert.equal(read.records.length, 2)
  const series = summarizePerformanceTrend(read.records, { limit: 10 })
  assert.equal(series.length, 1)
  assert.equal(series[0].latest, 0.12)
  assert.equal(series[0].previous, 0.1)
  assert.ok(Math.abs(series[0].deltaPercent - 20) < 1e-9)
  assert.equal(series[0].pointCount, 2)
  const trendTool = createPerformanceTrendTools(fakeContext(root), {}, async () => ({ ok: true }))[0]
  const report = await trendTool.execute({ history_path: root, device: 'iPhone 17' }, {})
  assert.equal(report.ok, true)
  assert.equal(report.series.length, 1)
  assert.match(formatTrendReport(report), /Clock Monotonic Time/)
})

test('performance matrix runs each device with its own baseline and history', async (t) => {
  const root = await makeTemp(t)
  await mkdir(join(root, 'Demo.xcodeproj'), { recursive: true })
  const state = { samples: [0.1, 0.1, 0.1] }
  const runner = fakeRunner(state)
  const config = resolveConfig({
    xcodebuild: 'xcodebuild',
    derivedDataPath: join(root, 'DerivedData'),
    logDirectory: join(root, 'logs'),
    testResultsDirectory: join(root, 'test-results'),
    xcresultHome: join(root, '.xcresult-home'),
    timeoutMs: 120000,
  })
  const tool = createPerformanceTools(fakeContext(root), config, runner)[0]
  const result = await tool.execute({
    path: root,
    scheme: 'Demo',
    configuration: 'Release',
    only_testing: ['DemoTests/testPerformanceClock()'],
    devices: ['iPhone 17', 'iPad Pro'],
    baseline_directory: join(root, 'PerfBaselines'),
    history_path: join(root, 'history'),
  }, {})
  assert.equal(result.ok, true, result.error)
  assert.equal(result.matrix, true)
  assert.equal(result.runs.length, 2)
  assert.equal(result.gate, 'pass')
  assert.equal(result.runs[0].environment.device, 'iPhone 17')
  assert.equal(result.runs[1].environment.device, 'iPad Pro')
  assert.equal(result.runs[0].baseline.exists, false)
  assert.equal(result.runs[1].baseline.exists, false)
  assert.ok(result.runs[0].historyPath)
  assert.ok(result.runs[1].historyPath)
  assert.match(formatPerformanceReport(result), /Matrix: 2 device/)

  const trendTool = createPerformanceTrendTools(fakeContext(root), {}, runner)[0]
  const trend = await trendTool.execute({ history_path: join(root, 'history'), scheme: 'Demo', limit: 10 }, {})
  assert.equal(trend.ok, true)
  assert.ok(trend.series.length >= 2)
  assert.match(formatTrendReport(trend), /Series/)
})

test('apple_dev_performance_test creates a baseline, then gates a regression', async (t) => {
  const root = await makeTemp(t)
  await mkdir(join(root, 'Demo.xcodeproj'), { recursive: true })
  const state = { samples: [0.1, 0.1, 0.1] }
  const runner = fakeRunner(state)
  const config = resolveConfig({
    xcodebuild: 'xcodebuild',
    derivedDataPath: join(root, 'DerivedData'),
    logDirectory: join(root, 'logs'),
    testResultsDirectory: join(root, 'test-results'),
    xcresultHome: join(root, '.xcresult-home'),
    timeoutMs: 120000,
  })
  const tool = createPerformanceTools(fakeContext(root), config, runner)[0]
  const baselinePath = join(root, 'PerfBaselines', 'Demo.json')
  const request = {
    path: root,
    scheme: 'Demo',
    configuration: 'Release',
    only_testing: ['DemoTests/testPerformanceClock()'],
    baseline_path: baselinePath,
  }

  const first = await tool.execute(request, {})
  assert.equal(first.ok, true, first.error)
  assert.equal(first.gate, 'no-baseline')
  assert.equal(first.environment.xcode, '27.2 (27B52)')
  assert.equal(first.environment.arch, process.arch)
  assert.equal(first.metrics[0].status, 'new')
  assert.equal(first.baseline.exists, false)
  assert.match(formatPerformanceReport(first), /Metrics \(2\)/)

  const duplicatePath = await tool.execute({ ...request, result_bundle_path: first.resultBundlePath }, {})
  assert.equal(duplicatePath.ok, false)
  assert.equal(duplicatePath.gate, 'result-bundle-exists')

  const updated = await tool.execute({ ...request, update_baseline: true }, {})
  assert.equal(updated.ok, true, updated.error)
  assert.equal(updated.baseline.updated, true)
  assert.equal((await readPerformanceBaseline(baselinePath)).ok, true)

  const passing = await tool.execute(request, {})
  assert.equal(passing.ok, true, passing.error)
  assert.equal(passing.gate, 'pass')
  assert.equal(passing.metrics[0].status, 'pass')

  state.samples = [0.2, 0.2, 0.2]
  const regressed = await tool.execute(request, {})
  assert.equal(regressed.ok, false)
  assert.equal(regressed.gate, 'regression')
  assert.equal(regressed.regressions.length, 1)
  assert.match(formatPerformanceReport(regressed), /REGRESSION/)

  await writeFile(baselinePath, '{not json', 'utf8')
  const invalid = await tool.execute(request, {})
  assert.equal(invalid.ok, false)
  assert.equal(invalid.gate, 'baseline-invalid')
  assert.match(formatPerformanceReport(invalid), /invalid/)
})
