/**
 * xctrace plumbing: template listing, recordings, and text/markdown details.
 *
 * Xcode 27's `xctrace` can emit call trees and summaries as markdown/text, so
 * no `.trace` binary or XML parsing is needed here. One xctrace constraint is
 * environmental: the Instruments analysis core creates its own directory under
 * `$DARWIN_USER_TEMP_DIR`, so a filesystem sandbox (workspace-write) makes the
 * recording assert — the tool reports that explicitly instead of hiding it.
 */
import { readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'

/** Actions accepted by the profiling tool. */
export const PROFILE_ACTIONS = ['templates', 'record', 'toc', 'show', 'traces', 'export', 'compare']

/** Detail kinds `xctrace show` accepts. */
export const PROFILE_DETAIL_KINDS = ['calltree', 'summary', 'list']

/** Longest recording this tool allows (seconds). */
export const MAX_RECORD_SECONDS = 600

/** argv for `xctrace list templates`. */
export function buildTemplatesArgv() {
  return ['xcrun', 'xctrace', 'list', 'templates']
}

/** argv for the Instruments preflight probe. */
export function buildInstrumentsArgv() {
  return ['xcrun', 'xctrace', 'list', 'instruments']
}

/**
 * Parse `xctrace list templates` output into names.
 * @param {string} text stdout.
 * @returns {string[]} template names in listing order.
 */
export function parseTemplates(text) {
  const names = []
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim()
    if (line.length === 0 || line.startsWith('=') || line.startsWith('*')) continue
    names.push(line)
  }
  return names
}

/**
 * Count instruments in `xctrace list instruments` output.
 * @param {string} text stdout.
 * @returns {number} instrument rows (0 when the analysis core is unavailable).
 */
export function countInstruments(text) {
  const rows = String(text || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('=') && !/^No instruments found/i.test(line))
  return rows.length
}

/**
 * Validate a `--time-limit` value and return it normalized.
 * @param {unknown} value e.g. "10s", "1500ms", "2m".
 * @returns {string} normalized value.
 */
export function normalizeTimeLimit(value) {
  const text = typeof value === 'string' ? value.trim() : value === undefined || value === null ? '' : String(value).trim()
  const chosen = text.length > 0 ? text : '10s'
  const match = /^(\d+(?:\.\d+)?)(ms|s|m|h)$/i.exec(chosen)
  if (!match) throw new Error('time_limit must look like 500ms, 10s, 2m or 1h.')
  const amount = Number(match[1])
  const unit = match[2].toLowerCase()
  const seconds = amount * (unit === 'ms' ? 0.001 : unit === 'm' ? 60 : unit === 'h' ? 3600 : 1)
  if (!Number.isFinite(seconds) || seconds <= 0) throw new Error('time_limit must be positive.')
  if (seconds > MAX_RECORD_SECONDS) throw new Error(`time_limit is capped at ${MAX_RECORD_SECONDS}s per recording.`)
  return `${amount}${unit}`
}

/**
 * argv for `xctrace record`.
 *
 * Exactly one target is required: attach, launch, or all-processes.
 *
 * @param {object} options template, timeLimit, output, device, attach, launch, args, allProcesses.
 * @returns {string[]} argv.
 */
export function buildRecordArgv({ template, timeLimit = '10s', output, device, attach, launch, args = [], allProcesses = false } = {}) {
  const name = typeof template === 'string' ? template.trim() : ''
  if (name.length === 0) throw new Error('template is required for record.')
  const argv = ['xcrun', 'xctrace', 'record', '--template', name, '--time-limit', normalizeTimeLimit(timeLimit), '--output', String(output)]
  const selector = typeof device === 'string' ? device.trim() : ''
  if (selector.length > 0) argv.push('--device', selector)
  const targets = [typeof attach === 'string' && attach.trim().length > 0, typeof launch === 'string' && launch.trim().length > 0, allProcesses === true].filter(Boolean)
  if (targets.length !== 1) {
    throw new Error('record needs exactly one target: attach (pid or process name), launch (path/command), or all_processes.')
  }
  if (typeof attach === 'string' && attach.trim().length > 0) {
    argv.push('--attach', attach.trim())
  } else if (typeof launch === 'string' && launch.trim().length > 0) {
    argv.push('--launch', '--', launch.trim(), ...(Array.isArray(args) ? args.map(String) : []))
  } else {
    argv.push('--all-processes')
  }
  return argv
}

/** argv for `xctrace toc`. */
export function buildTocArgv(trace, { format = 'markdown' } = {}) {
  return ['xcrun', 'xctrace', 'toc', String(trace), '--format', format]
}

/**
 * argv for `xctrace export`.
 *
 * `--toc` and `--xpath` are mutually exclusive; export without either writes
 * the default XML document.
 */
export function buildExportArgv(trace, { output, toc = false, xpath, har = false, template, instrument, package: instrumentPackage } = {}) {
  const input = typeof trace === 'string' ? trace.trim() : ''
  if (input.length === 0) throw new Error('A .trace path is required for export.')
  const query = typeof xpath === 'string' ? xpath.trim() : ''
  if (toc && query.length > 0) throw new Error('`toc` and `xpath` cannot be combined for xctrace export.')
  const argv = ['xcrun', 'xctrace', 'export', '--input', input]
  if (toc) argv.push('--toc')
  else if (query.length > 0) argv.push('--xpath', query)
  if (har) argv.push('--har')
  if (typeof template === 'string' && template.trim().length > 0) argv.push('--template', template.trim())
  if (typeof instrument === 'string' && instrument.trim().length > 0) argv.push('--instrument', instrument.trim())
  if (typeof instrumentPackage === 'string' && instrumentPackage.trim().length > 0) argv.push('--package', instrumentPackage.trim())
  const destination = typeof output === 'string' ? output.trim() : ''
  if (destination.length > 0) argv.push('--output', destination)
  return argv
}

