/**
 * `apple_dev_signing` and `apple_dev_logs` — the diagnostics half of the
 * Apple Dev tool surface.
 *
 * Both tools are read-only and delegate to `lib/signing.js` /
 * `lib/logs.js`; this module owns the model-facing parameter schemas and the
 * concise text renderers. Child processes only run through the injected
 * `runner`, paths resolve against the session working directory, and a
 * non-macOS Host returns a readable `{ ok: false, error }` result.
 *
 * Empty is normal here: a machine with no code-signing identities and no
 * provisioning profiles is a successful answer, not an error.
 */
import { mkdir, readdir, stat } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { clip, errorMessage, formatBytes, plural, renderText, sections, tailLines } from './format.js'
import { platformProblem, resolveUserPath, saveLog, sessionDirectory } from './runner.js'
import { executeBuild } from './tools-project.js'
import { listSimulators, resolveDevice } from './simulator.js'
import {
  DEFAULT_PROFILE_LIMIT,
  MAX_PROFILE_LIMIT,
  SIGNING_ACTIONS,
  inspectApp,
  readEntitlements,
  readIdentities,
  readProvisioningProfiles,
  readProvisioningProfileFile,
  verifyApp,
} from './signing.js'
import {
  DEFAULT_CRASH_LIMIT,
  DEFAULT_LOG_LINES,
  DEFAULT_STREAM_MS,
  LOG_ACTIONS,
  LOG_LEVELS,
  MAX_CRASH_LIMIT,
  MAX_LOG_LINES,
  MAX_STREAM_MS,
  buildLogPredicate,
  combineLogPredicates,
  crashReportDirectories,
  listCrashReports,
  parseLogWindow,
  readCrashReport,
  showLogs,
  streamLogs,
} from './logs.js'
import { crashFacts, formatSymbolicatedReport, parseIps, readCrashText, symbolicateReport } from './crash.js'
import { buildDeviceCopyFromArgv, buildDeviceCrashFilesArgv, buildDeviceCrashReportArgv, buildDeviceSyslogArgv, filterDeviceSyslogOutput, parseDeviceCrashFiles, selectCrashFiles } from './device-logs.js'
import { buildDeviceListArgv, parseDeviceList, parseDevicectlJson, selectDevice } from './device.js'

/** Characters of command output handed to the model per result. */
const MAX_TEXT_CHARS = 12000

function clampLimit(value, fallback, min, max) {
  const number = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(number)))
}

