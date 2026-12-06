/**
 * Simulator unified-log queries and crash-report discovery.
 *
 * Two read-only diagnostics:
 *   - `show` runs `xcrun simctl spawn <udid> log show` for a booted simulator,
 *     with filters compiled into one `--predicate` string. Every filter value
 *     is quoted and escaped locally, so a message containing a quote cannot
 *     change the predicate structure.
 *   - `crashes` finds recent `.ips`/`.crash` reports as plain files (no
 *     commands), newest first, and reads the newest one so the model gets the
 *     summary plus a path to the complete report.
 *
 * Line/character caps live in `lib/tools-diag.js`; this module returns the
 * captured text and its facts.
 */
import { readdir, readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { errorMessage } from './format.js'

/** Actions accepted by the `apple_dev_logs` tool. */
export const LOG_ACTIONS = ['show', 'stream', 'crashes', 'symbolicate', 'device_stream', 'device_crashes']
/** `log stream` levels understood by `--level`. */
export const LOG_LEVELS = ['default', 'info', 'debug']
export const DEFAULT_STREAM_MS = 5000
export const MAX_STREAM_MS = 60000

export const DEFAULT_LOG_WINDOW = '5m'
/** Longest accepted `--last` window (keeps one query bounded). */
export const MAX_LOG_WINDOW_SECONDS = 24 * 60 * 60
export const DEFAULT_LOG_LINES = 200
export const MAX_LOG_LINES = 2000
export const DEFAULT_CRASH_LIMIT = 25
export const MAX_CRASH_LIMIT = 100
const MAX_FILTER_LENGTH = 500
const MAX_CRASH_READ_BYTES = 256 * 1024

/* ------------------------------------------------------------------------- *
 * Pure parsers / builders (unit-tested in test/diag.test.mjs)
 * ------------------------------------------------------------------------- */

const WINDOW_PATTERN = /^(\d+)\s*([smhd])$/i
const WINDOW_UNITS = { s: 1, m: 60, h: 3600, d: 86400 }

/** Validate and normalize a `--last` window such as `30s`, `5m`, `2h`, `1d`. */
export function parseLogWindow(value, options = {}) {
  const fallback = options.defaultWindow ?? DEFAULT_LOG_WINDOW
  const requested = typeof value === 'string' ? value.trim() : ''
  const text = requested.length > 0 ? requested : String(fallback)
  const match = WINDOW_PATTERN.exec(text)
  if (!match) {
    throw new Error(`\`last\` must look like 30s, 5m, 2h or 1d (got ${JSON.stringify(requested || text)}).`)
  }
  const amount = Number(match[1])
  const unit = match[2].toLowerCase()
  const seconds = amount * WINDOW_UNITS[unit]
  if (!Number.isFinite(seconds) || amount <= 0) {
    throw new Error('`last` must be a positive duration such as 30s, 5m, 2h or 1d.')
  }
  const maxSeconds = Number.isFinite(options.maxSeconds) ? options.maxSeconds : MAX_LOG_WINDOW_SECONDS
  if (seconds > maxSeconds) {
    throw new Error(`\`last\` is capped at ${Math.round(maxSeconds / 3600)}h per query.`)
  }
  return { text: `${amount}${unit}`, seconds }
}

/** Quote one value as a log-predicate string literal. */
export function quoteLogPredicate(value) {
  return `"${String(value ?? '').replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`
}

function filterValue(value, name) {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw new Error(`\`${name}\` must be a string.`)
  const text = value.trim()
  if (text.length === 0) return undefined
  if (text.length > MAX_FILTER_LENGTH) throw new Error(`\`${name}\` is longer than ${MAX_FILTER_LENGTH} characters.`)
  if (/[\u0000-\u001f\u007f]/.test(text)) throw new Error(`\`${name}\` must not contain control characters.`)
  return text
}

/**
 * Compile the supported log filters into one `--predicate` expression.
 * Returns `undefined` when no filter is set.
 */
export function buildLogPredicate(filters = {}) {
  const input = filters && typeof filters === 'object' ? filters : {}
  const clauses = []
  const process = filterValue(input.process, 'process')
  const subsystem = filterValue(input.subsystem, 'subsystem')
  const category = filterValue(input.category, 'category')
  const phrase = filterValue(input.message_contains, 'message_contains')
  if (process !== undefined) clauses.push(`process == ${quoteLogPredicate(process)}`)
  if (subsystem !== undefined) clauses.push(`subsystem == ${quoteLogPredicate(subsystem)}`)
  if (category !== undefined) clauses.push(`category == ${quoteLogPredicate(category)}`)
  if (phrase !== undefined) clauses.push(`eventMessage CONTAINS[c] ${quoteLogPredicate(phrase)}`)
  return clauses.length > 0 ? clauses.join(' AND ') : undefined
}

/** Normalize a log level; unknown values fall back to `default`. */
export function normalizeLogLevel(value, fallback = 'default') {
  const requested = typeof value === 'string' ? value.trim().toLowerCase() : ''
  return LOG_LEVELS.includes(requested) ? requested : fallback
}

/** Add `--info`/`--debug` to `log show` for the requested level. */
function appendLogLevel(argv, level) {
  const chosen = normalizeLogLevel(level)
  if (chosen === 'info' || chosen === 'debug') argv.push('--info')
  if (chosen === 'debug') argv.push('--debug')
  return argv
}

/**
 * Combine a user-supplied raw predicate with the structured filters.
 * The raw predicate is only length/control-character checked; it is passed as
 * a single argument, so it cannot turn into a shell command.
 */
export function combineLogPredicates(raw, structured) {
  const custom = typeof raw === 'string' ? raw.trim() : ''
  if (custom.length > 2000) throw new Error('`predicate` is longer than 2000 characters.')
  if (/[\u0000-\u001f\u007f]/.test(custom)) throw new Error('`predicate` must not contain control characters.')
  const base = typeof structured === 'string' ? structured.trim() : ''
  if (custom.length === 0) return base.length > 0 ? base : undefined
  if (base.length === 0) return custom
  return `(${custom}) AND (${base})`
}

/** Exact argv for one simulator `log show`; every value stays one argument. */
export function buildLogShowArgv({ udid, window = DEFAULT_LOG_WINDOW, predicate, level = 'default' } = {}) {
  const device = typeof udid === 'string' ? udid.trim() : ''
  if (device.length === 0) throw new Error('A simulator UDID is required for `log show`.')
  const argv = ['xcrun', 'simctl', 'spawn', device, 'log', 'show', '--style', 'compact', '--last', String(window)]
  appendLogLevel(argv, level)
  if (typeof predicate === 'string' && predicate.trim().length > 0) argv.push('--predicate', predicate.trim())
  return argv
}

/** Exact argv for a bounded `log stream` on a booted simulator. */
export function buildLogStreamArgv({ udid, predicate, level = 'debug' } = {}) {
  const device = typeof udid === 'string' ? udid.trim() : ''
  if (device.length === 0) throw new Error('A simulator UDID is required for `log stream`.')
  const chosen = normalizeLogLevel(level, 'debug')
  // ndjson is line-buffered even when stdout is a pipe; compact output can
  // stay in libc's buffer when the stream is terminated at the deadline.
  const argv = ['xcrun', 'simctl', 'spawn', device, 'log', 'stream', '--style', 'ndjson', '--level', chosen]
  if (typeof predicate === 'string' && predicate.trim().length > 0) argv.push('--predicate', predicate.trim())
  return argv
}

/**
 * Exact argv for a bounded host `log stream`.
 *
 * macOS apps launched with `open` have no attached stdout, so the unified log
 * is the portable way to observe them. The predicate is built from the
 * executable name unless the caller supplied a raw predicate.
 */
export function buildHostLogStreamArgv({ processName, predicate, level = 'debug', excludeAppleSubsystems = false } = {}) {
  const chosen = normalizeLogLevel(level, 'debug')
  const argv = ['log', 'stream', '--style', 'ndjson', '--level', chosen]
  const custom = typeof predicate === 'string' ? predicate.trim() : ''
  const processValue = typeof processName === 'string' ? processName.trim() : ''
  let combined = custom
  if (combined.length === 0 && processValue.length > 0) {
    combined = `process == ${quoteLogPredicate(processValue)}`
    if (excludeAppleSubsystems === true) combined += ' AND NOT (subsystem BEGINSWITH "com.apple.")'
  }
  if (combined.length > 0) argv.push('--predicate', combined)
  return argv
}

/**
 * Stream the host's unified log for a bounded window.
 *
 * Mirrors {@link streamLogs}, but targets the Mac itself. The command never
 * exits by itself, so the runner's deadline is the stop condition and a
 * timeout with captured output is the expected success path.
 */
export async function streamHostLogs(runner, options = {}) {
  const requested = Number(options.durationMs)
  const durationMs = Number.isFinite(requested)
    ? Math.min(MAX_STREAM_MS, Math.max(500, Math.trunc(requested)))
    : DEFAULT_STREAM_MS
  const level = normalizeLogLevel(options.level, 'debug')
  const processName = typeof options.processName === 'string' ? options.processName.trim() : ''
  const predicate = typeof options.predicate === 'string' && options.predicate.trim().length > 0
    ? options.predicate.trim()
    : undefined
  const argv = buildHostLogStreamArgv({ processName, predicate, level, excludeAppleSubsystems: options.excludeAppleSubsystems === true })
  const result = await runner(argv, {
    cwd: options.cwd,
    signal: options.signal,
    timeoutMs: durationMs + 5000,
    label: `log stream ${processName || 'host'}`,
  })
  const cancelled = Boolean(result.cancelled)
  const stoppedByDuration = Boolean(result.timedOut)
  const ok = !result.spawnError && !cancelled && (result.ok || stoppedByDuration)
  const stdout = typeof result.stdout === 'string' ? result.stdout : ''
  const stderr = typeof result.stderr === 'string' ? result.stderr : ''
  const raw = stdout.length > 0 ? stdout : stderr
  return {
    ok,
    durationMs,
    level,
    processName,
    predicate,
    command: result.command,
    exitCode: result.exitCode,
    timedOut: stoppedByDuration,
    stoppedByDuration,
    cancelled,
    output: formatStreamOutput(raw),
    raw,
    outputTruncated: Boolean(result.stdoutTruncated || result.stderrTruncated),
    error: ok ? undefined : failureReason(result),
  }
}

/** True for the crash-report file extensions macOS uses. */
export function isCrashReportName(name) {
  return typeof name === 'string' && /\.(ips|crash)$/i.test(name.trim())
}

/**
 * Crash-report directories for a simulator: the device data directory plus the
 * host-wide user report store. `path` overrides this in the tool.
 */
export function crashReportDirectories(udid, options = {}) {
  const home = typeof options.home === 'string' && options.home.trim().length > 0 ? options.home.trim() : homedir()
  const directories = []
  const device = typeof udid === 'string' ? udid.trim() : ''
  if (device.length > 0) {
    directories.push(join(home, 'Library', 'Developer', 'CoreSimulator', 'Devices', device, 'data', 'Library', 'Logs', 'DiagnosticReports'))
  }
  if (options.includeHost !== false) directories.push(join(home, 'Library', 'Logs', 'DiagnosticReports'))
  return directories
}

/** Newest first; entries without a usable timestamp last. */
export function sortCrashReports(entries) {
  const list = Array.isArray(entries) ? entries.filter((entry) => entry && typeof entry === 'object') : []
  return [...list].sort((left, right) => {
    const leftTime = Number(left.modifiedAt)
    const rightTime = Number(right.modifiedAt)
    const leftValid = Number.isFinite(leftTime)
    const rightValid = Number.isFinite(rightTime)
    if (leftValid !== rightValid) return leftValid ? -1 : 1
    if (leftValid && leftTime !== rightTime) return rightTime - leftTime
    return String(left.name ?? '').localeCompare(String(right.name ?? ''))
  })
}

function firstText(value) {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

/**
 * Parse crash-report metadata from an `.ips` JSON header or a legacy `.crash`
 * text header. The returned object never includes stack traces or paths.
 */
export function parseCrashReportMetadata(text) {
  const value = typeof text === 'string' ? text : ''
  const firstLine = value.split(/\r?\n/, 1)[0]?.trim() ?? ''
  if (firstLine.startsWith('{')) {
    try {
      const header = JSON.parse(firstLine)
      if (header && typeof header === 'object') {
        return {
          format: 'ips',
          appName: firstText(header.app_name) ?? firstText(header.name),
          version: firstText(header.app_version) ?? firstText(header.build_version),
          bundleId: firstText(header.bundleID) ?? firstText(header.bundle_id),
          timestamp: firstText(header.timestamp),
          osVersion: firstText(header.os_version),
          incidentId: firstText(header.incident_id),
          bugType: header.bug_type !== undefined && header.bug_type !== null ? String(header.bug_type) : undefined,
          exceptionType: undefined,
        }
      }
    } catch {
      /* fall through to the legacy header parser */
    }
  }
  const fields = {}
  for (const line of value.split(/\r?\n/).slice(0, 80)) {
    const match = /^([A-Za-z][A-Za-z0-9 _/-]*):\s*(.+)$/.exec(line)
    if (match) fields[match[1].trim()] = match[2].trim()
  }
  const pick = (...names) => {
    for (const name of names) {
      if (typeof fields[name] === 'string' && fields[name].length > 0) return fields[name]
    }
    return undefined
  }
  return {
    format: Object.keys(fields).length > 0 ? 'crash' : 'unknown',
    appName: (pick('Process', 'Process Name') ?? '').replace(/\s*\[\d+\]\s*$/, '') || undefined,
    version: pick('Version'),
    bundleId: pick('Identifier', 'Bundle ID'),
    timestamp: pick('Date/Time', 'Date'),
    osVersion: pick('OS Version'),
    incidentId: pick('Incident Identifier'),
    bugType: undefined,
    exceptionType: pick('Exception Type'),
  }
}

/* ------------------------------------------------------------------------- *
 * Command-backed / filesystem-backed operations
 * ------------------------------------------------------------------------- */

function failureReason(result) {
  if (result.spawnError) return `could not start \`${result.command}\`: ${result.spawnError}`
  if (result.timedOut) return `\`${result.command}\` timed out`
  if (result.cancelled) return `\`${result.command}\` was cancelled`
  const detail = [result.stderr, result.stdout]
    .map((part) => (typeof part === 'string' ? part.trim() : ''))
    .filter((part) => part.length > 0)
    .join('\n')
  return detail || `\`${result.command}\` exited ${result.exitCode}`
}

/**
 * Run one `log show` against a simulator.
 *
 * @param {Function} runner command executor from `lib/runner.js`.
 * @param {{ udid: string, name?: string }} device resolved simulator.
 * @param {object} [options] `{ cwd, signal, window, predicate, timeoutMs }`.
 */
export async function showLogs(runner, device, options = {}) {
  const udid = device && typeof device.udid === 'string' ? device.udid.trim() : ''
  if (udid.length === 0) return { ok: false, window: options.window, predicate: options.predicate, error: 'A simulator device is required for `log show`.' }
  const window = options.window ?? DEFAULT_LOG_WINDOW
  const predicate = options.predicate
  const level = normalizeLogLevel(options.level)
  const argv = buildLogShowArgv({ udid, window, predicate, level })
  const result = await runner(argv, {
    cwd: options.cwd,
    signal: options.signal,
    timeoutMs: options.timeoutMs ?? 120000,
    label: `simctl log show ${device.name ?? udid}`,
  })
  if (!result.ok) {
    return {
      ok: false,
      window,
      predicate,
      level,
      command: result.command,
      exitCode: result.exitCode,
      timedOut: result.timedOut,
      cancelled: result.cancelled,
      durationMs: result.durationMs,
      error: failureReason(result),
    }
  }
  return {
    ok: true,
    window,
    predicate,
    level,
    command: result.command,
    exitCode: 0,
    durationMs: result.durationMs,
    output: typeof result.stdout === 'string' ? result.stdout : '',
    outputTruncated: Boolean(result.stdoutTruncated),
  }
}

/**
 * Stream unified logs for a bounded window.
 *
 * `log stream` never exits by itself, so the runner's deadline is the stop
 * condition: a timeout with captured output is the expected success path, not
 * an error. The app is not killed; only the stream process is.
 *
 * @param {Function} runner command executor from `lib/runner.js`.
 * @param {{ udid: string, name?: string }} device resolved simulator.
 * @param {object} [options] cwd, signal, predicate, level, durationMs, maxLines.
 */
export async function streamLogs(runner, device, options = {}) {
  const udid = device && typeof device.udid === 'string' ? device.udid.trim() : ''
  if (udid.length === 0) {
    return { ok: false, durationMs: options.durationMs, error: 'A simulator device is required for `log stream`.' }
  }
  const requested = Number(options.durationMs)
  const durationMs = Number.isFinite(requested) ? Math.min(MAX_STREAM_MS, Math.max(500, Math.trunc(requested))) : DEFAULT_STREAM_MS
  const level = normalizeLogLevel(options.level, 'debug')
  const predicate = typeof options.predicate === 'string' && options.predicate.trim().length > 0 ? options.predicate.trim() : undefined
  const argv = buildLogStreamArgv({ udid, predicate, level })
  const result = await runner(argv, {
    cwd: options.cwd,
    signal: options.signal,
    timeoutMs: durationMs + 5000,
    label: `simctl log stream ${device.name ?? udid}`,
  })
  const cancelled = Boolean(result.cancelled)
  const stoppedByDuration = Boolean(result.timedOut)
  const ok = !result.spawnError && !cancelled && (result.ok || stoppedByDuration)
  const stdout = typeof result.stdout === 'string' ? result.stdout : ''
  const stderr = typeof result.stderr === 'string' ? result.stderr : ''
  const raw = stdout.length > 0 ? stdout : stderr
  return {
    ok,
    durationMs,
    level,
    predicate,
    command: result.command,
    exitCode: result.exitCode,
    timedOut: stoppedByDuration,
    stoppedByDuration,
    cancelled,
    output: formatStreamOutput(raw),
    raw,
    outputTruncated: Boolean(result.stdoutTruncated || result.stderrTruncated),
    error: ok ? undefined : failureReason(result),
  }
}

/**
 * Render `log stream --style ndjson` as one compact line per event.
 *
 * Plain text (a failed command, an older OS) is returned unchanged so the
 * caller still sees the diagnostic. The parser is intentionally forgiving:
 * the stream's first line is a human "Filtering the log data..." banner.
 */
export function formatStreamOutput(text) {
  const value = typeof text === 'string' ? text : ''
  if (value.trim().length === 0) return ''
  const rows = []
  for (const line of value.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('{')) continue
    try {
      const event = JSON.parse(trimmed)
      const message = typeof event.eventMessage === 'string' ? event.eventMessage : typeof event.formatString === 'string' ? event.formatString : ''
      if (message.length === 0) continue
      const time = typeof event.timestamp === 'string' ? event.timestamp : ''
      const process = typeof event.processImagePath === 'string' ? event.processImagePath.split('/').pop() : ''
      const subsystem = typeof event.subsystem === 'string' && event.subsystem.length > 0 ? event.subsystem : ''
      const category = typeof event.category === 'string' && event.category.length > 0 ? event.category : ''
      const tag = subsystem.length > 0 ? `[${subsystem}${category ? `:${category}` : ''}]` : ''
      rows.push([time, process, tag, message].filter((part) => typeof part === 'string' && part.length > 0).join(' '))
    } catch {
      /* skip malformed lines */
    }
  }
  return rows.length > 0 ? rows.join('\n') : value
}

/**
 * List `.ips`/`.crash` reports from the given directories, newest first.
 * Missing or unreadable directories are reported, not fatal.
 */
export async function listCrashReports(directories, options = {}) {
  const limit = clampLimit(options.limit, DEFAULT_CRASH_LIMIT, 1, MAX_CRASH_LIMIT)
  const reports = []
  const scanned = []
  const seenDirectories = new Set()
  const maxEntries = Number.isFinite(options.maxEntries) ? Math.max(1, Math.trunc(options.maxEntries)) : 5000
  let visited = 0

  async function walk(directory, depth, state) {
    if (visited >= maxEntries) return
    let entries
    try {
      entries = await readdir(directory, { withFileTypes: true })
      state.exists = true
    } catch {
      return
    }
    for (const entry of entries) {
      if (visited >= maxEntries) return
      visited += 1
      const file = join(directory, entry.name)
      if (entry.isDirectory()) {
        if (depth < 3) await walk(file, depth + 1, state)
        continue
      }
      if (!entry.isFile() || !isCrashReportName(entry.name)) continue
      let info
      try {
        info = await stat(file)
      } catch {
        continue
      }
      if (!info.isFile()) continue
      state.count += 1
      reports.push({
        name: entry.name,
        path: file,
        directory,
        modifiedAt: info.mtimeMs,
        modified: new Date(info.mtimeMs).toISOString(),
        size: info.size,
      })
    }
  }

  for (const rawDirectory of Array.isArray(directories) ? directories : []) {
    const directory = typeof rawDirectory === 'string' ? rawDirectory.trim() : ''
    if (directory.length === 0 || seenDirectories.has(directory)) continue
    seenDirectories.add(directory)
    const state = { exists: false, count: 0 }
    await walk(directory, 0, state)
    scanned.push({ directory, exists: state.exists, count: state.count })
  }
  const sorted = sortCrashReports(reports)
  return {
    reports: sorted.slice(0, limit),
    total: sorted.length,
    scanned,
    truncated: sorted.length > limit,
  }
}

/** Read one crash report (a bounded prefix) plus its parsed header. */
export async function readCrashReport(file, options = {}) {
  const path = typeof file === 'string' ? file.trim() : ''
  if (path.length === 0) return { ok: false, error: 'A crash report path is required.' }
  const maxBytes = Number.isFinite(options.maxBytes) ? options.maxBytes : MAX_CRASH_READ_BYTES
  try {
    const info = await stat(path)
    const buffer = await readFile(path)
    const truncated = buffer.length > maxBytes
    const text = buffer.subarray(0, maxBytes).toString('utf8')
    return {
      ok: true,
      path,
      size: info.size,
      modified: new Date(info.mtimeMs).toISOString(),
      modifiedAt: info.mtimeMs,
      truncated,
      metadata: parseCrashReportMetadata(text),
      text,
    }
  } catch (error) {
    return { ok: false, path, error: `Could not read ${path}: ${errorMessage(error)}` }
  }
}

function clampLimit(value, fallback, min, max) {
  const number = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(number)))
}
