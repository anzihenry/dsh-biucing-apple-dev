/**
 * `apple_dev_run`: the missing "run" verb.
 *
 * Build (unless skipped) → locate the product → install → launch → optionally
 * capture a bounded console window. The four steps used to require four tools
 * and still did not return the app's stdout, which made the plugin a build
 * toolbox rather than a development loop.
 *
 * Targets:
 *   - simulator: simctl install/launch, stdout/stderr redirection, oslog stream
 *   - physical device: devicectl install/launch, arguments and environment
 *   - macOS: xcodebuild then `open -n`
 *   - Swift package: `swift build` then `swift run`
 */
import { mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { clip, formatDuration, indent, renderText, tailLines } from './format.js'
import { MAX_TIMEOUT_MS, platformProblem, resolveUserPath, saveLog, sessionDirectory } from './runner.js'
import { chooseProject, discoverProjects, parseXcodebuildList, parseXcodebuildListText } from './project.js'
import { normalizePlatform, pickDefaultSimulator, simulatorDestination } from './build.js'
import { bootSimulator, installApp as installSimulatorApp, listSimulators, resolveDevice as resolveSimulator } from './simulator.js'
import { streamLogs } from './logs.js'
import { executeBuild } from './tools-project.js'
import {
  buildSimulatorLaunchArgv,
  buildSwiftRunArgv,
  findBuiltApp,
  installOnDevice,
  launchOnDevice,
  readBoundedFile,
  readBundleInfo,
  resolvePhysicalDevice,
  simulatorChildEnvironment,
  waitFor,
} from './run.js'

const RUN_TARGETS = ['auto', 'simulator', 'device']
const CONSOLE_MODES = ['none', 'stdout', 'oslog']
const DEFAULT_CONSOLE_MS = 3000
const MAX_CONSOLE_MS = 60000
const MAX_TEXT_CHARS = 14000

function text(value, fallback = '') {
  return typeof value === 'string' ? value : fallback
}

function boolean(value, fallback = false) {
  return typeof value === 'boolean' ? value : fallback
}

function integer(value, fallback, min, max) {
  const parsed = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(parsed)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(parsed)))
}

function stringList(value) {
  return Array.isArray(value) ? value.filter((item) => typeof item === 'string') : []
}

function environmentMap(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  const env = {}
  for (const [key, item] of Object.entries(value)) {
    if (typeof key === 'string' && key.length > 0 && typeof item === 'string') env[key] = item
  }
  return env
}

function timestamp() {
  return new Date().toISOString().replace(/[:.]/g, '-')
}

function slug(value) {
  return text(value, 'app').replace(/[^\w.-]+/g, '-').slice(0, 60)
}

function combined(result) {
  return [result.stdout, result.stderr].filter((part) => typeof part === 'string' && part.trim().length > 0).join('\n')
}

async function chooseTarget(cwd, requestedPath) {
  const absolute = resolveUserPath(cwd, requestedPath)
  const discovery = await discoverProjects(absolute, { maxDepth: requestedPath ? 4 : 3 })
  const choice = chooseProject(discovery.entries, {})
  return { discovery, choice }
}

async function resolveScheme(runner, config, entry, requested, { signal, timeoutMs } = {}) {
  if (entry.kind === 'package') return { scheme: undefined }
  const requestedScheme = text(requested).trim()
  if (requestedScheme.length > 0) return { scheme: requestedScheme }
  const listArgv = [config.xcodebuild, '-list', '-json']
  if (entry.kind === 'workspace') listArgv.push('-workspace', entry.path)
  else listArgv.push('-project', entry.path)
  const result = await runner(listArgv, { cwd: dirname(entry.path), signal, timeoutMs, label: 'xcodebuild -list' })
  if (!result.ok) {
    return { error: result.spawnError || result.stderr.trim() || `xcodebuild -list exited ${result.exitCode}` }
  }
  const info = parseXcodebuildList(`${result.stdout}\n${result.stderr}`) || parseXcodebuildListText(`${result.stdout}\n${result.stderr}`)
  if (!info) return { error: 'Could not read the schemes from xcodebuild -list.' }
  const schemes = Array.isArray(info.schemes) ? info.schemes : []
  if (schemes.length === 1) return { scheme: schemes[0], note: `Scheme auto-selected: ${schemes[0]}.` }
  if (schemes.length === 0) return { error: `No schemes were found in ${entry.path}; pass "scheme".` }
  return { error: `Several schemes exist (${schemes.join(', ')}); pass "scheme" to choose one.` }
}