function stringField(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function stringList(value) {
  return Array.isArray(value) ? value.filter((item) => typeof item === 'string' && item.trim().length > 0).map((item) => item.trim()) : []
}

function deviceSummary(device) {
  if (!device || typeof device !== 'object') return undefined
  return {
    udid: device.udid,
    name: device.name,
    platform: device.platform,
    osVersion: device.osVersion,
    state: device.state,
  }
}

function summarizeCandidates(candidates) {
  return (Array.isArray(candidates) ? candidates : [])
    .filter((device) => device && typeof device.udid === 'string')
    .slice(0, 12)
    .map((device) => deviceSummary(device))
}

function formatCandidates(candidates) {
  const list = Array.isArray(candidates) ? candidates : []
  if (list.length === 0) return ''
  const lines = list.map((device) => `- ${device.name} (${device.platform ?? '?'} ${device.osVersion ?? '?'}, ${device.state ?? '?'}): ${device.udid}`)
  return `Devices available:\n${lines.join('\n')}`
}

async function executableAvailable(runner, name, signal) {
  const result = await runner(['which', name], { signal, timeoutMs: 10000 }).catch(() => undefined)
  return Boolean(result && result.ok && typeof result.stdout === 'string' && result.stdout.trim().length > 0)
}

async function resolvePhysicalLogDevice(runner, selector, { signal } = {}) {
  const requested = stringField(selector)
  if (requested.length === 0) {
    return { ok: false, error: 'A physical device selector (UDID, CoreDevice identifier or exact name) is required.' }
  }
  const result = await runner(buildDeviceListArgv(), { signal, timeoutMs: 30000 })
  if (!result.ok) {
    return { ok: false, error: `Could not list physical devices: ${clip(result.stderr.trim() || result.stdout.trim() || result.spawnError || `exit ${result.exitCode}`, 1000)}` }
  }
  let json
  try {
    json = parseDevicectlJson(result.stdout)
  } catch (error) {
    return { ok: false, error: errorMessage(error) }
  }
  const resolved = selectDevice(parseDeviceList(json), requested)
  if (!resolved.device) {
    return { ok: false, error: resolved.error, candidates: resolved.candidates }
  }
  return { ok: true, device: resolved.device }
}

async function pullCrashReportsViaDevicectl(runner, device, destination, { limit = DEFAULT_CRASH_LIMIT, signal } = {}) {
  const selector = device.udid || device.identifier
  if (!selector) return { ok: false, error: 'The selected device has no UDID or identifier.' }
  const listed = await runner(buildDeviceCrashFilesArgv(selector), { signal, timeoutMs: 60000 })
  if (!listed.ok) {
    return { ok: false, error: listed.spawnError || listed.stderr.trim() || listed.stdout.trim() || ('devicectl info files exited ' + listed.exitCode) }
  }
  let json
  try {
    json = parseDevicectlJson(listed.stdout)
  } catch (error) {
    return { ok: false, error: errorMessage(error) }
  }
  const files = selectCrashFiles(parseDeviceCrashFiles(json), limit)
  const copied = []
  const errors = []
  for (const file of files) {
    const safeName = basename(file.relativePath || file.name).replace(/[^\w.-]+/g, '-')
    const target = join(destination, safeName)
    const result = await runner(buildDeviceCopyFromArgv(selector, file.relativePath || file.name, target), { signal, timeoutMs: 120000 })
    if (result.ok) {
      copied.push({ source: file.relativePath || file.name, destination: target, size: file.size, modified: file.modified })
    } else {
      errors.push({ source: file.relativePath || file.name, error: result.spawnError || result.stderr.trim() || ('devicectl copy exited ' + result.exitCode) })
    }
  }
  return { ok: errors.length === 0 || copied.length > 0, copied, errors, total: files.length }
}

function formatTimestamp(value) {
  const text = typeof value === 'string' ? value : ''
  if (text.length === 0) return 'unknown time'
  const parsed = Date.parse(text)
  if (Number.isNaN(parsed)) return text
  return `${new Date(parsed).toISOString().replace('T', ' ').slice(0, 19)} UTC`
}

function entityValue(value, maxChars = 160) {
  if (value === null) return 'null'
  if (typeof value === 'boolean' || typeof value === 'number') return String(value)
  if (typeof value === 'string') return clip(JSON.stringify(value), maxChars)
  if (Array.isArray(value)) {
    const items = value.map((item) => {
      if (typeof item === 'string') return item
      if (typeof item === 'number' || typeof item === 'boolean' || item === null) return String(item)
      return clip(JSON.stringify(item), 80)
    })
    return clip(`[${items.join(', ')}]`, maxChars)
  }
  if (typeof value === 'object') return clip(JSON.stringify(value), maxChars)
  return String(value)
}

function warningLines(warnings) {
  const list = Array.isArray(warnings) ? warnings.filter((warning) => typeof warning === 'string' && warning.trim().length > 0) : []
  if (list.length === 0) return ''
  return `Warnings:\n${list.map((warning) => `- ${warning}`).join('\n')}`
}

function formatProfile(profile) {
  const heading = profile.name ?? profile.file ?? '(unnamed profile)'
  const facts = []
  if (profile.expirationDate) facts.push(profile.expired ? `EXPIRED ${String(profile.expirationDate).slice(0, 10)}` : `expires ${String(profile.expirationDate).slice(0, 10)}`)
  if (profile.expiresInDays !== undefined && profile.expired !== true) facts.push(`in ${profile.expiresInDays} day(s)`)
  if (profile.teamName || profile.teamIdentifier) {
    facts.push([profile.teamName, profile.teamIdentifier ? `(${profile.teamIdentifier})` : ''].filter(Boolean).join(' '))
  }
  if (profile.applicationIdentifier) facts.push(`app ${profile.applicationIdentifier}`)
  if (profile.uuid) facts.push(`UUID ${profile.uuid}`)
  if (profile.provisionedDevices !== undefined) facts.push(plural(profile.provisionedDevices, 'device'))
  if (Array.isArray(profile.platform) && profile.platform.length > 0) facts.push(profile.platform.join('/'))
  if (profile.getTaskAllow === true) facts.push('get-task-allow')
  if (profile.isXcodeManaged) facts.push('Xcode-managed')
  const detail = facts.length > 0 ? `\n  ${facts.join('; ')}` : ''
  const error = profile.decodeError ? `\n  decode error: ${profile.decodeError}` : ''
  return `- ${heading}${detail}${error}`
}

export function formatSigningResult(value) {
  const report = value && typeof value === 'object' ? value : {}
  const action = typeof report.action === 'string' ? report.action : 'unknown'
  const parts = [`apple_dev_signing · ${action}`]
  const operationFailed = typeof report.error === 'string' && report.error.length > 0
  if (operationFailed) parts.push(`error: ${clip(report.error, 2000)}`)

  if (action === 'diagnose') {
    if (operationFailed) return sections(...parts)
    parts.push(`Status: ${report.status || 'unknown'}`)
    if (report.path) parts.push(`App: ${report.path}`)
    const app = report.app && typeof report.app === 'object' ? report.app : {}
    if (app.bundleId) parts.push(`Bundle: ${app.bundleId}`)
    if (app.teamIdentifier) parts.push(`Team: ${app.teamIdentifier}`)
    parts.push(`Signature: ${app.signed ? 'signed' : 'NOT SIGNED'}`)
    if (report.profile) {
      parts.push(`Profile: ${report.profilePath || 'embedded'}`)
      parts.push(formatProfile({ ...report.profile, name: report.profile.name || 'embedded profile' }))
    } else if (report.profileError) {
      parts.push(`Profile: could not decode — ${clip(report.profileError, 500)}`)
    }
    const issues = Array.isArray(report.issues) ? report.issues : []
    if (issues.length > 0) {
      parts.push(issues.map((issue) => `- [${issue.severity}] ${issue.code}: ${issue.message}${issue.fix ? `\n  fix: ${issue.fix}` : ''}`).join('\n'))
    } else {
      parts.push('No signing issues detected.')
    }
    return sections(...parts)
  }

  if (action === 'repair') {
    if (report.dryRun) {
      parts.push('Dry run: no build was executed.')
      if (report.scheme) parts.push(`Scheme: ${report.scheme} · ${report.configuration || 'Release'} · ${report.destination || 'generic/platform=iOS'}`)
      if (Array.isArray(report.flags)) parts.push(`Flags: ${report.flags.join(' ')}`)
      if (report.message) parts.push(report.message)
      return sections(...parts)
    }
    const build = report.build && typeof report.build === 'object' ? report.build : {}
    parts.push(`Build: ${build.summary || (report.ok ? 'succeeded' : 'failed')}`)
    if (report.scheme) parts.push(`Scheme: ${report.scheme} · ${report.configuration || 'Release'}`)
    if (Array.isArray(report.flags)) parts.push(`Signing flags: ${report.flags.join(' ')}`)
    if (build.logPath) parts.push(`Log: ${build.logPath}`)
    if (build.error) parts.push(`Error: ${clip(build.error, 2000)}`)
    return sections(...parts)
  }

  if (action === 'identities') {
    const count = Number(report.count) || 0
    parts.push(`Code-signing identities: ${plural(count, 'valid identity', 'valid identities')}`)
    const identities = Array.isArray(report.identities) ? report.identities : []
    if (count === 0 && typeof report.error !== 'string') {
      parts.push('No code-signing identities are installed. Add the Apple ID in Xcode → Settings → Accounts (Manage Certificates → Apple Development), or import a .p12 / provisioning profile.')
    } else if (count > 0) {
      parts.push(identities.map((identity) => `- ${identity.hash}  ${identity.name}`).join('\n'))
      if (report.truncated) parts.push(`(showing the first ${identities.length} identities; raise \`limit\` for more)`)
    }
    const warnings = warningLines(report.warnings)
    if (warnings) parts.push(warnings)
  } else if (action === 'profiles') {
    const profiles = Array.isArray(report.profiles) ? report.profiles : []
    const total = Number(report.total)
    const count = Number(report.count)
    const shown = Number.isFinite(count) ? count : profiles.length
    const found = Number.isFinite(total) ? ` of ${total} found` : ''
    parts.push(`Provisioning profiles: ${shown} shown${found}`)
    if (profiles.length === 0) {
      parts.push('No .mobileprovision profiles were found. This is normal until Xcode downloads one for a team (Xcode → Settings → Accounts → Download Manual Profiles).')
    } else {
      parts.push(profiles.map(formatProfile).join('\n'))
    }
    if (report.truncated) parts.push('(more profiles exist; raise `limit` or inspect a specific directory with `path`)')
    const directories = Array.isArray(report.directories) ? report.directories : []
    if (directories.length > 0) {
      parts.push(`Scanned:\n${directories.map((entry) => `- ${entry.directory}: ${entry.exists ? plural(entry.files, 'profile file') : 'directory not found'}`).join('\n')}`)
    }
    const warnings = warningLines(report.warnings)
    if (warnings) parts.push(warnings)
  } else if (action === 'inspect') {
    if (operationFailed) return sections(...parts)
    parts.push(`Code signature: ${report.path ?? 'unknown path'}`)
    const details = report.details && typeof report.details === 'object' ? report.details : {}
    const lines = [`- status: ${report.signed ? 'signed' : 'NOT SIGNED'}`]
    const add = (label, field) => {
      if (field === undefined || field === null || String(field).length === 0) return
      lines.push(`- ${label}: ${field}`)
    }
    add('identifier', details.identifier)
    if (report.signed) add('team', details.teamIdentifier ?? 'not set')
    add('format', details.format)
    if (details.codeDirectory && (details.codeDirectory.version || details.codeDirectory.size)) {
      const directory = details.codeDirectory
      add('code directory', `v${directory.version ?? '?'}, ${directory.size ?? '?'} bytes${directory.location ? `, ${directory.location}` : ''}`)
    }
    if (details.flags && details.flags.raw) {
      add('flags', `${details.flags.raw} (${Array.isArray(details.flags.names) && details.flags.names.length > 0 ? details.flags.names.join(', ') : 'none'})`)
    }
    add('hash type', details.hashType)
    add('cdhash', details.cdhash)
    add('signature', details.signature)
    add('signature size', details.signatureSize)
    add('signed time', details.signedTime)
    if (Array.isArray(details.authorities) && details.authorities.length > 0) add('authorities', details.authorities.join(' → '))
    if (report.requirements) add('designated requirement', clip(report.requirements, 400))
    if (report.note) add('note', report.note)
    parts.push(lines.join('\n'))
    const warnings = warningLines(report.warnings)
    if (warnings) parts.push(warnings)
  } else if (action === 'entitlements') {
    if (operationFailed) return sections(...parts)
    parts.push(`Entitlements: ${report.path ?? 'unknown path'}`)
    const entitlements = report.entitlements && typeof report.entitlements === 'object' ? report.entitlements : {}
    const keys = Object.keys(entitlements).sort((left, right) => left.localeCompare(right))
    if (keys.length === 0) {
      parts.push(report.note ?? 'No entitlements are present in the signature.')
    } else {
      parts.push(`${plural(keys.length, 'entitlement')}:\n${keys.map((key) => `- ${key} = ${entityValue(entitlements[key])}`).join('\n')}`)
    }
    const warnings = warningLines(report.warnings)
    if (warnings) parts.push(warnings)
  } else if (action === 'verify') {
    if (operationFailed && !report.signature && !report.spctl) return sections(...parts)
    parts.push(`Signature verification: ${report.path ?? 'unknown path'}`)
    const signature = report.signature && typeof report.signature === 'object' ? report.signature : {}
    const spctl = report.spctl && typeof report.spctl === 'object' ? report.spctl : {}
    const lines = []
    lines.push(`- codesign --verify --deep --strict: ${signature.ok ? 'PASS' : 'FAIL'}${signature.exitCode !== null && signature.exitCode !== undefined ? ` (exit ${signature.exitCode})` : ''}`)
    if (signature.spawnError) lines.push(`  ${signature.spawnError}`)
    if (!signature.ok && signature.output) lines.push(`  ${clip(signature.output, 600)}`)
    if (spctl.available === false) {
      lines.push('- spctl --assess: unavailable (spctl could not run)')
    } else {
      const verdict = spctl.accepted ? 'ACCEPTED' : 'REJECTED'
      lines.push(`- spctl --assess: ${verdict}${spctl.reason ? ` (${spctl.reason})` : ''}`)
      if (spctl.source || spctl.origin) {
        lines.push(`  ${[spctl.source ? `source=${spctl.source}` : '', spctl.origin ? `origin=${spctl.origin}` : ''].filter(Boolean).join(', ')}`)
      }
      if (!spctl.accepted && spctl.output) lines.push(`  ${clip(spctl.output, 600)}`)
    }
    lines.push(`- verdict: ${report.verified ? 'signature valid' : 'signature INVALID'}; Gatekeeper ${spctl.available === false ? 'not assessed' : spctl.accepted ? 'accepted' : 'rejected'}`)
    parts.push(lines.join('\n'))
  }

  if (action !== 'identities' && action !== 'profiles') {
    const warnings = warningLines(report.warnings)
    if (warnings && !parts.includes(warnings)) parts.push(warnings)
  }
  return sections(...parts)
}

function formatLogsResult(value) {
  const report = value && typeof value === 'object' ? value : {}
  const action = typeof report.action === 'string' ? report.action : 'unknown'
  const parts = [`apple_dev_logs · ${action}`]
  if (report.device) {
    const device = report.device
    const label = report.deviceKind === 'device' ? 'Device' : 'Simulator'
    parts.push(`${label}: ${device.name} (${device.platform ?? '?'} ${device.osVersion ?? '?'}, ${device.state ?? '?'}) — ${device.udid}`)
  }
  if (typeof report.error === 'string' && report.error.length > 0) {
    parts.push(`error: ${clip(report.error, 2000)}`)
    const candidates = formatCandidates(report.candidates)
    if (candidates) parts.push(candidates)
  }

  if (action === 'show') {
    if (typeof report.error !== 'string') {
      const filterBits = [`last ${report.window ?? '?'}`]
      if (report.level) filterBits.push(`level ${report.level}`)
      if (report.predicate) filterBits.push(`predicate: ${report.predicate}`)
      parts.push(`- ${filterBits.join('; ')}`)
      const totalLines = Number(report.totalLines) || 0
      const lineLimit = Number(report.lineLimit) || 0
      const shownLines = typeof report.output === 'string' && report.output.length > 0 ? report.output.split(/\r?\n/).length : 0
      parts.push(`- captured ${plural(totalLines, 'log line')}; showing ${shownLines}${lineLimit > 0 ? ` (limit ${lineLimit})` : ''}${report.outputTruncated ? '; the runner truncated the stream, narrow `last` or add filters' : ''}`)
      if (report.durationMs !== undefined) parts.push(`- query took ${report.durationMs}ms`)
      const output = typeof report.output === 'string' ? report.output.trim() : ''
      parts.push(output.length > 0 ? output : '(no log lines matched the window/filters)')
    }
  } else if (action === 'stream' || action === 'device_stream') {
    if (typeof report.error !== 'string') {
      const filterBits = [`streamed ${report.streamedMs ?? '?'}ms`, `level ${report.level ?? 'debug'}`]
      if (report.predicate) filterBits.push(`predicate: ${report.predicate}`)
      parts.push(`- ${filterBits.join('; ')}`)
      const totalLines = Number(report.totalLines) || 0
      const lineLimit = Number(report.lineLimit) || 0
      const shownLines = typeof report.output === 'string' && report.output.length > 0 ? report.output.split(/\r?\n/).length : 0
      parts.push(`- captured ${plural(totalLines, 'log line')}; showing ${shownLines}${lineLimit > 0 ? ` (limit ${lineLimit})` : ''}${report.outputTruncated ? '; the runner truncated the stream, lower duration or add filters' : ''}`)
      if (report.logPath) parts.push(`- full log: ${report.logPath}`)
      const output = typeof report.output === 'string' ? report.output.trim() : ''
      parts.push(output.length > 0 ? output : '(no log lines matched the stream window/filters)')
    }
  } else if (action === 'crashes' || action === 'device_crashes') {
    const reports = Array.isArray(report.reports) ? report.reports : []
    const directories = Array.isArray(report.directories) ? report.directories : []
    if (typeof report.path === 'string' && action === 'device_crashes') parts.push(`- pulled to: ${report.path}`)
    if (typeof report.error !== 'string') {
      const count = Number(report.count) || 0
      const total = Number(report.total)
      const found = Number.isFinite(total) && total > count ? ` of ${total} found` : ''
      parts.push(`- crash reports: ${plural(count, 'report')}${found} (newest first)`)
      if (reports.length > 0) {
        parts.push(reports.map((entry) => `- ${entry.name}\n  ${formatTimestamp(entry.modified)} · ${formatBytes(entry.size)} · ${entry.path}`).join('\n'))
      } else {
        parts.push('No .ips/.crash reports were found in the searched directories.')
      }
      if (directories.length > 0) {
        parts.push(`Searched:\n${directories.map((entry) => `- ${entry.directory}: ${entry.exists ? plural(entry.count, 'report') : 'directory not found'}`).join('\n')}`)
      }
    }
    if (report.newest) {
      const newest = report.newest
      const metadata = newest.metadata && typeof newest.metadata === 'object' ? newest.metadata : {}
      const facts = []
      if (metadata.appName) facts.push(metadata.appName)
      if (metadata.version) facts.push(`version ${metadata.version}`)
      if (metadata.osVersion) facts.push(metadata.osVersion)
      if (metadata.bugType) facts.push(`bug_type ${metadata.bugType}`)
      if (metadata.exceptionType) facts.push(metadata.exceptionType)
      if (metadata.timestamp) facts.push(formatTimestamp(metadata.timestamp))
      parts.push(`Newest report: ${newest.name}\n- ${facts.join(' · ') || 'metadata unavailable'}\n- path: ${newest.path}`)
      const summary = newest.summary && typeof newest.summary === 'object' ? newest.summary : null
      if (summary) {
        const detail = []
        if (summary.exception?.type) detail.push(`${summary.exception.type}${summary.exception.signal ? ` / ${summary.exception.signal}` : ''}`)
        if (summary.termination?.indicator) detail.push(summary.termination.indicator)
        if (typeof summary.threadCount === 'number' && summary.threadCount > 0) detail.push(`${summary.threadCount} threads`)
        if (typeof summary.faultingThread === 'number' && summary.faultingThread >= 0) detail.push(`thread ${summary.faultingThread} crashed`)
        if (detail.length > 0) parts.push(`- ${detail.join(' · ')}`)
      }
      if (typeof newest.content === 'string' && newest.content.length > 0) {
        parts.push(newest.content)
        if (newest.contentTruncated) parts.push(`(report content clipped; the complete file is at ${newest.path})`)
      } else {
        parts.push('(report content omitted; pass include_content: true, or read the path)')
      }
    }
    const warnings = warningLines(report.warnings)
    if (warnings) parts.push(warnings)
  } else if (action === 'symbolicate') {
    if (typeof report.error !== 'string') parts.push(formatSymbolicatedReport(report))
  }

  return sections(...parts)
}

/* ------------------------------------------------------------------------- *
 * apple_dev_signing
 * ------------------------------------------------------------------------- */

async function resolveAppBundlePath(path) {
  const info = await stat(path).catch(() => undefined)
  if (!info) return undefined
  if (info.isDirectory() && path.endsWith('.app')) return path
  if (info.isDirectory() && path.endsWith('.xcarchive')) {
    const applications = join(path, 'Products', 'Applications')
    const names = await readdir(applications).catch(() => [])
    const app = names.find((name) => name.endsWith('.app'))
    return app ? join(applications, app) : undefined
  }
  if (info.isDirectory()) {
    const names = await readdir(path).catch(() => [])
    const app = names.find((name) => name.endsWith('.app'))
    return app ? join(path, app) : undefined
  }
  return undefined
}

async function readAppInfoPlist(runner, appPath, { cwd, signal } = {}) {
  const plist = join(appPath, 'Info.plist')
  const result = await runner(['plutil', '-convert', 'json', '-o', '-', plist], { cwd, signal, timeoutMs: 30000, label: 'plutil Info.plist' })
  if (!result.ok) return { ok: false, error: result.stderr.trim() || result.spawnError || 'plutil exited ' + result.exitCode }
  try {
    return { ok: true, info: JSON.parse(result.stdout) }
  } catch {
    return { ok: false, error: 'Could not parse ' + plist + ' as JSON.' }
  }
}

function profileMatchesBundle(applicationIdentifier, bundleId) {
  const appId = typeof applicationIdentifier === 'string' ? applicationIdentifier.trim() : ''
  const bundle = typeof bundleId === 'string' ? bundleId.trim() : ''
  if (appId.length === 0 || bundle.length === 0) return true
  const suffix = appId.includes('.') ? appId.slice(appId.indexOf('.') + 1) : appId
  if (suffix === '*') return true
  if (suffix.endsWith('.*')) return bundle.startsWith(suffix.slice(0, -1))
  return suffix === bundle
}

function createSigningTool(ctx, config, runner) {
  return {
    name: 'apple_dev_signing',
    description:
      'Inspect and repair Apple code signing/provisioning. Actions: identities, profiles, inspect, entitlements, verify (read-only diagnostics), diagnose (cross-check app bundle/team/entitlements/embedded profile/device and list actionable issues), repair (run xcodebuild with -allowProvisioningUpdates, optionally -allowProvisioningDeviceRegistration; dry_run returns the flags without building). Repair changes local signing assets, not project source. Empty keychain/profiles are normal, and credentials are never accepted.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: SIGNING_ACTIONS,
          description: 'Which signing query to run.',
        },
        path: {
          type: 'string',
          description: 'Path to the .app bundle, framework, binary or file (inspect/entitlements/verify), or a directory of .mobileprovision files (profiles, overrides the default Xcode stores). Defaults to the session working directory; relative paths resolve against it and `~/` is expanded.',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_PROFILE_LIMIT,
          description: `Maximum identities/profiles returned (default ${DEFAULT_PROFILE_LIMIT}, max ${MAX_PROFILE_LIMIT}).`,
        },
        profile_path: {
          type: 'string',
          description: 'For diagnose: explicit .mobileprovision path; defaults to the app embedded.mobileprovision when present.',
        },
        device: {
          type: 'string',
          description: 'For diagnose: device UDID to check against the profile provisionedDevices.',
        },
        team_id: {
          type: 'string',
          description: 'For diagnose: expected Apple Developer team ID.',
        },
        scheme: {
          type: 'string',
          description: 'For repair: Xcode scheme to build with automatic signing updates.',
        },
        configuration: {
          type: 'string',
          description: 'For repair: build configuration (default Release).',
        },
        destination: {
          type: 'string',
          description: 'For repair: xcodebuild destination (default generic/platform=iOS).',
        },
        allow_device_registration: {
          type: 'boolean',
          description: 'For repair: also pass -allowProvisioningDeviceRegistration.',
        },
        dry_run: {
          type: 'boolean',
          description: 'For repair: return the flags that would be used without running xcodebuild.',
        },
        extra_args: {
          type: 'array',
          items: { type: 'string' },
          description: 'For repair: extra xcodebuild arguments.',
        },
        timeout_ms: {
          type: 'integer',
          minimum: 1000,
          maximum: 3900000,
          description: 'For repair: build timeout.',
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (args, value) => renderText(formatSigningResult(value)),
    },
    timeoutMs: 300000,
    async execute(args, exec) {
      const input = args && typeof args === 'object' ? args : {}
      const action = stringField(input.action)
      if (!SIGNING_ACTIONS.includes(action)) {
        throw new Error(`\`action\` must be one of: ${SIGNING_ACTIONS.join(', ')}.`)
      }
      const platformError = platformProblem()
      if (platformError) return { ok: false, tool: 'apple_dev_signing', action, error: platformError }

      const cwd = sessionDirectory(ctx, exec)
      const signal = exec ? exec.signal : undefined
      const limit = clampLimit(input.limit, DEFAULT_PROFILE_LIMIT, 1, MAX_PROFILE_LIMIT)
      const requestedPath = stringField(input.path)
      const path = resolveUserPath(cwd, requestedPath)

      if (action === 'repair') {
        const scheme = stringField(input.scheme)
        if (scheme.length === 0) throw new Error('scheme is required for signing repair.')
        const configuration = stringField(input.configuration) || 'Release'
        const destination = stringField(input.destination) || 'generic/platform=iOS'
        const flags = ['-allowProvisioningUpdates']
        if (input.allow_device_registration === true) flags.push('-allowProvisioningDeviceRegistration')
        if (input.dry_run === true) {
          return {
            tool: 'apple_dev_signing',
            action,
            ok: true,
            dryRun: true,
            path,
            scheme,
            configuration,
            destination,
            flags,
            message: 'Would run xcodebuild build with automatic signing updates. Re-run without dry_run to apply.',
          }
        }
        const build = await executeBuild(ctx, config, runner, {
          path,
          scheme,
          configuration,
          destination,
          extra_args: [...flags, ...stringList(input.extra_args)],
          timeout_ms: input.timeout_ms,
        }, exec)
        return {
          tool: 'apple_dev_signing',
          action,
          ok: build.ok,
          path,
          scheme,
          configuration,
          destination,
          flags,
          project: build.project,
          build: {
            ok: build.ok,
            result: build.result,
            summary: build.summary,
            durationMs: build.durationMs,
            errorCount: build.errorCount,
            warningCount: build.warningCount,
            logPath: build.logPath,
            error: build.error,
          },
          ...(!build.ok ? { error: build.error || 'Signing repair build failed.' } : {}),
        }
      }

      if (action === 'diagnose') {
        const appPath = await resolveAppBundlePath(path)
        if (!appPath) return { tool: 'apple_dev_signing', action, ok: false, path, error: 'diagnose needs an .app bundle or .xcarchive.' }
        const inspect = await inspectApp(runner, appPath, { cwd, signal })
        const entitlements = await readEntitlements(runner, appPath, { cwd, signal })
        const info = await readAppInfoPlist(runner, appPath, { cwd, signal })
        const bundleId = info.ok && typeof info.info.CFBundleIdentifier === 'string' ? info.info.CFBundleIdentifier : inspect.details && inspect.details.identifier
        const appTeam = inspect.details && inspect.details.teamIdentifier
        const expectedTeam = stringField(input.team_id)
        const issues = []
        const addIssue = (severity, code, message, fix) => issues.push({ severity, code, message, ...(fix ? { fix } : {}) })

        if (!inspect.signed) addIssue('error', 'unsigned', 'The app is not code signed.', 'Sign it with a valid identity/profile or use signing repair.')
        if (expectedTeam && appTeam && appTeam !== expectedTeam) addIssue('error', 'team-mismatch', `App team ${appTeam} does not match expected team ${expectedTeam}.`, 'Select the correct DEVELOPMENT_TEAM / signing identity.')
        if (!bundleId) addIssue('warning', 'missing-bundle-id', 'Could not read CFBundleIdentifier from the app.', 'Check the app Info.plist.')

        const profilePath = stringField(input.profile_path)
          ? resolveUserPath(cwd, stringField(input.profile_path))
          : join(appPath, 'embedded.mobileprovision')
        const profileInfo = await stat(profilePath).catch(() => undefined)
        let profile
        if (!profileInfo) {
          addIssue('warning', 'missing-profile', 'No embedded.mobileprovision was found in the app.', 'Build with a provisioning profile or pass profile_path.')
        } else {
          profile = await readProvisioningProfileFile(runner, profilePath, { cwd, signal, device: stringField(input.device) })
          if (!profile.ok) {
            addIssue('error', 'profile-unreadable', 'Could not decode the provisioning profile: ' + profile.error, 'Recreate the profile in the developer portal or Xcode.')
          } else {
            const summary = profile.summary
            if (summary.teamIdentifier && appTeam && summary.teamIdentifier !== appTeam) {
              addIssue('error', 'profile-team-mismatch', `Profile team ${summary.teamIdentifier} does not match app team ${appTeam}.`, 'Use a profile for the same team as the signing identity.')
            }
            if (expectedTeam && summary.teamIdentifier && summary.teamIdentifier !== expectedTeam) {
              addIssue('error', 'profile-team-expected', `Profile team ${summary.teamIdentifier} does not match expected team ${expectedTeam}.`, 'Select a profile for the expected team.')
            }
            if (bundleId && !profileMatchesBundle(summary.applicationIdentifier, bundleId)) {
              addIssue('error', 'bundle-id-mismatch', `Profile app id ${summary.applicationIdentifier || '(unknown)'} does not match ${bundleId}.`, 'Use a profile whose App ID matches the bundle id (or a wildcard).')
            }
            if (summary.expired === true) addIssue('error', 'profile-expired', 'The provisioning profile has expired.', 'Regenerate it in the developer portal or Xcode.')
            else if (Number.isFinite(summary.expiresInDays) && summary.expiresInDays <= 30) addIssue('warning', 'profile-expiring', `The provisioning profile expires in ${summary.expiresInDays} day(s).`, 'Renew it before shipping.')
            if (summary.getTaskAllow === true) addIssue('warning', 'development-profile', 'The profile allows debugging (get-task-allow=true).', 'Use a distribution profile for release.')
            if (stringField(input.device) && profile.includesDevice === false) addIssue('error', 'device-not-provisioned', `Device ${stringField(input.device)} is not in the profile provisionedDevices.`, 'Register the device and regenerate the profile (or use -allowProvisioningDeviceRegistration).')
            const profileKeys = new Set(profile.entitlementKeys)
            const appKeys = Object.keys(entitlements.entitlements && typeof entitlements.entitlements === 'object' ? entitlements.entitlements : {})
            for (const key of appKeys) {
              if (['application-identifier', 'com.apple.developer.team-identifier', 'get-task-allow'].includes(key)) continue
              if (!profileKeys.has(key)) addIssue('warning', 'entitlement-not-in-profile', `App entitlement ${key} is not in the profile.`, 'Add the capability to the App ID/profile, or remove the entitlement.')
            }
          }
        }

        let verification
        if (inspect.signed) {
          verification = await verifyApp(runner, appPath, { cwd, signal })
          if (verification && verification.verified === false) addIssue('error', 'signature-invalid', 'codesign --verify failed for the app.', 'Re-sign the app with a valid identity/profile.')
        }
        const errors = issues.filter((issue) => issue.severity === 'error').length
        const warnings = issues.filter((issue) => issue.severity === 'warning').length
        return {
          tool: 'apple_dev_signing',
          action,
          ok: errors === 0,
          status: errors > 0 ? 'action-required' : warnings > 0 ? 'warning' : 'ok',
          path: appPath,
          app: { bundleId, teamIdentifier: appTeam, signed: inspect.signed },
          profilePath,
          profile: profile && profile.ok ? { ...profile.summary, deviceCount: profile.deviceCount, includesDevice: profile.includesDevice } : undefined,
          entitlements: { count: entitlements.count, available: entitlements.available },
          issues,
          errorCount: errors,
          warningCount: warnings,
          ...(verification ? { verification: { verified: verification.verified, spctl: verification.spctl } } : {}),
          ...(profile && !profile.ok ? { profileError: profile.error } : {}),
        }
      }

      if (action === 'identities') {
        const result = await readIdentities(runner, { cwd, signal })
        const identities = Array.isArray(result.identities) ? result.identities : []
        return {
          ...result,
          tool: 'apple_dev_signing',
          action,
          identities: identities.slice(0, limit),
          truncated: identities.length > limit,
        }
      }

      if (action === 'profiles') {
        const result = await readProvisioningProfiles(runner, {
          cwd,
          signal,
          limit,
          directories: requestedPath.length > 0 ? [path] : undefined,
        })
        return { ...result, tool: 'apple_dev_signing', action }
      }

      if (action === 'inspect') {
        const result = await inspectApp(runner, path, { cwd, signal })
        return { ...result, tool: 'apple_dev_signing', action }
      }

      if (action === 'entitlements') {
        const result = await readEntitlements(runner, path, { cwd, signal })
        return { ...result, tool: 'apple_dev_signing', action }
      }

      const result = await verifyApp(runner, path, { cwd, signal })
      return { ...result, tool: 'apple_dev_signing', action }
    },
  }
}

