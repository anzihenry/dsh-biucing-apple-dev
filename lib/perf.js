/**
 * XCTest performance-test metrics (0.10).
 *
 * XCTest `measure(metrics:)` writes `XCTMetric` samples into the .xcresult;
 * `xcresulttool get test-results metrics` returns one `testRuns[].metrics[]`
 * array per test. This module turns that into a stable baseline document,
 * compares medians against it, and reports regressions.
 *
 * It intentionally does not use Xcode's UI baselines: a JSON file in the app
 * repository is reviewable, works in CI, and can carry an environment key so a
 * device/OS/Xcode change is flagged instead of silently compared.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

export const PERFORMANCE_SCHEMA_VERSION = 1

function finite(value) {
  const parsed = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

/** Mean/median/stddev/min/max for one metric's samples. */
export function summarizeSamples(samples) {
  const values = (Array.isArray(samples) ? samples : []).map(finite).filter((value) => value !== undefined)
  if (values.length === 0) return { count: 0 }
  const sorted = [...values].sort((left, right) => left - right)
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length
  const middle = Math.floor(sorted.length / 2)
  const median = sorted.length % 2 === 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle]
  const variance = values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / values.length
  return {
    count: values.length,
    mean,
    median,
    stddev: Math.sqrt(variance),
    min: sorted[0],
    max: sorted[sorted.length - 1],
  }
}

/**
 * Flatten `xcresulttool get test-results metrics` into one row per
 * test + metric. Repeated runs for the same metric are merged into one sample
 * set because the tool targets a single destination.
 */
export function flattenPerformanceMetrics(metrics) {
  const input = metrics && typeof metrics === 'object' ? metrics : {}
  const tests = Array.isArray(metrics) ? metrics : Array.isArray(input.tests) ? input.tests : []
  const rows = new Map()
  for (const rawTest of tests) {
    const test = rawTest && typeof rawTest === 'object' ? rawTest : {}
    const testIdentifier = typeof test.identifier === 'string' && test.identifier.trim().length > 0 ? test.identifier.trim() : 'unknown-test'
    for (const rawRun of Array.isArray(test.runs) ? test.runs : []) {
      const run = rawRun && typeof rawRun === 'object' ? rawRun : {}
      for (const rawMetric of Array.isArray(run.metrics) ? run.metrics : []) {
        const metric = rawMetric && typeof rawMetric === 'object' ? rawMetric : {}
        const name = typeof metric.name === 'string' ? metric.name.trim() : ''
        if (name.length === 0) continue
        const unit = typeof metric.unit === 'string' ? metric.unit.trim() : ''
        const measurements = Array.isArray(metric.measurements)
          ? metric.measurements.map(finite).filter((value) => value !== undefined)
          : []
        const samples = measurements.length > 0 ? measurements : (finite(metric.average) === undefined ? [] : [finite(metric.average)])
        if (samples.length === 0) continue
        const key = `${testIdentifier}\u0000${name}\u0000${unit}`
        const existing = rows.get(key)
        if (existing) {
          existing.samples.push(...samples)
          existing.runs += 1
        } else {
          rows.set(key, {
            test: testIdentifier,
            metric: name,
            unit,
            samples: [...samples],
            runs: 1,
            device: typeof run.device === 'string' ? run.device : undefined,
            configuration: typeof run.configuration === 'string' ? run.configuration : undefined,
            polarity: typeof metric.polarity === 'string' ? metric.polarity : undefined,
            maxPercentRegression: finite(metric.maxPercentRegression),
          })
        }
      }
    }
  }
  return [...rows.values()]
    .map((row) => ({ ...row, ...summarizeSamples(row.samples) }))
    .sort((left, right) => `${left.test}/${left.metric}`.localeCompare(`${right.test}/${right.metric}`))
}

/** Build the reviewable baseline document from current metric rows. */
export function buildPerformanceBaseline(rows, environment, options = {}) {
  const tests = {}
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || typeof row.test !== 'string' || typeof row.metric !== 'string') continue
    if (!tests[row.test]) tests[row.test] = {}
    tests[row.test][row.metric] = {
      unit: row.unit,
      samples: row.samples,
      count: row.count,
      mean: row.mean,
      median: row.median,
      stddev: row.stddev,
      min: row.min,
      max: row.max,
      polarity: row.polarity,
      maxPercentRegression: row.maxPercentRegression,
    }
  }
  return {
    schemaVersion: PERFORMANCE_SCHEMA_VERSION,
    environment: environment && typeof environment === 'object' ? environment : {},
    createdAt: options.createdAt || new Date().toISOString(),
    tests,
  }
}