async function resolveSimulatorTarget(runner, input, { signal } = {}) {
  const listed = await listSimulators(runner, { signal })
  if (!listed.ok) return { ok: false, error: listed.error || 'Could not list simulators.' }
  const selector = text(input.device).trim()
  let resolved
  if (selector.length > 0) {
    resolved = resolveSimulator(listed.devices, selector)
  } else {
    const picked = pickDefaultSimulator(listed.devices, { platform: text(input.platform) })
    resolved = picked ? { device: picked } : { error: 'No available simulator matches the requested platform.' }
  }
  if (!resolved.device) {
    return { ok: false, error: resolved.error || 'No simulator selected.', candidates: resolved.candidates }
  }
  return { ok: true, device: resolved.device, note: resolved.note }
}

async function resolvePhysicalTarget(runner, input, { signal } = {}) {
  const resolved = await resolvePhysicalDevice(runner, text(input.device), { signal })
  if (!resolved.device) {
    return { ok: false, error: resolved.error || 'No physical device selected.', candidates: resolved.candidates }
  }
  return { ok: true, device: resolved.device }
}

function deviceSummary(device) {
  if (!device || typeof device !== 'object') return undefined
  return {
    kind: device.reality ? 'device' : 'simulator',
    name: device.name,
    udid: device.udid,
    platform: device.platform,
    osVersion: device.osVersion,
    state: device.state,
    identifier: device.identifier,
  }
}

function buildDestinationFor(targetKind, device, input) {
  const explicit = text(input.destination).trim()
  if (explicit.length > 0) return explicit
  const platform = text(input.platform).trim()
  const os = text(input.os).trim()
  if (targetKind === 'simulator') {
    return simulatorDestination(device, { os: os || undefined, platform: platform || device.platform })
  }
  const info = normalizePlatform(platform)
  const family = (info && (info.kind === 'device' || info.kind === 'simulator') ? info.family : undefined)
    || device.platform
    || 'iOS'
  const identifier = device.udid || device.identifier
  if (!identifier) return undefined
  return `platform=${family},id=${identifier}`
}

function buildSummary(build) {
  if (!build || typeof build !== 'object') return undefined
  return {
    ok: build.ok === true,
    result: build.result,
    summary: build.summary,
    durationMs: build.durationMs,
    logPath: build.logPath,
    errorCount: build.errorCount,
    warningCount: build.warningCount,
    destination: build.destination,
    project: build.project,
    scheme: build.scheme,
    configuration: build.configuration,
    error: build.error,
  }
}

async function captureSimulatorConsole(runner, config, cwd, target, launch, input) {
  const mode = text(input.console, 'stdout')
  const durationMs = integer(input.console_ms, DEFAULT_CONSOLE_MS, 0, MAX_CONSOLE_MS)
  if (mode === 'none' || durationMs === 0) return { mode: 'none', durationMs: 0 }
  if (mode === 'stdout') {
    const stdout = await readBoundedFile(launch.stdoutPath)
    const stderr = await readBoundedFile(launch.stderrPath)
    const output = [stdout.text, stderr.text].filter((part) => part.length > 0).join('\n')
    const consoleLog = await saveLog(cwd, config.logDirectory, 'run-console', {
      command: launch.command,
      cwd,
      exitCode: 0,
      signal: null,
      timedOut: false,
      durationMs,
      stdout: output,
      stderr: '',
    })
    return {
      mode,
      durationMs,
      output: clip(tailLines(output, 200), MAX_TEXT_CHARS),
      truncated: stdout.truncated || stderr.truncated,
      stdoutPath: launch.stdoutPath,
      stderrPath: launch.stderrPath,
      logPath: consoleLog,
    }
  }
  const executable = launch.executable || launch.bundleId || 'App'
  const shown = await streamLogs(runner, target.device, {
    cwd,
    durationMs,
    level: 'debug',
    predicate: `process == "${String(executable).replaceAll('"', '\\"')}"`,
  })
  const logPath = await saveLog(cwd, config.logDirectory, 'run-oslog', {
    command: shown.command,
    cwd,
    exitCode: shown.exitCode,
    signal: null,
    timedOut: shown.stoppedByDuration,
    durationMs: shown.durationMs,
    stdout: shown.output || '',
    stderr: '',
  })
  return {
    mode,
    durationMs,
    output: clip(tailLines(shown.output || '', 200), MAX_TEXT_CHARS),
    truncated: shown.outputTruncated,
    logPath,
    error: shown.error,
  }
}

