/**
 * SwiftPM test helpers that are pure: coverage JSON normalization and the
 * codecov path printed by `swift test --show-codecov-path`.
 *
 * SwiftPM's coverage JSON is llvm-cov's export format (not xccov JSON), so it
 * gets its own small normalizer instead of pretending to be an Xcode target.
 */

/**
 * Translate an Xcode test identifier (Target/Class/test) into the SwiftPM
 * filter specifier (Target.Class/test). Identifiers without two slashes are
 * passed through so callers can still supply a raw regex.
 */
export function swiftTestFilterIdentifier(value) {
  const text = typeof value === 'string' ? value.trim() : ''
  if (text.length === 0) return ''
  const parts = text.split('/')
  if (parts.length < 3) return text
  return parts[0] + '.' + parts.slice(1).join('/')
}

function number(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : undefined
  }
  return undefined
}

function integer(value) {
  const parsed = number(value)
  return parsed === undefined ? undefined : Math.trunc(parsed)
}

/**
 * Find the coverage JSON path in `swift test --show-codecov-path` output.
 * Warnings and build lines may precede the path; the last existing-looking
 * `.json` line wins.
 *
 * @param {string} text combined stdout/stderr.
 * @returns {string} absolute path or an empty string.
 */
export function swiftCoveragePathFromOutput(text) {
  let candidate = ''
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim()
    if (line.endsWith('.json') && line.includes('/')) candidate = line
  }
  return candidate
}

/**
 * Normalize llvm-cov JSON (as emitted by SwiftPM) into the coverage shape used
 * by `apple_dev_test` / `apple_dev_test_results`.
 *
 * @param {unknown} value parsed JSON.
 * @returns {object|undefined} normalized coverage.
 */
export function parseSwiftCoverageJson(value) {
  const input = value && typeof value === 'object' ? value : undefined
  if (!input) return undefined
  const data = Array.isArray(input.data) ? input.data[0] : undefined
  if (!data || typeof data !== 'object') return undefined
  const totals = data.totals && typeof data.totals === 'object' ? data.totals : {}
  const lines = totals.lines && typeof totals.lines === 'object' ? totals.lines : {}
  const coveredLines = integer(lines.covered)
  const executableLines = integer(lines.count)
  const percent = number(lines.percent)
  const files = (Array.isArray(data.files) ? data.files : []).map((raw) => {
    const file = raw && typeof raw === 'object' ? raw : {}
    const summary = file.summary && typeof file.summary === 'object' ? file.summary : {}
    const fileLines = summary.lines && typeof summary.lines === 'object' ? summary.lines : {}
    const filePercent = number(fileLines.percent)
    const filename = typeof file.filename === 'string' ? file.filename : ''
    return {
      name: filename.split('/').pop() || filename,
      path: filename,
      lineCoverage: filePercent === undefined ? undefined : filePercent / 100,
      coveredLines: integer(fileLines.covered),
      executableLines: integer(fileLines.count),
    }
  }).filter((file) => file.path.length > 0)
  if (percent === undefined && coveredLines === undefined) return undefined
  const normalizedPercent = percent === undefined ? undefined : Math.round(percent * 10) / 10
  return {
    format: 'llvm-cov-json',
    lineCoverage: percent === undefined ? undefined : percent / 100,
    percent: normalizedPercent,
    coveredLines,
    executableLines,
    targets: [{
      name: 'Swift package',
      lineCoverage: percent === undefined ? undefined : percent / 100,
      coveredLines,
      executableLines,
      files: files.slice(0, 20),
    }],
    targetCount: 1,
    fileCount: files.length,
  }
}
