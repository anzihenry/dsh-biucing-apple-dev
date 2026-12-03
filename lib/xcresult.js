/**
 * `.xcresult` reading and coverage/attachment extraction.
 *
 * `xcodebuild test` writes a result bundle that contains the parts stdout
 * parsing cannot recover: the authoritative test result, failure messages,
 * attachments (screenshots, logs), performance metrics and coverage. Xcode 16
 * replaced the old `xcresulttool get --format json` object graph with focused
 * subcommands (`get test-results summary|tests|metrics`), so this module
 * targets that surface and stays defensive about missing fields.
 *
 * Coverage is not part of `xcresulttool`; `xcrun xccov view --report --json`
 * reads the same bundle. Attachments are exported with
 * `xcresulttool export attachments` and then listed from disk, so the tool
 * never has to parse the bundle's binary graph.
 *
 * This module is pure except {@link readXcresult}, which only runs the runner
 * the caller injected. It never throws for a malformed bundle; it returns a
 * readable `{ ok: false, error }`.
 */
import { mkdir, readdir, rm, stat } from 'node:fs/promises'
import { join, resolve as resolvePath } from 'node:path'
import { clip } from './format.js'

/** Default per-command deadline for xcresult queries. */
export const DEFAULT_XCRESULT_TIMEOUT_MS = 120000
/** Maximum test cases returned from the (potentially huge) test tree. */
export const MAX_XCRESULT_TEST_CASES = 500
/** Maximum attachments returned to the model. */
export const MAX_XCRESULT_ATTACHMENTS = 100
/** Maximum coverage targets returned. */
export const MAX_COVERAGE_TARGETS = 50

function text(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function number(value) {
  const parsed = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

function integer(value) {
  const parsed = number(value)
  return parsed === undefined ? undefined : Math.trunc(parsed)
}

function object(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : undefined
}

function array(value) {
  return Array.isArray(value) ? value : []
}

/** Parse a JSON string or pass an already-parsed object through. */
export function asJson(value) {
  if (value && typeof value === 'object') return value
  const raw = text(value)
  if (raw.length === 0) return undefined
  try {
    return JSON.parse(raw)
  } catch {
    // Some tools print a deprecation banner before the JSON document.
    const start = raw.indexOf('{')
    const end = raw.lastIndexOf('}')
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(raw.slice(start, end + 1))
      } catch {
        return undefined
      }
    }
    return undefined
  }
}

/* ------------------------------------------------------------------------- *
 * argv builders
 * ------------------------------------------------------------------------- */

function requireBundle(bundlePath) {
  const path = text(bundlePath)
  if (path.length === 0) throw new Error('A .xcresult path is required.')
  return path
}

/** `xcresulttool get test-results summary` (Xcode 16+). */
export function buildXcresultSummaryArgv(bundlePath) {
  return ['xcrun', 'xcresulttool', 'get', 'test-results', 'summary', '--path', requireBundle(bundlePath), '--compact']
}

/** `xcresulttool get test-results tests` (per-test tree). */
export function buildXcresultTestsArgv(bundlePath) {
  return ['xcrun', 'xcresulttool', 'get', 'test-results', 'tests', '--path', requireBundle(bundlePath), '--compact']
}

/** `xcresulttool get test-results metrics` (XCTMetric performance data). */
export function buildXcresultMetricsArgv(bundlePath) {
  return ['xcrun', 'xcresulttool', 'get', 'test-results', 'metrics', '--path', requireBundle(bundlePath), '--compact']
}

/** `xcresulttool export attachments` into a directory. */
export function buildXcresultAttachmentsArgv(bundlePath, outputPath, options = {}) {
  const out = text(outputPath)
  if (out.length === 0) throw new Error('An attachment output directory is required.')
  const argv = ['xcrun', 'xcresulttool', 'export', 'attachments', '--path', requireBundle(bundlePath), '--output-path', out]
  if (options.onlyFailures === true) argv.push('--only-failures')
  const filter = text(options.filter)
  if (filter.length > 0) argv.push('--filter', filter)
  return argv
}

/** `xccov view --report --json` for test coverage. */
export function buildCoverageArgv(bundlePath) {
  return ['xcrun', 'xccov', 'view', '--report', '--json', requireBundle(bundlePath)]
}

