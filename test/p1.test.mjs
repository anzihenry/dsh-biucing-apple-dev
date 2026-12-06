import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { buildJunitXml } from '../lib/junit.js'
import { parseSwiftCoverageJson, swiftCoveragePathFromOutput } from '../lib/swift-test.js'
import { summarizeTestHistory } from '../lib/test-history.js'
import { buildExportArgv, compareTocs, parseTocMarkdown } from '../lib/profile.js'
import { compareRgb, computeSsim } from '../lib/visual.js'
import { buildDeviceCopyFromArgv, buildDeviceCrashFilesArgv, buildDeviceCrashReportArgv, buildDeviceSyslogArgv, filterDeviceSyslogOutput, parseDeviceCrashFiles, selectCrashFiles } from '../lib/device-logs.js'
import { resolveConfig } from '../lib/runner.js'
import { createProjectTools } from '../lib/tools-project.js'
import { createTestHistoryTools } from '../lib/tools-test-history.js'
import { listCrashReports } from '../lib/logs.js'
import { createProfileTools } from '../lib/tools-profile.js'
import { createDiagTools } from '../lib/tools-diag.js'

function fakeContext(root) {
  return { get: (service) => (service === 'workingDirectory' ? { defaultDirectory: root } : undefined) }
}

function fakeConfig(root) {
  return resolveConfig({
    derivedDataPath: join(root, '.apple-dev', 'DerivedData'),
    logDirectory: join(root, '.apple-dev', 'logs'),
    testResultsDirectory: join(root, '.apple-dev', 'test-results'),
    testHistoryDirectory: join(root, '.apple-dev', 'test-history'),
    timeoutMs: 200000,
  })
}

function resultFor(argv, options, { stdout = '', stderr = '', exitCode = 0 } = {}) {
  return {
    ok: exitCode === 0,
    command: argv.join(' '),
    argv,
    cwd: options && options.cwd,
    exitCode,
    signal: null,
    timedOut: false,
    cancelled: false,
    spawnError: undefined,
    stdout,
    stderr,
    stdoutTruncated: false,
    stderrTruncated: false,
    truncated: false,
    durationMs: 5,
  }
}

test('JUnit XML carries cases, failures and escaped text', () => {
  const xml = buildJunitXml({
    name: 'MyApp & Tests',
    tests: [
      { name: 'testPass', suite: 'Login', status: 'passed', durationMs: 12 },
      { name: 'testFail', suite: 'Login', status: 'failed', message: 'expected <a> & got "b"' },
      { name: 'testSkip', suite: 'Login', status: 'skipped' },
    ],
    timeMs: 30,
  })
  assert.match(xml, /tests="3" failures="1"/)
  assert.match(xml, /MyApp &amp; Tests/)
  assert.match(xml, /expected &lt;a&gt; &amp; got &quot;b&quot;/)
  assert.match(xml, /<skipped\/>/)
})

test('SwiftPM coverage JSON normalizes to the shared coverage shape', () => {
  const coverage = parseSwiftCoverageJson({
    data: [{
      totals: { lines: { count: 80, covered: 60, percent: 75 } },
      files: [{ filename: '/tmp/App/Login.swift', summary: { lines: { count: 40, covered: 30, percent: 75 } } }],
    }],
  })
  assert.equal(coverage.percent, 75)
  assert.equal(coverage.coveredLines, 60)
  assert.equal(coverage.executableLines, 80)
  assert.equal(coverage.targets[0].files[0].name, 'Login.swift')
  assert.equal(swiftCoveragePathFromOutput('warning\n/tmp/.build/codecov/App.json\n'), '/tmp/.build/codecov/App.json')
})

test('test history marks a test flaky when it both passes and fails', () => {
  const summary = summarizeTestHistory([
    { recordedAt: '2026-01-01T00:00:00Z', tests: [{ id: 'A.test', status: 'passed' }, { id: 'A.stable', status: 'passed' }] },
    { recordedAt: '2026-01-02T00:00:00Z', tests: [{ id: 'A.test', status: 'failed' }, { id: 'A.stable', status: 'passed' }] },
  ], { limit: 20 })
  assert.equal(summary.runCount, 2)
  assert.equal(summary.flakyCount, 1)
  const flaky = summary.tests.find((entry) => entry.id === 'A.test')
  assert.equal(flaky.flaky, true)
  assert.equal(flaky.passes, 1)
  assert.equal(flaky.failures, 1)
})

