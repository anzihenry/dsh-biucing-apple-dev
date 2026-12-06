/**
 * Read-only test history: which tests are flaky across recent runs.
 *
 * The history is written by apple_dev_test (one JSONL record per run). This
 * tool never runs tests and never mutates the history; it only aggregates it.
 */
import { clip, errorMessage, plural, renderText } from './format.js'
import { platformProblem, resolveUserPath, sessionDirectory } from './runner.js'
import { readTestHistory, summarizeTestHistory } from './test-history.js'

const DEFAULT_LIMIT = 20
const MAX_LIMIT = 200

function text(value, fallback = '') {
  return typeof value === 'string' ? value : fallback
}

function number(value, fallback) {
  const parsed = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(parsed) ? parsed : fallback
}

function filterRecords(records, input) {
  const scheme = text(input.scheme).trim()
  const device = text(input.device).trim()
  const os = text(input.os).trim()
  const configuration = text(input.configuration).trim()
  return (Array.isArray(records) ? records : []).filter((record) => {
    const env = record && record.environment && typeof record.environment === 'object' ? record.environment : {}
    if (scheme.length > 0 && String(env.scheme || '') !== scheme) return false
    if (device.length > 0 && String(env.device || '') !== device) return false
    if (os.length > 0 && String(env.os || '') !== os) return false
    if (configuration.length > 0 && String(env.configuration || '') !== configuration) return false
    return true
  })
}

/** Text report for apple_dev_test_history. */
export function formatTestHistoryReport(value) {
  if (!value || typeof value !== 'object') return 'No test history was returned.'
  if (value.error) return 'Test history failed: ' + value.error
  const tests = Array.isArray(value.tests) ? value.tests : []
  const lines = ['Test history: ' + plural(value.runCount || 0, 'run') + ' from ' + (value.directory || 'the history directory')]
  lines.push('Flaky tests: ' + (value.flakyCount || 0) + ' of ' + tests.length + ' tracked')
  if (tests.length === 0) {
    lines.push('', 'No per-test records were found. Run apple_dev_test to populate history.')
    return clip(lines.join('\n'))
  }
  for (const test of tests.slice(0, 40)) {
    const rate = Number.isFinite(test.passRate) ? Math.round(test.passRate * 100) + '% pass' : 'pass rate unknown'
    lines.push('- ' + (test.flaky ? '[flaky] ' : '') + test.id + ' — ' + test.passes + '/' + test.runs + ' pass, ' + test.failures + ' failed (' + rate + '), last ' + test.lastStatus)
  }
  if (tests.length > 40) lines.push('… ' + (tests.length - 40) + ' more tests')
  return clip(lines.join('\n'))
}

function createTestHistoryTool(ctx, config, runner) {
  return {
    name: 'apple_dev_test_history',
    description:
      'Read the JSONL test history written by apple_dev_test and report flaky tests (the same test passed and failed across runs), pass rates and the latest runs. Read-only; it does not run tests. Filter by scheme/device/os/configuration and a test-name substring.',
    parameters: {
      type: 'object',
      properties: {
        history_path: { type: 'string', description: 'History directory (default .apple-dev/test-history).' },
        scheme: { type: 'string', description: 'Only records with this scheme.' },
        device: { type: 'string', description: 'Only records with this device name.' },
        os: { type: 'string', description: 'Only records with this OS version.' },
        configuration: { type: 'string', description: 'Only records with this build configuration.' },
        test: { type: 'string', description: 'Only test identifiers/names containing this text.' },
        flaky_only: { type: 'boolean', description: 'Show only tests that both passed and failed (default false).' },
        limit: { type: 'integer', minimum: 1, maximum: MAX_LIMIT, description: 'How many recent runs to read (default 20, max 200).' },
      },
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => renderText(formatTestHistoryReport(value)),
    },
    timeoutMs: 60000,
    async execute(args, exec) {
      const input = args && typeof args === 'object' ? args : {}
      const problem = platformProblem()
      if (problem) return { tool: 'apple_dev_test_history', ok: false, error: problem }
      const cwd = sessionDirectory(ctx, exec)
      const directory = resolveUserPath(cwd, text(input.history_path).trim() || config.testHistoryDirectory || '.apple-dev/test-history')
      const limit = Math.max(1, Math.min(MAX_LIMIT, Math.trunc(number(input.limit, DEFAULT_LIMIT))))
      const read = await readTestHistory(directory)
      if (!read.ok) {
        return { tool: 'apple_dev_test_history', ok: false, directory, error: errorMessage(read.error) }
      }
      const filtered = filterRecords(read.records, input)
      const summary = summarizeTestHistory(filtered, {
        limit,
        test: text(input.test),
        flakyOnly: input.flaky_only === true,
      })
      return {
        tool: 'apple_dev_test_history',
        ok: true,
        directory,
        files: read.files,
        ...summary,
      }
    },
    presentCall: () => ({ card: 'terminal', title: 'Test history' }),
    presentResult: (_args, result) => ({
      card: 'terminal',
      title: result && result.ok ? 'Test history' : 'Test history failed',
      output: clip(formatTestHistoryReport(result), 4000),
      exitCode: result && result.ok ? 0 : 1,
    }),
  }
}

export function createTestHistoryTools(ctx, config, runner) {
  return [createTestHistoryTool(ctx, config, runner)]
}
