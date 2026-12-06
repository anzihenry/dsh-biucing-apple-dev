/**
 * Physical-device helpers for logs and crash reports.
 *
 * libimobiledevice provides `idevicesyslog` for a bounded syslog stream and
 * `idevicecrashreport` for USB/paired devices. CoreDevice (devicectl) has no
 * live syslog command, but it can list and copy the `systemCrashLogs` domain
 * over USB or the local network, so crash pulls fall back to devicectl when
 * usbmuxd cannot see the device. Neither tool is needed for the simulator path.
 */
export function buildDeviceSyslogArgv(udid) {
  const device = typeof udid === 'string' ? udid.trim() : ''
  if (device.length === 0) throw new Error('A physical device UDID is required for idevicesyslog.')
  return ['idevicesyslog', '-u', device]
}

export function buildDeviceCrashReportArgv(udid, directory, { filter } = {}) {
  const device = typeof udid === 'string' ? udid.trim() : ''
  const destination = typeof directory === 'string' ? directory.trim() : ''
  const name = typeof filter === 'string' ? filter.trim() : ''
  if (device.length === 0) throw new Error('A physical device UDID is required for idevicecrashreport.')
  if (destination.length === 0) throw new Error('A crash-report directory is required for idevicecrashreport.')
  return ['idevicecrashreport', '-u', device, '-k', ...(name.length > 0 ? ['-f', name] : []), destination]
}

/** Keep only lines that mention the process or message filter. */
export function filterDeviceSyslogOutput(text, { process, messageContains } = {}) {
  const value = typeof text === 'string' ? text : ''
  const processFilter = typeof process === 'string' ? process.trim().toLowerCase() : ''
  const messageFilter = typeof messageContains === 'string' ? messageContains.trim().toLowerCase() : ''
  if (processFilter.length === 0 && messageFilter.length === 0) return value
  return value
    .split(/\r?\n/)
    .filter((line) => {
      const lower = line.toLowerCase()
      if (processFilter.length > 0 && !lower.includes(processFilter)) return false
      if (messageFilter.length > 0 && !lower.includes(messageFilter)) return false
      return true
    })
    .join('\n')
}
/**
 * devicectl fallback for crash reports.
 *
 * CoreDevice can list and copy the systemCrashLogs domain over USB or the
 * local network, which covers devices that libimobiledevice's usbmuxd cannot
 * see (for example a network-only iPhone).
 */
export function buildDeviceCrashFilesArgv(selector) {
  const device = typeof selector === 'string' ? selector.trim() : ''
  if (device.length === 0) throw new Error('A device selector is required for devicectl crash listing.')
  return ['xcrun', 'devicectl', 'device', 'info', 'files', '--device', device, '--domain-type', 'systemCrashLogs', '--recurse', '--json-output', '-', '--quiet']
}

export function buildDeviceCopyFromArgv(selector, source, destination) {
  const device = typeof selector === 'string' ? selector.trim() : ''
  const from = typeof source === 'string' ? source.trim() : ''
  const to = typeof destination === 'string' ? destination.trim() : ''
  if (device.length === 0) throw new Error('A device selector is required for devicectl copy.')
  if (from.length === 0) throw new Error('A source path is required for devicectl copy.')
  if (to.length === 0) throw new Error('A destination path is required for devicectl copy.')
  return ['xcrun', 'devicectl', 'device', 'copy', 'from', '--device', device, '--domain-type', 'systemCrashLogs', '--source', from, '--destination', to, '--quiet']
}

/** Normalize the devicectl info-files result into crash-report rows. */
export function parseDeviceCrashFiles(value) {
  const result = value && typeof value === 'object' && value.result && typeof value.result === 'object' ? value.result : value
  const files = Array.isArray(result && result.files) ? result.files : []
  return files.map((raw) => {
    const file = raw && typeof raw === 'object' ? raw : {}
    const resources = file.resources && typeof file.resources === 'object' ? file.resources : {}
    const metadata = file.metadata && typeof file.metadata === 'object' ? file.metadata : {}
    const name = typeof file.name === 'string' ? file.name : ''
    const relativePath = typeof file.relativePath === 'string' && file.relativePath.length > 0 ? file.relativePath : name
    const modified = typeof metadata.lastModDate === 'string' ? metadata.lastModDate : undefined
    return {
      name,
      relativePath,
      size: Number.isFinite(metadata.size) ? metadata.size : undefined,
      modified,
      isDirectory: resources.isDirectory === true,
    }
  }).filter((file) => file.name.length > 0 && !file.isDirectory && /\.(ips|crash)(\.|$)/i.test(file.name))
}

/** Newest crash reports first, bounded. */
export function selectCrashFiles(files, limit = 25) {
  const rows = (Array.isArray(files) ? files : []).filter((file) => file && file.name)
  const max = Number.isFinite(limit) ? Math.max(1, Math.min(100, Math.trunc(limit))) : 25
  return rows.sort((left, right) => {
    const leftTime = Date.parse(left.modified || '')
    const rightTime = Date.parse(right.modified || '')
    if (Number.isFinite(leftTime) && Number.isFinite(rightTime) && leftTime !== rightTime) return rightTime - leftTime
    return String(right.name).localeCompare(String(left.name))
  }).slice(0, max)
}