/* ------------------------------------------------------------------------- *
 * Parsers
 * ------------------------------------------------------------------------- */

/**
 * Normalize the summary document into the fields the tools render.
 *
 * `result` is one of Passed/Failed/Skipped/Expected Failure/unknown; callers
 * map that to an `ok` boolean because "tests failed" is still a successful
 * query.
 */
export function parseXcresultSummary(value) {
  const input = asJson(value)
  if (!object(input)) return undefined
  // Xcode 27 emits an array of per-device/per-configuration summaries; older
  // schema versions emitted a single object. Accept both.
  const configurations = Array.isArray(input.devicesAndConfigurations)
    ? input.devicesAndConfigurations
    : [input.devicesAndConfigurations]
  const configuration = object(configurations && configurations[0]) || {}
  const device = object(configuration.device)
  const plan = object(configuration.testPlanConfiguration)
  const start = number(input.startTime)
  const finish = number(input.finishTime)
  const failures = array(input.testFailures).map((failure) => {
    const entry = object(failure) || {}
    return {
      name: text(entry.testName),
      target: text(entry.targetName),
      message: text(entry.failureText),
      identifier: text(entry.testIdentifierString),
    }
  }).filter((failure) => failure.name.length > 0 || failure.message.length > 0)

  return {
    result: text(input.result) || 'unknown',
    title: text(input.title),
    environment: text(input.environmentDescription),
    totalTestCount: integer(input.totalTestCount),
    passedTests: integer(input.passedTests),
    failedTests: integer(input.failedTests),
    skippedTests: integer(input.skippedTests),
    expectedFailures: integer(input.expectedFailures),
    startTime: start === undefined ? undefined : new Date(start * 1000).toISOString(),
    finishTime: finish === undefined ? undefined : new Date(finish * 1000).toISOString(),
    durationMs: start === undefined || finish === undefined ? undefined : Math.max(0, Math.round((finish - start) * 1000)),
    testPlan: plan ? { id: text(plan.configurationId), name: text(plan.configurationName) } : undefined,
    device: device
      ? {
          id: text(device.deviceId),
          name: text(device.deviceName),
          model: text(device.modelName),
          platform: text(device.platform),
          osVersion: text(device.osVersion),
          architecture: text(device.architecture),
        }
      : undefined,
    testFailures: failures,
    insights: array(input.topInsights).map((insight) => {
      const entry = object(insight) || {}
      return { impact: text(entry.impact), category: text(entry.category), text: text(entry.text) }
    }).filter((insight) => insight.text.length > 0),
    runtimeWarnings: array(input.runtimeWarnings).map((warning) => {
      const entry = object(warning) || {}
      return { type: text(entry.issueType), message: text(entry.message), target: text(entry.targetName) }
    }).filter((warning) => warning.message.length > 0),
  }
}

/** Flatten the test tree into test cases (bounded). */
export function parseXcresultTests(value) {
  const input = asJson(value)
  if (!object(input)) return undefined
  const cases = []
  const walk = (nodes, depth) => {
    if (depth > 12 || cases.length >= MAX_XCRESULT_TEST_CASES) return
    for (const raw of array(nodes)) {
      const node = object(raw)
      if (!node) continue
      const nodeType = text(node.nodeType)
      const children = array(node.children)
      if (nodeType === 'Test Case') {
        const failures = children
          .filter((child) => text(object(child)?.nodeType) === 'Failure Message')
          .map((child) => text(object(child)?.name))
          .filter(Boolean)
        cases.push({
          name: text(node.name),
          result: text(node.result) || 'unknown',
          durationMs: number(node.durationInSeconds) === undefined ? undefined : Math.round(number(node.durationInSeconds) * 1000),
          source: object(node.sourceLocation)
            ? { file: text(node.sourceLocation.filePath), line: integer(node.sourceLocation.lineNumber) }
            : undefined,
          failures: failures.slice(0, 5),
        })
      }
      walk(children, depth + 1)
    }
  }
  walk(input.testNodes, 0)
  const counts = { passed: 0, failed: 0, skipped: 0, other: 0 }
  for (const entry of cases) {
    if (entry.result === 'Passed') counts.passed += 1
    else if (entry.result === 'Failed') counts.failed += 1
    else if (entry.result === 'Skipped') counts.skipped += 1
    else counts.other += 1
  }
  return { cases, counts, total: cases.length, truncated: cases.length >= MAX_XCRESULT_TEST_CASES }
}

