/**
 * Release tests: argv/plist builders, output and lane parsers, fastlane root
 * discovery, and the tool's archive/export/lanes/lane paths with a fake runner.
 */
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { resolveConfig } from '../lib/runner.js'
import {
  buildAltoolArgv,
  buildArchiveArgv,
  buildExportArgv,
  buildExportOptionsPlist,
  buildLaneArgv,
  buildNotarizeArgv,
  buildStaplerArgv,
  findFastlaneRoot,
  isValidLaneName,
  latestArchive,
  parseLanes,
  parseReleaseOutput,
} from '../lib/release.js'
import { createReleaseTools, formatReleaseReport } from '../lib/tools-release.js'

const LANES_TEXT = `
[21:09:53]: fastlane 2.242.0 (Ruby 4.0.10, homebrew)
--------- ios---------
----- fastlane ios hello
Say hello

----- fastlane ios beta
Build the beta

Execute using \`fastlane [lane_name]\`
`

function ok(stdout) {
  return { ok: true, exitCode: 0, stdout, stderr: '', command: 'fake', durationMs: 3 }
}

test('argv builders keep one argument per value', () => {
  assert.deepEqual(
    buildArchiveArgv({
      containerKind: 'workspace',
      containerPath: '/p/App.xcworkspace',
      scheme: 'App',
      configuration: 'Release',
      destination: 'generic/platform=iOS',
      archivePath: '/out/App.xcarchive',
      derivedDataPath: '/dd',
      extraArgs: ['-quiet'],
    }),
    ['xcodebuild', 'archive', '-workspace', '/p/App.xcworkspace', '-scheme', 'App', '-configuration', 'Release',
      '-destination', 'generic/platform=iOS', '-archivePath', '/out/App.xcarchive', '-derivedDataPath', '/dd', '-quiet'],
  )
  assert.deepEqual(
    buildExportArgv({ archivePath: '/out/App.xcarchive', exportPath: '/out/ipa', plistPath: '/out/ExportOptions.plist' }),
    ['xcodebuild', '-exportArchive', '-archivePath', '/out/App.xcarchive', '-exportPath', '/out/ipa', '-exportOptionsPlist', '/out/ExportOptions.plist'],
  )
  assert.deepEqual(buildLaneArgv({ lane: 'beta', env: 'staging', extraArgs: ['--verbose'] }), ['fastlane', 'beta', '--env', 'staging', '--verbose'])
  assert.deepEqual(
    buildArchiveArgv({ containerKind: 'project', containerPath: '/p/App.xcodeproj', scheme: 'App', archivePath: '/out/App.xcarchive', allowProvisioningUpdates: true, allowProvisioningDeviceRegistration: true }),
    ['xcodebuild', 'archive', '-project', '/p/App.xcodeproj', '-scheme', 'App', '-configuration', 'Release', '-destination', 'generic/platform=iOS', '-archivePath', '/out/App.xcarchive', '-allowProvisioningUpdates', '-allowProvisioningDeviceRegistration'],
  )
  assert.deepEqual(
    buildExportArgv({ archivePath: '/a.xcarchive', exportPath: '/out', plistPath: '/out/ExportOptions.plist', allowProvisioningUpdates: true }),
    ['xcodebuild', '-exportArchive', '-archivePath', '/a.xcarchive', '-exportPath', '/out', '-exportOptionsPlist', '/out/ExportOptions.plist', '-allowProvisioningUpdates'],
  )
})