/**
 * Compare two TOCs by track name and detail (kind + name).
 *
 * @param {Array<object>} left baseline tracks from parseTocMarkdown.
 * @param {Array<object>} right candidate tracks.
 * @returns {object} added/removed tracks and details.
 */
export function compareTocs(left, right) {
  const index = (tracks) => {
    const map = new Map()
    for (const track of Array.isArray(tracks) ? tracks : []) {
      const name = typeof track.name === 'string' ? track.name : ''
      if (name.length === 0) continue
      const details = new Map()
      for (const detail of Array.isArray(track.details) ? track.details : []) {
        const key = `${detail.kind || '?'}\u0000${detail.name || ''}`
        details.set(key, detail)
      }
      map.set(name, details)
    }
    return map
  }
  const before = index(left)
  const after = index(right)
  const tracksAdded = [...after.keys()].filter((name) => !before.has(name))
  const tracksRemoved = [...before.keys()].filter((name) => !after.has(name))
  const detailsAdded = []
  const detailsRemoved = []
  for (const [name, details] of after) {
    const previous = before.get(name)
    if (!previous) continue
    for (const [key, detail] of details) {
      if (!previous.has(key)) detailsAdded.push({ track: name, kind: detail.kind, name: detail.name })
    }
  }
  for (const [name, details] of before) {
    const next = after.get(name)
    if (!next) continue
    for (const [key, detail] of details) {
      if (!next.has(key)) detailsRemoved.push({ track: name, kind: detail.kind, name: detail.name })
    }
  }
  return {
    trackCountBefore: before.size,
    trackCountAfter: after.size,
    tracksAdded,
    tracksRemoved,
    detailsAdded,
    detailsRemoved,
    identical: tracksAdded.length === 0 && tracksRemoved.length === 0 && detailsAdded.length === 0 && detailsRemoved.length === 0,
  }
}

/** argv for `xctrace show`. */
export function buildShowArgv(trace, { track, kind, detail, format = 'markdown', sort, duration } = {}) {
  const trackName = typeof track === 'string' ? track.trim() : ''
  const detailName = typeof detail === 'string' ? detail.trim() : ''
  if (trackName.length === 0) throw new Error('track is required for show (see action=toc).')
  if (!PROFILE_DETAIL_KINDS.includes(kind)) throw new Error(`detail_kind must be one of: ${PROFILE_DETAIL_KINDS.join(', ')}.`)
  if (detailName.length === 0) throw new Error('detail is required for show (see action=toc).')
  // `xctrace show --summary` rejects markdown; summaries stay text.
  const chosenFormat = kind === 'summary' ? 'text' : format
  const argv = ['xcrun', 'xctrace', 'show', String(trace), '--track', trackName, `--${kind}`, detailName, '--format', chosenFormat]
  if (kind === 'calltree' && typeof sort === 'string' && sort.trim().length > 0) argv.push('--sort', sort.trim())
  if (typeof duration === 'string' && duration.trim().length > 0) argv.push('--duration', duration.trim())
  return argv
}

/**
 * Parse `xctrace toc --format markdown` into tracks and details.
 *
 * @param {string} text markdown TOC.
 * @returns {Array<{name: string, details: Array<{kind: string, name: string, schema?: string}>}>} tracks.
 */
export function parseTocMarkdown(text) {
  const tracks = []
  let current
  for (const raw of String(text || '').split(/\r?\n/)) {
    if (/^\s/.test(raw)) continue
    const track = /^##\s+(.+?)\s*$/.exec(raw.trim())
    if (track) {
      current = { name: track[1], details: [] }
      tracks.push(current)
      continue
    }
    const detail = /^-\s+\[([a-z]+)\]\s+(.+?)(?:\s+\(schema:\s*([^)]+)\))?\s*$/.exec(raw.trim())
    if (detail && current) {
      current.details.push({
        kind: detail[1],
        name: detail[2].trim(),
        ...(detail[3] ? { schema: detail[3].trim() } : {}),
      })
    }
  }
  return tracks
}

/**
 * Recent `.trace` bundles under a directory, newest first.
 * @param {string} directory trace root.
 * @param {{limit?: number}} [options] row cap.
 * @returns {Promise<Array<object>>} `{ name, path, modified, bytes }`.
 */
export async function listTraces(directory, { limit = 20 } = {}) {
  const entries = await readdir(directory, { withFileTypes: true }).catch(() => [])
  const traces = []
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.endsWith('.trace')) continue
    const info = await stat(join(directory, entry.name)).catch(() => undefined)
    if (!info) continue
    traces.push({
      name: entry.name,
      path: join(directory, entry.name),
      modified: info.mtime.toISOString(),
      bytes: info.size,
    })
  }
  traces.sort((left, right) => right.modified.localeCompare(left.modified))
  return traces.slice(0, Math.max(1, Math.min(100, Math.trunc(limit))))
}

/** True when xctrace failed because the analysis core could not start. */
export function looksLikeAnalysisCoreFailure(text) {
  const value = String(text || '')
  return /No instruments found|Instruments Analysis Core|XRAugmentationManager|resetAnalysisCoreForPreflight|Cannot create temporary directory/i.test(value)
}