/** Read a baseline file; a missing file is a normal "no baseline" state. */
export async function readPerformanceBaseline(path) {
  const file = typeof path === 'string' ? path.trim() : ''
  if (file.length === 0) return { ok: false, missing: true, error: 'A baseline path is required.' }
  try {
    const text = await readFile(file, 'utf8')
    const baseline = JSON.parse(text)
    if (!baseline || typeof baseline !== 'object' || typeof baseline.tests !== 'object') {
      return { ok: false, path: file, error: 'Baseline is not a performance baseline document.' }
    }
    return { ok: true, path: file, baseline }
  } catch (error) {
    if (error && error.code === 'ENOENT') return { ok: false, missing: true, path: file }
    return { ok: false, path: file, error: error instanceof Error ? error.message : String(error) }
  }
}

/** Write a baseline, creating its parent directory. */
export async function writePerformanceBaseline(path, baseline) {
  const file = typeof path === 'string' ? path.trim() : ''
  if (file.length === 0) return { ok: false, error: 'A baseline path is required.' }
  try {
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, `${JSON.stringify(baseline, null, 2)}\n`, 'utf8')
    return { ok: true, path: file }
  } catch (error) {
    return { ok: false, path: file, error: error instanceof Error ? error.message : String(error) }
  }
}

/** Absolute delta below which a regression is ignored, expressed in `unit`. */
export function defaultAbsoluteFloor(unit) {
  const value = typeof unit === 'string' ? unit.trim().toLowerCase() : ''
  if (['s', 'sec', 'secs', 'second', 'seconds'].includes(value)) return 0.0001
  if (['ms', 'msec', 'msecs', 'millisecond', 'milliseconds'].includes(value)) return 0.1
  if (['us', 'µs', 'microsecond', 'microseconds'].includes(value)) return 100
  if (['ns', 'nanosecond', 'nanoseconds'].includes(value)) return 100000
  if (['byte', 'bytes'].includes(value)) return 2 * 1024 * 1024
  if (['kb', 'kib', 'kilobyte', 'kilobytes'].includes(value)) return 2048
  if (['mb', 'mib', 'megabyte', 'megabytes'].includes(value)) return 2
  if (['gb', 'gib', 'gigabyte', 'gigabytes'].includes(value)) return 2 / 1024
  if (['hitch', 'hitches', 'count', 'counts', 'occurrence', 'occurrences'].includes(value)) return 1
  return 0
}

function normalizeEnvironmentValue(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : value === undefined || value === null ? '' : String(value).trim().toLowerCase()
}

/**
 * Compare current rows with a baseline. Status is `pass`, `regression`,
 * `new`, `unit-changed` or `no-data`.
 */
export function comparePerformance(rows, baseline, options = {}) {
  const tolerancePercent = Number.isFinite(options.tolerancePercent) ? Math.max(0, options.tolerancePercent) : 10
  const currentEnvironment = options.environment && typeof options.environment === 'object' ? options.environment : {}
  const baselineEnvironment = baseline && baseline.environment && typeof baseline.environment === 'object' ? baseline.environment : {}
  const mismatch = ['scheme', 'configuration', 'device', 'os', 'platform', 'xcode', 'arch'].filter((key) => {
    const left = normalizeEnvironmentValue(currentEnvironment[key])
    const right = normalizeEnvironmentValue(baselineEnvironment[key])
    return left.length > 0 && right.length > 0 && left !== right
  })

  const comparisons = (Array.isArray(rows) ? rows : []).map((row) => {
    const base = baseline && baseline.tests && baseline.tests[row.test] ? baseline.tests[row.test][row.metric] : undefined
    if (!base || !Number.isFinite(base.median)) {
      return { test: row.test, metric: row.metric, unit: row.unit, current: row.median, samples: row.count, status: 'new' }
    }
    if (base.unit && row.unit && base.unit !== row.unit) {
      return { test: row.test, metric: row.metric, unit: row.unit, baselineUnit: base.unit, current: row.median, baseline: base.median, samples: row.count, status: 'unit-changed' }
    }
    const current = row.median
    const baselineValue = base.median
    const delta = current - baselineValue
    const deltaPercent = baselineValue === 0 ? undefined : (delta / baselineValue) * 100
    const floor = defaultAbsoluteFloor(row.unit)
    const exceedsFloor = delta > floor
    const exceedsPercent = deltaPercent === undefined ? current > floor : deltaPercent > tolerancePercent
    const regression = exceedsFloor && exceedsPercent
    return {
      test: row.test,
      metric: row.metric,
      unit: row.unit,
      current,
      baseline: baselineValue,
      baselineSamples: base.count,
      samples: row.count,
      delta,
      deltaPercent,
      tolerancePercent,
      floor,
      status: regression ? 'regression' : 'pass',
    }
  })

  return {
    tolerancePercent,
    environmentMismatch: mismatch,
    comparisons,
    regressions: comparisons.filter((entry) => entry.status === 'regression'),
  }
}
