/**
 * Unit tests for the .xcresult reader (Xcode 16+ subcommands, xccov coverage,
 * attachment export) and the standalone apple_dev_test_results tool.
 */
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  buildCoverageArgv,
  buildXcresultAttachmentsArgv,
  buildXcresultSummaryArgv,
  buildXcresultTestsArgv,
  parseAttachmentManifest,
  parseCoverageReport,
  parseXcresultSummary,
  parseXcresultTests,
  readXcresult,
} from '../lib/xcresult.js'
import { createXcresultTools, formatXcresultReport } from '../lib/tools-xcresult.js'
import { createProjectTools } from '../lib/tools-project.js'

const SUMMARY = {
  title: 'Demo',
  startTime: 1700000000,
  finishTime: 1700000012.5,
  environmentDescription: 'iPhone 17 · iOS 27.2',
  result: 'Failed',
  totalTestCount: 3,
  passedTests: 2,
  failedTests: 1,
  skippedTests: 0,
  expectedFailures: 0,
  topInsights: [{ impact: 'high', category: 'failure', text: 'One login test failed' }],
  devicesAndConfigurations: {
    device: { deviceId: 'UDID-1', deviceName: 'iPhone 17', platform: 'iOS', osVersion: '27.2', modelName: 'iPhone 17' },
    testPlanConfiguration: { configurationId: 'cfg', configurationName: 'Default' },
  },
  testFailures: [
    {
      testName: 'testLogin()',
      targetName: 'DemoTests',
      failureText: 'XCTAssertEqual failed: (401) is not equal to (200)',
      testIdentifier: 1,
      testIdentifierString: 'DemoTests/LoginTests/testLogin()',
    },
  ],
  runtimeWarnings: [],
}

const TESTS = {
  testNodes: [
    {
      nodeType: 'Test Suite',
      name: 'LoginTests',
      children: [
        { nodeType: 'Test Case', name: 'testLogin()', result: 'Failed', durationInSeconds: 0.5, children: [{ nodeType: 'Failure Message', name: 'XCTAssertEqual failed' }] },
        { nodeType: 'Test Case', name: 'testLogout()', result: 'Passed', durationInSeconds: 0.2, children: [] },
      ],
    },
  ],
}

const COVERAGE = {
  targets: [
    { name: 'Demo.app', lineCoverage: 0.8, coveredLines: 80, executableLines: 100, files: [{ name: 'Login.swift', path: '/src/Login.swift', lineCoverage: 0.9, coveredLines: 45, executableLines: 50 }] },
    { name: 'DemoTests.xctest', lineCoverage: 0.5, coveredLines: 10, executableLines: 20, files: [] },
  ],
}

function runnerFor(bundle, { attachmentFile } = {}) {
  const calls = []
  const run = async (argv, options = {}) => {
    calls.push({ argv, options })
    const command = argv.join(' ')
    const base = {
      ok: true,
      command,
      argv,
      cwd: options.cwd,
      exitCode: 0,
      signal: null,
      timedOut: false,
      cancelled: false,
      stdout: '',
      stderr: '',
      durationMs: 1,
    }
    if (argv.includes('summary')) return { ...base, stdout: JSON.stringify(SUMMARY) }
    if (argv.includes('tests')) return { ...base, stdout: JSON.stringify(TESTS) }
    if (argv.includes('metrics')) return { ...base, stdout: JSON.stringify({ tests: [] }) }
    if (argv.includes('xccov')) return { ...base, stdout: JSON.stringify(COVERAGE) }
    if (argv.includes('export') && argv.includes('attachments')) {
      const index = argv.indexOf('--output-path')
      const out = argv[index + 1]
      await mkdir(out, { recursive: true })
      await writeFile(join(out, 'failure.png'), 'png')
      return { ...base, stdout: 'exported' }
    }
    return { ...base, ok: false, exitCode: 1, stderr: `unexpected ${command}` }
  }
  run.calls = calls
  run.bundle = bundle
  run.attachmentFile = attachmentFile
  return run
}

async function makeBundle(t) {
  const root = await mkdtemp(join(tmpdir(), 'apple-dev-xcresult-'))
  t.after(async () => { await rm(root, { recursive: true, force: true }) })
  const bundle = join(root, 'Demo.xcresult')
  await mkdir(bundle, { recursive: true })
  return { root, bundle }
}

function fakeContext(directory) {
  return {
    get(name) {
      if (name === 'workingDirectory') return { get: () => directory, defaultDirectory: directory }
      return undefined
    },
  }
}

