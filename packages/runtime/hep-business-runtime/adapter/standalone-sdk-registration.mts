import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readSync, readdirSync, realpathSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { sha256 as fileDigest } from '../../../host/hep-assets/contracts/asset-files.ts'
import { assertCandidateFile, assertCandidatePath } from '../../../host/hep-assets/contracts/candidate-path.ts'
import { nativeHarnessHome } from '../../../host/hep-assets/contracts/harness-runtime-config.ts'
import { installedHarnessSnapshot } from '../../../host/hep-assets/contracts/installed-harness-digest.ts'
import type { InstanceProviderBindings } from '../../../host/hep-business-control/contracts/contract.ts'
import { nativeMcpGroupIds } from '../../../host/hep-business-control/contracts/runtime-transport.ts'
import { sameProfileFile } from '../../../host/hep-context/contracts/profile-files.ts'
import { parseStrictJson, readStrictJson } from '../../../host/hep-context/contracts/strict-json.ts'
import { parseHarnessProfile } from '../../../host/hep-mcp/contracts/harness-connections.ts'
import { isReplaceableMcpDeclaration, managedMcpDeclarations, sdkNativeMcpGroupDeclarations } from './managed-mcp-seed.mts'
import { verifyStandaloneSdkAdapter, type StandaloneSdkAdapterRecord } from './standalone-sdk-adapter.mts'
import { nativeStandalonePaths } from './standalone/source.mts'

export interface StandaloneSdkRegistration {
  schemaVersion: 1
  installRoot: string
  installationId: string
  workspaceId: string
  instanceId: string
  agentId: string
  profile: 'sdk'
  commit: string
  candidateSha256: string
  harnessSha256: string
  sdkAdapter: StandaloneSdkAdapterRecord
  image: string
  uid: number
  gid: number
  subjectId: string
  providers: InstanceProviderBindings
  providerBindingRevision: `sha256:${string}`
  nativeMcpGroupIds: string[]
}

interface StandaloneSdkLaunchIdentity {
  agentId: string
  profile: string
  effectiveHarness: string
  sdkAdapterPath?: string
  image: string
  uid: number
  gid: number
}

const registrationLimit = 8192
const fields = new Set([
  'schemaVersion', 'installRoot', 'installationId', 'workspaceId', 'instanceId', 'agentId', 'profile', 'commit',
  'candidateSha256', 'harnessSha256', 'sdkAdapter', 'image', 'uid', 'gid', 'subjectId', 'providers',
  'providerBindingRevision', 'nativeMcpGroupIds',
])
const providerKinds = new Set(['authentication', 'identityTrust', 'riskAssessment', 'accessAuthorization'])
const agentName = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const installationId = /^[A-Za-z0-9][A-Za-z0-9-]{0,99}$/
const workspaceId = /^workspace-[A-Za-z0-9-]{1,246}$/
const subjectId = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/
const commit = /^[a-f0-9]{40}$/
const sha256 = /^[a-f0-9]{64}$/
const digest = /^sha256:[a-f0-9]{64}$/
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function matches(value: unknown, pattern: RegExp): value is string {
  return typeof value === 'string' && pattern.test(value)
}

function runtimeId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= 0x7fffffff
}

function providerBindings(value: unknown, needsPolicy: boolean) {
  return object(value) && matches(value.authentication, agentName) && matches(value.identityTrust, agentName)
    && (!needsPolicy || matches(value.accessAuthorization, agentName))
    && Object.entries(value).every(([kind, id]) => providerKinds.has(kind) && matches(id, agentName))
}

function adapterIdentity(value: unknown) {
  return object(value) && Object.keys(value).length === 2
    && Number.isSafeInteger(value.schemaVersion) && matches(value.sha256, sha256)
}

