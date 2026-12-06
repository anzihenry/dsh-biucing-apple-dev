/**
 * apple_dev_performance_test: run XCTest measure(metrics:) tests and compare
 * the .xcresult samples against a JSON baseline.
 *
 * Use apple_dev_performance_profile (xctrace) to investigate a regression;
 * this tool owns the repeatable gate.
 */
import { stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { clip, errorMessage, formatDuration, renderText } from './format.js'
import { platformProblem, resolveUserPath, sessionDirectory } from './runner.js'
import { readXcodeVersion } from './env.js'
import { executeTest } from './tools-project.js'
import { appendPerformanceHistory } from './perf-history.js'
import {
  buildPerformanceBaseline,
  comparePerformance,
  flattenPerformanceMetrics,
  readPerformanceBaseline,
  writePerformanceBaseline,
} from './perf.js'

const MAX_TEXT_CHARS = 16000
const DEFAULT_TOLERANCE = 10

function text(value, fallback = '') {
  return typeof value === 'string' ? value : fallback
}

function number(value, fallback) {
  const parsed = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(parsed) ? parsed : fallback
}

function boolean(value, fallback = false) {
  return typeof value === 'boolean' ? value : fallback
}

function stringList(value) {
  if (!Array.isArray(value)) return []
  return value.filter((item) => typeof item === 'string' && item.trim().length > 0).map((item) => item.trim())
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value))
}

function slug(value) {
  return text(value, 'app').replace(/[^\w.-]+/g, '-').slice(0, 80)
}

function metricValue(value) {
  if (!Number.isFinite(value)) return '?'
  if (value === 0) return '0'
  if (Math.abs(value) >= 1000) return String(Math.round(value))
  return String(Number(value.toPrecision(5)))
}

function statusLabel(status) {
  if (status === 'regression') return 'REGRESSION'
  if (status === 'new') return 'NEW'
  if (status === 'unit-changed') return 'UNIT-CHANGED'
  return 'PASS'
}

function defaultBaselinePath(cwd, result, directory) {
  const projectRoot = result.project ? (result.kind === 'package' ? result.project : dirname(result.project)) : cwd
  const parent = text(directory).trim().length > 0 ? resolveUserPath(cwd, directory) : join(projectRoot, 'PerfBaselines')
  const device = result.destinationDevice && result.destinationDevice.name ? result.destinationDevice.name : (result.destination || 'device')
  const osVersion = result.destinationDevice && result.destinationDevice.osVersion ? result.destinationDevice.osVersion : 'os'
  const file = [slug(result.scheme || 'app'), slug(device), slug(osVersion), slug(result.configuration || 'configuration')].join('-') + '.json'
  return join(parent, file)
}

