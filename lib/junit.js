/**
 * JUnit XML generation for test runs.
 *
 * Xcode's result bundle and parsed `swift test` output both reduce to the same
 * small shape: a list of test cases with a status. This module is pure so the
 * CI contract can be tested without Xcode.
 */

function escapeXml(value) {
  return String(value ?? '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')
}

function statusOf(value) {
  const text = String(value ?? '').trim().toLowerCase()
  if (text === 'passed' || text === 'pass' || text === 'succeeded' || text === 'success') return 'passed'
  if (text === 'failed' || text === 'fail' || text === 'failure' || text === 'error') return 'failed'
  if (text === 'skipped' || text === 'skip' || text === 'pending') return 'skipped'
  return 'unknown'
}

function normalizeCase(entry) {
  const value = entry && typeof entry === 'object' ? entry : {}
  const id = String(value.id || value.name || value.identifier || '').trim()
  const name = String(value.name || value.id || value.identifier || 'test').trim()
  const suite = String(value.suite || value.target || value.classname || '').trim()
  const status = statusOf(value.status || value.result)
  const durationMs = Number.isFinite(value.durationMs) ? Math.max(0, value.durationMs) : undefined
  const messages = []
  if (typeof value.message === 'string' && value.message.trim().length > 0) messages.push(value.message.trim())
  if (Array.isArray(value.failures)) {
    for (const failure of value.failures) {
      if (typeof failure === 'string' && failure.trim().length > 0) messages.push(failure.trim())
      else if (failure && typeof failure === 'object' && typeof failure.message === 'string') messages.push(failure.message)
    }
  }
  return { id, name, suite, status, durationMs, message: messages.join('\n') }
}

/**
 * Build one JUnit XML document.
 *
 * @param {object} options name, tests (array), timeMs.
 * @returns {string} XML text ending in a newline.
 */
export function buildJunitXml({ name = 'Apple Dev Tests', tests = [], timeMs } = {}) {
  const cases = (Array.isArray(tests) ? tests : []).map(normalizeCase).filter((entry) => entry.name.length > 0)
  const counts = { passed: 0, failed: 0, skipped: 0, unknown: 0 }
  for (const entry of cases) counts[entry.status] += 1
  const totalTime = Number.isFinite(timeMs) ? Math.max(0, timeMs) / 1000 : cases.reduce((sum, entry) => sum + (entry.durationMs || 0), 0) / 1000
  const suiteName = escapeXml(name)
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<testsuites name="${suiteName}" tests="${cases.length}" failures="${counts.failed}" errors="0" skipped="${counts.skipped}" time="${totalTime.toFixed(3)}">`,
    `  <testsuite name="${suiteName}" tests="${cases.length}" failures="${counts.failed}" errors="0" skipped="${counts.skipped}" time="${totalTime.toFixed(3)}">`,
  ]
  for (const entry of cases) {
    const attrs = [
      `name="${escapeXml(entry.name)}"`,
      entry.suite.length > 0 ? `classname="${escapeXml(entry.suite)}"` : undefined,
      entry.durationMs === undefined ? undefined : `time="${(entry.durationMs / 1000).toFixed(3)}"`,
    ].filter(Boolean)
    if (entry.status === 'failed') {
      lines.push(`    <testcase ${attrs.join(' ')}>`)
      lines.push(`      <failure message="${escapeXml(entry.message || 'test failed')}">${escapeXml(entry.message || '')}</failure>`)
      lines.push('    </testcase>')
    } else if (entry.status === 'skipped') {
      lines.push(`    <testcase ${attrs.join(' ')}>`)
      lines.push('      <skipped/>')
      lines.push('    </testcase>')
    } else {
      lines.push(`    <testcase ${attrs.join(' ')}/>`)
    }
  }
  lines.push('  </testsuite>', '</testsuites>', '')
  return lines.join('\n')
}
