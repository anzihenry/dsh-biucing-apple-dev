/**
 * `apple_dev_test_results`: read an existing `.xcresult` bundle.
 *
 * `apple_dev_test` parses the run it just performed; this tool is for bundles
 * produced earlier (CI artifacts, a colleague's run, a failed test you want to
 * inspect without re-running). It shares `lib/xcresult.js` with the test tool,
 * so both surfaces report the same summary, failures, coverage and attachments.
 */
import { basename, dirname, join } from 'node:path'
import { clip, formatDuration, indent, plural, renderText } from './format.js'
import { platformProblem, resolveUserPath, sessionDirectory } from './runner.js'
import { readXcresult } from './xcresult.js'

const MAX_TEXT_CHARS = 14000

function text(value, fallback = '') {
  return typeof value === 'string' ? value : fallback
}

function boolean(value, fallback = false) {
  return typeof value === 'boolean' ? value : fallback
}

function clampInteger(value, fallback, min, max) {
  const parsed = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(parsed)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(parsed)))
}

export function stamp() {
  return new Date().toISOString().replace(/[:.]/g, '-')
}

function resultCounts(summary) {
  const bits = []
  if (Number.isFinite(summary.passedTests)) bits.push(plural(summary.passedTests, 'passed test'))
  if (Number.isFinite(summary.failedTests)) bits.push(plural(summary.failedTests, 'failed test'))
  if (Number.isFinite(summary.skippedTests) && summary.skippedTests > 0) bits.push(plural(summary.skippedTests, 'skipped test'))
  return bits.join(', ')
}

/** Model-facing text for one result bundle. */
export function formatXcresultReport(value) {
  const report = value && typeof value === 'object' ? value : {}
  const header = report.action === 'results' ? 'apple_dev_test_results' : 'Test result bundle'
  const parts = [header]
  if (typeof report.error === 'string' && report.error.length > 0) parts.push(`error: ${clip(report.error, 2000)}`)
  const summary = report.summary && typeof report.summary === 'object' ? report.summary : undefined
  if (summary) {
    const counts = resultCounts(summary)
    const duration = Number.isFinite(summary.durationMs) ? ` in ${formatDuration(summary.durationMs)}` : ''
    parts.push(`Result: ${summary.result || 'unknown'}${counts ? ` (${counts})` : ''}${duration}`)
    if (summary.title) parts.push(`Title: ${summary.title}`)
    if (summary.environment) parts.push(`Environment: ${summary.environment}`)
    const device = summary.device
    if (device && (device.name || device.platform)) {
      const os = device.platform || device.osVersion ? ` — ${[device.platform, device.osVersion].filter(Boolean).join(' ')}` : ''
      parts.push(`Device: ${device.name || device.id || 'unknown'}${os}`)
    }
    if (summary.testPlan && summary.testPlan.name) parts.push(`Test plan: ${summary.testPlan.name}`)
    if (typeof report.path === 'string') parts.push(`Bundle: ${report.path}`)
  }

  const failures = summary && Array.isArray(summary.testFailures) ? summary.testFailures : []
  if (failures.length > 0) {
    const lines = failures.slice(0, 20).map((failure) => {
      const name = [failure.target, failure.name].filter(Boolean).join('.')
      return `- ${name || 'unknown test'}${failure.message ? `: ${clip(failure.message, 500)}` : ''}`
    })
    if (failures.length > 20) lines.push(`- … ${failures.length - 20} more failures`)
    parts.push(`Failures (${failures.length}):\n${lines.join('\n')}`)
  }

  const tests = report.tests && Array.isArray(report.tests.cases) ? report.tests.cases : []
  if (tests.length > 0) {
    const failing = tests.filter((entry) => entry.result === 'Failed')
    const shown = (failing.length > 0 ? failing : tests).slice(0, 15).map((entry) => {
      const duration = Number.isFinite(entry.durationMs) ? ` — ${formatDuration(entry.durationMs)}` : ''
      return `- ${entry.result || 'unknown'}: ${entry.name || 'unnamed'}${duration}`
    })
    if (tests.length > shown.length) shown.push(`- … ${tests.length - shown.length} more test cases`)
    parts.push(`Test cases (${tests.length}):\n${shown.join('\n')}`)
  }

  const coverage = report.coverage && typeof report.coverage === 'object' ? report.coverage : undefined
  if (coverage) {
    const percent = Number.isFinite(coverage.percent) ? `${coverage.percent}%` : 'unknown'
    const lines = Number.isFinite(coverage.coveredLines) && Number.isFinite(coverage.executableLines)
      ? ` (${coverage.coveredLines}/${coverage.executableLines} lines)`
      : ''
    parts.push(`Coverage: ${percent}${lines}`)
    const targets = Array.isArray(coverage.targets) ? coverage.targets : []
    if (targets.length > 0) {
      const rows = targets.slice(0, 10).map((target) => {
        const pct = Number.isFinite(target.lineCoverage) ? `${Math.round(target.lineCoverage * 1000) / 10}%` : 'n/a'
        return `- ${target.name}: ${pct}`
      })
      parts.push(`Targets:\n${rows.join('\n')}`)
    }
  }

  const metrics = report.metrics && Array.isArray(report.metrics.tests) ? report.metrics.tests : []
  if (metrics.length > 0) {
    const rows = []
    for (const test of metrics.slice(0, 10)) {
      for (const run of Array.isArray(test.runs) ? test.runs : []) {
        for (const metric of Array.isArray(run.metrics) ? run.metrics : []) {
          const average = Number.isFinite(metric.average) ? metric.average.toFixed(2) : 'n/a'
          rows.push(`- ${test.identifier} · ${metric.name}: avg ${average} ${metric.unit || ''}`)
        }
      }
    }
    if (rows.length > 0) parts.push(`Performance metrics:\n${rows.slice(0, 20).join('\n')}`)
  }

  const attachments = report.attachments && typeof report.attachments === 'object' ? report.attachments : undefined
  if (attachments) {
    const files = Array.isArray(attachments.files) ? attachments.files : []
    parts.push(`Attachments: ${plural(attachments.count || files.length, 'file')} in ${attachments.directory}`)
    if (files.length > 0) parts.push(indent(files.slice(0, 20).map((file) => `- ${file.name} (${file.size} bytes)`).join('\n')))
  }

  const warnings = Array.isArray(report.warnings) ? report.warnings.filter((warning) => typeof warning === 'string' && warning.length > 0) : []
  if (warnings.length > 0) parts.push(`Warnings:\n${warnings.map((warning) => `- ${clip(warning, 800)}`).join('\n')}`)
  return clip(parts.join('\n\n'), MAX_TEXT_CHARS)
}

