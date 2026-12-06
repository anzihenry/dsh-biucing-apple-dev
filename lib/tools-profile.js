/**
 * `apple_dev_performance_profile`: xctrace recordings and text call trees.
 *
 * Actions: templates, record (host/simulator/device, attach/launch/all),
 * toc, show (call tree / summary / list), traces. Recordings are gated by an
 * Instruments preflight so a filesystem sandbox failure is reported as such.
 */
import { mkdir, stat } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { clip, errorMessage, formatDuration, indent, plural, renderText, tailLines } from './format.js'
import { platformProblem, resolveUserPath, saveLog, sessionDirectory } from './runner.js'
import {
  MAX_RECORD_SECONDS,
  PROFILE_ACTIONS,
  PROFILE_DETAIL_KINDS,
  buildExportArgv,
  buildInstrumentsArgv,
  buildRecordArgv,
  buildShowArgv,
  buildTemplatesArgv,
  buildTocArgv,
  compareTocs,
  countInstruments,
  listTraces,
  looksLikeAnalysisCoreFailure,
  normalizeTimeLimit,
  parseTemplates,
  parseTocMarkdown,
} from './profile.js'

const DEFAULT_TIME_LIMIT = '10s'
const SANDBOX_HINT =
  'Instruments analysis core could not start: it creates its own directory under DARWIN_USER_TEMP_DIR, which a workspace-write filesystem sandbox blocks. Run this tool through the plugin subprocess (already the normal path), or switch the session permission preset to Auto / Full access, then retry.'

function text(value, fallback = '') {
  return typeof value === 'string' ? value : fallback
}

function number(value, fallback) {
  const parsed = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(parsed) ? parsed : fallback
}

function stringList(value) {
  return Array.isArray(value) ? value.filter((item) => typeof item === 'string') : []
}

function timestamp() {
  return new Date().toISOString().replace(/[:.]/g, '-')
}

function slug(value) {
  return String(value || 'trace').replace(/[^\w.-]+/g, '-')
}

/** Seconds encoded in a time-limit string, for the command timeout. */
function limitSeconds(limit) {
  const match = /^(\d+(?:\.\d+)?)(ms|s|m|h)$/i.exec(limit || '')
  if (!match) return 10
  const amount = Number(match[1])
  const unit = match[2].toLowerCase()
  return amount * (unit === 'ms' ? 0.001 : unit === 'm' ? 60 : unit === 'h' ? 3600 : 1)
}

