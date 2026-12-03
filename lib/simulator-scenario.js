/**
 * Simulator scenario injection (0.9): deep links, push notifications, privacy,
 * status-bar/appearance overrides, location, media, diagnostics and keychain.
 *
 * These operations are deliberately separate from `lib/simulator.js`: the
 * lifecycle module stays focused on creating/booting/installing, while this
 * module owns the "make the simulator look/behave like this" surface. The
 * visual-regression tool reuses the UI/status-bar helpers for deterministic
 * screenshots.
 */
import { mkdir, stat } from 'node:fs/promises'
import { dirname } from 'node:path'

export const PRIVACY_ACTIONS = ['grant', 'revoke', 'reset']
export const PRIVACY_SERVICES = [
  'all',
  'calendar',
  'contacts-limited',
  'contacts',
  'location',
  'location-always',
  'photos-add',
  'photos',
  'media-library',
  'microphone',
  'motion',
  'reminders',
  'siri',
]
export const UI_SETTINGS = ['appearance', 'content_size', 'increase_contrast']
const UI_VALUES = {
  appearance: ['light', 'dark'],
  increase_contrast: ['enabled', 'disabled'],
}
const CONTENT_SIZES = [
  'extra-small',
  'small',
  'medium',
  'large',
  'extra-large',
  'extra-extra-large',
  'extra-extra-extra-large',
  'accessibility-medium',
  'accessibility-large',
  'accessibility-extra-large',
  'accessibility-extra-extra-large',
  'accessibility-extra-extra-extra-large',
]
const DATA_NETWORKS = ['hide', 'wifi', '3g', '4g', 'lte', 'lte-a', 'lte+', '5g', '5g+', '5g-uwb', '5g-uc']
const WIFI_MODES = ['searching', 'failed', 'active']
const CELLULAR_MODES = ['notSupported', 'searching', 'failed', 'active']
const BATTERY_STATES = ['charging', 'charged', 'discharging']
const VIDEO_CODECS = ['h264', 'hevc']
const VIDEO_MASKS = ['ignored', 'alpha', 'black']

/**
 * simctl finalizes a recording on SIGINT, but the Host runner's cancellation
 * path is SIGTERM. This fixed shell wrapper starts the command, lets it run for
 * N seconds and then sends SIGINT. Every value reaches the child as a separate
 * positional argument; the script itself contains no interpolation.
 */
export const RECORD_VIDEO_SCRIPT = `seconds=$1
shift
"$@" &
pid=$!
i=0
while kill -0 "$pid" 2>/dev/null && [ "$i" -lt "$seconds" ]; do
  sleep 1
  i=$((i+1))
done
kill -INT "$pid" 2>/dev/null
wait "$pid"
`

function simctl(runner, args, options = {}) {
  return runner(['xcrun', 'simctl', ...args], { timeoutMs: 120000, ...options })
}

function required(value, label) {
  const text = typeof value === 'string' ? value.trim() : ''
  if (text.length === 0) throw new Error(`${label} is required.`)
  if (/[\u0000-\u001f\u007f]/.test(text)) throw new Error(`${label} must not contain control characters.`)
  return text
}

function optional(value) {
  const text = typeof value === 'string' ? value.trim() : ''
  return text.length > 0 ? text : undefined
}

function integerInRange(value, label, min, max) {
  const parsed = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(parsed) || Math.trunc(parsed) !== parsed) throw new Error(`${label} must be an integer.`)
  if (parsed < min || parsed > max) throw new Error(`${label} must be between ${min} and ${max}.`)
  return parsed
}

function coordinate(value, label, limit) {
  const parsed = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(parsed) || parsed < -limit || parsed > limit) {
    throw new Error(`${label} must be a number between -${limit} and ${limit}.`)
  }
  return parsed
}

