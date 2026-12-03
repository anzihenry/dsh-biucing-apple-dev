/**
 * apple_dev_performance_trend: read the JSONL history written by
 * apple_dev_performance_test and show the latest series per environment.
 */
import { clip, formatDuration, renderText } from './format.js'
import { platformProblem, resolveUserPath, sessionDirectory } from './runner.js'
import { readPerformanceHistory, summarizePerformanceTrend } from './perf-history.js'

const MAX_TEXT_CHARS = 16000

function text(value, fallback = '') {
  return typeof value === 'string' ? value : fallback
}

function number(value, fallback) {
  const parsed = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(parsed) ? parsed : fallback
}

function metricValue(value) {
  if (!Number.isFinite(value)) return '?'
  if (value === 0) return '0'
  if (Math.abs(value) >= 1000) return String(Math.round(value))
  return String(Number(value.toPrecision(5)))
}

function envLabel(environment) {
  if (!environment || typeof environment !== 'object') return 'unknown environment'
  return [environment.device, environment.os, environment.configuration].filter(Boolean).join(' · ') || 'environment'
}

export function formatTrendReport(value) {
  const report = value && typeof value === 'object' ? value : {}
  const parts = ['apple_dev_performance_trend']
  if (report.error) parts.push('Error: ' + clip(report.error, 3000))
  if (report.historyPath) parts.push('History: ' + report.historyPath + ' · ' + (report.recordCount || 0) + ' record(s)')
  const series = Array.isArray(report.series) ? report.series : []
  if (series.length === 0) {
    parts.push('No performance history yet. Run apple_dev_performance_test with history enabled.')
    return clip(parts.join('\n\n'), MAX_TEXT_CHARS)
  }
  const rows = series.map((entry) => {
    const latest = Number.isFinite(entry.latest) ? metricValue(entry.latest) + ' ' + (entry.unit || '') : '?'
    const previous = Number.isFinite(entry.previous) ? ' vs ' + metricValue(entry.previous) + ' ' + (entry.unit || '') : ''
    const delta = Number.isFinite(entry.deltaPercent) ? ' (' + (entry.deltaPercent >= 0 ? '+' : '') + entry.deltaPercent.toFixed(1) + '%)' : ''
    const range = Number.isFinite(entry.min) && Number.isFinite(entry.max) ? ' · range ' + metricValue(entry.min) + '..' + metricValue(entry.max) : ''
    return '- ' + envLabel(entry.environment) + ' · ' + entry.test + ' · ' + entry.metric + ': ' + latest + previous + delta + range + ' · ' + entry.pointCount + ' point(s)'
  })
  parts.push('Series (' + series.length + '):\n' + rows.join('\n'))
  if (report.generatedAt) parts.push('Generated: ' + report.generatedAt)
  return clip(parts.join('\n\n'), MAX_TEXT_CHARS)
}

function createTrendTool(ctx, config, runner) {
  return {
    name: 'apple_dev_performance_trend',
    description:
      'Read the JSONL performance history written by apple_dev_performance_test and summarize the latest trend per environment. Filter by scheme/device/os/configuration/metric and limit the number of points. This is read-only; it does not run tests. Use it after nightly/matrix runs to see whether a metric is drifting.',
    parameters: {
      type: 'object',
      properties: {
        history_path: { type: 'string', description: 'History directory (default .apple-dev/perf-history).' },
        scheme: { type: 'string', description: 'Filter by scheme.' },
        device: { type: 'string', description: 'Filter by device name.' },
        os: { type: 'string', description: 'Filter by OS version.' },
        configuration: { type: 'string', description: 'Filter by build configuration.' },
        metric: { type: 'string', description: 'Filter by exact metric display name, e.g. Clock Monotonic Time.' },
        limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Maximum points per series (default 20).' },
      },
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (args, value) => renderText(formatTrendReport(value)),
    },
    timeoutMs: 60000,
    async execute(args, exec) {
      const input = args && typeof args === 'object' ? args : {}
      const problem = platformProblem()
      if (problem) return { tool: 'apple_dev_performance_trend', ok: false, error: problem }
      const cwd = sessionDirectory(ctx, exec)
      const historyPath = resolveUserPath(cwd, text(input.history_path, '.apple-dev/perf-history'))
      const read = await readPerformanceHistory(historyPath)
      if (!read.ok) return { tool: 'apple_dev_performance_trend', ok: false, historyPath, error: read.error }
      const filters = {
        scheme: text(input.scheme).trim().toLowerCase(),
        device: text(input.device).trim().toLowerCase(),
        os: text(input.os).trim().toLowerCase(),
        configuration: text(input.configuration).trim().toLowerCase(),
      }
      const records = read.records.filter((record) => {
        const env = record.environment && typeof record.environment === 'object' ? record.environment : {}
        for (const key of ['scheme', 'device', 'os', 'configuration']) {
          if (filters[key].length === 0) continue
          if (String(env[key] || '').trim().toLowerCase() !== filters[key]) return false
        }
        return true
      })
      const series = summarizePerformanceTrend(records, {
        limit: Math.min(200, Math.max(1, Math.trunc(number(input.limit, 20)))),
        metric: text(input.metric),
      })
      return {
        tool: 'apple_dev_performance_trend',
        ok: true,
        historyPath,
        recordCount: records.length,
        totalRecords: read.records.length,
        files: read.files,
        generatedAt: new Date().toISOString(),
        series,
      }
    },
  }
}

export function createPerformanceTrendTools(ctx, config, runner) {
  return [createTrendTool(ctx, config, runner)]
}
