/**
 * Test-run history and flaky-test detection.
 *
 * Each run appends one JSONL record under .apple-dev/test-history. The data is
 * an artifact (not committed); the reviewable source of truth remains the test
 * suite and the result bundle. A test is "flaky" when the same identifier has
 * both passed and failed across the retained runs.
 */
import { appendFile, mkdir, readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'

function slug(value) {
  return String(value || 'unknown').replace(/[^\w.-]+/g, '-').slice(0, 80)
}

/** Stable filename stem for one test environment. */
export function testEnvironmentKey(environment) {
  const env = environment && typeof environment === 'object' ? environment : {}
  return [env.scheme, env.configuration, env.device, env.os, env.platform].map(slug).join('__')
}

/** Append one run record to <directory>/<environment>.jsonl. */
export async function appendTestHistory(directory, record) {
  const root = typeof directory === 'string' ? directory.trim() : ''
  if (root.length === 0) return { ok: false, error: 'A test-history directory is required.' }
  const env = record && record.environment && typeof record.environment === 'object' ? record.environment : {}
  const file = join(root, testEnvironmentKey(env) + '.jsonl')
  try {
    await mkdir(root, { recursive: true })
    await appendFile(file, JSON.stringify(record) + '\n', 'utf8')
    return { ok: true, path: file }
  } catch (error) {
    return { ok: false, path: file, error: error instanceof Error ? error.message : String(error) }
  }
}

/** Read every .jsonl record below a directory, oldest first. */
export async function readTestHistory(directory) {
  const root = typeof directory === 'string' ? directory.trim() : ''
  if (root.length === 0) return { ok: false, records: [], files: [], error: 'A test-history directory is required.' }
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
        if (record && typeof record === 'object' && Array.isArray(record.tests)) records.push(record)
      } catch {
        /* ignore a truncated line */
      }
    }
  }
  records.sort((left, right) => String(left.recordedAt || '').localeCompare(String(right.recordedAt || '')))
  return { ok: true, records, files }
}

function statusOf(value) {
  const text = String(value ?? '').trim().toLowerCase()
  if (text === 'passed' || text === 'pass' || text === 'succeeded' || text === 'success') return 'passed'
  if (text === 'failed' || text === 'fail' || text === 'failure' || text === 'error') return 'failed'
  if (text === 'skipped' || text === 'skip' || text === 'pending') return 'skipped'
  return 'unknown'
}

/**
 * Summarize per-test stability and flakiness.
 *
 * @param {Array<object>} records history records, oldest first.
 * @param {object} [options] limit (runs), test (substring), flakyOnly.
 * @returns {object} { runs, tests, flakyCount, runCount }.
 */
export function summarizeTestHistory(records, options = {}) {
  const limit = Number.isFinite(options.limit) ? Math.max(1, Math.min(200, Math.trunc(options.limit))) : 20
  const filter = typeof options.test === 'string' ? options.test.trim().toLowerCase() : ''
  const runs = (Array.isArray(records) ? records : [])
    .filter((record) => record && Array.isArray(record.tests))
    .slice(-limit)
  const byId = new Map()
  for (const record of runs) {
    const recordedAt = typeof record.recordedAt === 'string' ? record.recordedAt : ''
    for (const raw of record.tests) {
      const test = raw && typeof raw === 'object' ? raw : {}
      const id = String(test.id || test.name || '').trim()
      if (id.length === 0) continue
      if (filter.length > 0 && !id.toLowerCase().includes(filter) && !String(test.name || '').toLowerCase().includes(filter)) continue
      const status = statusOf(test.status || test.result)
      if (!byId.has(id)) {
        byId.set(id, {
          id,
          name: String(test.name || id),
          suite: String(test.suite || ''),
          runs: 0,
          passes: 0,
          failures: 0,
          skips: 0,
          lastStatus: 'unknown',
          lastSeen: '',
          history: [],
        })
      }
      const entry = byId.get(id)
      entry.runs += 1
      if (status === 'passed') entry.passes += 1
      else if (status === 'failed') entry.failures += 1
      else if (status === 'skipped') entry.skips += 1
      entry.lastStatus = status
      entry.lastSeen = recordedAt
      entry.history.push({ recordedAt, status })
    }
  }
  const tests = [...byId.values()]
    .map((entry) => ({
      ...entry,
      flaky: entry.passes > 0 && entry.failures > 0,
      passRate: entry.runs > 0 ? entry.passes / entry.runs : undefined,
      history: entry.history.slice(-limit),
    }))
    .filter((entry) => (options.flakyOnly === true ? entry.flaky : true))
    .sort((left, right) => {
      if (left.flaky !== right.flaky) return left.flaky ? -1 : 1
      return right.failures - left.failures || left.id.localeCompare(right.id)
    })
    .slice(0, 200)
  return {
    runCount: runs.length,
    flakyCount: tests.filter((entry) => entry.flaky).length,
    tests,
    runs: runs.map((record) => ({
      recordedAt: record.recordedAt,
      result: record.result,
      executed: record.executed,
      failureCount: record.failureCount,
      durationMs: record.durationMs,
      environment: record.environment,
    })),
  }
}