async function runPackage(ctx, config, runner, entry, input, exec, cwd, signal) {
  const scheme = text(input.scheme).trim()
  const configuration = text(input.configuration, 'Debug')
  const build = boolean(input.skip_build, false)
    ? undefined
    : await executeBuild(ctx, config, runner, {
        path: entry.path,
        scheme: scheme || undefined,
        configuration,
        extra_args: stringList(input.extra_args),
        timeout_ms: input.timeout_ms,
      }, exec)
  if (build && !build.ok) {
    return { tool: 'apple_dev_run', ok: false, action: 'run', stage: 'build', kind: 'package', project: entry.path, build: buildSummary(build), error: build.error || 'The package build failed.' }
  }
  const durationMs = integer(input.console_ms, DEFAULT_CONSOLE_MS, 500, MAX_CONSOLE_MS)
  const argv = buildSwiftRunArgv(entry.path, { configuration, product: scheme, args: stringList(input.args) })
  const result = await runner(argv, { cwd: entry.path, signal, timeoutMs: durationMs + 5000, label: 'swift run' })
  const stoppedByDuration = Boolean(result.timedOut)
  const output = combined(result)
  const logPath = await saveLog(cwd, config.logDirectory, 'run-swift', result)
  const ok = !result.spawnError && (result.ok || stoppedByDuration)
  return {
    tool: 'apple_dev_run',
    ok,
    action: 'run',
    kind: 'package',
    project: entry.path,
    scheme: scheme || undefined,
    configuration,
    build: buildSummary(build),
    launch: { ok, command: result.command, stoppedByDuration, exitCode: result.exitCode },
    console: { mode: 'stdout', durationMs, output: clip(tailLines(output, 200), MAX_TEXT_CHARS), logPath },
    durationMs: result.durationMs,
    ...(ok ? {} : { error: result.spawnError || result.stderr.trim() || `swift run exited ${result.exitCode}` }),
  }
}

async function runMacos(ctx, config, runner, entry, input, exec, cwd, signal, scheme, notes) {
  const configuration = text(input.configuration, 'Debug')
  const build = boolean(input.skip_build, false)
    ? undefined
    : await executeBuild(ctx, config, runner, {
        path: entry.path,
        scheme,
        configuration,
        destination: text(input.destination).trim() || undefined,
        platform: text(input.destination).trim() ? undefined : 'macOS',
        derived_data_path: input.derived_data_path,
        extra_args: stringList(input.extra_args),
        timeout_ms: input.timeout_ms,
      }, exec)
  if (build && !build.ok) {
    return { tool: 'apple_dev_run', ok: false, action: 'run', stage: 'build', kind: 'macos', project: entry.path, build: buildSummary(build), error: build.error || 'The macOS build failed.' }
  }
  const derivedDataPath = text(input.derived_data_path).trim()
    ? resolveUserPath(cwd, input.derived_data_path)
    : config.derivedDataPath ? resolveUserPath(cwd, config.derivedDataPath) : ''
  const app = text(input.app_path).trim()
    ? { ok: true, appPath: resolveUserPath(cwd, input.app_path) }
    : await findBuiltApp(derivedDataPath, { configuration, kind: 'macos' })
  if (!app.ok) return { tool: 'apple_dev_run', ok: false, action: 'run', stage: 'locate', kind: 'macos', project: entry.path, build: buildSummary(build), error: app.error }
  const info = await readBundleInfo(runner, app.appPath, { signal })
  const bundleId = text(input.bundle_id).trim() || info.bundleId
  const open = await runner(['open', '-n', app.appPath], { signal, timeoutMs: 30000, label: 'open app' })
  if (!open.ok) {
    return { tool: 'apple_dev_run', ok: false, action: 'run', stage: 'launch', kind: 'macos', project: entry.path, appPath: app.appPath, bundleId, build: buildSummary(build), error: open.stderr.trim() || open.spawnError || `open exited ${open.exitCode}` }
  }
  return {
    tool: 'apple_dev_run',
    ok: true,
    action: 'run',
    kind: 'macos',
    project: entry.path,
    scheme,
    configuration,
    destination: 'platform=macOS',
    appPath: app.appPath,
    bundleId,
    build: buildSummary(build),
    launch: { ok: true, command: open.command },
    console: { mode: 'none', durationMs: 0, note: 'macOS apps launched with open have no attached stdout; use Console.app or the app log for output.' },
    notes,
  }
}

