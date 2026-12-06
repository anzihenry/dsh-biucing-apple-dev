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
  MACOS_CAPTURE_SCRIPT,
  buildMacosCaptureArgv,
  buildMacosLaunchArgv,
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

test('buildMacosLaunchArgv connects stdout/stderr, env and args', () => {
  assert.deepEqual(
    buildMacosLaunchArgv('/Apps/Demo.app', {
      stdoutPath: '/tmp/out.log',
      stderrPath: '/tmp/err.log',
      environment: { FEATURE: '1' },
      args: ['--flag'],
    }),
    ['open', '-n', '--stdout', '/tmp/out.log', '--stderr', '/tmp/err.log', '--env', 'FEATURE=1', '/Apps/Demo.app', '--args', '--flag'],
  )
  assert.deepEqual(buildMacosLaunchArgv('/Apps/Demo.app'), ['open', '-n', '/Apps/Demo.app'])
  assert.throws(() => buildMacosLaunchArgv(''), /macOS \.app path/)
})

test('buildMacosCaptureArgv keeps the executable and args positional', () => {
  assert.deepEqual(
    buildMacosCaptureArgv('/Apps/Demo.app', {
      executable: 'Demo',
      stdoutPath: '/tmp/out.log',
      stderrPath: '/tmp/err.log',
      pidPath: '/tmp/pid',
      args: ['--flag', 'value'],
    }),
    ['/bin/sh', '-c', MACOS_CAPTURE_SCRIPT, 'macos-capture', '/Apps/Demo.app/Contents/MacOS/Demo', '/tmp/out.log', '/tmp/err.log', '/tmp/pid', '--flag', 'value'],
  )
  assert.match(MACOS_CAPTURE_SCRIPT, /nohup "\$exe" "\$@" >> "\$out" 2>> "\$err" &/)
  assert.throws(() => buildMacosCaptureArgv('/Apps/Demo.app', { stdoutPath: '/o' }), /stdout, stderr and pid/)
})