test('buildXcresult*Argv keeps one argument per value and adds optional flags', () => {
  assert.deepEqual(buildXcresultSummaryArgv('/tmp/Demo.xcresult'), [
    'xcrun', 'xcresulttool', 'get', 'test-results', 'summary', '--path', '/tmp/Demo.xcresult', '--compact',
  ])
  assert.deepEqual(buildXcresultTestsArgv('/tmp/Demo.xcresult').slice(-3), ['--path', '/tmp/Demo.xcresult', '--compact'])
  assert.deepEqual(buildCoverageArgv('/tmp/Demo.xcresult'), [
    'xcrun', 'xccov', 'view', '--report', '--json', '/tmp/Demo.xcresult',
  ])
  assert.deepEqual(buildXcresultAttachmentsArgv('/tmp/Demo.xcresult', '/tmp/out', { onlyFailures: true, filter: '*.png' }), [
    'xcrun', 'xcresulttool', 'export', 'attachments', '--path', '/tmp/Demo.xcresult', '--output-path', '/tmp/out', '--only-failures', '--filter', '*.png',
  ])
  assert.throws(() => buildXcresultSummaryArgv(''), /xcresult path/)
})

test('parseXcresultSummary normalizes counts, device, duration and failures', () => {
  const parsed = parseXcresultSummary(JSON.stringify(SUMMARY))
  assert.equal(parsed.result, 'Failed')
  assert.equal(parsed.totalTestCount, 3)
  assert.equal(parsed.failedTests, 1)
  assert.equal(parsed.durationMs, 12500)
  assert.equal(parsed.device.name, 'iPhone 17')
  assert.equal(parsed.testPlan.name, 'Default')
  assert.equal(parsed.testFailures[0].name, 'testLogin()')
  assert.match(parsed.testFailures[0].message, /401/)
  assert.equal(parseXcresultSummary('not json'), undefined)

  // Xcode 27 emits an array of per-device summaries; older schema used one object.
  const arrayShape = parseXcresultSummary({ ...SUMMARY, devicesAndConfigurations: [SUMMARY.devicesAndConfigurations] })
  assert.equal(arrayShape.device.name, 'iPhone 17')
  assert.equal(arrayShape.testPlan.name, 'Default')
})

test('parseXcresultTests flattens cases, counts results and keeps failure messages', () => {
  const parsed = parseXcresultTests(TESTS)
  assert.equal(parsed.cases.length, 2)
  assert.deepEqual(parsed.counts, { passed: 1, failed: 1, skipped: 0, other: 0 })
  const failed = parsed.cases.find((entry) => entry.result === 'Failed')
  assert.equal(failed.name, 'testLogin()')
  assert.equal(failed.durationMs, 500)
  assert.deepEqual(failed.failures, ['XCTAssertEqual failed'])
})

test('parseCoverageReport weights lines and keeps target details', () => {
  const parsed = parseCoverageReport(COVERAGE)
  assert.equal(parsed.percent, 75)
  assert.equal(parsed.coveredLines, 90)
  assert.equal(parsed.executableLines, 120)
  assert.equal(parsed.targets.length, 2)
  assert.equal(parsed.targets[0].files[0].name, 'Login.swift')
})

test('parseAttachmentManifest accepts arrays and manifest objects', () => {
  assert.deepEqual(parseAttachmentManifest([{ name: 'a.png', path: '/tmp/a.png' }]), [{ name: 'a.png', path: '/tmp/a.png', test: '', timestamp: undefined }])
  assert.equal(parseAttachmentManifest({ attachments: [{ name: 'b.png' }] })[0].name, 'b.png')
})

test('readXcresult reads summary, tests, coverage and exports attachments', async (t) => {
  const { root, bundle } = await makeBundle(t)
  const runner = runnerFor(bundle)
  const read = await readXcresult(runner, bundle, {
    cwd: root,
    cacheHome: join(root, '.apple-dev', 'cache', 'xcresult-home'),
    includeTests: true,
    includeCoverage: true,
    exportAttachments: true,
    attachmentDirectory: join(bundle, 'attachments'),
    onlyFailures: true,
  })
  assert.equal(read.ok, true)
  assert.equal(read.summary.result, 'Failed')
  assert.equal(read.tests.cases.length, 2)
  assert.equal(read.coverage.percent, 75)
  assert.equal(read.attachments.count, 1)
  assert.equal(read.attachments.files[0].name, 'failure.png')
  assert.equal(read.warnings, undefined)
  const commands = runner.calls.map((call) => call.argv.join(' '))
  const summaryCall = runner.calls.find((call) => call.argv.includes('summary'))
  assert.match(summaryCall.options.env.CFFIXED_USER_HOME, /\.apple-dev\/cache\/xcresult-home$/)
  assert.ok(commands.some((command) => command.includes('summary')))
  assert.ok(commands.some((command) => command.includes('xccov')))
  assert.ok(commands.some((command) => command.includes('--only-failures')))
})

test('readXcresult reports a missing bundle and an unreadable summary', async (t) => {
  const missing = await readXcresult(runnerFor(''), '/tmp/does-not-exist.xcresult', {})
  assert.equal(missing.ok, false)
  assert.match(missing.error, /not found/)
  const { bundle } = await makeBundle(t)
  const broken = runnerFor(bundle)
  const failing = async (argv, options) => ({ ...(await broken(argv, options)), ok: false, exitCode: 1, stderr: 'old xcode' })
  const read = await readXcresult(failing, bundle, {})
  assert.equal(read.ok, false)
  assert.match(read.error, /Could not read the test summary/)
})

