import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, unlinkSync, type BigIntStats } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { createInterface, type Interface } from 'node:readline'
import { managedRuntimeFileRoot } from './instance-assets.ts'
import { setRuntimeMountDirectoryMode, writeMigrationFile } from '../../../host/hep-context/contracts/migration-file.ts'
import { platformServiceRoot, resolveWorkspaceLocation } from '../../../host/hep-context/contracts/paths.ts'
import { sameProfileFile, withProfileLock } from '../../../host/hep-context/contracts/profile-files.ts'
import { redactInstanceText } from '../../../host/hep-context/contracts/redaction.ts'
import { InstanceRegistry } from './evaluation-workspace.mts'
import { asciiConfirmationJson } from './managed-instance-confirmation-json.mts'
import { confirmInheritedManagedInstanceLock } from './managed-instance-host-lock.mts'
import { readManagedInstanceTarget } from './managed-instance-target.mts'
import { managedUnloadTiming, unloadRegisteredManagedInstance } from './managed-instance-unload.mts'
import { selectManagedHome } from './managed-launch-workspace.mts'
import { planNativeMcpPatch } from './native-mcp-home-patch.mts'
import { projectNativeMcpSeedText, webProfileSeedPath } from './native-mcp-seed.mts'

export type NativeMcpHomeInput = { repository: string; name: string; sourceRef?: string; sourceProfile?: string;
  sourceProfileSeed?: string; sourceId?: string }
type Snapshot = { bytes: Buffer; info: BigIntStats }
type WorkerRequest = NativeMcpHomeInput & { expectedDigest?: string; descriptor: number }
type Target = ReturnType<typeof readManagedInstanceTarget>

const profileLimit = 64 * 1024
const generatedLimit = 10 * 1024 * 1024
const sha256 = (value: Buffer | string) => 'sha256:' + createHash('sha256').update(value).digest('hex')
const noChanges = '原生 MCP HOME 或固定来源 seed 已变化，请重新预览切换'
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const generatedFiles = ['compose.yaml', 'model.patch.yml', 'runtime-environment.secret.json']

function boundedRead(path: string, limit: number, allowEmpty: boolean): Snapshot {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = fstatSync(fd, { bigint: true })
    if (!info.isFile() || info.nlink !== 1n) throw new Error('原生 MCP HOME 配置必须是单链接普通文件')
    if (info.size > BigInt(limit) || !allowEmpty && info.size === 0n) throw new Error('原生 MCP HOME 配置文件大小无效')
    const content = Buffer.alloc(Number(info.size) + 1)
    let length = 0
    for (let count; length < content.length && (count = readSync(fd, content, length, content.length - length, null));) length += count
    if (BigInt(length) !== info.size || !sameProfileFile(fstatSync(fd, { bigint: true }), info)) {
      throw new Error('原生 MCP HOME 配置读取期间发生变化，请重新预览')
    }
    return { bytes: content.subarray(0, length), info }
  } finally { closeSync(fd) }
}

function safeDecode(content: Buffer, message: string) {
  try { return decoder.decode(content) }
  catch { throw new Error(message) }
}

function assertDirectory(path: string, error: string) {
  if (!lstatSync(path, { throwIfNoEntry: false })?.isDirectory() || realpathSync(path) !== path) throw new Error(error)
}

function homePatch(target: Target) {
  const home = selectManagedHome({ directory: join(target.directory, 'dsh-home'), recorded: target.manifest.home_directory as string,
    existing: true, migrate: false })
  if (!home) throw new Error('旧实例须先准备实体 HOME，原生 MCP 切换不迁移 Docker HOME 卷')
  const profile = join(home, 'profiles/web')
  assertDirectory(profile, '原生 MCP HOME 的 Profile 目录必须为实体目录')
  return join(profile, 'cordis.patch.yml')
}

function seedForInput(input: NativeMcpHomeInput) {
  if (!input.sourceProfile || !/^git:[a-f0-9]{40}$/.test(input.sourceRef ?? '')) {
    throw new Error('迁移既有 OpenAPI 连接须选择固定 Git 业务来源')
  }
  const profile = dirname(input.sourceProfile)
  assertDirectory(profile, '固定来源 seed 的 Profile 目录必须为实体目录')
  const path = webProfileSeedPath(input.sourceProfile, input.sourceProfileSeed)
  const snapshot = boundedRead(path, profileLimit, false)
  const text = safeDecode(snapshot.bytes, '固定来源 seed 无法解析')
  return { path, text: projectNativeMcpSeedText(text, input.repository) ?? text, digest: sha256(snapshot.bytes) }
}