/** Build one `simctl status_bar ... override` argv. */
export function buildStatusBarArgv(device, options = {}) {
  const udid = device && typeof device.udid === 'string' ? device.udid.trim() : ''
  if (udid.length === 0) throw new Error('A simulator is required.')
  const mode = optional(options.mode) || 'override'
  if (mode === 'clear') return ['status_bar', udid, 'clear']
  if (mode === 'list') return ['status_bar', udid, 'list']
  if (mode !== 'override') throw new Error('mode must be override, clear or list.')
  const argv = ['status_bar', udid, 'override']
  if (optional(options.time)) argv.push('--time', String(options.time).trim())
  if (optional(options.dataNetwork)) {
    const network = String(options.dataNetwork).trim()
    if (!DATA_NETWORKS.includes(network)) throw new Error(`dataNetwork must be one of: ${DATA_NETWORKS.join(', ')}.`)
    argv.push('--dataNetwork', network)
  }
  if (optional(options.wifiMode)) {
    const value = String(options.wifiMode).trim()
    if (!WIFI_MODES.includes(value)) throw new Error(`wifiMode must be one of: ${WIFI_MODES.join(', ')}.`)
    argv.push('--wifiMode', value)
  }
  if (options.wifiBars !== undefined) argv.push('--wifiBars', String(integerInRange(options.wifiBars, 'wifiBars', 0, 3)))
  if (optional(options.cellularMode)) {
    const value = String(options.cellularMode).trim()
    if (!CELLULAR_MODES.includes(value)) throw new Error(`cellularMode must be one of: ${CELLULAR_MODES.join(', ')}.`)
    argv.push('--cellularMode', value)
  }
  if (options.cellularBars !== undefined) argv.push('--cellularBars', String(integerInRange(options.cellularBars, 'cellularBars', 0, 4)))
  if (optional(options.operatorName)) argv.push('--operatorName', String(options.operatorName).trim())
  if (optional(options.batteryState)) {
    const value = String(options.batteryState).trim()
    if (!BATTERY_STATES.includes(value)) throw new Error(`batteryState must be one of: ${BATTERY_STATES.join(', ')}.`)
    argv.push('--batteryState', value)
  }
  if (options.batteryLevel !== undefined) argv.push('--batteryLevel', String(integerInRange(options.batteryLevel, 'batteryLevel', 0, 100)))
  if (argv.length === 3) throw new Error('An override needs at least one status-bar field (time, batteryLevel, wifiBars, ...).')
  return argv
}

/** Set or clear status-bar overrides. */
export async function statusBar(runner, device, options = {}, { signal } = {}) {
  const argv = buildStatusBarArgv(device, options)
  const result = await simctl(runner, argv, { signal, timeoutMs: 60000 })
  if (!result.ok) {
    return { ok: false, message: 'Could not change the status bar.', error: result.stderr.trim() || result.spawnError || `exit ${result.exitCode}` }
  }
  return { ok: true, message: `Status bar ${argv[2] === 'clear' ? 'cleared' : argv[2] === 'list' ? 'listed' : 'overridden'}.`, output: result.stdout.trim(), command: result.command }
}

/** Read one UI setting (appearance/content_size/increase_contrast). */
export async function getUiSetting(runner, device, setting, { signal } = {}) {
  const name = required(setting, 'ui_setting')
  if (!UI_SETTINGS.includes(name)) throw new Error(`ui_setting must be one of: ${UI_SETTINGS.join(', ')}.`)
  const result = await simctl(runner, ['ui', device.udid, name], { signal, timeoutMs: 60000 })
  if (!result.ok) {
    return { ok: false, message: `Could not read ${name}.`, error: result.stderr.trim() || result.spawnError || `exit ${result.exitCode}` }
  }
  return { ok: true, setting: name, value: result.stdout.trim(), message: `${name}: ${result.stdout.trim()}` }
}

/** Set one UI setting. */
export async function setUiSetting(runner, device, setting, value, { signal } = {}) {
  const name = required(setting, 'ui_setting')
  if (!UI_SETTINGS.includes(name)) throw new Error(`ui_setting must be one of: ${UI_SETTINGS.join(', ')}.`)
  const requested = required(value, 'ui_value')
  if (UI_VALUES[name] && !UI_VALUES[name].includes(requested)) {
    throw new Error(`${name} must be one of: ${UI_VALUES[name].join(', ')}.`)
  }
  if (name === 'content_size' && !CONTENT_SIZES.includes(requested) && !['increment', 'decrement'].includes(requested)) {
    throw new Error(`content_size must be one of: ${CONTENT_SIZES.join(', ')}, increment, decrement.`)
  }
  const result = await simctl(runner, ['ui', device.udid, name, requested], { signal, timeoutMs: 60000 })
  if (!result.ok) {
    return { ok: false, message: `Could not set ${name}.`, error: result.stderr.trim() || result.spawnError || `exit ${result.exitCode}` }
  }
  return { ok: true, setting: name, value: requested, message: `${name} set to ${requested}.` }
}

