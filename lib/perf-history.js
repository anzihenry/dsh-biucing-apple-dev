/**
 * Performance history: append one JSONL record per run and summarize the
 * latest series. History is an artifact (default .apple-dev/perf-history), not
 * a committed baseline; baselines stay reviewable in PerfBaselines/.
 */
import { appendFile, mkdir, readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'

function slug(value) {
  return String(value || 'unknown').replace(/[^\w.-]+/g, '-').slice(0, 80)
}

/** Stable filename stem for one environment. */
export function performanceEnvironmentKey(environment) {
  const env = environment && typeof environment === 'object' ? environment : {}
  return [env.scheme, env.configuration, env.device, env.os, env.platform].map(slug).join('__')
}

/** Append one run record to <directory>/<environment>.jsonl. */
export async function appendPerformanceHistory(directory, record) {
  const root = typeof directory === 'string' ? directory.trim() : ''
  if (root.length === 0) return { ok: false, error: 'A history directory is required.' }
  const env = record && record.environment && typeof record.environment === 'object' ? record.environment : {}
  const file = join(root, performanceEnvironmentKey(env) + '.jsonl')
  try {
    await mkdir(root, { recursive: true })
    await appendFile(file, JSON.stringify(record) + '\n', 'utf8')
    return { ok: true, path: file }
  } catch (error) {
    return { ok: false, path: file, error: error instanceof Error ? error.message : String(error) }
  }
}

/** Read every .jsonl record below a directory, oldest first. */
export async function readPerformanceHistory(directory) {
  const root = typeof directory === 'string' ? directory.trim() : ''
  if (root.length === 0) return { ok: false, records: [], files: [], error: 'A history directory is required.' }
  let names
  try {
    names = await readdir(root)
  } catch (error) {
    if (error && error.code === 'ENOENT') return { ok: true, records: [], files: [] }
    return { ok: false, records: [], files: [], error: error instanceof Error ? error.message : String(error) }
  }
  const records = []
  const files = []
  for (const name of names.filter((entry) => entry.endsWith('.jsonl')).sort()) {
    const file = join(root, name)
    files.push(file)
    let text
    try {
      text = await readFile(file, 'utf8')
    } catch {
      continue
    }
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (trimmed.length === 0) continue
      try {
        const record = JSON.parse(trimmed)
        if (record && typeof record === 'object' && Array.isArray(record.metrics)) records.push(record)
      } catch {
        /* ignore a truncated line */
      }
    }
  }
  records.sort((left, right) => String(left.recordedAt || '').localeCompare(String(right.recordedAt || '')))
  return { ok: true, records, files }
}

/**
 * Build one series per test+metric from history records. Points are the last
 * `limit` records; the latest is compared with the previous point.
 */
export function summarizePerformanceTrend(records, options = {}) {
  const limit = Number.isFinite(options.limit) ? Math.max(1, Math.trunc(options.limit)) : 20
  const metricFilter = typeof options.metric === 'string' && options.metric.trim().length > 0 ? options.metric.trim() : ''
  const groups = new Map()
  for (const record of Array.isArray(records) ? records : []) {
    const recordedAt = typeof record.recordedAt === 'string' ? record.recordedAt : ''
    for (const row of Array.isArray(record.metrics) ? record.metrics : []) {
      if (!row || typeof row.test !== 'string' || typeof row.metric !== 'string') continue
      if (metricFilter.length > 0 && row.metric !== metricFilter) continue
      const env = record.environment && typeof record.environment === 'object' ? record.environment : {}
      const environmentKey = [env.scheme, env.configuration, env.device, env.os].filter(Boolean).join('|')
      const key = environmentKey + '\u0000' + row.test + '\u0000' + row.metric
      if (!groups.has(key)) groups.set(key, { test: row.test, metric: row.metric, unit: row.unit, environment: env, points: [] })
      const group = groups.get(key)
      if (!group.unit && row.unit) group.unit = row.unit
      group.points.push({
        recordedAt,
        median: row.median,
        baseline: row.baseline,
        deltaPercent: row.deltaPercent,
        status: row.status,
        gate: record.gate,
      })
    }
  }
  const series = []
  for (const group of groups.values()) {
    group.points.sort((left, right) => String(left.recordedAt).localeCompare(String(right.recordedAt)))
    const points = group.points.slice(-limit)
    const latest = points[points.length - 1]
    const previous = points.length > 1 ? points[points.length - 2] : undefined
    const values = points.map((point) => point.median).filter((value) => Number.isFinite(value))
    const latestValue = latest && Number.isFinite(latest.median) ? latest.median : undefined
    const previousValue = previous && Number.isFinite(previous.median) ? previous.median : undefined
    const deltaPercent = latestValue !== undefined && previousValue !== undefined && previousValue !== 0
      ? ((latestValue - previousValue) / previousValue) * 100
      : undefined
    series.push({
      test: group.test,
      metric: group.metric,
      unit: group.unit,
      environment: group.environment,
      points,
      pointCount: points.length,
      latest: latestValue,
      previous: previousValue,
      min: values.length > 0 ? Math.min(...values) : undefined,
      max: values.length > 0 ? Math.max(...values) : undefined,
      deltaPercent,
      trend: deltaPercent === undefined ? 'unknown' : deltaPercent > 1 ? 'up' : deltaPercent < -1 ? 'down' : 'flat',
    })
  }
  series.sort((left, right) => (String(left.environment?.device || '') + '/' + left.test + '/' + left.metric).localeCompare(String(right.environment?.device || '') + '/' + right.test + '/' + right.metric))
  return series
}
