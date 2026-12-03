/**
 * Unit tests for the run helpers and the apple_dev_run orchestration.
 *
 * The orchestration test drives build → install → launch → console through a
 * fake runner and a real temporary `.app` directory, so product discovery,
 * bundle metadata and the bounded console read are exercised without Xcode.
 */
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { buildDeviceLaunchArgv } from '../lib/device.js'
import {
  buildSimulatorLaunchArgv,
  buildSwiftRunArgv,
  findBuiltApp,
  productDirectoryMatches,
  readBoundedFile,
  readBundleInfo,
  simulatorChildEnvironment,
  waitFor,
} from '../lib/run.js'
import { createRunTools, formatRunReport } from '../lib/tools-run.js'

const LIST_JSON = [
  'note: Using the new build system',
  '{',
  '  "project" : {',
  '    "configurations" : [ "Debug", "Release" ],',
  '    "name" : "Demo",',
  '    "schemes" : [ "Demo" ],',
  '    "targets" : [ "Demo" ]',
  '  }',
  '}',
].join('\n')

const SIMULATORS_JSON = JSON.stringify({
  devices: {
    'com.apple.CoreSimulator.SimRuntime.iOS-27-2': [
      { udid: 'UDID-1', name: 'iPhone 17', state: 'Booted', isAvailable: true },
    ],
  },
})

function fakeRunner(handler) {
  const calls = []
  const run = async (argv, options = {}) => {
    calls.push({ argv, options })
    const command = argv.join(' ')
    const base = {
      ok: false,
      command,
      argv,
      cwd: options.cwd,
      exitCode: 1,
      signal: null,
      timedOut: false,
      cancelled: false,
      stdout: '',
      stderr: `unexpected command: ${command}`,
      durationMs: 1,
    }
    const response = typeof handler === 'function' ? handler(argv, options, command) : undefined
    if (!response) return base
    return { ...base, ...(await response) }
  }
  run.calls = calls
  return run
}

function fakeContext(directory) {
  return {
    get(name) {
      if (name === 'workingDirectory') return { get: () => directory, defaultDirectory: directory }
      return undefined
    },
  }
}

async function makeTemp(t) {
  const root = await mkdtemp(join(tmpdir(), 'apple-dev-run-'))
  t.after(async () => { await rm(root, { recursive: true, force: true }) })
  return root
}

async function makeApp(root, directory, name = 'Demo.app') {
  const app = join(root, 'Build', 'Products', directory, name)
  await mkdir(app, { recursive: true })
  await writeFile(join(app, 'Info.plist'), 'placeholder')
  return app
}

test('buildSimulatorLaunchArgv keeps flags, stdout paths and args in order', () => {
  assert.deepEqual(buildSimulatorLaunchArgv({ udid: 'UDID-1' }, 'com.demo.app', {
    waitForDebugger: true,
    terminateRunning: true,
    stdoutPath: '/tmp/out.log',
    stderrPath: '/tmp/err.log',
    args: ['-flag', 'value'],
  }), [
    'launch', '--wait-for-debugger', '--terminate-running-process',
    '--stdout=/tmp/out.log', '--stderr=/tmp/err.log',
    'UDID-1', 'com.demo.app', '-flag', 'value',
  ])
  assert.throws(() => buildSimulatorLaunchArgv({}, 'com.demo.app'), /UDID/)
  assert.throws(() => buildSimulatorLaunchArgv({ udid: 'U' }, ''), /bundle id/)
})

test('simulatorChildEnvironment prefixes every value', () => {
  assert.deepEqual(simulatorChildEnvironment({ FEATURE: '1', EMPTY: '' }), {
    SIMCTL_CHILD_FEATURE: '1',
    SIMCTL_CHILD_EMPTY: '',
  })
  assert.deepEqual(simulatorChildEnvironment(null), {})
  assert.deepEqual(simulatorChildEnvironment({ BAD: 1 }), {})
})

test('buildSwiftRunArgv selects the configuration, product and app args', () => {
  assert.deepEqual(buildSwiftRunArgv('/pkg', { configuration: 'Debug', product: 'server', args: ['--port', '8080'] }), [
    'xcrun', 'swift', 'run', '--package-path', '/pkg', '-c', 'debug', '--product', 'server', '--', '--port', '8080',
  ])
  assert.deepEqual(buildSwiftRunArgv('/pkg', {}).slice(0, 6), ['xcrun', 'swift', 'run', '--package-path', '/pkg', '-c'])
  assert.throws(() => buildSwiftRunArgv(''), /package path/)
})

test('productDirectoryMatches separates simulator, device and macOS products', () => {
  assert.equal(productDirectoryMatches('Debug-iphonesimulator', 'Debug', 'simulator'), true)
  assert.equal(productDirectoryMatches('Debug-iphoneos', 'Debug', 'simulator'), false)
  assert.equal(productDirectoryMatches('Debug-iphoneos', 'Debug', 'device'), true)
  assert.equal(productDirectoryMatches('Debug-iphonesimulator', 'Debug', 'device'), false)
  assert.equal(productDirectoryMatches('Debug', 'Debug', 'macos'), true)
  assert.equal(productDirectoryMatches('Release-iphoneos', 'Debug', 'device'), false)
})

test('findBuiltApp picks the newest app for the requested target kind', async (t) => {
  const root = await makeTemp(t)
  const simulator = await makeApp(root, 'Debug-iphonesimulator')
  const device = await makeApp(root, 'Debug-iphoneos')
  const foundSimulator = await findBuiltApp(root, { configuration: 'Debug', kind: 'simulator' })
  assert.equal(foundSimulator.ok, true)
  assert.equal(foundSimulator.appPath, simulator)
  const foundDevice = await findBuiltApp(root, { configuration: 'Debug', kind: 'device' })
  assert.equal(foundDevice.appPath, device)
  const missing = await findBuiltApp(join(root, 'nope'), { configuration: 'Debug', kind: 'simulator' })
  assert.equal(missing.ok, false)
  assert.match(missing.error, /No Build\/Products/)
})