async function runSimulator(ctx, config, runner, entry, input, exec, cwd, signal, scheme, target, notes) {
  const configuration = text(input.configuration, 'Debug')
  const destination = buildDestinationFor('simulator', target.device, input)
  const build = boolean(input.skip_build, false)
    ? undefined
    : await executeBuild(ctx, config, runner, {
        path: entry.path,
        scheme,
        configuration,
        destination,
        derived_data_path: input.derived_data_path,
        extra_args: stringList(input.extra_args),
        timeout_ms: input.timeout_ms,
      }, exec)
  if (build && !build.ok) {
    return { tool: 'apple_dev_run', ok: false, action: 'run', stage: 'build', kind: 'simulator', project: entry.path, scheme, configuration, destination, device: deviceSummary(target.device), build: buildSummary(build), error: build.error || 'The simulator build failed.' }
  }
  const derivedDataPath = text(input.derived_data_path).trim()
    ? resolveUserPath(cwd, input.derived_data_path)
    : config.derivedDataPath ? resolveUserPath(cwd, config.derivedDataPath) : ''
  const app = text(input.app_path).trim()
    ? { ok: true, appPath: resolveUserPath(cwd, input.app_path) }
    : await findBuiltApp(derivedDataPath, { configuration, kind: 'simulator' })
  if (!app.ok) {
    return { tool: 'apple_dev_run', ok: false, action: 'run', stage: 'locate', kind: 'simulator', project: entry.path, device: deviceSummary(target.device), build: buildSummary(build), error: app.error, candidates: app.candidates }
  }
  const info = await readBundleInfo(runner, app.appPath, { signal })
  const bundleId = text(input.bundle_id).trim() || info.bundleId
  if (!bundleId) {
    return { tool: 'apple_dev_run', ok: false, action: 'run', stage: 'locate', kind: 'simulator', project: entry.path, appPath: app.appPath, build: buildSummary(build), error: info.error || 'Could not read CFBundleIdentifier; pass bundle_id.' }
  }
  if (target.device.state !== 'Booted') {
    const booted = await bootSimulator(runner, target.device, {
      signal,
      waitMs: integer(input.boot_timeout_ms, 240000, 10000, 600000),
    })
    if (!booted.ok) {
      return { tool: 'apple_dev_run', ok: false, action: 'run', stage: 'boot', kind: 'simulator', project: entry.path, device: deviceSummary(target.device), build: buildSummary(build), error: booted.error || 'Could not boot the simulator.' }
    }
  }
  const installed = await installSimulatorApp(runner, target.device, app.appPath, { signal })
  if (!installed.ok) {
    return { tool: 'apple_dev_run', ok: false, action: 'run', stage: 'install', kind: 'simulator', project: entry.path, appPath: app.appPath, bundleId, device: deviceSummary(target.device), build: buildSummary(build), error: installed.error || 'Could not install the app.' }
  }
  const mode = text(input.console, 'stdout')
  const durationMs = integer(input.console_ms, DEFAULT_CONSOLE_MS, 0, MAX_CONSOLE_MS)
  const logDir = resolveUserPath(cwd, config.logDirectory)
  await mkdir(logDir, { recursive: true }).catch(() => {})
  const stamp = timestamp()
  const stdoutPath = join(logDir, `run-${slug(bundleId)}-${stamp}.stdout.log`)
  const stderrPath = join(logDir, `run-${slug(bundleId)}-${stamp}.stderr.log`)
  const launchArgv = buildSimulatorLaunchArgv(target.device, bundleId, {
    args: stringList(input.args),
    terminateRunning: boolean(input.terminate_running, true),
    waitForDebugger: boolean(input.wait_for_debugger, false),
    stdoutPath: mode === 'stdout' ? stdoutPath : undefined,
    stderrPath: mode === 'stdout' ? stderrPath : undefined,
  })
  const launchResult = await runner(['xcrun', 'simctl', ...launchArgv], {
    signal,
    timeoutMs: 120000,
    label: `simctl launch ${bundleId}`,
    env: simulatorChildEnvironment(environmentMap(input.environment)),
  })
  if (!launchResult.ok) {
    return { tool: 'apple_dev_run', ok: false, action: 'run', stage: 'launch', kind: 'simulator', project: entry.path, appPath: app.appPath, bundleId, device: deviceSummary(target.device), build: buildSummary(build), launch: { command: launchResult.command, exitCode: launchResult.exitCode }, error: launchResult.stderr.trim() || launchResult.spawnError || `simctl launch exited ${launchResult.exitCode}` }
  }
  const pidMatch = /:\s*(\d+)\s*$/.exec(launchResult.stdout.trim())
  const pid = pidMatch ? Number(pidMatch[1]) : undefined
  const launch = {
    ok: true,
    command: launchResult.command,
    pid,
    bundleId,
    executable: info.executable,
    stdoutPath: mode === 'stdout' ? stdoutPath : undefined,
    stderrPath: mode === 'stdout' ? stderrPath : undefined,
  }
  if (mode === 'stdout' && !boolean(input.wait_for_debugger, false)) await waitFor(durationMs, signal)
  const consoleReport = await captureSimulatorConsole(runner, config, cwd, target, launch, input)
  return {
    tool: 'apple_dev_run',
    ok: true,
    action: 'run',
    kind: 'simulator',
    project: entry.path,
    scheme,
    configuration,
    destination,
    appPath: app.appPath,
    bundleId,
    device: deviceSummary(target.device),
    build: buildSummary(build),
    install: { ok: true, appPath: app.appPath },
    launch,
    console: consoleReport,
    durationMs: (build?.durationMs || 0) + (launchResult.durationMs || 0) + (consoleReport.durationMs || 0),
    notes,
  }
}

