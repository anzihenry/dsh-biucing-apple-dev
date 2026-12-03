/**
 * Simulator scenario tests: argv validation and the tool's orchestration for
 * deep links, push, privacy, status bar, UI, location, media and diagnostics.
 */
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { RECORD_VIDEO_SCRIPT, buildRecordVideoArgv, buildStatusBarArgv } from '../lib/simulator-scenario.js'
import { createSimulatorScenarioTools, formatScenarioReport } from '../lib/tools-simulator-scenario.js'

const BOOTED = JSON.stringify({
  devices: {
    'com.apple.CoreSimulator.SimRuntime.iOS-27-2': [
      { udid: 'UDID-1', name: 'iPhone 17', state: 'Booted', isAvailable: true },
    ],
  },
})
const SHUTDOWN = JSON.stringify({
  devices: {
    'com.apple.CoreSimulator.SimRuntime.iOS-27-2': [
      { udid: 'UDID-1', name: 'iPhone 17', state: 'Shutdown', isAvailable: true },
    ],
  },
})

function runnerWith(devices = BOOTED) {
  const calls = []
  const run = async (argv) => {
    calls.push(argv)
    const command = argv.join(' ')
    const base = { ok: true, command, argv, exitCode: 0, signal: null, timedOut: false, cancelled: false, stdout: '', stderr: '', durationMs: 1 }
    if (command === 'xcrun simctl list devices --json') return { ...base, stdout: devices }
    if (argv[0] === '/bin/sh' && argv[1] === '-c') {
      await writeFile(argv[argv.length - 1], 'movie')
      return { ...base, stderr: 'Recording started\n' }
    }
    if (argv[0] === 'xcrun' && argv[1] === 'simctl' && argv[2] === 'ui' && argv.length === 5) return { ...base, stdout: 'light\n' }
    if (argv[0] === 'xcrun' && argv[1] === 'simctl' && argv[2] === 'diagnose') return { ...base, stdout: 'diagnostics\n' }
    if (argv[0] === 'xcrun' && argv[1] === 'simctl') return base
    return { ...base, ok: false, exitCode: 1, stderr: `unexpected command: ${command}` }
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
  const root = await mkdtemp(join(tmpdir(), 'apple-dev-scenario-'))
  t.after(async () => { await rm(root, { recursive: true, force: true }) })
  return root
}

test('buildStatusBarArgv builds override, clear and list commands', () => {
  assert.deepEqual(buildStatusBarArgv({ udid: 'U' }, { mode: 'clear' }), ['status_bar', 'U', 'clear'])
  assert.deepEqual(buildStatusBarArgv({ udid: 'U' }, { mode: 'list' }), ['status_bar', 'U', 'list'])
  const argv = buildStatusBarArgv({ udid: 'U' }, {
    time: '9:41',
    batteryState: 'charged',
    batteryLevel: 100,
    wifiBars: 3,
    cellularBars: 4,
  })
  assert.deepEqual(argv, [
    'status_bar', 'U', 'override',
    '--time', '9:41',
    '--wifiBars', '3',
    '--cellularBars', '4',
    '--batteryState', 'charged',
    '--batteryLevel', '100',
  ])
  assert.throws(() => buildStatusBarArgv({ udid: 'U' }, { batteryLevel: 101 }), /batteryLevel/)
  assert.throws(() => buildStatusBarArgv({ udid: 'U' }, { wifiBars: 4 }), /wifiBars/)
  assert.throws(() => buildStatusBarArgv({ udid: 'U' }, {}), /at least one/)
})

test('buildRecordVideoArgv wraps recordVideo with a SIGINT finalizer', () => {
  const argv = buildRecordVideoArgv({ udid: 'U' }, '/tmp/out.mov', { durationSeconds: 3, codec: 'hevc', mask: 'black', force: true })
  assert.equal(argv[0], '/bin/sh')
  assert.equal(argv[1], '-c')
  assert.equal(argv[2], RECORD_VIDEO_SCRIPT)
  assert.equal(argv[3], 'sh')
  assert.equal(argv[4], '3')
  assert.deepEqual(argv.slice(5), [
    'xcrun', 'simctl', 'io', 'U', 'recordVideo', '--codec=hevc', '--mask=black', '--force', '/tmp/out.mov',
  ])
  assert.match(RECORD_VIDEO_SCRIPT, /kill -INT/)
  assert.throws(() => buildRecordVideoArgv({ udid: 'U' }, ''), /output_path/)
  assert.throws(() => buildRecordVideoArgv({ udid: 'U' }, '/tmp/x.mov', { durationSeconds: 0 }), /duration_s/)
})

test('scenario tool validates action and boot state', async (t) => {
  const root = await makeTemp(t)
  const tools = createSimulatorScenarioTools(fakeContext(root), {}, runnerWith(SHUTDOWN))
  const tool = tools[0]
  await assert.rejects(() => tool.execute({ action: 'nope' }, {}), /action must be one of/)
  const result = await tool.execute({ action: 'openurl', device: 'iPhone 17', url: 'demo://x' }, {})
  assert.equal(result.ok, false)
  assert.match(result.error, /boot/i)
})

test('scenario tool opens deep links, overrides UI/status bar, privacy and location', async (t) => {
  const root = await makeTemp(t)
  const runner = runnerWith()
  const tools = createSimulatorScenarioTools(fakeContext(root), {}, runner)
  const tool = tools[0]

  const opened = await tool.execute({ action: 'openurl', device: 'iPhone 17', url: 'demo://login' }, {})
  assert.equal(opened.ok, true)
  assert.equal(opened.url, 'demo://login')

  const status = await tool.execute({ action: 'status_bar', device: 'iPhone 17', time: '9:41', battery_level: 100 }, {})
  assert.equal(status.ok, true)
  const statusCall = runner.calls.find((argv) => argv.includes('status_bar') && argv.includes('override'))
  assert.ok(statusCall.includes('9:41'))

  const appearance = await tool.execute({ action: 'ui', device: 'iPhone 17', ui_setting: 'appearance' }, {})
  assert.equal(appearance.ok, true)
  assert.equal(appearance.value, 'light')
  const changed = await tool.execute({ action: 'ui', device: 'iPhone 17', ui_setting: 'appearance', ui_value: 'dark' }, {})
  assert.equal(changed.ok, true)
  assert.ok(runner.calls.some((argv) => argv.join(' ').includes('ui UDID-1 appearance dark')))

  const privacy = await tool.execute({ action: 'privacy', device: 'iPhone 17', privacy_action: 'grant', service: 'photos', bundle_id: 'com.demo.app' }, {})
  assert.equal(privacy.ok, true)
  assert.ok(runner.calls.some((argv) => argv.join(' ').includes('privacy UDID-1 grant photos com.demo.app')))

  const location = await tool.execute({ action: 'location', device: 'iPhone 17', location_mode: 'set', latitude: 37.3, longitude: -122.0 }, {})
  assert.equal(location.ok, true)
  assert.ok(runner.calls.some((argv) => argv.join(' ').includes('location UDID-1 set 37.3,-122')))
})

test('scenario tool writes push payloads and collects media/diagnostics', async (t) => {
  const root = await makeTemp(t)
  const runner = runnerWith()
  const tools = createSimulatorScenarioTools(fakeContext(root), {}, runner)
  const tool = tools[0]

  const pushed = await tool.execute({
    action: 'push',
    device: 'iPhone 17',
    bundle_id: 'com.demo.app',
    payload: { aps: { alert: 'hello' } },
  }, {})
  assert.equal(pushed.ok, true)
  assert.ok(pushed.payloadPath)
  const body = await readFile(pushed.payloadPath, 'utf8')
  assert.match(body, /hello/)
  assert.ok(runner.calls.some((argv) => argv.includes('push') && argv.includes('com.demo.app')))

  const photo = join(root, 'photo.png')
  const video = join(root, 'video.mov')
  await writeFile(photo, 'png')
  await writeFile(video, 'mov')
  const media = await tool.execute({ action: 'addmedia', device: 'iPhone 17', paths: [photo, video] }, {})
  assert.equal(media.ok, true)
  assert.equal(media.count, 2)

  const videoPath = join(root, 'screen.mov')
  const recording = await tool.execute({ action: 'record_video', device: 'iPhone 17', output_path: videoPath, duration_s: 2 }, {})
  assert.equal(recording.ok, true, recording.error)
  assert.equal(recording.path, videoPath)
  assert.equal(recording.size, 5)
  assert.match(formatScenarioReport(recording), /Duration: 2s/)

  const diagnostics = await tool.execute({ action: 'diagnose', device: 'iPhone 17', output_path: join(root, 'diag'), timeout_s: 10 }, {})
  assert.equal(diagnostics.ok, true)
  assert.equal(diagnostics.path, join(root, 'diag'))

  const keychain = await tool.execute({ action: 'keychain_reset', device: 'iPhone 17' }, {})
  assert.equal(keychain.ok, true)
  assert.ok(runner.calls.some((argv) => argv.join(' ').includes('keychain UDID-1 reset')))

  assert.match(formatScenarioReport(pushed), /Push/)
  assert.match(formatScenarioReport(diagnostics), /diagnostics/i)
})