test('readBundleInfo parses plutil JSON and reports a missing identifier', async () => {
  const runner = fakeRunner((argv) => {
    if (argv[0] === 'plutil') return { ok: true, stdout: JSON.stringify({ CFBundleIdentifier: 'com.demo.app', CFBundleExecutable: 'Demo', CFBundleShortVersionString: '1.2' }) }
    return undefined
  })
  const info = await readBundleInfo(runner, '/tmp/Demo.app', {})
  assert.equal(info.ok, true)
  assert.equal(info.bundleId, 'com.demo.app')
  assert.equal(info.executable, 'Demo')
  assert.equal(info.version, '1.2')

  const empty = fakeRunner(() => ({ ok: true, stdout: '{}' }))
  const missing = await readBundleInfo(empty, '/tmp/Demo.app', {})
  assert.equal(missing.ok, false)
  assert.match(missing.error, /CFBundleIdentifier/)
})

test('readBoundedFile and waitFor are bounded and abort-aware', async (t) => {
  const root = await makeTemp(t)
  const file = join(root, 'console.log')
  await writeFile(file, 'hello')
  assert.deepEqual(await readBoundedFile(file), { ok: true, text: 'hello', truncated: false })
  assert.equal((await readBoundedFile(join(root, 'missing'))).ok, false)
  const started = Date.now()
  await waitFor(10)
  assert.ok(Date.now() - started >= 5)
  const controller = new AbortController()
  const waiting = waitFor(5000, controller.signal)
  controller.abort()
  await waiting
})

test('buildDeviceLaunchArgv carries environment and start-stopped', () => {
  const argv = buildDeviceLaunchArgv('DEVICE-1', 'com.demo.app', {
    args: ['--flag'],
    terminateExisting: true,
    startStopped: true,
    environment: { FEATURE: '1' },
  })
  assert.ok(argv.includes('--start-stopped'))
  assert.ok(argv.includes('--terminate-existing'))
  assert.ok(argv.includes('--environment-variables'))
  assert.ok(argv.includes('{"FEATURE":"1"}'))
  const bundleIndex = argv.indexOf('com.demo.app')
  assert.ok(bundleIndex > 0)
  assert.equal(argv[bundleIndex + 1], '--flag')
})

test('apple_dev_run composes build, install, launch and a bounded console', async (t) => {
  const root = await makeTemp(t)
  await mkdir(join(root, 'Demo.xcodeproj'), { recursive: true })
  const derivedData = join(root, 'DD')
  const app = await makeApp(derivedData, 'Debug-iphonesimulator')
  const calls = []
  const runner = fakeRunner(async (argv, options) => {
    calls.push({ argv, options })
    const command = argv.join(' ')
    if (command.includes('xcodebuild -list')) return { ok: true, stdout: LIST_JSON }
    if (argv[0] === 'xcodebuild' && argv.includes('build')) return { ok: true, stdout: '** BUILD SUCCEEDED **' }
    if (command === 'xcrun simctl list devices --json') return { ok: true, stdout: SIMULATORS_JSON }
    if (argv[0] === 'plutil') return { ok: true, stdout: JSON.stringify({ CFBundleIdentifier: 'com.demo.app', CFBundleExecutable: 'Demo' }) }
    if (argv[0] === 'xcrun' && argv[2] === 'install') return { ok: true, stdout: '' }
    if (argv[0] === 'xcrun' && argv[2] === 'launch') {
      const stdoutArg = argv.find((part) => String(part).startsWith('--stdout='))
      if (stdoutArg) await writeFile(String(stdoutArg).slice('--stdout='.length), 'hello from app\n')
      return { ok: true, stdout: 'com.demo.app: 4321\n' }
    }
    return undefined
  })
  const tools = createRunTools(fakeContext(root), {
    xcodebuild: 'xcodebuild',
    developerDir: '',
    derivedDataPath: derivedData,
    logDirectory: '.apple-dev/logs',
    testResultsDirectory: '.apple-dev/test-results',
    timeoutMs: 600000,
    maxOutputBytes: 1024 * 1024,
  }, runner)
  assert.equal(tools.length, 1)
  const result = await tools[0].execute({
    path: root,
    scheme: 'Demo',
    device: 'iPhone 17',
    derived_data_path: derivedData,
    console: 'stdout',
    console_ms: 100,
  }, {})

  assert.equal(result.ok, true, result.error)
  assert.equal(result.kind, 'simulator')
  assert.equal(result.bundleId, 'com.demo.app')
  assert.equal(result.appPath, app)
  assert.equal(result.launch.pid, 4321)
  assert.match(result.console.output, /hello from app/)
  assert.equal(result.build.ok, true)
  assert.ok(result.console.logPath)
  assert.ok(await stat(result.console.logPath))
  const launchCall = runner.calls.find((call) => call.argv[0] === 'xcrun' && call.argv[2] === 'launch')
  assert.ok(launchCall.options.env === undefined || typeof launchCall.options.env === 'object')

  const text = formatRunReport(result)
  assert.match(text, /apple_dev_run/)
  assert.match(text, /Launched/)
  assert.match(text, /hello from app/)
})

test('apple_dev_run validates target and console modes before touching the project', async () => {
  const tools = createRunTools(fakeContext('/tmp'), {}, async () => ({ ok: false }))
  await assert.rejects(() => tools[0].execute({ target: 'cloud' }, {}), /target/)
  await assert.rejects(() => tools[0].execute({ console: 'file' }, {}), /console/)
})