async function runDevice(ctx, config, runner, entry, input, exec, cwd, signal, scheme, target, notes) {
  const configuration = text(input.configuration, 'Debug')
  const destination = buildDestinationFor('device', target.device, input)
  const build = boolean(input.skip_build, false)
    ? undefined
    : await executeBuild(ctx, config, runner, {
        path: entry.path,
        scheme,
        configuration,
        destination,
        derived_data_path: input.derived_data_path,
        extra_args: stringList(input.extra_args),
        timeout_ms: input.timeout_ms,
      }, exec)
  if (build && !build.ok) {
    return { tool: 'apple_dev_run', ok: false, action: 'run', stage: 'build', kind: 'device', project: entry.path, scheme, configuration, destination, device: deviceSummary(target.device), build: buildSummary(build), error: build.error || 'The device build failed.' }
  }
  const derivedDataPath = text(input.derived_data_path).trim()
    ? resolveUserPath(cwd, input.derived_data_path)
    : config.derivedDataPath ? resolveUserPath(cwd, config.derivedDataPath) : ''
  const app = text(input.app_path).trim()
    ? { ok: true, appPath: resolveUserPath(cwd, input.app_path) }
    : await findBuiltApp(derivedDataPath, { configuration, kind: 'device' })
  if (!app.ok) {
    return { tool: 'apple_dev_run', ok: false, action: 'run', stage: 'locate', kind: 'device', project: entry.path, device: deviceSummary(target.device), build: buildSummary(build), error: app.error, candidates: app.candidates }
  }
  const info = await readBundleInfo(runner, app.appPath, { signal })
  const bundleId = text(input.bundle_id).trim() || info.bundleId
  if (!bundleId) {
    return { tool: 'apple_dev_run', ok: false, action: 'run', stage: 'locate', kind: 'device', project: entry.path, appPath: app.appPath, build: buildSummary(build), error: info.error || 'Could not read CFBundleIdentifier; pass bundle_id.' }
  }
  const selector = target.device.identifier || target.device.udid
  const installed = await installOnDevice(runner, selector, app.appPath, { signal, timeoutMs: 300000 })
  if (!installed.ok) {
    return { tool: 'apple_dev_run', ok: false, action: 'run', stage: 'install', kind: 'device', project: entry.path, appPath: app.appPath, bundleId, device: deviceSummary(target.device), build: buildSummary(build), error: installed.error || 'Could not install the app on the device.' }
  }
  const launched = await launchOnDevice(runner, selector, bundleId, {
    signal,
    timeoutMs: 120000,
    args: stringList(input.args),
    terminateExisting: boolean(input.terminate_running, false),
    startStopped: boolean(input.wait_for_debugger, false),
    environment: environmentMap(input.environment),
  })
  if (!launched.ok) {
    return { tool: 'apple_dev_run', ok: false, action: 'run', stage: 'launch', kind: 'device', project: entry.path, appPath: app.appPath, bundleId, device: deviceSummary(target.device), build: buildSummary(build), error: launched.error || 'Could not launch the app on the device.' }
  }
  const mode = text(input.console, 'stdout')
  const consoleReport = mode === 'none'
    ? { mode: 'none', durationMs: 0 }
    : {
        mode: 'none',
        durationMs: 0,
        note: 'devicectl launch does not attach stdout in this version; use the Xcode console or a simulator run for captured output.',
      }
  return {
    tool: 'apple_dev_run',
    ok: true,
    action: 'run',
    kind: 'device',
    project: entry.path,
    scheme,
    configuration,
    destination,
    appPath: app.appPath,
    bundleId,
    device: deviceSummary(target.device),
    build: buildSummary(build),
    install: { ok: true, appPath: app.appPath },
    launch: { ok: true, pid: launched.pid, command: 'devicectl device process launch' },
    console: consoleReport,
    durationMs: (build?.durationMs || 0),
    notes,
  }
}