test('notarize/staple/altool argv keep credentials and paths separate', () => {
  assert.deepEqual(
    buildNotarizeArgv({ artifactPath: '/out/App.zip', keychainProfile: 'notary', wait: true, timeout: '20m' }),
    ['xcrun', 'notarytool', 'submit', '/out/App.zip', '--keychain-profile', 'notary', '--output-format', 'json', '--wait', '--timeout', '20m'],
  )
  assert.deepEqual(buildStaplerArgv('/out/App.app'), ['xcrun', 'stapler', 'staple', '/out/App.app'])
  assert.deepEqual(buildStaplerArgv('/out/App.app', { validate: true }), ['xcrun', 'stapler', 'validate', '/out/App.app'])
  assert.deepEqual(
    buildAltoolArgv({ action: 'upload', artifactPath: '/out/App.ipa', apiKey: 'KEYID', apiIssuer: 'ISSUER', p8FilePath: '/keys/AuthKey.p8' }),
    ['xcrun', 'altool', '--upload-app', '-f', '/out/App.ipa', '--api-key', 'KEYID', '--api-issuer', 'ISSUER', '--p8-file-path', '/keys/AuthKey.p8'],
  )
  assert.deepEqual(
    buildNotarizeArgv({ artifactPath: '/out/App.app', apiKey: 'KEYID', apiIssuer: 'ISSUER', p8FilePath: '/keys/AuthKey.p8', wait: false }),
    ['xcrun', 'notarytool', 'submit', '/out/App.app', '--key', '/keys/AuthKey.p8', '--key-id', 'KEYID', '--issuer', 'ISSUER', '--output-format', 'json'],
  )
  assert.deepEqual(
    buildNotarizeArgv({ artifactPath: '/out/App.zip', apiKey: 'KEYID', p8FilePath: '/keys/AuthKey.p8', wait: false }),
    ['xcrun', 'notarytool', 'submit', '/out/App.zip', '--key', '/keys/AuthKey.p8', '--key-id', 'KEYID', '--output-format', 'json'],
  )
  assert.throws(() => buildNotarizeArgv({ artifactPath: '/x' }), /keychain_profile/)
  assert.throws(() => buildNotarizeArgv({ artifactPath: '/x', keychainProfile: 'p', apiKey: 'k' }), /not both/)
  assert.throws(() => buildNotarizeArgv({ artifactPath: '/x', apiKey: 'k', apiIssuer: 'i' }), /p8_file_path/)
  assert.throws(() => buildAltoolArgv({ action: 'validate', artifactPath: '/x' }), /api_key/)
})

test('ExportOptions.plist carries method/team/signing and escapes values', () => {
  const plist = buildExportOptionsPlist({ method: 'app-store-connect', teamId: 'AB&CD', signingStyle: 'manual', uploadSymbols: false })
  assert.match(plist, /<key>method<\/key>\s*<string>app-store-connect<\/string>/)
  assert.match(plist, /<key>teamID<\/key>\s*<string>AB&amp;CD<\/string>/)
  assert.match(plist, /<key>signingStyle<\/key>\s*<string>manual<\/string>/)
  assert.match(plist, /<key>uploadSymbols<\/key>\s*<false\/>/)
  assert.match(buildExportOptionsPlist({ method: 'nonsense' }), /<string>app-store-connect<\/string>/)
  const rich = buildExportOptionsPlist({
    method: 'app-store-connect',
    provisioningProfiles: { 'com.demo.app': 'Demo AppStore' },
    manageAppVersionAndBuildNumber: false,
    signingCertificate: 'Apple Distribution',
    iCloudContainerEnvironment: 'Production',
  })
  assert.match(rich, /provisioningProfiles/)
  assert.match(rich, /com\.demo\.app/)
  assert.match(rich, /manageAppVersionAndBuildNumber/)
  assert.match(rich, /Apple Distribution/)
  assert.match(rich, /Production/)
})

test('parseReleaseOutput recognizes archive/export results and errors', () => {
  const ok = parseReleaseOutput('** ARCHIVE SUCCEEDED **\n')
  assert.equal(ok.archiveSucceeded, true)
  const failed = parseReleaseOutput('** ARCHIVE FAILED **\n/p/App.swift:12:5: error: cannot find type Foo\n')
  assert.equal(failed.archiveFailed, true)
  assert.equal(failed.errorCount, 1)
  assert.equal(failed.errors[0].file, '/p/App.swift')
  assert.equal(parseReleaseOutput('** EXPORT SUCCEEDED **').exportSucceeded, true)
})

test('parseLanes strips ANSI and keeps platform/name/description', () => {
  const lanes = parseLanes(`\u001b[33m--------- ios---------\u001b[0m\n----- fastlane ios hello\nSay hello\n\n----- fastlane ios beta\nBuild the beta\n`)
  assert.deepEqual(lanes, [
    { platform: 'ios', name: 'hello', description: 'Say hello' },
    { platform: 'ios', name: 'beta', description: 'Build the beta' },
  ])
  assert.equal(isValidLaneName('beta_2'), true)
  assert.equal(isValidLaneName('bad lane'), false)
})