/** Text report for `apple_dev_performance_profile`. */
export function formatProfileReport(value) {
  if (!value || typeof value !== 'object') return 'No profiling result was returned.'
  const action = text(value.action, 'profile')
  if (value.error && value.ok === false && !value.text) return `Profile ${action} failed: ${value.error}`
  const lines = [`Performance ${action}`]
  if (value.trace) lines.push(`Trace: ${value.trace}`)
  if (action === 'templates') {
    const templates = Array.isArray(value.templates) ? value.templates : []
    lines.push(`${plural(templates.length, 'template')} available`)
    if (value.instruments !== undefined) lines.push(`Instruments: ${value.instruments}`)
    for (const name of templates) lines.push(`- ${name}`)
  } else if (action === 'traces') {
    const traces = Array.isArray(value.traces) ? value.traces : []
    lines.push(`${plural(traces.length, 'trace')} in ${value.directory || 'the trace directory'}`)
    for (const trace of traces) lines.push(`- ${trace.name} · ${trace.modified}`)
  } else if (action === 'record') {
    lines.push(`Result: ${value.ok ? 'recorded' : 'failed'}${typeof value.durationMs === 'number' ? ` in ${formatDuration(value.durationMs)}` : ''}`)
    if (value.template) lines.push(`Template: ${value.template}${value.device ? ` · ${value.device}` : ''}`)
    if (value.target) lines.push(`Target: ${value.target}`)
    if (value.instruments !== undefined) lines.push(`Instruments: ${value.instruments}`)
    if (value.output) lines.push('', value.output)
  } else if (action === 'toc') {
    const tracks = Array.isArray(value.tracks) ? value.tracks : []
    lines.push(`${plural(tracks.length, 'track')}`)
    for (const track of tracks) {
      lines.push(`- ${track.name}`)
      for (const detail of track.details) lines.push(`  [${detail.kind}] ${detail.name}${detail.schema ? ` (${detail.schema})` : ''}`)
    }
  } else if (action === 'show') {
    if (value.track) lines.push(`${value.track} · ${value.kind} · ${value.detail}${value.format ? ` (${value.format})` : ''}`)
    if (value.text) lines.push('', value.text)
  } else if (action === 'export') {
    lines.push(`Output: ${value.output || 'not written'}`)
    if (Number.isFinite(value.bytes)) lines.push(`Size: ${value.bytes} bytes`)
    if (value.xpath) lines.push(`XPath: ${value.xpath}`)
    if (value.toc) lines.push('Mode: table of contents')
  } else if (action === 'compare') {
    lines.push(`Tracks: ${value.comparison?.trackCountBefore ?? '?'} → ${value.comparison?.trackCountAfter ?? '?'}`)
    lines.push(`Identical: ${value.comparison?.identical ? 'yes' : 'no'}`)
    for (const track of (value.comparison?.tracksAdded || []).slice(0, 20)) lines.push(`- added track: ${track}`)
    for (const track of (value.comparison?.tracksRemoved || []).slice(0, 20)) lines.push(`- removed track: ${track}`)
    for (const detail of (value.comparison?.detailsAdded || []).slice(0, 20)) lines.push(`- added detail: ${detail.track} / [${detail.kind}] ${detail.name}`)
    for (const detail of (value.comparison?.detailsRemoved || []).slice(0, 20)) lines.push(`- removed detail: ${detail.track} / [${detail.kind}] ${detail.name}`)
  }
  if (value.error) lines.push(`Error: ${value.error}`)
  if (value.hint) lines.push(`Hint: ${value.hint}`)
  return clip(lines.join('\n'))
}

/** Resolve a trace path from an explicit value or the newest trace. */
async function resolveTrace(cwd, config, requested) {
  const name = text(requested).trim()
  if (name.length > 0) {
    const resolved = resolveUserPath(cwd, name)
    const info = await stat(resolved).catch(() => undefined)
    if (!info || !info.isDirectory()) throw new Error(`Trace not found: ${resolved}`)
    return resolved
  }
  const root = resolveUserPath(cwd, config.traceDirectory || '.apple-dev/traces')
  const traces = await listTraces(root, { limit: 1 })
  if (traces.length === 0) throw new Error(`No .trace bundles under ${root}; run action=record first.`)
  return traces[0].path
}