/**
 * Normalize an `xccov view --report --json` document.
 *
 * Xcode writes `lineCoverage` as a 0-1 fraction and also covered/executable
 * line counts. Weighted totals are preferred so a large target does not get
 * the same weight as a tiny one.
 */
export function parseCoverageReport(value) {
  const input = asJson(value)
  if (!object(input)) return undefined
  const targets = array(input.targets).map((raw) => {
    const target = object(raw) || {}
    const files = array(target.files).map((file) => {
      const entry = object(file) || {}
      return {
        name: text(entry.name),
        path: text(entry.path),
        lineCoverage: number(entry.lineCoverage),
        coveredLines: integer(entry.coveredLines),
        executableLines: integer(entry.executableLines),
      }
    }).filter((file) => file.path.length > 0 || file.name.length > 0)
    return {
      name: text(target.name),
      product: text(target.buildProductPath),
      lineCoverage: number(target.lineCoverage),
      coveredLines: integer(target.coveredLines),
      executableLines: integer(target.executableLines),
      files: files.slice(0, 20),
    }
  }).filter((target) => target.name.length > 0)

  const totalCovered = targets.reduce((sum, target) => sum + (target.coveredLines || 0), 0)
  const totalExecutable = targets.reduce((sum, target) => sum + (target.executableLines || 0), 0)
  let lineCoverage
  if (totalExecutable > 0) lineCoverage = totalCovered / totalExecutable
  else {
    const withCoverage = targets.filter((target) => target.lineCoverage !== undefined)
    if (withCoverage.length > 0) {
      lineCoverage = withCoverage.reduce((sum, target) => sum + target.lineCoverage, 0) / withCoverage.length
    }
  }
  const percent = lineCoverage === undefined ? undefined : Math.round(lineCoverage * 1000) / 10
  return {
    lineCoverage,
    percent,
    coveredLines: totalExecutable > 0 ? totalCovered : undefined,
    executableLines: totalExecutable > 0 ? totalExecutable : undefined,
    targets: targets.slice(0, MAX_COVERAGE_TARGETS),
    targetCount: targets.length,
  }
}

/** Normalize the attachment manifest `export attachments` writes. */
export function parseAttachmentManifest(value) {
  const input = asJson(value)
  if (input === undefined) return undefined
  const list = Array.isArray(input)
    ? input
    : Array.isArray(object(input)?.attachments)
      ? object(input).attachments
      : []
  return list.map((raw) => {
    const entry = object(raw) || {}
    return {
      name: text(entry.name || entry.suggestedHumanReadableName || entry.fileName),
      path: text(entry.path || entry.exportedFileName),
      test: text(entry.testIdentifier || entry.testIdentifierString),
      timestamp: number(entry.timestamp),
    }
  }).filter((entry) => entry.name.length > 0 || entry.path.length > 0)
}

/* ------------------------------------------------------------------------- *
 * Command-backed reader
 * ------------------------------------------------------------------------- */

function failureReason(result) {
  if (result.spawnError) return `could not start \`${result.command}\`: ${result.spawnError}`
  if (result.timedOut) return `\`${result.command}\` timed out`
  if (result.cancelled) return `\`${result.command}\` was cancelled`
  const detail = [result.stderr, result.stdout].map((part) => (typeof part === 'string' ? part.trim() : '')).filter(Boolean).join('\n')
  return detail ? clip(detail, 1200) : `\`${result.command}\` exited ${result.exitCode}`
}

async function runJson(runner, argv, options) {
  const result = await runner(argv, {
    cwd: options.cwd,
    signal: options.signal,
    env: options.env,
    timeoutMs: options.timeoutMs ?? DEFAULT_XCRESULT_TIMEOUT_MS,
    label: options.label ?? 'xcresulttool',
  })
  if (!result.ok) return { ok: false, error: failureReason(result), result }
  const parsed = asJson(result.stdout)
  if (parsed === undefined) {
    return { ok: false, error: `${argv.slice(0, 4).join(' ')} returned no parseable JSON.`, result }
  }
  return { ok: true, value: parsed, result }
}