function changePlan(target: Target, input: NativeMcpHomeInput) {
  const path = homePatch(target), before = boundedRead(path, profileLimit, false)
  let seed: ReturnType<typeof seedForInput> | undefined
  const changed = planNativeMcpPatch(safeDecode(before.bytes, '原生 MCP HOME 配置无法解析，已保留当前实例'),
    () => (seed = seedForInput(input)).text)
  const after = Buffer.from(changed.text)
  if (after.length > profileLimit) throw new Error('原生 MCP HOME 配置文件大小无效')
  const fields = { source_ids: changed.sourceIds, ...(seed ? { source_ref: input.sourceRef, seed_digest: seed.digest } : {}),
    ...(changed.retained.length ? { retained_source_ids: changed.retained } : {}),
    before_digest: sha256(before.bytes), after_digest: sha256(after) }
  return { path, before, after, seed, receipt: { ...fields, digest: sha256(asciiConfirmationJson(fields)) } }
}

export function previewNativeMcpHome(program: string, input: NativeMcpHomeInput) {
  return changePlan(readManagedInstanceTarget(program, input.repository, input.name), input).receipt
}

type Change = ReturnType<typeof changePlan>

function snapshotIfPresent(path: string, limit = generatedLimit) {
  if (!lstatSync(path, { throwIfNoEntry: false })) return undefined
  return boundedRead(path, limit, true)
}

function checkParent(path: string) {
  if (resolveWorkspaceLocation(dirname(path)) !== dirname(path)) {
    throw new Error('原生 MCP 切换的实例登记目录必须为实体目录')
  }
}

function saveOwned(repository: string, path: string, content: Buffer, owner: Snapshot, observed?: Snapshot, ownsProfileLock?: () => boolean) {
  const verify = () => {
    checkParent(path)
    const current = snapshotIfPresent(path)
    if (Boolean(current) !== Boolean(observed) || current && (!sameProfileFile(current.info, observed!.info) || !current.bytes.equals(observed!.bytes))
      || ownsProfileLock && !ownsProfileLock()) throw new Error('原生 MCP 切换文件已发生并行写入，已保留当前配置')
  }
  const user = { uid: Number(owner.info.uid), gid: Number(owner.info.gid) }
  writeMigrationFile(repository, path, content, Number(owner.info.mode & 0o777n), observed === undefined, verify, user)
}

function verifyChange(plan: Change) {
  assertDirectory(dirname(plan.path), '原生 MCP HOME 的 Profile 目录必须为实体目录')
  const before = boundedRead(plan.path, profileLimit, false)
  if (!before.bytes.equals(plan.before.bytes) || !sameProfileFile(before.info, plan.before.info)) throw new Error(noChanges)
  if (plan.seed) {
    assertDirectory(dirname(plan.seed.path), '固定来源 seed 的 Profile 目录必须为实体目录')
    if (sha256(boundedRead(plan.seed.path, profileLimit, false).bytes) !== plan.seed.digest) throw new Error(noChanges)
  }
  return before
}

function restoreArtifacts(repository: string, artifacts: Map<string, Snapshot | undefined>) {
  for (const [path, saved] of artifacts) {
    checkParent(path)
    const current = snapshotIfPresent(path)
    if (saved) saveOwned(repository, path, saved.bytes, saved, current)
    else if (current) unlinkSync(path)
  }
}

function safeRollbackTarget(start: Target, current: Target, input: NativeMcpHomeInput) {
  const original = start.manifest, recent = current.manifest
  return start.directory === current.directory && start.project === current.project
    && original.home_directory === recent.home_directory && original.agent_id === recent.agent_id
    && (!original.instance_id || original.instance_id === recent.instance_id)
    && (original.source_id === recent.source_id || input.sourceId === recent.source_id)
}