test('findFastlaneRoot walks up and latestArchive picks the newest', async () => {
  const root = await mkdtemp(join(tmpdir(), 'apple-dev-release-'))
  try {
    await mkdir(join(root, 'fastlane'), { recursive: true })
    await writeFile(join(root, 'fastlane', 'Fastfile'), 'lane :hello do\nend\n')
    await mkdir(join(root, 'Sources', 'Nested'), { recursive: true })
    assert.equal(await findFastlaneRoot(join(root, 'Sources', 'Nested')), root)
    assert.equal(await findFastlaneRoot(join(root, 'fastlane')), root)
    assert.equal(await findFastlaneRoot(join(root, 'fastlane', 'Fastfile')), root)

    await mkdir(join(root, 'archives', 'A.xcarchive'), { recursive: true })
    await new Promise((resolve) => setTimeout(resolve, 10))
    await mkdir(join(root, 'archives', 'B.xcarchive'), { recursive: true })
    assert.equal(await latestArchive(join(root, 'archives')), join(root, 'archives', 'B.xcarchive'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('release tool archives a project with a fake runner', async () => {
  const root = await mkdtemp(join(tmpdir(), 'apple-dev-arch-'))
  try {
    await mkdir(join(root, 'App.xcodeproj'), { recursive: true })
    const config = resolveConfig({ archiveDirectory: join(root, 'archives') })
    const calls = []
    const runner = async (argv, options) => {
      calls.push({ argv, options })
      return ok('** ARCHIVE SUCCEEDED **\n')
    }
    const ctx = { get: (service) => (service === 'workingDirectory' ? { defaultDirectory: root } : undefined) }
    const tool = createReleaseTools(ctx, config, runner)[0]
    const result = await tool.execute({ action: 'archive', scheme: 'App' }, {})
    assert.equal(result.ok, true, result.error)
    assert.equal(result.archivePath.startsWith(join(root, 'archives')), true)
    assert.equal(calls[0].argv.includes('-project'), true)
    assert.equal(calls[0].argv.includes('-scheme'), true)
    assert.match(formatReleaseReport(result), /ARCHIVE SUCCEEDED/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('release tool notarizes, staples and validates/uploads with API-key auth', async () => {
  const root = await mkdtemp(join(tmpdir(), 'apple-dev-ship-'))
  try {
    const artifact = join(root, 'App.zip')
    await writeFile(artifact, 'zip')
    const calls = []
    const runner = async (argv) => {
      calls.push(argv)
      if (argv.includes('notarytool')) return ok(JSON.stringify({ id: 'sub-1', status: 'Accepted' }))
      if (argv.includes('stapler')) return ok('The staple and validate action worked!')
      if (argv.includes('altool')) return ok('No errors uploading ' + artifact)
      return ok('')
    }
    const ctx = { get: (service) => (service === 'workingDirectory' ? { defaultDirectory: root } : undefined) }
    const tool = createReleaseTools(ctx, resolveConfig({ logDirectory: join(root, 'logs') }), runner)[0]

    const notarized = await tool.execute({ action: 'notarize', artifact_path: artifact, keychain_profile: 'notary' }, {})
    assert.equal(notarized.ok, true, notarized.error)
    assert.equal(notarized.submissionId, 'sub-1')
    assert.equal(notarized.status, 'Accepted')
    assert.equal(notarized.staple.skipped, true)
    assert.match(formatReleaseReport(notarized), /ACCEPTED/)

    const stapled = await tool.execute({ action: 'staple', artifact_path: artifact }, {})
    assert.equal(stapled.ok, true, stapled.error)

    const validated = await tool.execute({ action: 'validate', artifact_path: artifact, api_key: 'KEYID', api_issuer: 'ISSUER' }, {})
    assert.equal(validated.ok, true, validated.error)
    const upload = await tool.execute({ action: 'upload', artifact_path: artifact, api_key: 'KEYID', api_issuer: 'ISSUER' }, {})
    assert.equal(upload.ok, true, upload.error)
    const altoolCall = calls.find((argv) => argv.includes('altool') && argv.includes('--upload-app'))
    assert.ok(altoolCall.includes('--api-key'))
    assert.ok(altoolCall.includes('KEYID'))
    assert.ok(altoolCall.includes('--api-issuer'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('release tool notarizes a .app by zipping it and can use API key auth', async () => {
  const root = await mkdtemp(join(tmpdir(), 'apple-dev-notarize-app-'))
  try {
    const appPath = join(root, 'Demo.app')
    await mkdir(appPath, { recursive: true })
    await writeFile(join(appPath, 'Info.plist'), 'plist')
    const p8Path = join(root, 'AuthKey.p8')
    await writeFile(p8Path, 'key')
    const calls = []
    const runner = async (argv) => {
      calls.push(argv)
      if (argv[0] === 'ditto') {
        await writeFile(argv[argv.length - 1], 'zip-bytes')
        return ok('')
      }
      if (argv.includes('notarytool')) return ok(JSON.stringify({ id: 'sub-app', status: 'Accepted' }))
      if (argv.includes('stapler')) return ok('The staple action worked!')
      return ok('')
    }
    const ctx = { get: (service) => (service === 'workingDirectory' ? { defaultDirectory: root } : undefined) }
    const tool = createReleaseTools(ctx, resolveConfig({ logDirectory: join(root, 'logs') }), runner)[0]
    const result = await tool.execute({
      action: 'notarize',
      artifact_path: appPath,
      api_key: 'KEYID',
      api_issuer: 'ISSUER',
      p8_file_path: p8Path,
    }, {})
    assert.equal(result.ok, true, result.error)
    assert.match(result.notarizationArtifact, /Demo-.*\.zip$/)
    assert.equal(result.staple.ok, true)
    assert.equal(result.staple.skipped, undefined)

    const ditto = calls.find((argv) => argv[0] === 'ditto')
    assert.deepEqual(ditto.slice(0, 4), ['ditto', '-c', '-k', '--keepParent'])
    assert.equal(ditto[4], appPath)
    assert.equal(ditto[5], result.notarizationArtifact)

    const notary = calls.find((argv) => argv.includes('notarytool'))
    assert.equal(notary[3], result.notarizationArtifact)
    assert.ok(notary.includes('--key'))
    assert.ok(notary.includes(p8Path))
    assert.ok(notary.includes('--key-id'))
    assert.ok(notary.includes('KEYID'))
    assert.ok(notary.includes('--issuer'))
    assert.ok(notary.includes('ISSUER'))

    const staple = calls.find((argv) => argv.includes('stapler'))
    assert.equal(staple[staple.length - 1], appPath)
    assert.match(formatReleaseReport(result), /Submitted archive/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('release tool exports to an IPA and runs fastlane lanes/lane', async () => {
  const root = await mkdtemp(join(tmpdir(), 'apple-dev-exp-'))
  try {
    await mkdir(join(root, 'App.xcodeproj'), { recursive: true })
    await mkdir(join(root, 'archives', 'App.xcarchive'), { recursive: true })
    await mkdir(join(root, 'fastlane'), { recursive: true })
    await writeFile(join(root, 'fastlane', 'Fastfile'), 'lane :hello do\nend\n')
    const config = resolveConfig({ archiveDirectory: join(root, 'archives'), exportDirectory: join(root, 'exports') })
    const calls = []
    const runner = async (argv, options) => {
      calls.push({ argv, options })
      if (argv[0] === 'xcodebuild' && argv.includes('-exportArchive')) {
        const exportPath = argv[argv.indexOf('-exportPath') + 1]
        await mkdir(exportPath, { recursive: true })
        await writeFile(join(exportPath, 'App.ipa'), 'ipa-bytes')
        return ok('** EXPORT SUCCEEDED **\n')
      }
      if (argv[0] === 'fastlane' && argv[1] === 'lanes') return ok(LANES_TEXT)
      return ok('hello from fastlane\n')
    }
    const ctx = { get: (service) => (service === 'workingDirectory' ? { defaultDirectory: root } : undefined) }
    const tool = createReleaseTools(ctx, config, runner)[0]

    const exported = await tool.execute({ action: 'export', archive_path: join(root, 'archives', 'App.xcarchive') }, {})
    assert.equal(exported.ok, true, exported.error)
    assert.match(exported.ipaPath, /App\.ipa$/)
    assert.ok(exported.plistPath)

    const lanes = await tool.execute({ action: 'lanes', path: root }, {})
    assert.equal(lanes.ok, true, lanes.error)
    assert.deepEqual(lanes.lanes.map((lane) => lane.name), ['hello', 'beta'])
    assert.equal(calls.find((call) => call.argv[1] === 'lanes').options.cwd, root)

    const lane = await tool.execute({ action: 'lane', lane: 'hello', path: root }, {})
    assert.equal(lane.ok, true, lane.error)
    assert.match(lane.output, /hello from fastlane/)
    assert.equal(lane.output.includes('\u001b'), false, 'ANSI codes are stripped')
    const laneCall = calls.find((call) => call.argv[0] === 'fastlane' && call.argv[1] === 'hello')
    assert.equal(laneCall.options.cwd, root)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