export function formatPerformanceReport(value) {
  const report = value && typeof value === 'object' ? value : {}
  const parts = ['apple_dev_performance_test']
  if (report.error) parts.push('Error: ' + clip(report.error, 3000))
  if (Array.isArray(report.runs)) {
    parts.push('Matrix: ' + report.runs.length + ' device(s) — ' + (report.gate || 'unknown'))
    for (const run of report.runs) {
      const row = '- ' + (run.device || 'unknown') + ': ' + (run.gate || 'unknown')
      const bits = []
      if (run.metrics) bits.push(run.metrics.length + ' metrics')
      if (run.regressions && run.regressions.length) bits.push(run.regressions.length + ' regressions')
      parts.push(row + (bits.length ? ' · ' + bits.join(' · ') : '') + (run.error ? ' — ' + clip(run.error, 500) : ''))
    }
    if (report.historyPaths && report.historyPaths.length) parts.push('History: ' + report.historyPaths.join(', '))
    return clip(parts.join('\n\n'), MAX_TEXT_CHARS)
  }
  if (report.test) {
    const test = report.test
    const duration = Number.isFinite(test.durationMs) ? ' in ' + formatDuration(test.durationMs) : ''
    parts.push('Result: ' + (test.result || (test.ok ? 'passed' : 'failed')) + duration)
    if (test.project) parts.push('Project: ' + test.project + (test.scheme ? ' · scheme ' + test.scheme : '') + (test.configuration ? ' · ' + test.configuration : ''))
    if (test.destination) parts.push('Destination: ' + test.destination)
    if (test.summary) parts.push(test.summary)
  }
  const env = report.environment && typeof report.environment === 'object' ? report.environment : {}
  if (env.device || env.os) parts.push('Environment: ' + [env.scheme, env.configuration, env.device, env.os].filter(Boolean).join(' · '))

  const metrics = Array.isArray(report.metrics) ? report.metrics : []
  if (metrics.length > 0) {
    const rows = metrics.map((row) => {
      const current = metricValue(row.median) + ' ' + (row.unit || '')
      const baseline = Number.isFinite(row.baseline) ? ' vs ' + metricValue(row.baseline) + ' ' + (row.unit || '') : ''
      const delta = Number.isFinite(row.deltaPercent) ? ' (' + (row.deltaPercent >= 0 ? '+' : '') + row.deltaPercent.toFixed(1) + '%)' : ''
      return '- ' + row.test + ' · ' + row.metric + ': ' + current + baseline + delta + ' — ' + statusLabel(row.status)
    })
    parts.push('Metrics (' + metrics.length + '):\n' + rows.join('\n'))
  } else if (!report.error) {
    parts.push('Metrics: none found. Add an XCTest measure(metrics:) block and rerun.')
  }

  const regressions = Array.isArray(report.regressions) ? report.regressions : []
  if (regressions.length > 0) {
    parts.push('Regressions (' + regressions.length + '):\n' + regressions.map((entry) => '- ' + entry.test + ' · ' + entry.metric + ': ' + metricValue(entry.delta) + ' ' + (entry.unit || '') + ' over baseline').join('\n'))
  }
  const mismatch = Array.isArray(report.environmentMismatch) ? report.environmentMismatch : []
  if (mismatch.length > 0) parts.push('Baseline environment differs: ' + mismatch.join(', '))
  if (report.baseline && typeof report.baseline === 'object') {
    const state = report.baseline.updated ? 'updated' : report.baseline.error ? 'invalid' : report.baseline.exists ? 'existing' : 'not found'
    parts.push('Baseline: ' + (report.baseline.path || 'unknown') + ' (' + state + ')')
    if (!report.baseline.exists && !report.baseline.updated) parts.push('Run again with update_baseline=true after reviewing the numbers.')
  }
  if (report.gate) parts.push('Gate: ' + report.gate)
  if (report.historyPath) parts.push('History: ' + report.historyPath)
  if (report.historyError) parts.push('History warning: ' + report.historyError)
  if (report.resultBundlePath) parts.push('Result bundle: ' + report.resultBundlePath)
  if (report.logPath) parts.push('Log: ' + report.logPath)
  if (report.hint) parts.push('Hint: ' + report.hint)
  return clip(parts.join('\n\n'), MAX_TEXT_CHARS)
}

