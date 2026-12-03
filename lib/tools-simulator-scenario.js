/**
 * `apple_dev_simulator_scenario`: inject the conditions UI tests and visual
 * checks depend on — deep links, push notifications, privacy grants, status
 * bar/appearance/content size, location, media, diagnostics and keychain.
 *
 * The tool only orchestrates: argv builders and validation live in
 * `lib/simulator-scenario.js`, device resolution is shared with the existing
 * simulator tool, and every command still goes through the Host runner.
 */
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { clip, errorMessage, formatBytes, renderText } from './format.js'
import { platformProblem, resolveUserPath, sessionDirectory } from './runner.js'
import { listSimulators, resolveDevice } from './simulator.js'
import {
  PRIVACY_ACTIONS,
  PRIVACY_SERVICES,
  UI_SETTINGS,
  addMedia,
  diagnose,
  getUiSetting,
  location,
  openUrl,
  privacy,
  pushNotification,
  recordVideo,
  resetKeychain,
  setUiSetting,
  statusBar,
} from './simulator-scenario.js'

export const SCENARIO_ACTIONS = [
  'openurl',
  'push',
  'privacy',
  'status_bar',
  'ui',
  'location',
  'addmedia',
  'record_video',
  'diagnose',
  'keychain_reset',
]

const MAX_TEXT_CHARS = 12000
const DEFAULT_DIAGNOSE_SECONDS = 120

function text(value, fallback = '') {
  return typeof value === 'string' ? value : fallback
}

function boolean(value, fallback = false) {
  return typeof value === 'boolean' ? value : fallback
}

function timestamp() {
  return new Date().toISOString().replace(/[:.]/g, '-')
}

function deviceLine(device) {
  if (!device) return 'unknown simulator'
  return `${device.name} (${device.platform || '?'} ${device.osVersion || '?'}, ${device.state || '?'}) — ${device.udid}`
}

/** Text report for `apple_dev_simulator_scenario`. */
export function formatScenarioReport(value) {
  if (!value || typeof value !== 'object') return 'No simulator scenario result was returned.'
  const report = value
  const lines = [`Simulator scenario · ${report.action || 'unknown'}`]
  if (report.device) lines.push(`Device: ${deviceLine(report.device)}`)
  if (report.message) lines.push(report.message)
  if (report.value !== undefined) lines.push(`Value: ${report.value}`)
  if (report.url) lines.push(`URL: ${report.url}`)
  if (report.service) lines.push(`Service: ${report.service}${report.bundleId ? ` · ${report.bundleId}` : ''}`)
  if (report.payloadPath) lines.push(`Payload: ${report.payloadPath}`)
  if (report.path) lines.push(`Path: ${report.path}`)
  if (typeof report.size === 'number') lines.push(`Size: ${formatBytes(report.size)}`)
  if (typeof report.seconds === 'number') lines.push(`Duration: ${report.seconds}s`)
  if (Array.isArray(report.paths) && report.paths.length > 0) lines.push(`Media: ${report.paths.length} item(s)`)
  if (report.output) lines.push('', clip(report.output.trim(), 4000))
  if (report.error) lines.push(`Error: ${clip(report.error, 2000)}`)
  if (Array.isArray(report.warnings)) lines.push(report.warnings.map((warning) => `Warning: ${warning}`).join('\n'))
  return clip(lines.join('\n'), MAX_TEXT_CHARS)
}

async function resolveTarget(runner, selector, { signal } = {}) {
  const listed = await listSimulators(runner, { signal })
  if (!listed.ok) return { error: listed.error || 'Could not list simulators.' }
  const resolved = resolveDevice(listed.devices, selector)
  if (!resolved.device) return { error: resolved.error, candidates: resolved.candidates }
  return { device: resolved.device, note: resolved.note }
}

function requireBooted(device) {
  if (device.state === 'Booted') return undefined
  return `${device.name} is ${device.state || 'not booted'}; boot it with apple_dev_simulator action=boot first.`
}