function formatDevice(value) {
  if (!value || typeof value !== 'object') return 'unknown target'
  const platform = [value.platform, value.osVersion].filter(Boolean).join(' ')
  return `${value.name || value.udid || 'device'}${platform ? ` (${platform})` : ''}`
}

/** Model-facing text for one run. */
export function formatRunReport(value) {
  const report = value && typeof value === 'object' ? value : {}
  const parts = ['apple_dev_run']
  if (typeof report.error === 'string' && report.error.length > 0) parts.push(`error: ${clip(report.error, 2000)}`)
  if (report.stage) parts.push(`stage: ${report.stage}`)
  if (report.project) parts.push(`Project: ${report.project}${report.scheme ? ` · scheme ${report.scheme}` : ''}${report.configuration ? ` · ${report.configuration}` : ''}`)
  if (report.device) parts.push(`Target: ${formatDevice(report.device)}${report.destination ? ` — ${report.destination}` : ''}`)
  if (report.appPath) parts.push(`App: ${report.appPath}${report.bundleId ? ` (${report.bundleId})` : ''}`)
  const build = report.build && typeof report.build === 'object' ? report.build : undefined
  if (build) {
    const bits = [build.summary || (build.ok ? 'Build succeeded.' : 'Build failed.')]
    if (build.logPath) bits.push(`log: ${build.logPath}`)
    parts.push(`Build: ${bits.join(' · ')}`)
  }
  if (report.install && report.install.ok) parts.push('Installed.')
  const launch = report.launch && typeof report.launch === 'object' ? report.launch : undefined
  if (launch && launch.ok) {
    parts.push(`Launched${launch.pid ? ` (pid ${launch.pid})` : ''}${launch.stoppedByDuration ? ' — stopped after the console window' : ''}.`)
  }
  const consoleReport = report.console && typeof report.console === 'object' ? report.console : undefined
  if (consoleReport && consoleReport.mode !== 'none') {
    parts.push(`Console (${consoleReport.mode}, ${formatDuration(consoleReport.durationMs || 0)}${consoleReport.truncated ? ', truncated' : ''})`)
    if (consoleReport.logPath) parts.push(`- full log: ${consoleReport.logPath}`)
    const output = typeof consoleReport.output === 'string' ? consoleReport.output.trim() : ''
    parts.push(output.length > 0 ? output : '(no app output in this window)')
  } else if (consoleReport && consoleReport.note) {
    parts.push(consoleReport.note)
  }
  if (typeof report.durationMs === 'number' && report.durationMs > 0) parts.push(`Total: ${formatDuration(report.durationMs)}`)
  if (Array.isArray(report.notes) && report.notes.length > 0) parts.push(report.notes.map((note) => `Note: ${note}`).join('\n'))
  if (Array.isArray(report.candidates) && report.candidates.length > 0) {
    parts.push(`Candidate apps:\n${indent(report.candidates.map((candidate) => `- ${candidate.path || candidate}`).join('\n'))}`)
  }
  return clip(parts.join('\n\n'), MAX_TEXT_CHARS)
}