function createPerformanceTool(ctx, config, runner) {
  return {
    name: 'apple_dev_performance_test',
    description:
      'Run XCTest performance tests (measure(metrics:) with XCTClockMetric, XCTMemoryMetric, XCTApplicationLaunchMetric, etc.) and compare the .xcresult samples with a JSON baseline. Defaults to Release, no coverage, no parallel testing, no attachments and metrics enabled; pass only_testing (preferred) or test_plan. First run with update_baseline=true to create PerfBaselines/<scheme>-<device>-<os>-<configuration>.json in the app repo; later runs gate on median regressions (default 10 percent plus an absolute floor) and report environment mismatches. Use apple_dev_performance_profile (xctrace) to investigate a reported regression, not as the gate.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Project/workspace or directory to search. Defaults to the session directory.' },
        scheme: { type: 'string', description: 'Xcode scheme containing the performance tests; auto-selected when only one scheme exists.' },
        configuration: { type: 'string', description: 'Build configuration (default Release; use a Profile configuration if needed).' },
        destination: { type: 'string', description: 'Explicit xcodebuild destination; overrides device/platform/os.' },
        platform: { type: 'string', description: 'iOS, tvOS, watchOS, visionOS, macOS, or a device platform.' },
        device: { type: 'string', description: 'Simulator name/UDID or physical-device selector.' },
        os: { type: 'string', description: 'Simulator runtime version for the destination.' },
        only_testing: { type: 'array', items: { type: 'string' }, maxItems: 50, description: 'Performance test identifiers, e.g. MyAppPerformanceTests/LaunchTests/testColdLaunch. Use this to run only the feature-relevant tests.' },
        skip_testing: { type: 'array', items: { type: 'string' }, maxItems: 50, description: 'Optional test identifiers to skip.' },
        test_plan: { type: 'string', description: 'Optional test plan name; only_testing is still recommended.' },
        devices: { type: 'array', items: { type: 'string' }, maxItems: 10, description: 'Run the same performance tests on several simulators in sequence (device matrix). baseline_path/result_bundle_path must be omitted; each device gets its own environment baseline.' },
        baseline_path: { type: 'string', description: 'Baseline JSON path (single-device runs only). Defaults to <project>/PerfBaselines/<scheme>-<device>-<os>-<configuration>.json.' },
        baseline_directory: { type: 'string', description: 'Directory for automatic per-environment baseline files (default <project>/PerfBaselines).' },
        history_path: { type: 'string', description: 'Directory for JSONL run history used by apple_dev_performance_trend (default .apple-dev/perf-history).' },
        tolerance_percent: { type: 'number', minimum: 0, maximum: 100, description: 'Allowed median regression percentage (default 10).' },
        update_baseline: { type: 'boolean', description: 'Write the current metrics as the new baseline after a passing test run. Review the diff before committing the baseline.' },
        strict_environment: { type: 'boolean', description: 'Fail when the baseline device/OS/configuration differs instead of only warning.' },
        result_bundle_path: { type: 'string', description: 'Where xcodebuild writes the .xcresult. Defaults under .apple-dev/perf/; an existing path is rejected because xcodebuild will not overwrite it.' },
        derived_data_path: { type: 'string', description: 'Derived data directory for xcodebuild.' },
        extra_args: { type: 'array', items: { type: 'string' }, maxItems: 50, description: 'Extra xcodebuild arguments appended after test.' },
        timeout_ms: { type: 'integer', minimum: 1000, maximum: 3900000, description: 'Test command timeout (defaults to the plugin configuration).' },
      },
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (args, value) => renderText(formatPerformanceReport(value)),
    },
    timeoutMs: 3900000,
    async execute(args, exec) {
      const input = args && typeof args === 'object' ? args : {}
      const problem = platformProblem()
      if (problem) return { tool: 'apple_dev_performance_test', ok: false, error: problem, gate: 'unsupported-platform' }
      const cwd = sessionDirectory(ctx, exec)
      const signal = exec ? exec.signal : undefined
      const onlyTesting = stringList(input.only_testing)
      const testPlan = text(input.test_plan).trim()
      if (onlyTesting.length === 0 && testPlan.length === 0) {
        throw new Error('Pass only_testing (preferred) or test_plan so the tool does not run the whole suite.')
      }
      const tolerancePercent = clamp(number(input.tolerance_percent, DEFAULT_TOLERANCE), 0, 100)
      const updateBaseline = boolean(input.update_baseline, false)
      const strictEnvironment = boolean(input.strict_environment, false)
      const devices = stringList(input.devices)
      if (devices.length > 1) {
        if (text(input.baseline_path).trim()) {
          return { tool: 'apple_dev_performance_test', ok: false, gate: 'matrix-baseline-path', error: 'baseline_path cannot be combined with devices; use baseline_directory so each environment gets its own file.' }
        }
        if (text(input.result_bundle_path).trim()) {
          return { tool: 'apple_dev_performance_test', ok: false, gate: 'matrix-result-bundle', error: 'result_bundle_path cannot be combined with devices; each device gets its own generated result bundle.' }
        }
        const started = Date.now()
        const runs = []
        for (const device of devices) {
          const one = await createPerformanceTool(ctx, config, runner).execute({ ...input, devices: undefined, device }, exec)
          runs.push({ device, ...one })
        }
        const matrixOk = runs.every((run) => run.ok === true)
        return {
          tool: 'apple_dev_performance_test',
          ok: matrixOk,
          gate: matrixOk ? 'pass' : 'matrix-failed',
          matrix: true,
          runs,
          count: runs.length,
          historyPaths: runs.map((run) => run.historyPath).filter(Boolean),
          durationMs: Date.now() - started,
        }
      }
      const device = devices.length === 1 ? devices[0] : text(input.device)
      const requestedBundle = text(input.result_bundle_path).trim()
      if (requestedBundle.length > 0) {
        const existing = await stat(resolveUserPath(cwd, requestedBundle)).catch(() => undefined)
        if (existing) {
          return {
            tool: 'apple_dev_performance_test',
            ok: false,
            gate: 'result-bundle-exists',
            error: 'The result bundle path already exists: ' + resolveUserPath(cwd, requestedBundle) + '. xcodebuild requires a new path; remove it or choose another result_bundle_path.',
          }
        }
      }
      const startedAt = Date.now()
      let result
      try {
        result = await executeTest(ctx, config, runner, {
          path: text(input.path),
          scheme: text(input.scheme) || undefined,
          configuration: text(input.configuration, 'Release'),
          destination: text(input.destination) || undefined,
          platform: text(input.platform) || undefined,
          device: device || undefined,
          os: text(input.os) || undefined,
          only_testing: onlyTesting,
          skip_testing: stringList(input.skip_testing),
          test_plan: testPlan || undefined,
          result_bundle_path: text(input.result_bundle_path).trim() || resolveUserPath(cwd, join('.apple-dev', 'perf', 'perf-' + Date.now().toString(36) + '.xcresult')),
          derived_data_path: text(input.derived_data_path) || undefined,
          extra_args: stringList(input.extra_args),
          timeout_ms: input.timeout_ms,
          include_metrics: true,
          coverage: false,
          export_attachments: false,
          parallel: false,
          retry_tests: 0,
        }, exec)
      } catch (error) {
        return { tool: 'apple_dev_performance_test', ok: false, gate: 'run-error', error: errorMessage(error), durationMs: Date.now() - startedAt }
      }

      if (result.kind === 'package') {
        return { tool: 'apple_dev_performance_test', ok: false, gate: 'no-xcode-scheme', error: 'XCTest performance metrics need an Xcode scheme, not a Swift package.', test: result, durationMs: Date.now() - startedAt }
      }

      const rows = flattenPerformanceMetrics(result.xcresult && result.xcresult.metrics)
      const xcode = await readXcodeVersion(runner, config, { signal })
      const environment = {
        scheme: result.scheme,
        configuration: result.configuration,
        device: (result.destinationDevice && result.destinationDevice.name) || result.destination,
        os: result.destinationDevice && result.destinationDevice.osVersion,
        platform: result.destinationDevice && result.destinationDevice.platform,
        ...(xcode.version ? { xcode: xcode.build ? `${xcode.version} (${xcode.build})` : xcode.version } : {}),
        arch: process.arch,
      }
      const baselinePath = text(input.baseline_path).trim()
        ? resolveUserPath(cwd, text(input.baseline_path))
        : defaultBaselinePath(cwd, result, text(input.baseline_directory))
      const read = rows.length > 0 ? await readPerformanceBaseline(baselinePath) : { ok: false, missing: true, path: baselinePath }
      const comparison = comparePerformance(rows, read.ok ? read.baseline : undefined, { tolerancePercent, environment })
      const byKey = {}
      for (const entry of comparison.comparisons) byKey[entry.test + '|' + entry.metric] = entry
      const metrics = rows.map((row) => {
        const compared = byKey[row.test + '|' + row.metric]
        return {
          test: row.test,
          metric: row.metric,
          unit: row.unit,
          samples: row.samples,
          count: row.count,
          median: row.median,
          mean: row.mean,
          stddev: row.stddev,
          min: row.min,
          max: row.max,
          status: compared ? compared.status : 'new',
          baseline: compared ? compared.baseline : undefined,
          baselineSamples: compared ? compared.baselineSamples : undefined,
          delta: compared ? compared.delta : undefined,
          deltaPercent: compared ? compared.deltaPercent : undefined,
          floor: compared ? compared.floor : undefined,
        }
      })

      let baselineUpdated = false
      let baselineWrite
      if (updateBaseline && result.ok && rows.length > 0) {
        const baseline = buildPerformanceBaseline(rows, environment)
        baselineWrite = await writePerformanceBaseline(baselinePath, baseline)
        baselineUpdated = baselineWrite.ok
      }

      let gate
      if (!result.ok) gate = 'test-failed'
      else if (rows.length === 0) gate = 'no-metrics'
      else if (baselineUpdated) gate = 'pass'
      else if (baselineWrite && !baselineWrite.ok) gate = 'baseline-write-failed'
      else if (!read.ok && !read.missing) gate = 'baseline-invalid'
      else if (!read.ok) gate = 'no-baseline'
      else if (comparison.environmentMismatch.length > 0 && strictEnvironment) gate = 'environment-mismatch'
      else if (comparison.regressions.length > 0) gate = 'regression'
      else gate = 'pass'

      const ok = result.ok === true && gate !== 'no-metrics' && gate !== 'baseline-invalid' && gate !== 'baseline-write-failed' && gate !== 'regression' && gate !== 'environment-mismatch'
      const baselineInfo = {
        path: baselinePath,
        exists: read.ok,
        updated: baselineUpdated,
      }
      if (read.ok) {
        baselineInfo.createdAt = read.baseline.createdAt
        baselineInfo.environment = read.baseline.environment
      }
      if (!read.ok && !read.missing && read.error) baselineInfo.error = read.error
      if (baselineWrite && !baselineWrite.ok) baselineInfo.error = baselineWrite.error
      let hint
      if (!read.ok && !read.missing && !baselineUpdated) hint = 'The baseline JSON is unreadable; fix or delete it before gating: ' + (read.error || 'invalid JSON')
      if (read.missing && !baselineUpdated && rows.length > 0) hint = 'Review the numbers, then rerun with update_baseline=true to create the baseline JSON.'
      if (rows.length === 0 && result.ok) hint = 'No XCTMetric samples were found. Add measure(metrics:) and run only that performance test.'
      if (comparison.environmentMismatch.length > 0 && gate !== 'pass') hint = 'The baseline was recorded for a different environment; rebaseline deliberately or use strict_environment=false.'

      let historyPath
      let historyError
      if (rows.length > 0) {
        const historyDirectory = resolveUserPath(cwd, text(input.history_path, '.apple-dev/perf-history'))
        const history = await appendPerformanceHistory(historyDirectory, {
          recordedAt: new Date().toISOString(),
          environment,
          gate,
          tolerancePercent,
          metrics: metrics.map((row) => ({
            test: row.test,
            metric: row.metric,
            unit: row.unit,
            median: row.median,
            mean: row.mean,
            stddev: row.stddev,
            count: row.count,
            status: row.status,
            baseline: row.baseline,
            deltaPercent: row.deltaPercent,
          })),
          baselinePath,
          resultBundlePath: result.resultBundlePath,
        })
        if (history.ok) historyPath = history.path
        else historyError = history.error
      }

      return {
        tool: 'apple_dev_performance_test',
        ok,
        gate,
        environment,
        test: {
          ok: result.ok,
          result: result.result,
          summary: result.summary,
          executed: result.executed,
          failureCount: result.failureCount,
          failingTests: result.failingTests,
          project: result.project,
          scheme: result.scheme,
          configuration: result.configuration,
          destination: result.destination,
          destinationDevice: result.destinationDevice,
          resultBundlePath: result.resultBundlePath,
          logPath: result.logPath,
          durationMs: result.durationMs,
        },
        metrics,
        regressions: comparison.regressions,
        environmentMismatch: comparison.environmentMismatch,
        tolerancePercent,
        baseline: baselineInfo,
        ...(historyPath ? { historyPath } : {}),
        ...(historyError ? { historyError } : {}),
        resultBundlePath: result.resultBundlePath,
        logPath: result.logPath,
        durationMs: Date.now() - startedAt,
        ...(hint ? { hint } : {}),
        ...(!result.ok && result.error ? { error: result.error } : {}),
      }
    },
    presentCall: (args) => ({
      card: 'terminal',
      title: 'Performance: ' + (args && typeof args === 'object' && typeof args.scheme === 'string' ? args.scheme : 'XCTest'),
      description: 'Run XCTest performance tests and compare with the baseline',
    }),
    presentResult: (_args, result) => ({
      card: 'terminal',
      title: result && result.ok ? 'Performance test' : 'Performance regression',
      output: clip(formatPerformanceReport(result), 5000),
      exitCode: result && result.ok ? 0 : 1,
    }),
  }
}

export function createPerformanceTools(ctx, config, runner) {
  return [createPerformanceTool(ctx, config, runner)]
}