export function prepareNativeMcpHomeTransaction(program: string, input: NativeMcpHomeInput, expectedDigest: string, signal: AbortSignal) {
  const target = readManagedInstanceTarget(program, input.repository, input.name, signal)
  const plan = changePlan(target, input)
  if (expectedDigest !== plan.receipt.digest) throw new Error(noChanges)
  const registry = new InstanceRegistry(program, input.repository)
  const expected = join(managedRuntimeFileRoot(target.directory, target.manifest.harness_schema_version), 'asset-load/expected.json')
  const artifacts = new Map([...generatedFiles.map(name => join(target.directory, name)), expected].map(path => {
    checkParent(path)
    return [path, snapshotIfPresent(path)] as const
  }))
  const fileRegistration = join(target.directory, 'instance.json')
  const previousFile = registry.postgres ? undefined : boundedRead(fileRegistration, generatedLimit, false)
  let applied: Snapshot | undefined

  const apply = () => {
    if (applied) throw new Error('本次原生 MCP HOME 切换已提交')
    verifyChange(plan)
    withProfileLock(dirname(plan.path), ownsLock => {
      const before = verifyChange(plan)
      saveOwned(input.repository, plan.path, plan.after, before, before, ownsLock)
      applied = boundedRead(plan.path, profileLimit, false)
    })
  }

  const rollback = async () => {
    if (!applied) return false
    const verified = boundedRead(plan.path, profileLimit, false)
    if (!verified.bytes.equals(plan.after) || !sameProfileFile(verified.info, applied.info)) {
      throw new Error('原生 MCP 切换失败且 HOME 已有新写入，请核对配置后恢复')
    }
    const current = readManagedInstanceTarget(program, input.repository, input.name, signal)
    if (!safeRollbackTarget(target, current, input)) throw new Error('实例登记已变化，原生 MCP 切换未执行自动恢复')
    if (current.manifest.native_mcp) await unloadRegisteredManagedInstance(program, current, managedUnloadTiming, signal)
    withProfileLock(dirname(plan.path), ownsLock => saveOwned(input.repository, plan.path, plan.before.bytes, plan.before, verified, ownsLock))
    restoreArtifacts(input.repository, artifacts)
    if (previousFile) saveOwned(input.repository, fileRegistration, previousFile.bytes, previousFile, snapshotIfPresent(fileRegistration))
    else registry.write(target.directory, target.manifest)
    applied = undefined
    return true
  }
  return { receipt: plan.receipt, apply, rollback }
}

export function publishNativeProfileSeed(input: { profile: string; sourceProfileSeed?: string; target: string;
  repository: string; uid: number; gid: number }) {
  const sourceDirectory = dirname(input.profile), source = webProfileSeedPath(input.profile, input.sourceProfileSeed)
  const present = lstatSync(source, { throwIfNoEntry: false })
  if (!present?.isFile() || present.size > profileLimit) return sourceDirectory
  const snapshot = boundedRead(source, profileLimit, true)
  const projected = projectNativeMcpSeedText(safeDecode(snapshot.bytes, '原生 MCP Profile seed 无法解析'), input.repository)
  if (!projected) return sourceDirectory
  assertDirectory(input.target, '原生 Web Profile 投影目录必须为实体目录')
  const directory = join(input.target, 'profile-seed')
  mkdirSync(directory, { recursive: true, mode: 0o755 })
  setRuntimeMountDirectoryMode(directory)
  const owner = process.geteuid?.() === 0 ? { uid: input.uid, gid: input.gid } : undefined
  const manifest = snapshotIfPresent(join(sourceDirectory, 'web-profile.package.json'), profileLimit)
  writeMigrationFile(input.repository, join(directory, basename(source)), projected, 0o600, false, undefined, owner)
  if (manifest) writeMigrationFile(input.repository, join(directory, 'web-profile.package.json'), manifest.bytes, 0o600, false, undefined, owner)
  return directory
}

function reply(value: unknown) { console.log(JSON.stringify({ ok: true, value })) }

function errorReply(error: unknown) {
  console.log(JSON.stringify({ ok: false, error: redactInstanceText((error as Error).message || '原生 MCP HOME 切换未完成') }))
}

async function runTransaction(program: string, lines: Interface) {
  const iterator = lines[Symbol.asyncIterator]()
  const first = await iterator.next()
  if (first.done) return
  const input = JSON.parse(first.value) as WorkerRequest
  confirmInheritedManagedInstanceLock(input.descriptor)
  const transaction = prepareNativeMcpHomeTransaction(program, input, input.expectedDigest!, new AbortController().signal)
  let completed = false
  try {
    reply(transaction.receipt)
    for (let line = await iterator.next(); !line.done; line = await iterator.next()) {
      if (line.value === 'apply') {
        transaction.apply()
        reply(null)
        continue
      }
      if (!['commit', 'rollback'].includes(line.value)) throw new Error('未知原生 MCP HOME 切换阶段')
      completed = true
      reply(line.value === 'rollback' ? await transaction.rollback() : false)
      return
    }
  } finally {
    if (!completed) await transaction.rollback()
    lines.close()
  }
}

async function runWorker(program: string) {
  const signals = () => {}
  process.on('SIGTERM', signals)
  process.on('SIGINT', signals)
  try { await runTransaction(program, createInterface({ input: process.stdin, crlfDelay: Infinity })) }
  finally { process.off('SIGTERM', signals); process.off('SIGINT', signals) }
}

if (import.meta.main) {
  const program = platformServiceRoot(resolve(import.meta.dirname, '../../../..'))
  try {
    if (process.argv[2] === 'transaction') await runWorker(program)
    else {
      const input = JSON.parse(readFileSync(0, 'utf8'))
      reply(process.argv[2] === 'profile-seed' ? publishNativeProfileSeed(input) : previewNativeMcpHome(program, input))
    }
  } catch (error) {
    errorReply(error)
    process.exitCode = 1
  }
}
