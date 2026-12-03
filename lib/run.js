/**
 * Shared plumbing for `apple_dev_run`: locating the built product, reading its
 * bundle metadata, and driving the simulator/physical-device launch commands.
 *
 * The orchestration lives in `lib/tools-run.js`; this module owns the argv
 * builders and filesystem lookups so they can be unit-tested without running
 * Xcode.
 */
import { readFile, readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import {
  buildDeviceInstallArgv,
  buildDeviceLaunchArgv,
  buildDeviceListArgv,
  parseDevicectlJson,
  parseDeviceList,
  selectDevice,
} from './device.js'

/** Retained bytes from app stdout/stderr after a run. */
export const MAX_CONSOLE_BYTES = 256 * 1024

/** argv for `simctl launch` with optional stdout/stderr redirection. */
export function buildSimulatorLaunchArgv(device, bundleId, options = {}) {
  const udid = device && typeof device.udid === 'string' ? device.udid.trim() : ''
  if (udid.length === 0) throw new Error('A simulator UDID is required.')
  const bundle = typeof bundleId === 'string' ? bundleId.trim() : ''
  if (bundle.length === 0) throw new Error('A bundle id is required.')
  const argv = ['launch']
  if (options.waitForDebugger === true) argv.push('--wait-for-debugger')
  if (options.terminateRunning === true) argv.push('--terminate-running-process')
  if (typeof options.stdoutPath === 'string' && options.stdoutPath.length > 0) argv.push(`--stdout=${options.stdoutPath}`)
  if (typeof options.stderrPath === 'string' && options.stderrPath.length > 0) argv.push(`--stderr=${options.stderrPath}`)
  argv.push(udid, bundle)
  for (const arg of Array.isArray(options.args) ? options.args : []) {
    if (typeof arg === 'string') argv.push(arg)
  }
  return argv
}

/** Turn a plain env map into simulator child variables (SIMCTL_CHILD_*). */
export function simulatorChildEnvironment(environment) {
  const input = environment && typeof environment === 'object' && !Array.isArray(environment) ? environment : {}
  const env = {}
  for (const [key, value] of Object.entries(input)) {
    if (typeof key === 'string' && key.length > 0 && typeof value === 'string') env[`SIMCTL_CHILD_${key}`] = value
  }
  return env
}

/** argv for `swift run` on a package. */
export function buildSwiftRunArgv(entryPath, options = {}) {
  const path = typeof entryPath === 'string' ? entryPath.trim() : ''
  if (path.length === 0) throw new Error('A package path is required.')
  const configuration = typeof options.configuration === 'string' && options.configuration.trim().length > 0
    ? options.configuration.trim().toLowerCase()
    : 'debug'
  const argv = ['xcrun', 'swift', 'run', '--package-path', path, '-c', configuration]
  const product = typeof options.product === 'string' ? options.product.trim() : ''
  if (product.length > 0) argv.push('--product', product)
  const appArgs = Array.isArray(options.args) ? options.args.filter((arg) => typeof arg === 'string') : []
  if (appArgs.length > 0) argv.push('--', ...appArgs)
  return argv
}

/** Classify a `Build/Products/<configuration>-<platform>` directory. */
export function productDirectoryMatches(name, configuration, kind) {
  const lower = String(name || '').toLowerCase()
  if (!lower.startsWith(String(configuration || 'Debug').toLowerCase())) return false
  const isSimulator = lower.includes('simulator')
  if (kind === 'simulator') return isSimulator
  if (kind === 'device') return !isSimulator
  if (kind === 'macos') return !isSimulator && !/iphone|appletv|watch|xros|tvos/.test(lower)
  return true
}

/**
 * Find the newest `.app` under `<derivedData>/Build/Products`.
 *
 * Xcode puts each configuration/platform in its own directory, so the search
 * prefers directories matching the requested target kind and falls back to any
 * configuration-matching directory. `.app.dSYM` and `.appex` are ignored.
 *
 * @returns {Promise<{ok: boolean, appPath?: string, candidates?: object[], error?: string}>}
 */
export async function findBuiltApp(derivedDataPath, options = {}) {
  const root = typeof derivedDataPath === 'string' ? derivedDataPath.trim() : ''
  if (root.length === 0) return { ok: false, error: 'A derived data path is required to locate the built app.' }
  const products = join(root, 'Build', 'Products')
  let entries
  try {
    entries = await readdir(products, { withFileTypes: true })
  } catch (error) {
    return { ok: false, error: `No Build/Products directory at ${products} (${error.code || error.message})` }
  }
  const configuration = typeof options.configuration === 'string' && options.configuration.trim().length > 0 ? options.configuration.trim() : 'Debug'
  const kind = options.kind === 'device' || options.kind === 'macos' ? options.kind : 'simulator'
  const candidates = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    if (!productDirectoryMatches(entry.name, configuration, kind)) continue
    const directory = join(products, entry.name)
    let apps = []
    try {
      apps = await readdir(directory, { withFileTypes: true })
    } catch {
      continue
    }
    for (const app of apps) {
      if (!app.isDirectory() || !app.name.endsWith('.app')) continue
      const appPath = join(directory, app.name)
      try {
        const info = await stat(appPath)
        candidates.push({ path: appPath, directory: directory, modifiedAt: info.mtimeMs, modified: info.mtime.toISOString() })
      } catch {
        /* skip unreadable products */
      }
    }
  }
  candidates.sort((left, right) => right.modifiedAt - left.modifiedAt)
  if (candidates.length === 0) {
    return {
      ok: false,
      error: `No .app was found under ${products} for configuration ${configuration}.`,
      candidates: [],
    }
  }
  return { ok: true, appPath: candidates[0].path, candidates: candidates.slice(0, 8) }
}