/** Open a URL/deep link. */
export async function openUrl(runner, device, url, { signal } = {}) {
  const value = required(url, 'url')
  const result = await simctl(runner, ['openurl', device.udid, value], { signal, timeoutMs: 60000 })
  if (!result.ok) {
    return { ok: false, message: `Could not open ${value}.`, error: result.stderr.trim() || result.spawnError || `exit ${result.exitCode}` }
  }
  return { ok: true, message: `Opened ${value}.`, url: value }
}

/** Validate and stat one push payload file. */
export async function checkPayload(path) {
  const file = required(path, 'payload_path')
  let info
  try {
    info = await stat(file)
  } catch {
    return { ok: false, error: `Payload file not found: ${file}` }
  }
  if (!info.isFile()) return { ok: false, error: `Payload is not a file: ${file}` }
  if (info.size > 4096) return { ok: false, error: 'A push payload must be 4096 bytes or less.' }
  return { ok: true, path: file }
}

/** Send a simulated push notification from a JSON payload file. */
export async function pushNotification(runner, device, { bundleId, payloadPath } = {}, { signal } = {}) {
  const payload = await checkPayload(payloadPath)
  if (!payload.ok) return { ok: false, message: 'Push payload is invalid.', error: payload.error }
  const bundle = optional(bundleId)
  const argv = ['push', device.udid]
  if (bundle) argv.push(bundle)
  argv.push(payload.path)
  const result = await simctl(runner, argv, { signal, timeoutMs: 60000 })
  if (!result.ok) {
    return { ok: false, message: 'Could not send the push notification.', error: result.stderr.trim() || result.spawnError || `exit ${result.exitCode}` }
  }
  return { ok: true, message: `Push sent${bundle ? ` to ${bundle}` : ''}.`, payloadPath: payload.path }
}

/** Grant/revoke/reset one privacy service. */
export async function privacy(runner, device, { mode, service, bundleId } = {}, { signal } = {}) {
  const action = required(mode, 'mode')
  if (!PRIVACY_ACTIONS.includes(action)) throw new Error(`mode must be one of: ${PRIVACY_ACTIONS.join(', ')}.`)
  const name = required(service, 'service')
  if (!PRIVACY_SERVICES.includes(name)) throw new Error(`service must be one of: ${PRIVACY_SERVICES.join(', ')}.`)
  const bundle = optional(bundleId)
  if ((action === 'grant' || action === 'revoke') && !bundle) throw new Error(`bundle_id is required for ${action}.`)
  const argv = ['privacy', device.udid, action, name]
  if (bundle) argv.push(bundle)
  const result = await simctl(runner, argv, { signal, timeoutMs: 60000 })
  if (!result.ok) {
    return { ok: false, message: `Could not ${action} ${name}.`, error: result.stderr.trim() || result.spawnError || `exit ${result.exitCode}` }
  }
  return { ok: true, message: `${action} ${name}${bundle ? ` for ${bundle}` : ''}.`, service: name, bundleId: bundle, mode: action }
}

/** Set or clear a simulated location. */
export async function location(runner, device, options = {}, { signal } = {}) {
  const mode = optional(options.mode) || 'set'
  let argv
  if (mode === 'clear') argv = ['location', device.udid, 'clear']
  else if (mode === 'list') argv = ['location', device.udid, 'list']
  else if (mode === 'run') argv = ['location', device.udid, 'run', required(options.scenario, 'scenario')]
  else if (mode === 'set') {
    const latitude = coordinate(options.latitude, 'latitude', 90)
    const longitude = coordinate(options.longitude, 'longitude', 180)
    argv = ['location', device.udid, 'set', `${latitude},${longitude}`]
  } else throw new Error('mode must be set, clear, run or list.')
  const result = await simctl(runner, argv, { signal, timeoutMs: 60000 })
  if (!result.ok) {
    return { ok: false, message: 'Could not change the simulated location.', error: result.stderr.trim() || result.spawnError || `exit ${result.exitCode}` }
  }
  return { ok: true, message: mode === 'set' ? `Location set to ${options.latitude},${options.longitude}.` : `Location ${mode}.`, output: result.stdout.trim() }
}

/** Add photos/videos/contacts to the simulator library. */
export async function addMedia(runner, device, paths, { signal } = {}) {
  const list = (Array.isArray(paths) ? paths : []).filter((path) => typeof path === 'string' && path.trim().length > 0).map((path) => path.trim())
  if (list.length === 0) throw new Error('At least one media path is required.')
  for (const path of list) {
    try {
      await stat(path)
    } catch {
      return { ok: false, message: `Media file not found: ${path}`, error: `not found: ${path}` }
    }
  }
  const result = await simctl(runner, ['addmedia', device.udid, ...list], { signal, timeoutMs: 180000 })
  if (!result.ok) {
    return { ok: false, message: 'Could not add the media.', error: result.stderr.trim() || result.spawnError || `exit ${result.exitCode}` }
  }
  return { ok: true, message: `Added ${list.length} media item(s).`, count: list.length, paths: list }
}