function createTestResultsTool(ctx, config, runner) {
  return {
    name: 'apple_dev_test_results',
    description:
      'Read an existing .xcresult test bundle (read-only). Returns the authoritative test summary, failure messages, per-test cases, performance metrics, line coverage (xccov) and, optionally, exported attachments (screenshots/logs). Use it for CI artifacts or a previous run; use apple_dev_test to run tests. Xcode 16+ is required for the modern xcresulttool subcommands; older bundles are reported as unreadable rather than guessed.',
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Path to the .xcresult directory (relative paths resolve against the session directory).',
        },
        tests: {
          type: 'boolean',
          description: 'Include the per-test case tree (default true).',
        },
        metrics: {
          type: 'boolean',
          description: 'Include XCTMetric performance metrics when the bundle contains them (default false).',
        },
        coverage: {
          type: 'boolean',
          description: 'Include line coverage from xccov (default true; requires a run built with coverage enabled).',
        },
        export_attachments: {
          type: 'boolean',
          description: 'Export attachments (screenshots, logs) next to the bundle (default false).',
        },
        only_failures: {
          type: 'boolean',
          description: 'When exporting attachments, export only attachments tied to failures (default true).',
        },
        timeout_ms: {
          type: 'integer',
          minimum: 1000,
          maximum: 600000,
          description: 'Per-command timeout in milliseconds (default 120000).',
        },
      },
      required: ['path'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (args, value) => renderText(formatXcresultReport(value)),
    },
    timeoutMs: 900000,
    async execute(args, exec) {
      const input = args && typeof args === 'object' ? args : {}
      const problem = platformProblem()
      if (problem) return { tool: 'apple_dev_test_results', ok: false, action: 'results', error: problem }
      const cwd = sessionDirectory(ctx, exec)
      const signal = exec ? exec.signal : undefined
      const requested = text(input.path).trim()
      if (requested.length === 0) throw new Error('`path` is required: pass a .xcresult directory.')
      const bundlePath = resolveUserPath(cwd, requested)
      const exportAttachments = boolean(input.export_attachments, false)
      const attachmentDirectory = join(dirname(bundlePath), `${basename(bundlePath)}-attachments-${stamp()}`)
      const read = await readXcresult(runner, bundlePath, {
        cwd,
        signal,
        cacheHome: resolveUserPath(cwd, config.xcresultHome || '.apple-dev/cache/xcresult-home'),
        timeoutMs: clampInteger(input.timeout_ms, 120000, 1000, 600000),
        includeTests: boolean(input.tests, true),
        includeMetrics: boolean(input.metrics, false),
        includeCoverage: boolean(input.coverage, true),
        exportAttachments,
        attachmentDirectory,
        onlyFailures: boolean(input.only_failures, true),
      })
      return { tool: 'apple_dev_test_results', action: 'results', ...read }
    },
  }
}

export function createXcresultTools(ctx, config, runner) {
  return [createTestResultsTool(ctx, config, runner)]
}
