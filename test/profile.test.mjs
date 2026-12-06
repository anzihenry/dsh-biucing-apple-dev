/**
 * xctrace tests: argv builders, template/TOC parsers, trace listing, and the
 * tool's preflight/record/toc/show paths with a fake runner.
 */
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, utimes } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { resolveConfig } from '../lib/runner.js'
import {
  buildRecordArgv,
  buildShowArgv,
  buildTocArgv,
  countInstruments,
  listTraces,
  looksLikeAnalysisCoreFailure,
  normalizeTimeLimit,
  parseTemplates,
  parseTocMarkdown,
} from '../lib/profile.js'
import { createProfileTools, formatProfileReport } from '../lib/tools-profile.js'

const TEMPLATE_TEXT = `== Standard Templates ==
Time Profiler
Allocations
App Launch
`
const INSTRUMENT_TEXT = `== Standard Instruments ==
Time Profiler
Allocations
Leaks
`
const TOC_TEXT = `# Instrument Tracks

## Time Profiler
- [calltree] Profile (schema: time-profile)
- [summary] Summary: CPU Usage (schema: SystemCPUUsage)

## Points of Interest
- [summary] Summary: Regions of Interest (schema: OSSignpostIntervals)
  - focus: [list] List: Regions of Interest (schema: OSSignpostIntervals)
`
const SHOW_TEXT = `|is heaviest|tree level|ID|Weight|Self Weight|Symbol Names|
|---|---|---|---|---|---|
|*|1|0:1|58.00 ms\t100.0%|0 s|burn (45089)|
|*|3|1160:3|56.00 ms\t96.6%|56.00 ms|main|
`

function ok(stdout) {
  return { ok: true, exitCode: 0, stdout, stderr: '', command: 'fake', durationMs: 3 }
}

test('time limits are validated and capped', () => {
  assert.equal(normalizeTimeLimit('10s'), '10s')
  assert.equal(normalizeTimeLimit('1500ms'), '1500ms')
  assert.equal(normalizeTimeLimit(undefined), '10s')
  assert.throws(() => normalizeTimeLimit('10'), /must look like/)
  assert.throws(() => normalizeTimeLimit('20m'), /capped at 600s/)
})

test('template and instrument parsers skip headers and the empty state', () => {
  assert.deepEqual(parseTemplates(TEMPLATE_TEXT), ['Time Profiler', 'Allocations', 'App Launch'])
  assert.equal(countInstruments(INSTRUMENT_TEXT), 3)
  assert.equal(countInstruments('No instruments found'), 0)
  assert.equal(countInstruments(''), 0)
})

test('record argv encodes one target and the device', () => {
  assert.deepEqual(
    buildRecordArgv({ template: 'Time Profiler', timeLimit: '5s', output: '/t/a.trace', attach: 'Demo' }),
    ['xcrun', 'xctrace', 'record', '--template', 'Time Profiler', '--time-limit', '5s', '--output', '/t/a.trace', '--attach', 'Demo'],
  )
  assert.deepEqual(
    buildRecordArgv({ template: 'Time Profiler', output: '/t/a.trace', device: 'iPhone 18 Pro', launch: '/tmp/app', args: ['-a', 'b c'] }),
    ['xcrun', 'xctrace', 'record', '--template', 'Time Profiler', '--time-limit', '10s', '--output', '/t/a.trace', '--device', 'iPhone 18 Pro', '--launch', '--', '/tmp/app', '-a', 'b c'],
  )
  assert.deepEqual(
    buildRecordArgv({ template: 'Allocations', output: '/t/a.trace', allProcesses: true }),
    ['xcrun', 'xctrace', 'record', '--template', 'Allocations', '--time-limit', '10s', '--output', '/t/a.trace', '--all-processes'],
  )
  assert.throws(() => buildRecordArgv({ template: 'T', output: '/t/a.trace' }), /exactly one target/)
  assert.throws(() => buildRecordArgv({ template: 'T', output: '/t/a.trace', attach: 'A', launch: '/x' }), /exactly one target/)
})

test('show forces text for summaries and only sorts call trees', () => {
  const summary = buildShowArgv('/t/a.trace', { track: 'Time Profiler', kind: 'summary', detail: 'Summary: CPU Usage', format: 'markdown' })
  assert.equal(summary[summary.indexOf('--format') + 1], 'text')
  assert.equal(summary.includes('--sort'), false)
  const calltree = buildShowArgv('/t/a.trace', { track: 'Time Profiler', kind: 'calltree', detail: 'Profile', sort: 'Weight' })
  assert.equal(calltree[calltree.indexOf('--format') + 1], 'markdown')
  assert.equal(calltree[calltree.indexOf('--sort') + 1], 'Weight')
  assert.throws(() => buildShowArgv('/t/a.trace', { track: '', kind: 'calltree', detail: 'Profile' }), /track is required/)
})

test('TOC markdown keeps tracks and ignores focus indentation', () => {
  const tracks = parseTocMarkdown(TOC_TEXT)
  assert.equal(tracks.length, 2)
  assert.equal(tracks[0].name, 'Time Profiler')
  assert.deepEqual(tracks[0].details.map((detail) => detail.name), ['Profile', 'Summary: CPU Usage'])
  assert.equal(tracks[0].details[0].schema, 'time-profile')
  assert.equal(tracks[1].details.length, 1)
})