test('productDirectoryMatches separates simulator, device and macOS products', () => {
  assert.equal(productDirectoryMatches('Debug-iphonesimulator', 'Debug', 'simulator'), true)
  assert.equal(productDirectoryMatches('Debug-iphoneos', 'Debug', 'simulator'), false)
  assert.equal(productDirectoryMatches('Debug-iphoneos', 'Debug', 'device'), true)
  assert.equal(productDirectoryMatches('Debug-iphonesimulator', 'Debug', 'device'), false)
  assert.equal(productDirectoryMatches('Debug', 'Debug', 'macos'), true)
  assert.equal(productDirectoryMatches('Debug-maccatalyst', 'Debug', 'macos'), true)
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

test('readBundleInfo falls back to Contents/Info.plist for macOS bundles', async () => {
  const calls = []
  const runner = async (argv) => {
    calls.push(argv)
    const plist = argv[argv.length - 1]
    if (plist.endsWith('/Contents/Info.plist')) {
      return { ok: true, stdout: JSON.stringify({ CFBundleIdentifier: 'com.demo.mac', CFBundleExecutable: 'DemoMac' }) }
    }
    return { ok: false, stdout: '', stderr: 'no root Info.plist' }
  }
  const info = await readBundleInfo(runner, '/Applications/Demo.app', {})
  assert.equal(info.ok, true)
  assert.equal(info.bundleId, 'com.demo.mac')
  assert.equal(info.executable, 'DemoMac')
  assert.equal(calls.length, 2)
  assert.match(calls[0][5], /\/Applications\/Demo\.app\/Info\.plist$/)
  assert.match(calls[1][5], /\/Applications\/Demo\.app\/Contents\/Info\.plist$/)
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

test('apple_dev_run streams macOS oslog after launching through open', async (t) => {
  const root = await makeTemp(t)
  await mkdir(join(root, 'Demo.xcodeproj'), { recursive: true })
  const app = await makeApp(root, 'Debug')
  const calls = []
  const runner = fakeRunner(async (argv) => {
    calls.push({ argv })
    const command = argv.join(' ')
    if (argv[0] === 'plutil') return { ok: true, stdout: JSON.stringify({ CFBundleIdentifier: 'com.demo.app', CFBundleExecutable: 'Demo' }) }
    if (argv[0] === 'open') return { ok: true, stdout: '' }
    if (argv[0] === 'log' && argv[1] === 'stream') {
      return {
        ok: false,
        timedOut: true,
        stdout: JSON.stringify({ timestamp: '2026-12-06 10:00:00.000000+0800', processImagePath: '/tmp/Demo.app/Demo', subsystem: 'com.demo', category: 'probe', eventMessage: 'MAC_OSLOG_MARKER' }) + '\n',
      }
    }
    return undefined
  })
  const tools = createRunTools(fakeContext(root), {
    xcodebuild: 'xcodebuild',
    developerDir: '',
    derivedDataPath: join(root, 'DD'),
    logDirectory: '.apple-dev/logs',
    testResultsDirectory: '.apple-dev/test-results',
    timeoutMs: 600000,
    maxOutputBytes: 1024 * 1024,
  }, runner)

  const result = await tools[0].execute({
    path: root,
    scheme: 'Demo',
    platform: 'macOS',
    app_path: app,
    skip_build: true,
    args: ['--flag'],
    environment: { FEATURE: '1' },
    console: 'oslog',
    console_ms: 1000,
  }, {})

  assert.equal(result.ok, true, result.error)
  assert.equal(result.kind, 'macos')
  assert.equal(result.console.mode, 'oslog')
  assert.match(result.console.output, /MAC_OSLOG_MARKER/)
  assert.ok(result.console.logPath)
  const openCall = calls.find((call) => call.argv[0] === 'open')
  assert.ok(openCall)
  assert.ok(openCall.argv.includes('--env'))
  assert.ok(openCall.argv.includes('FEATURE=1'))
  assert.ok(openCall.argv.includes('--args'))
  assert.ok(openCall.argv.includes('--flag'))
  const logCall = calls.find((call) => call.argv[0] === 'log' && call.argv[1] === 'stream')
  assert.ok(logCall)
  assert.ok(logCall.argv.includes('--predicate'))
  assert.ok(logCall.argv.some((part) => String(part).includes('process == "Demo"')))
  assert.ok(logCall.argv.some((part) => String(part).includes('subsystem BEGINSWITH "com.apple."')))
})

test('apple_dev_run validates target and console modes before touching the project', async () => {
  const tools = createRunTools(fakeContext('/tmp'), {}, async () => ({ ok: false }))
  await assert.rejects(() => tools[0].execute({ target: 'cloud' }, {}), /target/)
  await assert.rejects(() => tools[0].execute({ console: 'file' }, {}), /console/)
})

test('apple_dev_run launches a macOS app with args/env and captures stdout', async (t) => {
  const root = await makeTemp(t)
  await mkdir(join(root, 'Demo.xcodeproj'), { recursive: true })
  const derivedData = join(root, 'DD')
  await makeApp(derivedData, 'Debug')
  const calls = []
  const runner = fakeRunner(async (argv, options) => {
    calls.push({ argv, options })
    const command = argv.join(' ')
    if (command.includes('xcodebuild -list')) return { ok: true, stdout: LIST_JSON }
    if (argv[0] === 'xcodebuild' && argv.includes('build')) return { ok: true, stdout: '** BUILD SUCCEEDED **' }
    if (argv[0] === 'plutil') return { ok: true, stdout: JSON.stringify({ CFBundleIdentifier: 'com.demo.app', CFBundleExecutable: 'Demo' }) }
    if (argv[0] === '/bin/sh') {
      await writeFile(argv[5], 'mac hello\n')
      await writeFile(argv[6], 'mac stderr\n')
      await writeFile(argv[7], '12345\n')
      return { ok: true, stdout: '' }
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

  const result = await tools[0].execute({
    path: root,
    scheme: 'Demo',
    platform: 'macOS',
    derived_data_path: derivedData,
    args: ['--flag'],
    environment: { FEATURE: '1' },
    console: 'stdout',
    console_ms: 50,
  }, {})

  assert.equal(result.ok, true, result.error)
  assert.equal(result.kind, 'macos')
  assert.equal(result.destination, 'platform=macOS')
  assert.match(result.console.output, /mac hello/)
  assert.match(result.console.output, /mac stderr/)
  assert.equal(result.launch.pid, 12345)
  assert.equal(result.launch.mode, 'direct')
  assert.ok(result.console.logPath)
  const captureCall = calls.find((call) => call.argv[0] === '/bin/sh')
  assert.ok(captureCall)
  assert.ok(captureCall.argv.includes('--flag'))
  assert.ok(captureCall.options.env)
  assert.equal(captureCall.options.env.FEATURE, '1')
})

test('apple_dev_run attaches devicectl console on a physical device', async (t) => {
  const root = await makeTemp(t)
  await mkdir(join(root, 'Demo.xcodeproj'), { recursive: true })
  const derivedData = join(root, 'DD')
  await makeApp(derivedData, 'Debug-iphoneos')
  const deviceList = JSON.stringify({
    result: {
      devices: [{
        identifier: 'DEV-1',
        hardwareProperties: { udid: 'UDID-DEV', platform: 'iOS', marketingName: 'iPhone 16 Pro Max', reality: 'physical' },
        deviceProperties: { name: 'Henry iPhone', osVersionNumber: '27.2', developerModeStatus: 'enabled' },
        connectionProperties: { pairingState: 'paired', tunnelState: 'connected' },
      }],
    },
  })
  const calls = []
  const runner = fakeRunner(async (argv) => {
    calls.push({ argv })
    const command = argv.join(' ')
    if (command.includes('xcodebuild -list')) return { ok: true, stdout: LIST_JSON }
    if (argv[0] === 'xcodebuild' && argv.includes('build')) return { ok: true, stdout: '** BUILD SUCCEEDED **' }
    if (argv[0] === 'xcrun' && argv[1] === 'devicectl' && argv[2] === 'list') return { ok: true, stdout: deviceList }
    if (argv[0] === 'plutil') return { ok: true, stdout: JSON.stringify({ CFBundleIdentifier: 'com.demo.app', CFBundleExecutable: 'Demo' }) }
    if (argv[0] === 'xcrun' && argv[1] === 'devicectl' && argv[3] === 'install') {
      return { ok: true, stdout: JSON.stringify({ info: { outcome: 'success' } }) }
    }
    if (argv[0] === 'xcrun' && argv[1] === 'devicectl' && argv[3] === 'process' && argv[4] === 'launch') {
      const jsonIndex = argv.indexOf('--json-output')
      await writeFile(argv[jsonIndex + 1], JSON.stringify({ result: { processIdentifier: 777 } }))
      return { ok: false, timedOut: true, stdout: 'device hello\n', exitCode: null }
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

  const result = await tools[0].execute({
    path: root,
    scheme: 'Demo',
    target: 'device',
    device: 'Henry iPhone',
    derived_data_path: derivedData,
    console: 'stdout',
    console_ms: 100,
  }, {})

  assert.equal(result.ok, true, result.error)
  assert.equal(result.kind, 'device')
  assert.equal(result.launch.pid, 777)
  assert.match(result.console.output, /device hello/)
  assert.match(result.console.note, /terminate/)
  assert.ok(result.console.logPath)
  const launchCall = calls.find((call) => call.argv[3] === 'process' && call.argv[4] === 'launch')
  assert.ok(launchCall)
  assert.ok(launchCall.argv.includes('--console'))
})