/* ------------------------------------------------------------------------- *
 * apple_dev_logs
 * ------------------------------------------------------------------------- */

function createLogsTool(ctx, config, runner) {
  return {
    name: 'apple_dev_logs',
    description:
      'Read simulator and physical-device diagnostics (read-only). Simulator actions: show (historical unified logs from a booted simulator via `xcrun simctl spawn <udid> log show`, filtered by process/subsystem/category/message text and a time window; pass level=info/debug to include those levels), stream (bounded live `log stream` for duration_ms, then return the captured lines and a full log path — use it while reproducing a bug), crashes (recent .ips/.crash crash reports for a simulator and the host, newest first, with a parsed summary and path for the newest; pass include_content=true to also return its text), symbolicate (parse an .ips report, resolve the crashed thread with `atos` against a .dSYM/.app, and return symbolized frames). Physical-device actions: device_stream (bounded syslog through `idevicesyslog`; requires libimobiledevice and a USB-visible device) and device_crashes (pull reports through `idevicecrashreport`, with a devicectl systemCrashLogs fallback for network-only devices). The device is a UDID, an exact simulator name, or "booted"; device_stream/device_crashes need a physical-device selector. Output is line- and character-capped — narrow `last`/`duration_ms` or add filters instead of raising `limit` for very noisy logs.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: LOG_ACTIONS,
          description: '`show`/`stream`/`crashes` for simulators, `device_stream`/`device_crashes` for physical devices (device_crashes falls back to devicectl for network-only devices), `symbolicate` for symbolized crash frames.',
        },
        device: {
          type: 'string',
          description: 'Simulator UDID, exact device name, or "booted"; for device_stream/device_crashes a physical-device UDID, CoreDevice identifier or exact name. Empty means the only booted simulator; for `crashes` an empty value falls back to host crash reports when no simulator is booted.',
        },
        process: {
          type: 'string',
          description: 'Only log lines from this process name (predicate `process == "..."`).',
        },
        subsystem: {
          type: 'string',
          description: 'Only lines from this logging subsystem (predicate `subsystem == "..."`), e.g. com.example.app or com.apple.network.',
        },
        category: {
          type: 'string',
          description: 'Only lines from this logging category (predicate `category == "..."`).',
        },
        message_contains: {
          type: 'string',
          description: 'Only lines whose event message contains this case-insensitive text (predicate `eventMessage CONTAINS[c] "..."`).',
        },
        last: {
          type: 'string',
          description: 'Time window for `show`: e.g. 30s, 5m, 2h, 1d. Default 5m; at most 24h.',
        },
        duration_ms: {
          type: 'integer',
          minimum: 500,
          maximum: MAX_STREAM_MS,
          description: `For stream/device_stream: how long to capture (default ${DEFAULT_STREAM_MS}, max ${MAX_STREAM_MS}). The stream process is stopped after the window; the app keeps running.`,
        },
        level: {
          type: 'string',
          enum: LOG_LEVELS,
          description: 'Log level: default (show), info, or debug. Stream defaults to debug; show defaults to default.',
        },
        predicate: {
          type: 'string',
          description: 'Raw `--predicate` expression for show/stream, e.g. "process == \"MyApp\" AND messageType == error". Combined with process/subsystem/category/message_contains using AND.',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_LOG_LINES,
          description: `For show: maximum output lines (default ${DEFAULT_LOG_LINES}, max ${MAX_LOG_LINES}). For crashes: maximum reports (default ${DEFAULT_CRASH_LIMIT}, max ${MAX_CRASH_LIMIT}); larger values are clamped.`,
        },
        path: {
          type: 'string',
          description: 'For crashes: crash-report directory to search instead of the simulator/host defaults. For device_crashes: destination directory for the pulled reports.',
        },
        include_content: {
          type: 'boolean',
          description: 'For crashes/device_crashes: include the newest report text (default false; the path and a parsed summary are returned instead).',
        },
        filter: {
          type: 'string',
          description: 'For device_crashes: pass -f to idevicecrashreport to copy only reports whose name contains this text (case-sensitive).',
        },
        timeout_ms: {
          type: 'integer',
          minimum: 1000,
          maximum: 300000,
          description: 'For device_crashes: how long to wait for idevicecrashreport (default 120000).',
        },
        report: {
          type: 'string',
          description: 'For symbolicate: path to the .ips report (use action=crashes to find one). Relative paths resolve against the session directory.',
        },
        dsym: {
          type: 'string',
          description: 'For symbolicate: a .dSYM bundle, a directory containing dSYMs, or the .app whose sibling .dSYM should be used.',
        },
        max_frames: {
          type: 'integer',
          minimum: 1,
          maximum: 200,
          description: 'For symbolicate: frames per thread (default 40, max 200).',
        },
        all_threads: {
          type: 'boolean',
          description: 'For symbolicate: include every thread instead of only the crashed one.',
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (args, value) => renderText(formatLogsResult(value)),
    },
    timeoutMs: 240000,
    async execute(args, exec) {
      const input = args && typeof args === 'object' ? args : {}
      const action = stringField(input.action)
      if (!LOG_ACTIONS.includes(action)) {
        throw new Error(`\`action\` must be one of: ${LOG_ACTIONS.join(', ')}.`)
      }
      const platformError = platformProblem()
      if (platformError) return { ok: false, tool: 'apple_dev_logs', action, error: platformError }

      const cwd = sessionDirectory(ctx, exec)
      const signal = exec ? exec.signal : undefined
      const selector = stringField(input.device)

      if (action === 'device_stream') {
        const limit = clampLimit(input.limit, DEFAULT_LOG_LINES, 1, MAX_LOG_LINES)
        const requested = Number(input.duration_ms)
        const durationMs = Number.isFinite(requested) ? Math.min(MAX_STREAM_MS, Math.max(500, Math.trunc(requested))) : DEFAULT_STREAM_MS
        const target = await resolvePhysicalLogDevice(runner, selector, { signal })
        if (!target.ok) {
          return { ok: false, tool: 'apple_dev_logs', action, error: target.error, candidates: summarizeCandidates(target.candidates) }
        }
        if (!(await executableAvailable(runner, 'idevicesyslog', signal))) {
          return {
            ok: false,
            tool: 'apple_dev_logs',
            action,
            device: deviceSummary(target.device),
            error: 'idevicesyslog is not installed.',
            hint: 'Install libimobiledevice (for example brew install libimobiledevice) to stream physical-device syslog. devicectl does not expose the unified log.',
          }
        }
        const device = target.device
        const udid = device.udid || device.identifier
        const argv = buildDeviceSyslogArgv(udid)
        const result = await runner(argv, { signal, timeoutMs: durationMs + 5000 })
        const stoppedByDuration = Boolean(result.timedOut)
        const raw = typeof result.stdout === 'string' && result.stdout.length > 0 ? result.stdout : (typeof result.stderr === 'string' ? result.stderr : '')
        const waitingForDevice = /Waiting for device with UDID .* to become available/i.test(raw)
        const filtered = filterDeviceSyslogOutput(raw, { process: input.process, messageContains: input.message_contains })
        const totalLines = filtered.length > 0 ? filtered.split(/\r?\n/).length : 0
        const ok = !result.spawnError && !result.cancelled && !waitingForDevice && (result.ok || stoppedByDuration || totalLines > 0)
        const report = {
          ok,
          tool: 'apple_dev_logs',
          action,
          device: deviceSummary(device),
          deviceKind: 'device',
          streamedMs: durationMs,
          command: result.command,
          exitCode: result.exitCode,
          stoppedByDuration,
          waitingForDevice,
          totalLines,
          lineLimit: limit,
          outputTruncated: Boolean(result.stdoutTruncated || result.stderrTruncated),
          output: clip(tailLines(filtered, limit), MAX_TEXT_CHARS),
          level: 'device',
        }
        if (!ok) {
          report.error = waitingForDevice
            ? 'The device is not visible to libimobiledevice; idevicesyslog is waiting for a USB/paired device.'
            : result.spawnError || (result.cancelled ? 'The syslog stream was cancelled.' : result.stderr.trim() || ('idevicesyslog exited ' + result.exitCode))
          if (waitingForDevice) report.hint = 'Connect the iPhone by USB and trust this Mac, or keep using devicectl-based device_crashes/app console for network-only devices.'
          return report
        }
        report.logPath = await saveLog(cwd, config.logDirectory, 'device-syslog', {
          command: result.command,
          cwd,
          exitCode: result.exitCode,
          signal: null,
          timedOut: stoppedByDuration,
          durationMs: result.durationMs,
          stdout: filtered,
          stderr: '',
        })
        return report
      }

      if (action === 'device_crashes') {
        const limit = clampLimit(input.limit, DEFAULT_CRASH_LIMIT, 1, MAX_CRASH_LIMIT)
        const target = await resolvePhysicalLogDevice(runner, selector, { signal })
        if (!target.ok) {
          return { ok: false, tool: 'apple_dev_logs', action, error: target.error, candidates: summarizeCandidates(target.candidates) }
        }
        const device = target.device
        const udid = device.udid || device.identifier
        const name = (device.name || 'device').replace(/[^\w.-]+/g, '-')
        const requested = stringField(input.path)
        const destination = requested.length > 0
          ? resolveUserPath(cwd, requested)
          : resolveUserPath(cwd, join('.apple-dev', 'crashes', 'device-' + name + '-' + new Date().toISOString().replace(/[:.]/g, '-')))
        await mkdir(destination, { recursive: true })
        let result
        let via = 'idevicecrashreport'
        let ideviceError
        if (await executableAvailable(runner, 'idevicecrashreport', signal)) {
          const argv = buildDeviceCrashReportArgv(udid, destination, { filter: stringField(input.filter) })
          result = await runner(argv, { signal, timeoutMs: clampLimit(input.timeout_ms, 120000, 1000, 300000) })
          if (!result.ok) {
            ideviceError = result.spawnError || result.stderr.trim() || result.stdout.trim() || ('idevicecrashreport exited ' + result.exitCode)
          }
        } else {
          ideviceError = 'idevicecrashreport is not installed.'
        }
        let copied = []
        let copyErrors = []
        if (!result || !result.ok) {
          // A network-only iPhone is visible to CoreDevice but not to usbmuxd;
          // pull systemCrashLogs through devicectl instead.
          const fallback = await pullCrashReportsViaDevicectl(runner, device, destination, { limit, signal })
          copied = fallback.copied || []
          copyErrors = fallback.errors || []
          if (!fallback.ok) {
            return {
              ok: false,
              tool: 'apple_dev_logs',
              action,
              device: deviceSummary(device),
              deviceKind: 'device',
              path: destination,
              error: fallback.error || (copyErrors[0] && copyErrors[0].error) || 'Could not copy crash reports from the device.',
              ideviceError,
              copyErrors,
              hint: 'The device is reachable through CoreDevice (devicectl). If devicectl cannot copy either, connect it by USB, unlock/trust it, and retry.',
            }
          }
          via = 'devicectl'
          result = { command: 'devicectl device copy from' }
        }
        const listedReports = await listCrashReports([destination], { limit })
        if (via === 'idevicecrashreport') {
          copied = listedReports.reports.map((report) => ({ source: report.name, destination: report.path, size: report.size, modified: report.modified }))
        }
        let newest
        const first = listedReports.reports[0]
        if (first) {
          const read = await readCrashReport(first.path)
          if (read.ok) {
            let summary
            try {
              summary = crashFacts(parseIps(read.text))
            } catch {
              /* legacy .crash text: metadata only */
            }
            const includeContent = input.include_content === true
            newest = {
              name: first.name,
              path: first.path,
              size: read.size,
              modified: read.modified,
              metadata: read.metadata,
              ...(summary ? { summary } : {}),
              ...(includeContent ? { content: clip(read.text, MAX_TEXT_CHARS), contentTruncated: read.truncated || read.text.length > MAX_TEXT_CHARS } : {}),
            }
          }
        }
        return {
          ok: true,
          tool: 'apple_dev_logs',
          action,
          device: deviceSummary(device),
          deviceKind: 'device',
          path: destination,
          command: result.command,
          via,
          copied,
          ...(stringField(input.filter) ? { filter: stringField(input.filter) } : {}),
          ...(ideviceError ? { ideviceError } : {}),
          ...(copyErrors.length > 0 ? { copyErrors } : {}),
          directories: listedReports.scanned,
          count: listedReports.reports.length,
          total: listedReports.total,
          truncated: listedReports.truncated,
          reports: listedReports.reports,
          newest,
        }
      }

      if (action === 'show') {
        const limit = clampLimit(input.limit, DEFAULT_LOG_LINES, 1, MAX_LOG_LINES)
        const window = parseLogWindow(input.last)
        const structured = buildLogPredicate({
          process: input.process,
          subsystem: input.subsystem,
          category: input.category,
          message_contains: input.message_contains,
        })
        const predicate = combineLogPredicates(input.predicate, structured)
        const level = stringField(input.level) || 'default'

        const listed = await listSimulators(runner, { signal })
        if (!listed.ok) {
          return { ok: false, tool: 'apple_dev_logs', action, error: `Could not list simulator devices: ${clip(listed.error ?? 'simctl failed', 1000)}` }
        }
        const resolved = resolveDevice(listed.devices, selector)
        if (!resolved.device) {
          return {
            ok: false,
            tool: 'apple_dev_logs',
            action,
            error: resolved.error,
            candidates: summarizeCandidates(resolved.candidates),
          }
        }
        const shown = await showLogs(runner, resolved.device, { cwd, signal, window: window.text, predicate, level })
        const report = {
          ok: shown.ok,
          tool: 'apple_dev_logs',
          action,
          device: deviceSummary(resolved.device),
          window: window.text,
          level: shown.level,
          predicate,
          command: shown.command,
          exitCode: shown.exitCode,
          durationMs: shown.durationMs,
        }
        if (resolved.note) report.warnings = [resolved.note]
        if (!shown.ok) {
          report.error = shown.error
          return report
        }
        const outputText = typeof shown.output === 'string' ? shown.output : ''
        const totalLines = outputText.length > 0 ? outputText.split(/\r?\n/).length : 0
        report.totalLines = totalLines
        report.lineLimit = limit
        report.outputTruncated = shown.outputTruncated
        report.output = clip(tailLines(outputText, limit), MAX_TEXT_CHARS)
        return report
      }

      if (action === 'stream') {
        const limit = clampLimit(input.limit, DEFAULT_LOG_LINES, 1, MAX_LOG_LINES)
        const requested = Number(input.duration_ms)
        const durationMs = Number.isFinite(requested) ? requested : DEFAULT_STREAM_MS
        const level = stringField(input.level) || 'debug'
        const structured = buildLogPredicate({
          process: input.process,
          subsystem: input.subsystem,
          category: input.category,
          message_contains: input.message_contains,
        })
        const predicate = combineLogPredicates(input.predicate, structured)
        const listed = await listSimulators(runner, { signal })
        if (!listed.ok) {
          return { ok: false, tool: 'apple_dev_logs', action, error: `Could not list simulator devices: ${clip(listed.error ?? 'simctl failed', 1000)}` }
        }
        const resolved = resolveDevice(listed.devices, selector)
        if (!resolved.device) {
          return {
            ok: false,
            tool: 'apple_dev_logs',
            action,
            error: resolved.error,
            candidates: summarizeCandidates(resolved.candidates),
          }
        }
        const shown = await streamLogs(runner, resolved.device, { cwd, signal, predicate, level, durationMs })
        const report = {
          ok: shown.ok,
          tool: 'apple_dev_logs',
          action,
          device: deviceSummary(resolved.device),
          streamedMs: shown.durationMs,
          level: shown.level,
          predicate: shown.predicate,
          command: shown.command,
          exitCode: shown.exitCode,
          stoppedByDuration: shown.stoppedByDuration,
        }
        if (resolved.note) report.warnings = [resolved.note]
        if (!shown.ok) {
          report.error = shown.error
          return report
        }
        const outputText = typeof shown.output === 'string' ? shown.output : ''
        const totalLines = outputText.length > 0 ? outputText.split(/\r?\n/).length : 0
        report.totalLines = totalLines
        report.lineLimit = limit
        report.outputTruncated = shown.outputTruncated
        report.output = clip(tailLines(outputText, limit), MAX_TEXT_CHARS)
        report.logPath = await saveLog(cwd, config.logDirectory, 'log-stream', {
          command: shown.command,
          cwd,
          exitCode: shown.exitCode,
          signal: null,
          timedOut: shown.stoppedByDuration,
          durationMs: shown.durationMs,
          stdout: outputText,
          stderr: '',
        })
        return report
      }

      if (action === 'symbolicate') {
        const requested = stringField(input.report)
        if (requested.length === 0) {
          return {
            ok: false,
            tool: 'apple_dev_logs',
            action,
            error: '`report` is required for symbolicate: pass the .ips path (use action=crashes to list recent reports).',
          }
        }
        const reportPath = resolveUserPath(cwd, requested)
        try {
          const text = await readCrashText(reportPath)
          const result = await symbolicateReport({
            text,
            dsym: stringField(input.dsym) ? resolveUserPath(cwd, input.dsym) : '',
            allThreads: input.all_threads === true,
            maxFrames: clampLimit(input.max_frames, 40, 1, 200),
            runner,
            signal,
          })
          return { ...result, tool: 'apple_dev_logs', action, report: reportPath }
        } catch (error) {
          return { ok: false, tool: 'apple_dev_logs', action, report: reportPath, error: errorMessage(error) }
        }
      }

      // crashes
      const limit = clampLimit(input.limit, DEFAULT_CRASH_LIMIT, 1, MAX_CRASH_LIMIT)
      const override = stringField(input.path)
      const warnings = []
      let device
      const directories = []
      if (override.length > 0) {
        directories.push(resolveUserPath(cwd, override))
      } else {
        const listed = await listSimulators(runner, { signal })
        if (listed.ok) {
          const resolved = resolveDevice(listed.devices, selector)
          if (resolved.device) {
            device = resolved.device
            if (resolved.note) warnings.push(resolved.note)
          } else if (selector.length > 0) {
            return {
              ok: false,
              tool: 'apple_dev_logs',
              action,
              error: resolved.error,
              candidates: summarizeCandidates(resolved.candidates),
            }
          } else {
            warnings.push(`No simulator selected (${resolved.error}); showing host crash reports only.`)
          }
        } else if (selector.length > 0) {
          return { ok: false, tool: 'apple_dev_logs', action, error: `Could not list simulator devices: ${clip(listed.error ?? 'simctl failed', 1000)}` }
        } else {
          warnings.push(`Could not list simulator devices (${clip(listed.error ?? 'simctl failed', 300)}); showing host crash reports only.`)
        }
        directories.push(...crashReportDirectories(device ? device.udid : undefined))
      }

      const listedReports = await listCrashReports(directories, { limit })
      let newest
      const first = listedReports.reports[0]
      if (first) {
        const read = await readCrashReport(first.path)
        if (read.ok) {
          let summary
          try {
            summary = crashFacts(parseIps(read.text))
          } catch {
            /* legacy .crash text: metadata is all we can offer */
          }
          const includeContent = input.include_content === true
          const content = includeContent ? clip(read.text, MAX_TEXT_CHARS) : undefined
          newest = {
            name: first.name,
            path: first.path,
            size: read.size,
            modified: read.modified,
            metadata: read.metadata,
            ...(summary ? { summary } : {}),
            ...(includeContent
              ? { content, contentTruncated: read.truncated || read.text.length > MAX_TEXT_CHARS }
              : {}),
          }
        } else {
          warnings.push(read.error)
        }
      }
      const report = {
        ok: true,
        tool: 'apple_dev_logs',
        action,
        device: deviceSummary(device),
        directories: listedReports.scanned,
        count: listedReports.reports.length,
        total: listedReports.total,
        truncated: listedReports.truncated,
        reports: listedReports.reports,
        newest,
      }
      if (warnings.length > 0) report.warnings = warnings
      return report
    },
  }
}

/**
 * Create the two diagnostics tool definitions.
 *
 * @param {object} ctx Cordis plugin context.
 * @param {object} config normalized config from `resolveConfig`.
 * @param {Function} runner command executor from `createRunner`.
 */
export function createDiagTools(ctx, config, runner) {
  return [createSigningTool(ctx, config, runner), createLogsTool(ctx, config, runner)]
}