function createScenarioTool(ctx, config, runner) {
  return {
    name: 'apple_dev_simulator_scenario',
    description:
      'Inject simulator scenarios (read/write; simulator must usually be booted): openurl (deep links/Universal Links), push (APNs JSON payload to a bundle), privacy (grant/revoke/reset calendar, contacts, location, photos, microphone, ...), status_bar (override or clear time/battery/wifi/cellular for deterministic screenshots), ui (appearance, content_size/Dynamic Type, increase_contrast), location (set/clear/run scenario), addmedia (photos/videos/vCards), record_video (bounded .mov recording finalized with SIGINT), diagnose (collect a simulator sysdiagnose) and keychain_reset. Use it to reproduce permission/deep-link/push/UI states, then capture with apple_dev_visual. Device is a UDID or exact name; empty means the only booted simulator.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: SCENARIO_ACTIONS,
          description: 'Scenario operation to perform.',
        },
        device: {
          type: 'string',
          description: 'Simulator UDID or exact name; empty means the only booted simulator.',
        },
        url: {
          type: 'string',
          description: 'For openurl: the URL or Universal Link to open.',
        },
        bundle_id: {
          type: 'string',
          description: 'For push/privacy: target app bundle id (push may omit it when the payload has "Simulator Target Bundle").',
        },
        payload: {
          type: 'object',
          description: 'For push: the APNs JSON payload object (must contain an "aps" key; max 4096 bytes).',
        },
        payload_path: {
          type: 'string',
          description: 'For push: an existing .json payload file instead of payload.',
        },
        privacy_action: {
          type: 'string',
          enum: PRIVACY_ACTIONS,
          description: 'For privacy: grant, revoke or reset.',
        },
        service: {
          type: 'string',
          enum: PRIVACY_SERVICES,
          description: 'For privacy: the privacy service.',
        },
        status_mode: {
          type: 'string',
          enum: ['override', 'clear', 'list'],
          description: 'For status_bar: override, clear or list (default override).',
        },
        time: {
          type: 'string',
          description: 'For status_bar override: fixed time such as "9:41" or an ISO date.',
        },
        battery_level: {
          type: 'integer',
          minimum: 0,
          maximum: 100,
          description: 'For status_bar override: battery percentage.',
        },
        battery_state: {
          type: 'string',
          enum: ['charging', 'charged', 'discharging'],
          description: 'For status_bar override: battery state.',
        },
        wifi_bars: {
          type: 'integer',
          minimum: 0,
          maximum: 3,
          description: 'For status_bar override: Wi-Fi bars.',
        },
        cellular_bars: {
          type: 'integer',
          minimum: 0,
          maximum: 4,
          description: 'For status_bar override: cellular bars.',
        },
        data_network: {
          type: 'string',
          enum: ['hide', 'wifi', '3g', '4g', 'lte', 'lte-a', 'lte+', '5g', '5g+', '5g-uwb', '5g-uc'],
          description: 'For status_bar override: data network type.',
        },
        operator_name: {
          type: 'string',
          description: 'For status_bar override: carrier/operator name.',
        },
        wifi_mode: {
          type: 'string',
          enum: ['searching', 'failed', 'active'],
          description: 'For status_bar override: Wi-Fi mode.',
        },
        cellular_mode: {
          type: 'string',
          enum: ['notSupported', 'searching', 'failed', 'active'],
          description: 'For status_bar override: cellular mode.',
        },
        ui_setting: {
          type: 'string',
          enum: UI_SETTINGS,
          description: 'For ui: appearance, content_size or increase_contrast.',
        },
        ui_value: {
          type: 'string',
          description: 'For ui: light/dark, a Dynamic Type size (or increment/decrement), or enabled/disabled. Omit to read the current value.',
        },
        location_mode: {
          type: 'string',
          enum: ['set', 'clear', 'run', 'list'],
          description: 'For location: set (needs latitude/longitude), clear, run (needs scenario) or list.',
        },
        latitude: {
          type: 'number',
          minimum: -90,
          maximum: 90,
          description: 'For location set: latitude.',
        },
        longitude: {
          type: 'number',
          minimum: -180,
          maximum: 180,
          description: 'For location set: longitude.',
        },
        scenario: {
          type: 'string',
          description: 'For location run: a scenario name from location list (e.g. "City Run").',
        },
        paths: {
          type: 'array',
          items: { type: 'string' },
          maxItems: 22,
          description: 'For addmedia: photo/video/vCard paths (relative paths resolve against the session directory).',
        },
        output_path: {
          type: 'string',
          description: 'For diagnose: destination directory; for record_video: the .mov output path (defaults under .apple-dev/diagnostics or .apple-dev/videos).',
        },
        duration_s: {
          type: 'integer',
          minimum: 1,
          maximum: 300,
          description: 'For record_video: recording length in seconds (default 5, max 300).',
        },
        video_codec: {
          type: 'string',
          enum: ['h264', 'hevc'],
          description: 'For record_video: video codec (default h264).',
        },
        video_display: {
          type: 'string',
          description: 'For record_video: optional display id/name for multi-display devices.',
        },
        video_mask: {
          type: 'string',
          enum: ['ignored', 'alpha', 'black'],
          description: 'For record_video: how to mask non-rectangular displays.',
        },
        force: {
          type: 'boolean',
          description: 'For record_video: overwrite an existing output file.',
        },
        timeout_s: {
          type: 'integer',
          minimum: 1,
          maximum: 600,
          description: 'For diagnose: log collection timeout in seconds (default 120).',
        },
        all_logs: {
          type: 'boolean',
          description: 'For diagnose: include logs from non-booted devices.',
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => renderText(formatScenarioReport(value)),
    },
    timeoutMs: 900000,
    async execute(args, exec) {
      const input = args && typeof args === 'object' ? args : {}
      const problem = platformProblem()
      if (problem) return { tool: 'apple_dev_simulator_scenario', ok: false, action: text(input.action), error: problem }
      const action = text(input.action)
      if (!SCENARIO_ACTIONS.includes(action)) throw new Error(`action must be one of: ${SCENARIO_ACTIONS.join(', ')}`)
      const cwd = sessionDirectory(ctx, exec)
      const signal = exec ? exec.signal : undefined
      const report = { tool: 'apple_dev_simulator_scenario', action, ok: false }

      const target = await resolveTarget(runner, text(input.device).trim(), { signal })
      if (!target.device) {
        return { ...report, error: target.error || 'No simulator selected.', candidates: target.candidates }
      }
      report.device = {
        name: target.device.name,
        udid: target.device.udid,
        platform: target.device.platform,
        osVersion: target.device.osVersion,
        state: target.device.state,
      }
      if (target.note) report.note = target.note

      try {
        if (action === 'diagnose') {
          const destination = text(input.output_path).trim()
            ? resolveUserPath(cwd, input.output_path)
            : resolveUserPath(cwd, join('.apple-dev', 'diagnostics', `${target.device.name.replace(/[^\w.-]+/g, '-')}-${timestamp()}`))
          const collected = await diagnose(runner, target.device, {
            outputPath: destination,
            timeoutSeconds: input.timeout_s === undefined ? DEFAULT_DIAGNOSE_SECONDS : input.timeout_s,
            allLogs: boolean(input.all_logs, false),
          }, { signal })
          return { ...report, ...collected }
        }

        const bootProblem = requireBooted(target.device)
        if (bootProblem) return { ...report, error: bootProblem }

        if (action === 'openurl') {
          return { ...report, ...(await openUrl(runner, target.device, text(input.url), { signal })) }
        }

        if (action === 'push') {
          const payloadPathInput = text(input.payload_path).trim()
          let payloadPath
          if (payloadPathInput.length > 0) {
            payloadPath = resolveUserPath(cwd, payloadPathInput)
          } else if (input.payload && typeof input.payload === 'object' && !Array.isArray(input.payload)) {
            const body = JSON.stringify(input.payload)
            if (Buffer.byteLength(body, 'utf8') > 4096) throw new Error('Push payload is larger than 4096 bytes.')
            const directory = resolveUserPath(cwd, join('.apple-dev', 'tmp'))
            await mkdir(directory, { recursive: true })
            payloadPath = join(directory, `push-${Date.now().toString(36)}.json`)
            await writeFile(payloadPath, `${body}\n`, 'utf8')
          } else {
            throw new Error('push needs a payload object or payload_path.')
          }
          return {
            ...report,
            ...(await pushNotification(runner, target.device, {
              bundleId: text(input.bundle_id),
              payloadPath,
            }, { signal })),
          }
        }

        if (action === 'privacy') {
          return {
            ...report,
            ...(await privacy(runner, target.device, {
              mode: text(input.privacy_action),
              service: text(input.service),
              bundleId: text(input.bundle_id),
            }, { signal })),
          }
        }

        if (action === 'status_bar') {
          return {
            ...report,
            ...(await statusBar(runner, target.device, {
              mode: text(input.status_mode, 'override'),
              time: text(input.time),
              batteryLevel: input.battery_level,
              batteryState: text(input.battery_state),
              wifiBars: input.wifi_bars,
              cellularBars: input.cellular_bars,
              dataNetwork: text(input.data_network),
              operatorName: text(input.operator_name),
              wifiMode: text(input.wifi_mode),
              cellularMode: text(input.cellular_mode),
            }, { signal })),
          }
        }

        if (action === 'ui') {
          const setting = text(input.ui_setting)
          const value = text(input.ui_value).trim()
          if (value.length === 0) {
            return { ...report, ...(await getUiSetting(runner, target.device, setting, { signal })), action: 'ui' }
          }
          return { ...report, ...(await setUiSetting(runner, target.device, setting, value, { signal })) }
        }

        if (action === 'location') {
          return {
            ...report,
            ...(await location(runner, target.device, {
              mode: text(input.location_mode, 'set'),
              latitude: input.latitude,
              longitude: input.longitude,
              scenario: text(input.scenario),
            }, { signal })),
          }
        }

        if (action === 'addmedia') {
          const paths = (Array.isArray(input.paths) ? input.paths : [])
            .map((path) => text(path).trim())
            .filter((path) => path.length > 0)
            .map((path) => resolveUserPath(cwd, path))
          return { ...report, ...(await addMedia(runner, target.device, paths, { signal })) }
        }

        if (action === 'record_video') {
          const requested = text(input.output_path).trim()
          const destination = requested.length > 0
            ? resolveUserPath(cwd, requested)
            : resolveUserPath(cwd, join('.apple-dev', 'videos', `${target.device.name.replace(/[^\w.-]+/g, '-')}-${timestamp()}.mov`))
          return {
            ...report,
            ...(await recordVideo(runner, target.device, {
              outputPath: destination,
              durationSeconds: input.duration_s === undefined ? 5 : input.duration_s,
              codec: text(input.video_codec, 'h264'),
              display: text(input.video_display),
              mask: text(input.video_mask),
              force: input.force === true,
            }, { signal })),
          }
        }

        if (action === 'keychain_reset') {
          return { ...report, ...(await resetKeychain(runner, target.device, { signal })) }
        }

        return { ...report, error: `Unsupported action: ${action}` }
      } catch (error) {
        return { ...report, error: errorMessage(error) }
      }
    },
    presentCall: (args) => ({
      card: 'terminal',
      title: `Simulator scenario: ${args && typeof args === 'object' && typeof args.action === 'string' ? args.action : 'openurl'}`,
      description: args && typeof args === 'object' && typeof args.device === 'string' ? args.device : undefined,
    }),
    presentResult: (_args, result) => ({
      card: 'terminal',
      title: result && result.ok ? 'Simulator scenario' : 'Simulator scenario failed',
      output: clip(formatScenarioReport(result), 4000),
      exitCode: result && result.ok ? 0 : 1,
    }),
  }
}

export function createSimulatorScenarioTools(ctx, config, runner) {
  return [createScenarioTool(ctx, config, runner)]
}