function readRegistration(file: string, hostUid: number): StandaloneSdkRegistration {
  const located = lstatSync(file, { bigint: true, throwIfNoEntry: false })
  if (!located) throw new Error('独立 SDK 控制目录缺少安装登记')
  const invalidFile = '独立 SDK 安装登记必须由宿主持有并以 0600 保存为单链接普通文件'
  if (!located.isFile() || realpathSync(file) !== file) throw new Error(invalidFile)
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  let contents: Buffer
  try {
    const info = fstatSync(fd, { bigint: true })
    if (!sameProfileFile(info, located) || info.nlink !== 1n || info.uid !== BigInt(hostUid) || (info.mode & 0o7777n) !== 0o600n) {
      throw new Error(invalidFile)
    }
    if (info.size < 1n || info.size > BigInt(registrationLimit)) throw new Error('独立 SDK 安装登记大小无效')
    const buffer = Buffer.alloc(Number(info.size) + 1)
    let length = 0
    for (let read; length < buffer.length && (read = readSync(fd, buffer, length, buffer.length - length, null));) length += read
    if (BigInt(length) !== info.size || !sameProfileFile(lstatSync(file, { bigint: true, throwIfNoEntry: false }), info)) {
      throw new Error('独立 SDK 安装登记在读取期间发生变化')
    }
    contents = buffer.subarray(0, length)
  } finally { closeSync(fd) }

  let record: Record<string, unknown>
  try { record = parseStrictJson(decoder.decode(contents), 'registration.json') }
  catch { throw new Error('独立 SDK 安装登记 JSON 无效') }
  const groups = nativeMcpGroupIds(record.nativeMcpGroupIds)
  if (Object.keys(record).length !== fields.size || Object.keys(record).some(key => !fields.has(key))
    || record.schemaVersion !== 1 || typeof record.installRoot !== 'string' || !isAbsolute(record.installRoot)
    || !matches(record.installationId, installationId) || !matches(record.workspaceId, workspaceId)
    || !matches(record.instanceId, agentName) || record.instanceId.length > 100 || !matches(record.agentId, agentName)
    || record.profile !== 'sdk' || !matches(record.commit, commit)
    || !matches(record.candidateSha256, sha256) || !matches(record.harnessSha256, sha256) || !adapterIdentity(record.sdkAdapter)
    || !matches(record.image, digest) || !runtimeId(record.uid) || !runtimeId(record.gid) || !matches(record.subjectId, subjectId)
    || !matches(record.providerBindingRevision, digest) || !groups || !providerBindings(record.providers, groups.length > 0)) {
    throw new Error('独立 SDK 安装登记字段无效')
  }
  return record as unknown as StandaloneSdkRegistration
}

function verifyBundledHarness(root: string, effectiveHarness: string, expectedDigest: string, authored?: unknown) {
  const bundled = join(root, 'harness')
  if (effectiveHarness !== bundled || !lstatSync(bundled, { throwIfNoEntry: false })?.isDirectory() || realpathSync(bundled) !== bundled) {
    throw new Error('受控独立 SDK 必须使用安装目录中的实体 Harness')
  }
  let paths: { sourcePath: string }[] | undefined
  if (authored !== undefined) {
    if (!Array.isArray(authored) || !authored.length || authored.some(entry => !object(entry) || typeof entry.sourcePath !== 'string'
      || lstatSync(assertCandidateFile(bundled, entry.sourcePath)).nlink !== 1)) {
      throw new Error('受控独立 SDK 的冻结 Harness 清单无效')
    }
    paths = authored
  } else {
    const entries = readdirSync(bundled, { recursive: true, withFileTypes: true })
    if (entries.some(entry => !entry.isDirectory()
      && (!entry.isFile() || lstatSync(join(entry.parentPath, entry.name)).nlink !== 1))) {
      throw new Error('受控独立 SDK 的冻结 Harness 只能包含实体目录和单链接普通文件')
    }
  }
  const snapshot = installedHarnessSnapshot(bundled, paths)
  if (snapshot.sha256 !== expectedDigest) throw new Error('受控独立 SDK 的实际 Harness 摘要与安装登记不符')
  const files = new Map(snapshot.entries.map(entry => [entry.path, entry.sha256]))
  return (path: string) => {
    if (!files.has(path)) return undefined
    const contents = readFileSync(assertCandidatePath(bundled, path))
    if (fileDigest(contents) !== files.get(path)) throw new Error('受控独立 SDK 的实际 Harness 摘要与安装登记不符')
    try { return parseHarnessProfile(decoder.decode(contents)) }
    catch { throw new Error('独立 SDK 冻结 Harness 的 Profile YAML 无效') }
  }
}

function profileRows(value: unknown, seen = new Set<unknown>()): Record<string, unknown>[] {
  if (!Array.isArray(value) || seen.has(value)) throw new Error('独立 SDK 冻结 Harness 的 Profile 插入声明无效')
  seen.add(value)
  return value.flatMap(row => {
    if (!object(row)) throw new Error('独立 SDK 冻结 Harness 的 Profile 条目无效')
    const { insert, ...entry } = row
    return insert === undefined ? [entry] : [entry, ...profileRows(insert, seen)]
  })
}