function createProfileTool(ctx, config, runner) {
  return {
    name: 'apple_dev_performance_profile',
    description:
      'Record and inspect performance traces with xctrace/Instruments. Actions: templates (available templates and instrument count), record (host, simulator or paired device; target via attach pid/name, launch a command/app, or all_processes; bounded by time_limit), toc (tracks and detail names of a trace), show (call tree / summary / list as text or markdown; summaries are text-only), traces (recent .trace bundles), export (write the TOC, an XPath selection, or the default XML), and compare (diff the track/detail TOC of two trace bundles). SIP-protected Apple binaries cannot be attached. Recordings need a working Instruments analysis core: under a workspace-write filesystem sandbox the preflight reports that explicitly.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: PROFILE_ACTIONS, description: 'templates, record, toc, show, traces, export or compare.' },
        template: { type: 'string', description: 'Template name for record, e.g. "Time Profiler", "Allocations", "App Launch", "Animation Hitches".' },
        device: { type: 'string', description: 'Simulator UDID/name or paired device name/UDID; empty records on this Mac.' },
        attach: { type: 'string', description: 'Record target: pid or process name to attach to (must already run).' },
        launch: { type: 'string', description: 'Record target: path to a command or app to launch and profile.' },
        args: { type: 'array', items: { type: 'string' }, description: 'Arguments passed after --launch -- <command>.' },
        all_processes: { type: 'boolean', description: 'Record target: profile all processes instead of one.' },
        time_limit: { type: 'string', description: `Recording length (default ${DEFAULT_TIME_LIMIT}, max ${MAX_RECORD_SECONDS}s): 500ms, 10s, 2m.` },
        output: { type: 'string', description: 'Trace output path (default .apple-dev/traces/<template>-<time>.trace).' },
        trace: { type: 'string', description: 'For toc/show/export: .trace path (default the newest trace under traceDirectory). For compare: the baseline trace.' },
        compare_trace: { type: 'string', description: 'For compare: the candidate .trace path to compare against `trace`.' },
        export_path: { type: 'string', description: 'For export: output path (default .apple-dev/traces/<trace>-export.xml).' },
        xpath: { type: 'string', description: 'For export: XPath query selecting the data to export (cannot combine with toc).' },
        toc: { type: 'boolean', description: 'For export: export the table of contents instead of the default XML.' },
        har: { type: 'boolean', description: 'For export: write an HTTP Archive instead of XML.' },
        track: { type: 'string', description: 'For show: track title from action=toc, e.g. "Time Profiler".' },
        detail_kind: { type: 'string', enum: PROFILE_DETAIL_KINDS, description: 'For show: calltree, summary or list.' },
        detail: { type: 'string', description: 'For show: detail name from action=toc, e.g. "Profile" or "Summary: CPU Usage".' },
        format: { type: 'string', enum: ['markdown', 'text'], description: 'For show: output format (default markdown; summaries are always text).' },
        sort: { type: 'string', description: 'For show + calltree: column to sort by, e.g. "Weight".' },
        duration: { type: 'string', description: 'For show: restrict to a duration from the start, e.g. 2s.' },
        limit: { type: 'integer', description: 'For traces: number of recent traces to list (default 20, max 100).' },
        timeout_ms: { type: 'number', description: 'Command timeout; recordings default to time_limit + 2 minutes.' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => renderText(formatProfileReport(value)),
    },
    timeoutMs: 900000,
    async execute(args, exec) {
      const input = args && typeof args === 'object' ? args : {}
      const problem = platformProblem()
      if (problem) return { tool: 'apple_dev_performance_profile', ok: false, error: problem }
      const action = text(input.action)
      if (!PROFILE_ACTIONS.includes(action)) throw new Error(`action must be one of: ${PROFILE_ACTIONS.join(', ')}`)
      const cwd = sessionDirectory(ctx, exec)
      const signal = exec.signal
      const startedAt = Date.now()
      const report = { tool: 'apple_dev_performance_profile', action, ok: false }

      try {
        if (action === 'templates') {
          const result = await runner(buildTemplatesArgv(), { signal, timeoutMs: 60000 })
          const templates = parseTemplates(result.stdout)
          const probe = await runner(buildInstrumentsArgv(), { signal, timeoutMs: 60000 }).catch(() => undefined)
          const instruments = probe ? countInstruments(probe.stdout) : 0
          const sandboxed = !result.ok || instruments === 0
          return {
            ...report,
            ok: result.ok,
            templates,
            instruments,
            ...(sandboxed ? { hint: SANDBOX_HINT } : {}),
            ...(result.ok ? {} : { error: clip(result.stderr.trim() || result.stdout.trim(), 800) }),
            durationMs: Date.now() - startedAt,
          }
        }

        if (action === 'traces') {
          const directory = resolveUserPath(cwd, config.traceDirectory || '.apple-dev/traces')
          const traces = await listTraces(directory, { limit: number(input.limit, 20) })
          return { ...report, ok: true, directory, traces, durationMs: Date.now() - startedAt }
        }

        if (action === 'record') {
          const template = text(input.template).trim()
          if (template.length === 0) throw new Error('template is required for record (see action=templates).')
          const timeLimit = normalizeTimeLimit(input.time_limit === undefined ? DEFAULT_TIME_LIMIT : input.time_limit)
          const suffix = Math.random().toString(36).slice(2, 8)
          const output = resolveUserPath(cwd, text(input.output).trim() || join(config.traceDirectory || '.apple-dev/traces', `${slug(template)}-${timestamp()}-${suffix}.trace`))
          const existing = await stat(output).catch(() => undefined)
          if (existing) throw new Error(`Trace already exists: ${output}`)
          await mkdir(dirname(output), { recursive: true })

          const preflight = await runner(buildInstrumentsArgv(), { signal, timeoutMs: 60000 })
          const instruments = countInstruments(preflight.stdout)
          if (!preflight.ok || instruments === 0) {
            return {
              ...report,
              ok: false,
              instruments,
              error: 'xctrace cannot initialize its Instruments analysis core.',
              hint: SANDBOX_HINT,
              diagnostics: {
                instruments,
                stderr: clip(preflight.stderr.trim(), 400),
              },
              durationMs: Date.now() - startedAt,
            }
          }

          const argv = buildRecordArgv({
            template,
            timeLimit,
            output,
            device: text(input.device).trim() || undefined,
            attach: text(input.attach).trim() || undefined,
            launch: text(input.launch).trim() || undefined,
            args: stringList(input.args),
            allProcesses: input.all_processes === true,
          })
          const timeoutMs = number(input.timeout_ms, Math.round(limitSeconds(timeLimit) * 1000) + 120000)
          const result = await runner(argv, { signal, timeoutMs })
          const logPath = await saveLog(cwd, config.logDirectory, `profile-${slug(template)}`, result)
          const fullText = `${result.stdout}\n${result.stderr}`.trim()
          const outputText = clip(tailLines(fullText, 20), 3000)
          // xctrace can exit non-zero after the time limit even when the trace
          // was finalized. Treat a saved .trace as success unless xctrace also
          // reported attach/Run Issues errors (e.g. an SIP-protected target).
          const traceInfo = await stat(output).catch(() => undefined)
          const traceSaved = Boolean(traceInfo && traceInfo.isDirectory())
          const runIssues = /Run issues were detected|Recording failed with errors|Failed to attach|marked restricted and cannot be traced/i.test(fullText)
          const failed = runIssues || !traceSaved
          const coreFailure = failed && looksLikeAnalysisCoreFailure(fullText)
          return {
            ...report,
            ok: !failed,
            trace: output,
            traceSaved,
            template,
            device: text(input.device).trim() || 'host',
            target: text(input.attach).trim() ? `attach ${text(input.attach).trim()}`
              : text(input.launch).trim() ? `launch ${text(input.launch).trim()}`
                : 'all processes',
            instruments,
            durationMs: result.durationMs,
            ...(logPath ? { logPath } : {}),
            ...(outputText ? { output: outputText } : {}),
            ...(coreFailure ? { hint: SANDBOX_HINT } : {}),
            ...(failed ? { error: clip(runIssues ? fullText : (result.stderr.trim() || result.stdout.trim() || 'xctrace did not produce a .trace bundle.'), 1200) } : {}),
          }
        }

        if (action === 'export') {
          const trace = await resolveTrace(cwd, config, input.trace)
          const toc = input.toc === true
          const xpath = text(input.xpath).trim()
          const suffix = input.har === true ? '-export.har' : toc ? '-toc.xml' : '-export.xml'
          const defaultName = basename(trace).replace(/\.trace$/, '') + suffix
          const output = resolveUserPath(cwd, text(input.export_path).trim() || join(config.traceDirectory || '.apple-dev/traces', defaultName))
          const existing = await stat(output).catch(() => undefined)
          if (existing) throw new Error('Export already exists: ' + output)
          await mkdir(dirname(output), { recursive: true })
          const argv = buildExportArgv(trace, { output, toc, xpath: xpath.length > 0 ? xpath : undefined, har: input.har === true })
          const result = await runner(argv, { signal, timeoutMs: number(input.timeout_ms, 300000) })
          const logPath = await saveLog(cwd, config.logDirectory, 'profile-export', result)
          if (!result.ok) {
            return {
              ...report,
              ok: false,
              trace,
              output,
              error: clip(result.stderr.trim() || result.stdout.trim(), 1200),
              ...(logPath ? { logPath } : {}),
              ...(looksLikeAnalysisCoreFailure(result.stdout + '\n' + result.stderr) ? { hint: SANDBOX_HINT } : {}),
            }
          }
          const info = await stat(output).catch(() => undefined)
          return {
            ...report,
            ok: Boolean(info),
            trace,
            output,
            toc,
            xpath: xpath || undefined,
            bytes: info ? info.size : undefined,
            ...(info ? {} : { error: 'xctrace reported success but no export file appeared.' }),
            ...(logPath ? { logPath } : {}),
            durationMs: Date.now() - startedAt,
          }
        }

        if (action === 'compare') {
          const baseline = await resolveTrace(cwd, config, input.trace)
          const candidateInput = text(input.compare_trace).trim()
          if (candidateInput.length === 0) throw new Error('compare_trace is required for compare.')
          const candidate = await resolveTrace(cwd, config, candidateInput)
          if (baseline === candidate) throw new Error('compare needs two different .trace bundles.')
          const left = await runner(buildTocArgv(baseline, { format: 'markdown' }), { signal, timeoutMs: number(input.timeout_ms, 180000) })
          const right = await runner(buildTocArgv(candidate, { format: 'markdown' }), { signal, timeoutMs: number(input.timeout_ms, 180000) })
          if (!left.ok || !right.ok) {
            return {
              ...report,
              ok: false,
              trace: baseline,
              compareTrace: candidate,
              error: clip((left.ok ? '' : left.stderr + left.stdout) + '\n' + (right.ok ? '' : right.stderr + right.stdout), 1200),
              ...(looksLikeAnalysisCoreFailure(left.stdout + '\n' + right.stdout) ? { hint: SANDBOX_HINT } : {}),
            }
          }
          const comparison = compareTocs(parseTocMarkdown(left.stdout), parseTocMarkdown(right.stdout))
          return {
            ...report,
            ok: true,
            trace: baseline,
            compareTrace: candidate,
            comparison,
            durationMs: Date.now() - startedAt,
          }
        }

        const trace = await resolveTrace(cwd, config, input.trace)

        if (action === 'toc') {
          const result = await runner(buildTocArgv(trace, { format: 'markdown' }), { signal, timeoutMs: number(input.timeout_ms, 180000) })
          if (!result.ok) {
            return {
              ...report,
              ok: false,
              trace,
              error: clip(result.stderr.trim() || result.stdout.trim(), 1200),
              ...(looksLikeAnalysisCoreFailure(`${result.stdout}\n${result.stderr}`) ? { hint: SANDBOX_HINT } : {}),
            }
          }
          const tracks = parseTocMarkdown(result.stdout)
          return { ...report, ok: true, trace, tracks, durationMs: Date.now() - startedAt }
        }

        // show
        const kind = text(input.detail_kind, 'calltree')
        const argv = buildShowArgv(trace, {
          track: input.track,
          kind,
          detail: input.detail,
          format: text(input.format, 'markdown'),
          sort: input.sort,
          duration: input.duration,
        })
        const result = await runner(argv, { signal, timeoutMs: number(input.timeout_ms, 180000) })
        const body = `${result.stdout}\n${result.stderr}`.trim()
        if (!result.ok) {
          return {
            ...report,
            ok: false,
            trace,
            error: clip(body, 1200),
            ...(looksLikeAnalysisCoreFailure(body) ? { hint: SANDBOX_HINT } : {}),
          }
        }
        return {
          ...report,
          ok: true,
          trace,
          track: text(input.track),
          kind,
          detail: text(input.detail),
          format: kind === 'summary' ? 'text' : text(input.format, 'markdown'),
          text: clip(body, 20000),
          durationMs: Date.now() - startedAt,
        }
      } catch (error) {
        return { ...report, ok: false, error: errorMessage(error), durationMs: Date.now() - startedAt }
      }
    },
    presentCall: (args) => ({ card: 'terminal', title: `Profile: ${args && typeof args === 'object' ? text(args.action, 'templates') : 'templates'}` }),
    presentResult: (_args, result) => ({
      card: 'terminal',
      title: result && result.ok ? 'Performance profile' : 'Performance profile failed',
      output: clip(formatProfileReport(result), 5000),
      exitCode: result && result.ok ? 0 : 1,
    }),
  }
}

export function createProfileTools(ctx, config, runner) {
  return [createProfileTool(ctx, config, runner)]
}