test('TOC compare reports added/removed tracks and details', () => {
  const left = parseTocMarkdown('## Time Profiler\n- [summary] Summary: CPU Usage\n- [calltree] Profile\n')
  const right = parseTocMarkdown('## Time Profiler\n- [summary] Summary: CPU Usage\n## Allocations\n- [list] Allocations\n')
  const diff = compareTocs(left, right)
  assert.deepEqual(diff.tracksAdded, ['Allocations'])
  assert.equal(diff.tracksRemoved.length, 0)
  assert.deepEqual(diff.detailsAdded, [])
  assert.deepEqual(diff.detailsRemoved, [{ track: 'Time Profiler', kind: 'calltree', name: 'Profile' }])
  assert.equal(diff.identical, false)
})

test('visual compare ignores masked regions and reports SSIM', () => {
  const width = 4
  const height = 2
  const base = { width, height, rgb: new Uint8Array(width * height * 3).fill(20) }
  const current = { width, height, rgb: new Uint8Array(base.rgb) }
  current.rgb[(0 * width + 1) * 3] = 200
  const diff = compareRgb(base, current, { tolerance: 1, ignoreRegions: [{ x: 1, y: 0, width: 1, height: 1 }] })
  assert.equal(diff.diffPixels, 0)
  assert.equal(diff.ignoredPixels, 1)
  assert.equal(diff.comparedPixels, 7)
  const ssim = computeSsim(base, current, { ignoreRegions: [{ x: 1, y: 0, width: 1, height: 1 }] })
  assert.equal(ssim.ssim, 1)
})

test('xctrace export argv separates toc and xpath and compare helpers are pure', () => {
  assert.deepEqual(buildExportArgv('/tmp/A.trace', { output: '/tmp/a.xml', toc: true }), ['xcrun', 'xctrace', 'export', '--input', '/tmp/A.trace', '--toc', '--output', '/tmp/a.xml'])
  assert.throws(() => buildExportArgv('/tmp/A.trace', { toc: true, xpath: '/trace-toc' }), /cannot be combined/)
})