function frozenProfilePatches(harness: unknown, paths: unknown) {
  if (!object(harness)) throw new Error('独立 SDK 冻结 Harness 的装载声明无效')
  const assets = object(harness.loadable_assets) ? harness.loadable_assets : undefined
  const home = nativeHarnessHome(harness.schema_version)
  if (home) {
    const native = nativeStandalonePaths('sdk', home)
    if (assets?.home !== home || assets?.profile !== 'sdk' || !object(paths) || paths.home !== `harness/${home}`
      || paths.profileManifest !== `harness/${native.profileManifest}` || paths.profilePatch !== `harness/${native.bundlePatch}`) {
      throw new Error('独立 SDK 冻结 Harness 的原生 Profile 路径与安装清单不符')
    }
    return [native.bundlePatch, native.profilePatch].map(path => ({ path, required: true }))
  }
  const declared = assets?.profile_patch
  const manifestPatch = object(paths) ? paths.profilePatch : undefined
  const manifestPrefix = 'harness/dsh/managed/'
  if ((declared !== undefined && (typeof declared !== 'string' || manifestPatch !== `harness/${declared}`))
    || (manifestPatch !== undefined && (typeof manifestPatch !== 'string' || !manifestPatch.startsWith(manifestPrefix)))) {
    throw new Error('独立 SDK 冻结 Harness 的 Profile 路径与安装清单不符')
  }
  const selected = typeof manifestPatch === 'string' ? manifestPatch.slice('harness/'.length) : undefined
  const seed = 'dsh/managed/web-profile.seed.patch.yml'
  const profiles = [{ path: seed, required: selected === seed }]
  if (selected && selected !== seed) profiles.push({ path: selected, required: true })
  return profiles
}

function verifyNativeMcpGroups(readProfile: ReturnType<typeof verifyBundledHarness>, paths: unknown, expected: string[]) {
  const profiles = frozenProfilePatches(readProfile('harness.yaml'), paths)
  const rows = profiles.flatMap(({ path, required }) => {
    const profile = readProfile(path)
    if (profile !== undefined) return profileRows(profile ?? [])
    if (required) throw new Error('独立 SDK 冻结 Harness 缺少所选 Profile')
    return []
  })
  const managers = managedMcpDeclarations(rows)
  const manager = managers[0]
  if (managers.length > 1 || manager && !isReplaceableMcpDeclaration(manager)) {
    throw new Error('独立 SDK 冻结 Harness 的 Profile 发布组管理声明冲突或无效')
  }
  let groups: string[] = []
  if (manager && (manager.disabled === undefined || manager.disabled === false) && object(manager.config)) {
    try { groups = sdkNativeMcpGroupDeclarations({ servers: [], ...manager.config }) }
    catch { throw new Error('独立 SDK 冻结 Harness 的 Profile 发布组声明无效') }
  }
  if (!isDeepStrictEqual(groups, [...expected].sort())) throw new Error('独立 SDK 冻结 Harness 的原生 MCP 发布组与安装登记不符')
}

export function getVerifiedStandaloneSdkRegistration(root: string, launch: StandaloneSdkLaunchIdentity): StandaloneSdkRegistration | undefined {
  if (root !== resolve(root) || realpathSync(root) !== root) throw new Error('独立 SDK 安装根必须是实体目录')
  const state = join(root, 'state')
  const stateInfo = lstatSync(state, { throwIfNoEntry: false })
  if (!stateInfo) return
  if (!stateInfo.isDirectory() || realpathSync(state) !== state) throw new Error('独立 SDK 状态目录必须是实体目录')
  const directory = join(state, 'sdk-control')
  const info = lstatSync(directory, { throwIfNoEntry: false })
  if (!info) return
  const uid = process.geteuid?.()
  if (uid === undefined || !info.isDirectory() || realpathSync(directory) !== directory || info.uid !== uid || (info.mode & 0o7777) !== 0o700) {
    throw new Error('独立 SDK 控制目录必须是宿主持有的 0700 实体目录')
  }
  const registration = readRegistration(join(directory, 'registration.json'), uid)
  if (registration.installRoot !== root || registration.agentId !== launch.agentId || registration.profile !== launch.profile
    || registration.image !== launch.image || registration.uid !== launch.uid || registration.gid !== launch.gid) {
    throw new Error('独立 SDK 启动身份与安装登记不符')
  }
  const manifest = readStrictJson(assertCandidatePath(root, 'manifest.json'), 2 * 1024 * 1024)
  const source = manifest.source
  if (manifest.schemaVersion !== 3 || manifest.kind !== 'standalone-agent' || !object(source)
    || source.agentId !== registration.agentId || source.profile !== registration.profile || source.dirty !== false
    || source.commit !== registration.commit || source.candidateSha256 !== registration.candidateSha256
    || source.harnessSha256 !== registration.harnessSha256 || manifest.image?.id !== registration.image
    || !isDeepStrictEqual(manifest.sdkAdapter, registration.sdkAdapter)) {
    throw new Error('独立 SDK 安装清单与冻结登记不符')
  }
  const adapter = verifyStandaloneSdkAdapter(root, registration.sdkAdapter)
  if (!adapter || adapter !== launch.sdkAdapterPath) throw new Error('独立 SDK 实际装载的适配器与安装登记不符')
  const authored = object(source.paths) && source.paths.home === 'harness/dsh-home' ? source.files : undefined
  const readProfile = verifyBundledHarness(root, launch.effectiveHarness, registration.harnessSha256, authored)
  verifyNativeMcpGroups(readProfile, source.paths, registration.nativeMcpGroupIds)
  return registration
}