/** Collect simulator diagnostics into a directory. */
export async function diagnose(runner, device, { outputPath, timeoutSeconds, allLogs } = {}, { signal } = {}) {
  const destination = required(outputPath, 'output_path')
  await mkdir(destination, { recursive: true })
  const argv = ['diagnose', '-b', '--output', destination, '--udid', device.udid]
  if (timeoutSeconds !== undefined) argv.push('--timeout', String(integerInRange(timeoutSeconds, 'timeout_s', 1, 600)))
  if (allLogs === true) argv.push('--all-logs')
  const result = await simctl(runner, argv, { signal, timeoutMs: 660000 })
  if (!result.ok) {
    return { ok: false, message: 'Could not collect simulator diagnostics.', error: result.stderr.trim() || result.spawnError || `exit ${result.exitCode}`, path: destination }
  }
  return { ok: true, message: `Diagnostics collected in ${destination}.`, path: destination }
}

/** Build a bounded `simctl io recordVideo` command that finalizes with SIGINT. */
export function buildRecordVideoArgv(device, outputPath, options = {}) {
  const udid = device && typeof device.udid === 'string' ? device.udid.trim() : ''
  if (udid.length === 0) throw new Error('A simulator is required.')
  const path = required(outputPath, 'output_path')
  const seconds = integerInRange(options.durationSeconds === undefined ? 5 : options.durationSeconds, 'duration_s', 1, 300)
  const codec = optional(options.codec) || 'h264'
  if (!VIDEO_CODECS.includes(codec)) throw new Error(`codec must be one of: ${VIDEO_CODECS.join(', ')}.`)
  const mask = optional(options.mask)
  if (mask && !VIDEO_MASKS.includes(mask)) throw new Error(`mask must be one of: ${VIDEO_MASKS.join(', ')}.`)
  const display = optional(options.display)
  const argv = ['io', udid, 'recordVideo', `--codec=${codec}`]
  if (display) argv.push(`--display=${display}`)
  if (mask) argv.push(`--mask=${mask}`)
  if (options.force === true) argv.push('--force')
  argv.push(path)
  return ['/bin/sh', '-c', RECORD_VIDEO_SCRIPT, 'sh', String(seconds), 'xcrun', 'simctl', ...argv]
}

/** Record a bounded simulator video and wait for the file to be finalized. */
export async function recordVideo(runner, device, options = {}, { signal } = {}) {
  const path = required(options.outputPath, 'output_path')
  const seconds = integerInRange(options.durationSeconds === undefined ? 5 : options.durationSeconds, 'duration_s', 1, 300)
  await mkdir(dirname(path), { recursive: true })
  const argv = buildRecordVideoArgv(device, path, { ...options, durationSeconds: seconds })
  const result = await runner(argv, { signal, timeoutMs: (seconds + 10) * 1000, label: `simctl recordVideo ${device.name}` })
  if (!result.ok) {
    return { ok: false, message: 'Could not record the simulator screen.', error: result.stderr.trim() || result.spawnError || `exit ${result.exitCode}`, path }
  }
  const info = await stat(path).catch(() => undefined)
  if (!info || !info.isFile() || info.size === 0) {
    return { ok: false, message: 'simctl exited without finalizing a video.', error: result.stderr.trim() || 'no video file was produced', path }
  }
  return {
    ok: true,
    message: `Recorded ${device.name} for ${seconds}s.`,
    path,
    size: info.size,
    seconds,
    codec: optional(options.codec) || 'h264',
    durationMs: result.durationMs,
    output: [result.stdout, result.stderr].filter((part) => typeof part === 'string' && part.trim().length > 0).join('\n'),
  }
}

/** Reset the simulator keychain. */
export async function resetKeychain(runner, device, { signal } = {}) {
  const result = await simctl(runner, ['keychain', device.udid, 'reset'], { signal, timeoutMs: 60000 })
  if (!result.ok) {
    return { ok: false, message: 'Could not reset the keychain.', error: result.stderr.trim() || result.spawnError || `exit ${result.exitCode}` }
  }
  return { ok: true, message: `Keychain reset on ${device.name}.` }
}