test('apple_dev_test writes a result bundle and merges its authoritative summary', async (t) => {
  const { root, bundle } = await makeBundle(t)
  await mkdir(join(root, 'Demo.xcodeproj'), { recursive: true })
  const listJson = JSON.stringify({ project: { name: 'Demo', schemes: ['Demo'], configurations: ['Debug', 'Release'], targets: ['Demo'] } })
  const simulators = JSON.stringify({ devices: { 'com.apple.CoreSimulator.SimRuntime.iOS-27-2': [{ udid: 'UDID-1', name: 'iPhone 17', state: 'Booted', isAvailable: true }] } })
  const calls = []
  const runner = async (argv, options = {}) => {
    calls.push({ argv, options })
    const command = argv.join(' ')
    const base = { ok: true, command, argv, cwd: options.cwd, exitCode: 0, signal: null, timedOut: false, cancelled: false, stdout: '', stderr: '', durationMs: 1 }
    if (command.includes('xcodebuild -list')) return { ...base, stdout: listJson }
    if (command === 'xcrun simctl list devices --json') return { ...base, stdout: simulators }
    if (argv[0] === 'xcodebuild' && argv.includes('test')) {
      const index = argv.indexOf('-resultBundlePath')
      if (index >= 0) await mkdir(argv[index + 1], { recursive: true })
      return {
        ...base,
        ok: false,
        exitCode: 65,
        stdout: [
          "Test Suite 'All tests' failed at 2026-12-03 12:00:00.",
          'Executed 1 test, with 1 failure (0 unexpected) in 0.1 seconds',
          'Failing tests:',
          '  DemoTests.testLogin',
        ].join('\n'),
      }
    }
    if (argv.includes('summary')) return { ...base, stdout: JSON.stringify(SUMMARY) }
    if (argv.includes('tests')) return { ...base, stdout: JSON.stringify(TESTS) }
    if (argv.includes('xccov')) return { ...base, stdout: JSON.stringify(COVERAGE) }
    if (argv.includes('export') && argv.includes('attachments')) {
      const index = argv.indexOf('--output-path')
      await mkdir(argv[index + 1], { recursive: true })
      await writeFile(join(argv[index + 1], 'failure.png'), 'png')
      return { ...base, stdout: 'exported' }
    }
    return { ...base, ok: false, exitCode: 1, stderr: `unexpected ${command}` }
  }
  const config = {
    xcodebuild: 'xcodebuild',
    developerDir: '',
    derivedDataPath: join(root, 'DD'),
    logDirectory: join(root, 'logs'),
    testResultsDirectory: join(root, 'test-results'),
    timeoutMs: 600000,
    maxOutputBytes: 1024 * 1024,
  }
  const tools = createProjectTools(fakeContext(root), config, runner)
  const testTool = tools.find((tool) => tool.name === 'apple_dev_test')
  const result = await testTool.execute({
    path: root,
    scheme: 'Demo',
    device: 'iPhone 17',
    coverage: true,
    coverage_min: 50,
    result_bundle_path: bundle,
  }, {})

  assert.equal(result.ok, false)
  assert.equal(result.resultBundlePath, bundle)
  assert.equal(result.xcresult.summary.failedTests, 1)
  assert.equal(result.xcresult.summary.passedTests, 2)
  assert.equal(result.coverage.percent, 75)
  assert.equal(result.coverageGate.passed, true)
  assert.equal(result.failingTests[0].name, 'testLogin')
  assert.ok(result.junitPath)
  assert.ok(result.testHistoryPath)
  const junit = await readFile(result.junitPath, 'utf8')
  assert.match(junit, /testLogin/)
  assert.equal(result.xcresult.attachments.count, 1)
  assert.match(result.failingTests[0].message, /XCTAssertEqual/)
  assert.ok(result.xcresult.attachments.directory.startsWith(bundle))
  const testCall = calls.find((call) => call.argv[0] === 'xcodebuild' && call.argv.includes('test'))
  assert.ok(testCall.argv.includes('-enableCodeCoverage'))
  assert.ok(testCall.argv.includes('-resultBundlePath'))
})

test('formatXcresultReport and the standalone tool render the result', async (t) => {
  const { root, bundle } = await makeBundle(t)
  const runner = runnerFor(bundle)
  const text = formatXcresultReport({
    action: 'results',
    ok: true,
    path: bundle,
    summary: parseXcresultSummary(SUMMARY),
    tests: parseXcresultTests(TESTS),
    coverage: parseCoverageReport(COVERAGE),
    attachments: { directory: join(bundle, 'attachments'), count: 1, files: [{ name: 'failure.png', size: 3 }] },
  })
  assert.match(text, /Result: Failed/)
  assert.match(text, /Coverage: 75%/)
  assert.match(text, /failure\.png/)

  const tools = createXcresultTools(fakeContext(root), {}, runner)
  assert.equal(tools.length, 1)
  const result = await tools[0].execute({ path: 'Demo.xcresult', tests: true, coverage: true }, {})
  assert.equal(result.action, 'results')
  assert.equal(result.ok, true)
  assert.equal(result.summary.failedTests, 1)
})