test('crash report listing walks idevicecrashreport subdirectories', async () => {
  const root = await mkdtemp(join(tmpdir(), 'apple-dev-crash-nested-'))
  try {
    await mkdir(join(root, 'Retired'), { recursive: true })
    await writeFile(join(root, 'Retired', 'App.ips'), '{}', 'utf8')
    await writeFile(join(root, 'Top.ips'), '{}', 'utf8')
    const listed = await listCrashReports([root], { limit: 10 })
    assert.equal(listed.total, 2)
    assert.equal(listed.scanned[0].count, 2)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('physical device log helpers build argv and filter lines', () => {
  assert.deepEqual(buildDeviceSyslogArgv('UDID'), ['idevicesyslog', '-u', 'UDID'])
  assert.deepEqual(buildDeviceCrashReportArgv('UDID', '/tmp/crashes'), ['idevicecrashreport', '-u', 'UDID', '-k', '/tmp/crashes'])
  assert.deepEqual(buildDeviceCrashReportArgv('UDID', '/tmp/crashes', { filter: 'ConsoleProbe' }), ['idevicecrashreport', '-u', 'UDID', '-k', '-f', 'ConsoleProbe', '/tmp/crashes'])
  const text = 'MyApp[1]: hello\nOther[2]: world\n'
  assert.equal(filterDeviceSyslogOutput(text, { process: 'MyApp' }), 'MyApp[1]: hello')
  assert.equal(filterDeviceSyslogOutput(text, { messageContains: 'world' }), 'Other[2]: world')
  assert.deepEqual(buildDeviceCrashFilesArgv('UDID'), ['xcrun', 'devicectl', 'device', 'info', 'files', '--device', 'UDID', '--domain-type', 'systemCrashLogs', '--recurse', '--json-output', '-', '--quiet'])
  assert.deepEqual(buildDeviceCopyFromArgv('UDID', 'A.ips', '/tmp/A.ips'), ['xcrun', 'devicectl', 'device', 'copy', 'from', '--device', 'UDID', '--domain-type', 'systemCrashLogs', '--source', 'A.ips', '--destination', '/tmp/A.ips', '--quiet'])
  const files = parseDeviceCrashFiles({ result: { files: [
    { name: 'Older.ips', relativePath: 'Older.ips', metadata: { lastModDate: '2026-01-01T00:00:00Z', size: 10 }, resources: { isDirectory: false } },
    { name: 'Newer.ips', relativePath: 'Newer.ips', metadata: { lastModDate: '2026-01-02T00:00:00Z', size: 20 }, resources: { isDirectory: false } },
    { name: 'ignore.txt', relativePath: 'ignore.txt', metadata: {}, resources: { isDirectory: false } },
  ] } })
  assert.equal(files.length, 2)
  assert.equal(selectCrashFiles(files, 1)[0].name, 'Newer.ips')
})

test('apple_dev_build exposes build-for-testing and clean actions', async () => {
  const root = await mkdtemp(join(tmpdir(), 'apple-dev-actions-'))
  try {
    await mkdir(join(root, 'MyApp.xcodeproj'), { recursive: true })
    const calls = []
    const tools = createProjectTools(fakeContext(root), fakeConfig(root), async (argv, options) => {
      calls.push(argv)
      return resultFor(argv, options, { stdout: '** BUILD SUCCEEDED **' })
    })
    const built = await tools[1].execute({ action: 'build-for-testing' }, {})
    assert.equal(built.ok, true)
    assert.equal(built.action, 'build-for-testing')
    assert.equal(calls[0][calls[0].length - 1], 'build-for-testing')
    const cleaned = await tools[1].execute({ action: 'clean' }, {})
    assert.equal(cleaned.ok, true)
    assert.equal(cleaned.action, 'clean')
    assert.equal(calls[1][calls[1].length - 1], 'clean')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('apple_dev_test runs test-without-building and SwiftPM filters', async () => {
  const root = await mkdtemp(join(tmpdir(), 'apple-dev-testp1-'))
  try {
    await mkdir(join(root, 'MyApp.xcodeproj'), { recursive: true })
    const calls = []
    const tools = createProjectTools(fakeContext(root), fakeConfig(root), async (argv, options) => {
      calls.push(argv)
      if (argv.includes('-list')) return resultFor(argv, options, { stdout: JSON.stringify({ project: { schemes: ['MyApp'] } }) })
      return resultFor(argv, options, { stdout: "Test Case '-[MyAppTests.LoginTests testPass]' passed (0.01 seconds).\n** TEST SUCCEEDED **" })
    })
    const result = await tools[2].execute({ scheme: 'MyApp', destination: 'platform=macOS', test_without_building: true }, {})
    assert.equal(result.ok, true)
    assert.equal(result.testWithoutBuilding, true)
    const command = calls.find((argv) => argv.includes('test-without-building'))
    assert.ok(command)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('SwiftPM test maps filters and writes coverage/JUnit/history artifacts', async () => {
  const root = await mkdtemp(join(tmpdir(), 'apple-dev-swift-p1-'))
  try {
    await writeFile(join(root, 'Package.swift'), '// swift-tools-version: 6.0\n', 'utf8')
    const coveragePath = join(root, 'coverage.json')
    await writeFile(coveragePath, JSON.stringify({ data: [{ totals: { lines: { count: 10, covered: 8, percent: 80 } }, files: [] }] }), 'utf8')
    const calls = []
    const tools = createProjectTools(fakeContext(root), fakeConfig(root), async (argv, options) => {
      calls.push(argv)
      if (argv.includes('--show-codecov-path')) return resultFor(argv, options, { stdout: coveragePath })
      return resultFor(argv, options, { stdout: "Test Case '-[FooTests testA]' passed (0.01 seconds).\nTest Case '-[FooTests testB]' failed (0.02 seconds).\nExecuted 2 tests, with 1 failure" , exitCode: 65 })
    })
    const result = await tools[2].execute({ path: root, only_testing: ['FooTests/testA'], skip_testing: ['Slow'], coverage: true }, {})
    assert.equal(result.ok, false)
    assert.equal(result.coverage.percent, 80)
    assert.ok(result.resultJsonPath)
    assert.ok(result.junitPath)
    assert.ok(result.testHistoryPath)
    const testCall = calls.find((argv) => argv.includes('test') && argv.includes('--filter'))
    assert.ok(testCall.includes('--filter'))
    assert.ok(testCall.includes('--skip'))
    assert.ok(testCall.includes('--enable-code-coverage'))
    const junit = await readFile(result.junitPath, 'utf8')
    assert.match(junit, /testB/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('apple_dev_test_history summarizes the JSONL written by a test run', async () => {
  const root = await mkdtemp(join(tmpdir(), 'apple-dev-history-tool-'))
  try {
    const config = fakeConfig(root)
    const historyDir = join(root, '.apple-dev', 'test-history')
    await mkdir(historyDir, { recursive: true })
    await writeFile(join(historyDir, 'env.jsonl'), JSON.stringify({
      recordedAt: '2026-01-01T00:00:00Z',
      environment: { scheme: 'MyApp' },
      tests: [{ id: 'A.test', status: 'passed' }],
    }) + '\n', 'utf8')
    const tool = createTestHistoryTools(fakeContext(root), config, async () => resultFor([], {}))[0]
    const result = await tool.execute({}, {})
    assert.equal(result.ok, true)
    assert.equal(result.runCount, 1)
    assert.equal(result.tests[0].id, 'A.test')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
test('profile tool exports a trace and compares two TOCs', async () => {
  const root = await mkdtemp(join(tmpdir(), 'apple-dev-profile-p1-'))
  try {
    const traceDir = join(root, 'traces')
    await mkdir(join(traceDir, 'A.trace'), { recursive: true })
    await mkdir(join(traceDir, 'B.trace'), { recursive: true })
    const config = resolveConfig({ traceDirectory: traceDir, logDirectory: join(root, 'logs') })
    const runner = async (argv, options) => {
      if (argv.includes('export')) {
        const out = argv[argv.indexOf('--output') + 1]
        await writeFile(out, '<trace/>', 'utf8')
        return resultFor(argv, options)
      }
      if (argv.includes('toc')) {
        const trace = argv[3]
        const body = trace.includes('A.trace')
          ? '## Time Profiler\n- [summary] Summary: CPU Usage\n'
          : '## Time Profiler\n- [summary] Summary: CPU Usage\n## Allocations\n- [list] Allocations\n'
        return resultFor(argv, options, { stdout: body })
      }
      return resultFor(argv, options)
    }
    const tool = createProfileTools(fakeContext(root), config, runner)[0]
    const exported = await tool.execute({ action: 'export', trace: join(traceDir, 'A.trace'), toc: true }, {})
    assert.equal(exported.ok, true)
    assert.match(exported.output, /A-toc\.xml$/)
    const compared = await tool.execute({ action: 'compare', trace: join(traceDir, 'A.trace'), compare_trace: join(traceDir, 'B.trace') }, {})
    assert.equal(compared.ok, true)
    assert.deepEqual(compared.comparison.tracksAdded, ['Allocations'])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('device_stream and device_crashes use idevice tools through devicectl discovery', async () => {
  const root = await mkdtemp(join(tmpdir(), 'apple-dev-device-logs-'))
  try {
    const deviceJson = JSON.stringify({
      info: { outcome: 'success' },
      result: {
        devices: [{
          identifier: 'CORE-ID',
          properties: {
            hardware: { udid: 'UDID-1', marketingName: 'iPhone', platform: 'iOS', reality: 'physical' },
            software: { osVersionNumber: { stringValue: '27.2' } },
            state: { name: 'Henry Phone', bootState: 'booted' },
            connection: { pairingState: 'paired', state: 'connected' },
          },
        }],
      },
    })
    const runner = async (argv, options) => {
      if (argv[0] === 'which') return resultFor(argv, options, { stdout: '/usr/local/bin/' + argv[1] })
      if (argv.includes('devicectl')) return resultFor(argv, options, { stdout: deviceJson })
      if (argv[0] === 'idevicesyslog') return resultFor(argv, options, { stdout: 'MyApp[1]: hello\nOther[2]: world\n', exitCode: 1 })
      if (argv[0] === 'idevicecrashreport') {
        const dir = argv[argv.length - 1]
        await mkdir(dir, { recursive: true })
        await writeFile(join(dir, 'App-2026.ips'), '{"app_name":"MyApp","bug_type":"309"}\n{"procName":"MyApp","threads":[]}', 'utf8')
        return resultFor(argv, options)
      }
      return resultFor(argv, options)
    }
    const tool = createDiagTools(fakeContext(root), fakeConfig(root), runner).find((entry) => entry.name === 'apple_dev_logs')
    const streamed = await tool.execute({ action: 'device_stream', device: 'UDID-1', process: 'MyApp' }, {})
    assert.equal(streamed.ok, true)
    assert.match(streamed.output, /hello/)
    assert.doesNotMatch(streamed.output, /world/)
    const crashes = await tool.execute({ action: 'device_crashes', device: 'UDID-1' }, {})
    assert.equal(crashes.ok, true)
    assert.equal(crashes.count, 1)
    assert.equal(crashes.newest.metadata.appName, 'MyApp')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
test('device_crashes falls back to devicectl for a network-only device', async () => {
  const root = await mkdtemp(join(tmpdir(), 'apple-dev-device-fallback-'))
  try {
    const deviceJson = JSON.stringify({
      info: { outcome: 'success' },
      result: {
        devices: [{
          identifier: 'CORE-ID',
          properties: {
            hardware: { udid: 'UDID-1', marketingName: 'iPhone', platform: 'iOS', reality: 'physical' },
            software: { osVersionNumber: { stringValue: '27.2' } },
            state: { name: 'Henry Phone', bootState: 'booted' },
            connection: { pairingState: 'paired', state: 'connected' },
          },
        }],
      },
    })
    const runner = async (argv, options) => {
      if (argv[0] === 'which') return resultFor(argv, options, { stdout: '/usr/local/bin/' + argv[1] })
      if (argv.includes('devicectl') && argv.includes('list')) return resultFor(argv, options, { stdout: deviceJson })
      if (argv[0] === 'idevicecrashreport') return resultFor(argv, options, { stderr: 'No device found with udid UDID-1.', exitCode: 1 })
      if (argv.includes('devicectl') && argv.includes('files')) {
        return resultFor(argv, options, { stdout: JSON.stringify({ result: { files: [{ name: 'App.ips', relativePath: 'App.ips', metadata: { lastModDate: '2026-01-01T00:00:00Z', size: 12 }, resources: { isDirectory: false } }] } }) })
      }
      if (argv.includes('devicectl') && argv.includes('copy')) {
        const destination = argv[argv.indexOf('--destination') + 1]
        await mkdir(join(destination, '..'), { recursive: true }).catch(() => {})
        await writeFile(destination, '{"app_name":"MyApp","bug_type":"309"}\n{"procName":"MyApp","threads":[]}', 'utf8')
        return resultFor(argv, options)
      }
      return resultFor(argv, options)
    }
    const tool = createDiagTools(fakeContext(root), fakeConfig(root), runner).find((entry) => entry.name === 'apple_dev_logs')
    const crashes = await tool.execute({ action: 'device_crashes', device: 'UDID-1' }, {})
    assert.equal(crashes.ok, true)
    assert.equal(crashes.via, 'devicectl')
    assert.equal(crashes.count, 1)
    assert.match(crashes.ideviceError, /No device found/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('device_stream reports idevicesyslog waiting for a USB device instead of success', async () => {
  const root = await mkdtemp(join(tmpdir(), 'apple-dev-device-wait-'))
  try {
    const deviceJson = JSON.stringify({ info: { outcome: 'success' }, result: { devices: [{ identifier: 'CORE-ID', properties: { hardware: { udid: 'UDID-1', reality: 'physical' }, software: {}, state: { name: 'Henry Phone', bootState: 'booted' }, connection: { pairingState: 'paired', state: 'connected' } } }] } })
    const runner = async (argv, options) => {
      if (argv[0] === 'which') return resultFor(argv, options, { stdout: '/usr/local/bin/' + argv[1] })
      if (argv.includes('devicectl')) return resultFor(argv, options, { stdout: deviceJson })
      if (argv[0] === 'idevicesyslog') return { ...resultFor(argv, options, { stdout: 'Waiting for device with UDID UDID-1 to become available...' }), ok: false, timedOut: true, exitCode: 124 }
      return resultFor(argv, options)
    }
    const tool = createDiagTools(fakeContext(root), fakeConfig(root), runner).find((entry) => entry.name === 'apple_dev_logs')
    const streamed = await tool.execute({ action: 'device_stream', device: 'UDID-1', duration_ms: 1000 }, {})
    assert.equal(streamed.ok, false)
    assert.equal(streamed.waitingForDevice, true)
    assert.match(streamed.hint, /USB/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})