/** Recursively list exported attachment files, bounded. */
export async function listAttachmentFiles(directory, options = {}) {
  const max = Number.isFinite(options.max) ? Math.max(1, Math.trunc(options.max)) : MAX_XCRESULT_ATTACHMENTS
  const files = []
  const walk = async (root, depth) => {
    if (depth > 3 || files.length >= max) return
    let entries = []
    try {
      entries = await readdir(root, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (files.length >= max) return
      const path = join(root, entry.name)
      if (entry.isDirectory()) {
        if (entry.name === 'manifest.json') continue
        await walk(path, depth + 1)
        continue
      }
      if (entry.name === 'manifest.json') continue
      let info
      try {
        info = await stat(path)
      } catch {
        continue
      }
      files.push({ name: entry.name, path, size: info.size, modified: info.mtime.toISOString() })
    }
  }
  await walk(directory, 0)
  return files
}

/**
 * Read one result bundle, optionally with tests, metrics, coverage and
 * attachments. Optional pieces degrade to `warnings` instead of failing the
 * whole read: a bundle can be valid while coverage was not enabled.
 *
 * @param {Function} runner command executor from `lib/runner.js`.
 * @param {string} bundlePath .xcresult directory.
 * @param {object} [options] cwd, signal, timeoutMs, includeTests, includeMetrics,
 *   includeCoverage, exportAttachments, attachmentDirectory, onlyFailures.
 */
export async function readXcresult(runner, bundlePath, options = {}) {
  const path = text(bundlePath)
  if (path.length === 0) return { ok: false, error: 'A .xcresult path is required.' }
  let info
  try {
    info = await stat(path)
  } catch (error) {
    return { ok: false, path, error: `Result bundle not found: ${path} (${error.code || error.message})` }
  }
  if (!info.isDirectory()) return { ok: false, path, error: `Not a result bundle directory: ${path}` }

  const warnings = []
  // xcresulttool extracts a TestReport cache into
  // ~/Library/Caches/com.apple.dt.Xcode/TestReport. A Host running under a
  // workspace-write sandbox cannot write there, so point Foundation's home at
  // a workspace directory instead. xccov does not need this, but the same env
  // is harmless and keeps both readers isolated.
  const cacheHome = text(options.cacheHome) || (text(options.cwd) ? resolvePath(text(options.cwd), '.apple-dev', 'cache', 'xcresult-home') : '')
  if (cacheHome.length > 0) {
    try {
      await mkdir(join(cacheHome, 'Library', 'Caches'), { recursive: true })
    } catch {
      /* the command error below is the actionable one */
    }
  }
  const env = cacheHome.length > 0 ? { CFFIXED_USER_HOME: cacheHome } : undefined
  const summaryRun = await runJson(runner, buildXcresultSummaryArgv(path), {
    cwd: options.cwd,
    signal: options.signal,
    env,
    timeoutMs: options.timeoutMs,
    label: 'xcresulttool summary',
  })
  if (!summaryRun.ok) {
    return {
      ok: false,
      path,
      error: `Could not read the test summary: ${summaryRun.error}`,
      hint: 'Xcode 16+ is required for `xcresulttool get test-results`. Older bundles need `xcresulttool get --legacy`.',
    }
  }
  const summary = parseXcresultSummary(summaryRun.value)
  if (!summary) return { ok: false, path, error: 'The result bundle summary was not JSON.' }

  const report = { ok: true, path, summary, warnings }

  if (options.includeTests === true) {
    const testsRun = await runJson(runner, buildXcresultTestsArgv(path), {
      cwd: options.cwd,
      signal: options.signal,
      env,
      timeoutMs: options.timeoutMs,
      label: 'xcresulttool tests',
    })
    if (testsRun.ok) {
      const tests = parseXcresultTests(testsRun.value)
      if (tests) report.tests = tests
    } else {
      warnings.push(`Per-test details unavailable: ${testsRun.error}`)
    }
  }

  if (options.includeMetrics === true) {
    const metricsRun = await runJson(runner, buildXcresultMetricsArgv(path), {
      cwd: options.cwd,
      signal: options.signal,
      env,
      timeoutMs: options.timeoutMs,
      label: 'xcresulttool metrics',
    })
    if (metricsRun.ok) {
      report.metrics = normalizeMetrics(metricsRun.value)
    } else {
      warnings.push(`Performance metrics unavailable: ${metricsRun.error}`)
    }
  }

  if (options.includeCoverage === true) {
    const coverageRun = await runJson(runner, buildCoverageArgv(path), {
      cwd: options.cwd,
      signal: options.signal,
      env,
      timeoutMs: options.timeoutMs,
      label: 'xccov report',
    })
    if (coverageRun.ok) {
      const coverage = parseCoverageReport(coverageRun.value)
      if (coverage) report.coverage = coverage
    } else {
      warnings.push(`Coverage unavailable (was the run built with -enableCodeCoverage YES?): ${coverageRun.error}`)
    }
  }

  if (options.exportAttachments === true) {
    const directory = text(options.attachmentDirectory)
    if (directory.length === 0) {
      warnings.push('Attachment export requested without an output directory.')
    } else {
      try {
        await mkdir(directory, { recursive: true })
      } catch (error) {
        warnings.push(`Could not create the attachment directory: ${error.message}`)
      }
      const onlyFailures = options.onlyFailures !== false
      const exportAttachments = async (failuresOnly) => runner(
        buildXcresultAttachmentsArgv(path, directory, { onlyFailures: failuresOnly }),
        { cwd: options.cwd, signal: options.signal, env, timeoutMs: options.timeoutMs ?? DEFAULT_XCRESULT_TIMEOUT_MS, label: 'xcresulttool attachments' },
      )
      const exportResult = await exportAttachments(onlyFailures)
      if (!exportResult.ok) {
        warnings.push(`Attachments unavailable: ${failureReason(exportResult)}`)
      } else {
        let files = await listAttachmentFiles(directory, { max: MAX_XCRESULT_ATTACHMENTS })
        // Xcode marks manually-added XCTAttachments as "not associated with
        // failure" even on a failing test, so --only-failures can hide the
        // exact screenshot/log the caller needs. Retry all attachments once
        // when the run failed and the filtered export was empty.
        if (files.length === 0 && onlyFailures && (summary.failedTests || 0) > 0) {
          // The first export wrote a manifest.json even though it filtered out
          // every attachment; start the retry from a clean directory.
          await rm(directory, { recursive: true, force: true }).catch(() => {})
          await mkdir(directory, { recursive: true }).catch(() => {})
          const retry = await exportAttachments(false)
          if (retry.ok) files = await listAttachmentFiles(directory, { max: MAX_XCRESULT_ATTACHMENTS })
        }
        report.attachments = { directory, count: files.length, files }
        if (files.length === 0) warnings.push('The bundle contains no attachments matching the filter.')
      }
    }
  }

  if (warnings.length === 0) delete report.warnings
  return report
}

/** Normalize the metrics document to test + metric rows. */
export function normalizeMetrics(value) {
  const input = asJson(value)
  if (!object(input) && !Array.isArray(input)) return undefined
  const rows = (Array.isArray(input) ? input : array(input.tests || input.metrics || input.testMetrics)).map((raw) => {
    const entry = object(raw) || {}
    const runs = array(entry.testRuns).map((run) => {
      const item = object(run) || {}
      return {
        device: text(object(item.device)?.deviceName),
        configuration: text(object(item.testPlanConfiguration)?.configurationName),
        metrics: array(item.metrics).map((metric) => {
          const data = object(metric) || {}
          const measurements = array(data.measurements).map(number).filter((item) => item !== undefined)
          return {
            name: text(data.displayName),
            unit: text(data.unitOfMeasurement),
            identifier: text(data.identifier),
            polarity: text(data.polarity),
            measurements,
            average: measurements.length > 0 ? measurements.reduce((sum, item) => sum + item, 0) / measurements.length : undefined,
            baseline: number(data.baselineAverage),
            maxPercentRegression: number(data.maxPercentRegression),
            maxStandardDeviation: number(data.maxStandardDeviation),
          }
        }).filter((metric) => metric.name.length > 0),
      }
    })
    return { identifier: text(entry.testIdentifier), runs }
  }).filter((row) => row.identifier.length > 0)
  return rows.length > 0 ? { tests: rows } : undefined
}