test('listTraces returns newest first and analysis-core failures are recognized', async () => {
  const root = await mkdtemp(join(tmpdir(), 'apple-dev-traces-'))
  try {
    await mkdir(join(root, 'Old.trace'))
    await utimes(join(root, 'Old.trace'), new Date('2026-01-01T00:00:00Z'), new Date('2026-01-01T00:00:00Z'))
    await mkdir(join(root, 'New.trace'))
    await utimes(join(root, 'New.trace'), new Date('2026-02-01T00:00:00Z'), new Date('2026-02-01T00:00:00Z'))
    await mkdir(join(root, 'not-a-trace'))
    const traces = await listTraces(root)
    assert.deepEqual(traces.map((trace) => trace.name), ['New.trace', 'Old.trace'])
    assert.equal(looksLikeAnalysisCoreFailure('No instruments found'), true)
    assert.equal(looksLikeAnalysisCoreFailure('Recording completed'), false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

function fakeRunner(handler) {
  const calls = []
  return {
    calls,
    async run(argv, options) {
      calls.push({ argv, options })
      return handler(argv, options)
    },
  }
}

test('profile tool reports templates, preflight failures and a successful record', async () => {
  const root = await mkdtemp(join(tmpdir(), 'apple-dev-profile-'))
  try {
    const config = resolveConfig({ traceDirectory: join(root, 'traces') })
    const ctx = { get: (service) => (service === 'workingDirectory' ? { defaultDirectory: root } : undefined) }

    const framed = fakeRunner(async (argv) => {
      const joined = argv.join(' ')
      if (joined.includes('xctrace list templates')) return ok(TEMPLATE_TEXT)
      if (joined.includes('xctrace list instruments')) return ok(INSTRUMENT_TEXT)
      const output = argv[argv.indexOf('--output') + 1]
      await mkdir(output, { recursive: true })
      return ok('Recording completed. Saving output file...\nOutput file saved as: ' + output)
    })
    const tool = createProfileTools(ctx, config, framed.run)[0]
    const templates = await tool.execute({ action: 'templates' }, {})
    assert.equal(templates.ok, true)
    assert.equal(templates.instruments, 3)
    assert.deepEqual(templates.templates, ['Time Profiler', 'Allocations', 'App Launch'])

    const record = await tool.execute({ action: 'record', template: 'Time Profiler', launch: '/tmp/app', time_limit: '5s' }, {})
    assert.equal(record.ok, true, record.error)
    assert.match(record.trace, /Time-Profiler-.*\.trace$/)
    assert.equal(record.target, 'launch /tmp/app')
    assert.match(formatProfileReport(record), /recorded/)


    const savedAfterLimit = fakeRunner(async (argv) => {
      if (argv.join(' ').includes('xctrace list instruments')) return ok(INSTRUMENT_TEXT)
      const output = argv[argv.indexOf('--output') + 1]
      await mkdir(output, { recursive: true })
      return { ...ok('Recording completed. Saving output file...\nOutput file saved as: ' + output), ok: false, exitCode: 1 }
    })
    const savedTool = createProfileTools(ctx, config, savedAfterLimit.run)[0]
    const savedRecord = await savedTool.execute({ action: 'record', template: 'Time Profiler', launch: '/tmp/app', time_limit: '2s' }, {})
    assert.equal(savedRecord.ok, true, savedRecord.error)
    assert.equal(savedRecord.traceSaved, true)

    const runIssues = fakeRunner(async (argv) => {
      if (argv.join(' ').includes('xctrace list instruments')) return ok(INSTRUMENT_TEXT)
      const output = argv[argv.indexOf('--output') + 1]
      await mkdir(output, { recursive: true })
      return { ...ok('Recording failed with errors.\nRun issues were detected (trace is still ready to be viewed): Failed to attach'), ok: false, exitCode: 1 }
    })
    const issuesTool = createProfileTools(ctx, config, runIssues.run)[0]
    const issuesRecord = await issuesTool.execute({ action: 'record', template: 'Time Profiler', launch: '/tmp/app', time_limit: '2s' }, {})
    assert.equal(issuesRecord.ok, false)
    assert.match(issuesRecord.error, /Run issues/)

    const blocked = fakeRunner((argv) => {
      if (argv.join(' ').includes('xctrace list instruments')) return ok('No instruments found')
      return ok('')
    })
    const blockedTool = createProfileTools(ctx, config, blocked.run)[0]
    const failure = await blockedTool.execute({ action: 'record', template: 'Time Profiler', launch: '/tmp/app' }, {})
    assert.equal(failure.ok, false)
    assert.match(failure.error, /analysis core/)
    assert.match(failure.hint, /Auto \/ Full access/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('profile tool lists toc and shows call tree text', async () => {
  const root = await mkdtemp(join(tmpdir(), 'apple-dev-show-'))
  try {
    const trace = join(root, 'traces', 'Demo.trace')
    await mkdir(trace, { recursive: true })
    const config = resolveConfig({ traceDirectory: join(root, 'traces') })
    const ctx = { get: (service) => (service === 'workingDirectory' ? { defaultDirectory: root } : undefined) }
    const framed = fakeRunner((argv) => {
      const joined = argv.join(' ')
      if (joined.includes('xctrace toc')) return ok(TOC_TEXT)
      if (joined.includes('xctrace show')) return ok(SHOW_TEXT)
      return ok('')
    })
    const tool = createProfileTools(ctx, config, framed.run)[0]
    const toc = await tool.execute({ action: 'toc', trace }, {})
    assert.equal(toc.ok, true, toc.error)
    assert.equal(toc.tracks[0].name, 'Time Profiler')

    const show = await tool.execute({ action: 'show', trace, track: 'Time Profiler', detail_kind: 'calltree', detail: 'Profile', sort: 'Weight' }, {})
    assert.equal(show.ok, true, show.error)
    assert.match(show.text, /main/)
    assert.equal(show.format, 'markdown')
    const showCall = framed.calls.find((call) => call.argv.join(' ').includes('xctrace show'))
    assert.equal(showCall.argv[showCall.argv.indexOf('--sort') + 1], 'Weight')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