function createRunTool(ctx, config, runner) {
  return {
    name: 'apple_dev_run',
    description:
      'Build (unless skip_build), install, launch and optionally capture a bounded console window for an app. Closes the build→install→launch→stdout loop in one call: simulator targets run through simctl (stdout/stderr redirected to files, or oslog streamed by process), physical devices through devicectl (arguments/environment; no stdout attach), macOS through open, and Swift packages through swift run. Returns the built app path, bundle id, PID, install/launch outcome, console output/log path and the underlying build summary. Use console: "none" for a quick launch, "stdout" for print/stderr, "oslog" for Logger/os_log. Console capture is always time-bounded; the app keeps running unless the command itself exits.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Project/workspace/Package.swift or a directory to search. Defaults to the session directory.' },
        scheme: { type: 'string', description: 'Scheme to build/run. Auto-selected when the project has exactly one scheme.' },
        configuration: { type: 'string', description: 'Build configuration (default Debug).' },
        target: { type: 'string', enum: RUN_TARGETS, description: 'auto (simulator unless target=device or the device selector only matches a physical device), simulator, or device.' },
        destination: { type: 'string', description: 'Explicit xcodebuild destination for the build (build-only; install/launch still target `device`/`platform`).' },
        platform: { type: 'string', description: 'iOS, tvOS, watchOS, visionOS, macOS, or "iOS device"/"iphoneos".' },
        device: { type: 'string', description: 'Simulator name/UDID, or physical-device name/UDID/CoreDevice identifier.' },
        os: { type: 'string', description: 'Simulator runtime version for the destination.' },
        app_path: { type: 'string', description: 'Skip product discovery and use this .app bundle (still installs/launches).' },
        bundle_id: { type: 'string', description: 'Bundle id to launch; defaults to the built app CFBundleIdentifier.' },
        args: { type: 'array', items: { type: 'string' }, maxItems: 50, description: 'Launch arguments passed to the app.' },
        environment: { type: 'object', additionalProperties: { type: 'string' }, description: 'Launch environment variables (simctl uses SIMCTL_CHILD_*; devicectl uses --environment-variables).' },
        console: { type: 'string', enum: CONSOLE_MODES, description: 'stdout (default; redirect the app stdout/stderr), oslog (stream Logger/os_log by process), or none.' },
        console_ms: { type: 'integer', minimum: 0, maximum: MAX_CONSOLE_MS, description: `How long to capture console output (default ${DEFAULT_CONSOLE_MS}, max ${MAX_CONSOLE_MS}; 0 disables capture).` },
        wait_for_debugger: { type: 'boolean', description: 'Launch suspended and wait for a debugger (simctl --wait-for-debugger; devicectl --start-stopped).' },
        boot_timeout_ms: { type: 'integer', minimum: 10000, maximum: 600000, description: 'How long to wait for a shutdown simulator to become ready (default 240000).' },
        terminate_running: { type: 'boolean', description: 'Terminate an already-running instance before launch (simulator default true; device default false because devicectl support varies).' },
        skip_build: { type: 'boolean', description: 'Use the existing build product (or app_path) without running xcodebuild/swift build.' },
        derived_data_path: { type: 'string', description: 'Derived data directory used to locate the built .app (defaults to the plugin configuration).' },
        extra_args: { type: 'array', items: { type: 'string' }, maxItems: 50, description: 'Extra arguments appended to the build command.' },
        timeout_ms: { type: 'integer', minimum: 1000, maximum: MAX_TIMEOUT_MS - 60000, description: 'Build timeout in milliseconds (defaults to the plugin configuration).' },
      },
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (args, value) => renderText(formatRunReport(value)),
    },
    timeoutMs: 3900000,
    async execute(args, exec) {
      const input = args && typeof args === 'object' ? args : {}
      const problem = platformProblem()
      if (problem) return { tool: 'apple_dev_run', ok: false, action: 'run', error: problem }
      const cwd = sessionDirectory(ctx, exec)
      const signal = exec ? exec.signal : undefined
      const consoleMode = text(input.console, 'stdout')
      if (!CONSOLE_MODES.includes(consoleMode)) throw new Error(`console must be one of: ${CONSOLE_MODES.join(', ')}.`)
      const requestedTarget = text(input.target, 'auto')
      if (!RUN_TARGETS.includes(requestedTarget)) throw new Error(`target must be one of: ${RUN_TARGETS.join(', ')}.`)

      const { discovery, choice } = await chooseTarget(cwd, text(input.path))
      if (choice.error) {
        return { tool: 'apple_dev_run', ok: false, action: 'run', root: discovery.root, error: choice.error, candidates: discovery.entries }
      }
      const entry = choice.entry
      const notes = [choice.note].filter(Boolean)
      const schemeResolution = await resolveScheme(runner, config, entry, input.scheme, { signal, timeoutMs: input.timeout_ms })
      if (schemeResolution.error) {
        return { tool: 'apple_dev_run', ok: false, action: 'run', project: entry.path, error: schemeResolution.error }
      }
      const scheme = schemeResolution.scheme
      if (schemeResolution.note) notes.push(schemeResolution.note)

      if (entry.kind === 'package') {
        return runPackage(ctx, config, runner, entry, input, exec, cwd, signal)
      }

      const platformInfo = normalizePlatform(text(input.platform))
      if (text(input.platform).trim().length > 0 && !platformInfo) {
        return { tool: 'apple_dev_run', ok: false, action: 'run', project: entry.path, error: `Unknown platform "${text(input.platform)}". Use iOS, tvOS, watchOS, visionOS, macOS, or "... device".` }
      }

      if (platformInfo && platformInfo.kind === 'macos') {
        return runMacos(ctx, config, runner, entry, input, exec, cwd, signal, scheme, notes)
      }

      let targetKind = requestedTarget
      if (targetKind === 'auto') {
        if (platformInfo && platformInfo.kind === 'device') targetKind = 'device'
        else if (text(input.platform).trim().toLowerCase() === 'macos') targetKind = 'macos'
        else if (text(input.device).trim().length > 0) {
          const sims = await listSimulators(runner, { signal })
          const match = sims.ok ? resolveSimulator(sims.devices, text(input.device)) : { error: 'no simulators' }
          targetKind = match.device ? 'simulator' : 'device'
        } else targetKind = 'simulator'
      }

      if (targetKind === 'device') {
        const target = await resolvePhysicalTarget(runner, input, { signal })
        if (!target.ok) return { tool: 'apple_dev_run', ok: false, action: 'run', project: entry.path, error: target.error, candidates: target.candidates }
        return runDevice(ctx, config, runner, entry, input, exec, cwd, signal, scheme, target, notes)
      }

      const target = await resolveSimulatorTarget(runner, input, { signal })
      if (!target.ok) return { tool: 'apple_dev_run', ok: false, action: 'run', project: entry.path, error: target.error, candidates: target.candidates }
      if (target.note) notes.push(target.note)
      return runSimulator(ctx, config, runner, entry, input, exec, cwd, signal, scheme, target, notes)
    },
  }
}

export function createRunTools(ctx, config, runner) {
  return [createRunTool(ctx, config, runner)]
}