/** Read CFBundleIdentifier/CFBundleExecutable from an app's Info.plist. */
export async function readBundleInfo(runner, appPath, options = {}) {
  const path = typeof appPath === 'string' ? appPath.trim() : ''
  if (path.length === 0) return { ok: false, error: 'An .app path is required.' }
  const plist = join(path, 'Info.plist')
  const result = await runner(['plutil', '-convert', 'json', '-o', '-', plist], {
    signal: options.signal,
    timeoutMs: 30000,
    label: 'plutil Info.plist',
  })
  if (!result.ok) {
    return { ok: false, error: result.spawnError || result.stderr.trim() || `plutil exited ${result.exitCode}` }
  }
  let info
  try {
    info = JSON.parse(result.stdout)
  } catch {
    return { ok: false, error: `Could not parse ${plist} as JSON.` }
  }
  const bundleId = typeof info.CFBundleIdentifier === 'string' ? info.CFBundleIdentifier.trim() : ''
  const executable = typeof info.CFBundleExecutable === 'string' ? info.CFBundleExecutable.trim() : ''
  return {
    ok: bundleId.length > 0,
    bundleId: bundleId || undefined,
    executable: executable || undefined,
    displayName: typeof info.CFBundleDisplayName === 'string' ? info.CFBundleDisplayName : undefined,
    version: typeof info.CFBundleShortVersionString === 'string' ? info.CFBundleShortVersionString : undefined,
    error: bundleId.length > 0 ? undefined : `${plist} has no CFBundleIdentifier.`,
  }
}

/** Run a devicectl command and parse its JSON envelope. */
async function runDeviceJson(runner, argv, options) {
  const result = await runner(argv, {
    signal: options.signal,
    timeoutMs: options.timeoutMs,
    label: options.label || 'devicectl',
  })
  if (!result.ok) {
    return { ok: false, error: result.spawnError || result.stderr.trim() || `devicectl exited ${result.exitCode}`, result }
  }
  try {
    return { ok: true, json: parseDevicectlJson(result.stdout), result }
  } catch (error) {
    return { ok: false, error: error.message, result }
  }
}

/** List paired devices and resolve the requested one. */
export async function resolvePhysicalDevice(runner, selector, options = {}) {
  const listed = await runDeviceJson(runner, buildDeviceListArgv(), options)
  if (!listed.ok) return { ok: false, error: `Could not list physical devices: ${listed.error}` }
  const devices = parseDeviceList(listed.json)
  const resolved = selectDevice(devices, selector)
  return { ok: !resolved.error, device: resolved.device, error: resolved.error, candidates: resolved.candidates, devices }
}

/** Install a built .app on a physical device. */
export async function installOnDevice(runner, selector, appPath, options = {}) {
  const path = typeof appPath === 'string' ? appPath.trim() : ''
  if (path.length === 0) return { ok: false, error: 'An .app path is required.' }
  const installed = await runDeviceJson(runner, buildDeviceInstallArgv(selector, path), { ...options, label: 'devicectl install' })
  if (!installed.ok) return { ok: false, error: installed.error }
  return { ok: true, appPath: path, output: installed.result.stdout }
}

/** Launch an installed app on a physical device. */
export async function launchOnDevice(runner, selector, bundleId, options = {}) {
  const bundle = typeof bundleId === 'string' ? bundleId.trim() : ''
  if (bundle.length === 0) return { ok: false, error: 'A bundle id is required.' }
  const argv = buildDeviceLaunchArgv(selector, bundle, {
    args: options.args,
    terminateExisting: options.terminateExisting,
    startStopped: options.startStopped,
    environment: options.environment,
  })
  const launched = await runDeviceJson(runner, argv, { ...options, label: 'devicectl launch' })
  if (!launched.ok) return { ok: false, error: launched.error }
  const process = launched.json?.result?.process || launched.json?.result?.processInfo || {}
  const pid = Number(process.processIdentifier || process.pid || launched.json?.result?.processIdentifier)
  return { ok: true, pid: Number.isFinite(pid) && pid > 0 ? pid : undefined, output: launched.result.stdout }
}

/** Read a bounded prefix of a file, returning '' when it does not exist. */
export async function readBoundedFile(path, maxBytes = MAX_CONSOLE_BYTES) {
  try {
    const buffer = await readFile(path)
    const truncated = buffer.length > maxBytes
    return { ok: true, text: buffer.subarray(0, maxBytes).toString('utf8'), truncated }
  } catch {
    return { ok: false, text: '', truncated: false }
  }
}

/** Wait for `ms`, resolving early when the signal aborts. */
export function waitFor(ms, signal) {
  const delay = Number.isFinite(ms) ? Math.max(0, Math.trunc(ms)) : 0
  if (delay === 0) return Promise.resolve()
  return new Promise((resolve) => {
    if (signal && signal.aborted) {
      resolve()
      return
    }
    const timer = setTimeout(done, delay)
    function done() {
      clearTimeout(timer)
      if (signal) signal.removeEventListener('abort', done)
      resolve()
    }
    if (signal) signal.addEventListener('abort', done, { once: true })
  })
}
