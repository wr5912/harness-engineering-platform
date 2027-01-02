import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { allocatePublicationScratch } from '../../../host/hep-context/contracts/migration-file.ts'
import { withProfileLock } from '../../../host/hep-context/contracts/profile-files.ts'
import { redactInstanceText } from '../../../host/hep-context/contracts/redaction.ts'
import { registerStartedBusinessInstance } from './business.ts'
import { InstanceRegistry } from './evaluation-workspace.mts'
import { appliedFiles, digest, managedRuntimeFileRoot } from './instance-assets.ts'
import { waitForManagedInstanceListener } from './managed-instance-listener.mts'
import { managedLaunchFiles } from './managed-instance-publish.mts'
import { switchedEnvironment, switchedSource } from './managed-instance-switch-input.mts'
import { observeSwitchedContainer, sameGeneration, startSwitchedInstance, switchHomeSnapshot, verifySwitchHome,
  writeSwitchedRegistration, type SwitchTarget } from './managed-instance-switch-runtime.mts'
import { managedInstanceRegistrationIdentity, readManagedInstanceTarget } from './managed-instance-target.mts'
import { managedUnloadTiming, unloadRegisteredManagedInstance } from './managed-instance-unload.mts'
import { retireManagedLaunchTemporary } from './managed-launch-workspace.mts'
import type { JsonMap } from './run-record-files.mts'
import { runCancellableProcess } from './scenario-analysis-process.mts'

type Generation = NonNullable<Awaited<ReturnType<typeof observeSwitchedContainer>>>
type Projection = { path: string; saved: string; displaced: string; present: boolean }
const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false })
const fileDigest = (path: string) => 'sha256:' + createHash('sha256').update(readFileSync(path)).digest('hex')

export class ManagedPluginRecoveryError extends Error {
  readonly restored: boolean

  constructor(message: string, restored: boolean, cause: unknown) {
    super(message, { cause })
    this.restored = restored
  }
}

function physicalProjection(path: string) {
  const info = stat(path)
  if (!info) return false
  if ((!info.isFile() && !info.isDirectory()) || realpathSync(path) !== path || info.isFile() && info.nlink !== 1) {
    throw new Error('原启动投影必须为实体目录或单链接文件：' + path)
  }
  return true
}

function assertProjectionDevice(path: string, device: number) {
  let existing = path
  while (!stat(existing)) existing = dirname(existing)
  if (realpathSync(existing) !== existing || statSync(existing).dev !== device) {
    throw new Error('原启动投影须和回退暂存使用同一实体文件系统：' + path)
  }
}

async function saveProjections(target: SwitchTarget, scratch: string, schema: unknown, settings: string | undefined, signal: AbortSignal) {
  const { directory, manifest } = target
  const modules = ['profile-compat', 'profile-seed', 'runtime-presets', 'harness-runtime.json', 'asset-load/expected.json']
  const roots = [...new Set([manifest.harness_schema_version, schema].map(value => managedRuntimeFileRoot(directory, value)))]
  const paths = [...Object.values(managedLaunchFiles).map(name => join(directory, name)), join(directory, 'project-workspace-source.json'),
    ...roots.flatMap(root => modules.map(name => join(root, name))), ...(settings ? [settings] : [])]
  const device = statSync(scratch).dev
  for (const path of paths) assertProjectionDevice(path, device)
  const files = paths.map((path, index): Projection => ({ path, present: physicalProjection(path),
    saved: join(scratch, `previous-${index}`), displaced: join(scratch, `candidate-${index}`) }))
  for (const { path, saved } of files.filter(file => file.present)) {
    const copy = await runCancellableProcess(['cp', '-a', '--', path, saved], { signal, timeout: 30 })
    if (copy.returncode) throw new Error('无法保留原启动投影：' + path)
  }
  return files
}

function restoreProjections(items: Projection[], scratch: string) {
  const existing = items.map(item => physicalProjection(item.path))
  const device = statSync(scratch).dev
  for (const item of items) assertProjectionDevice(item.path, device)
  for (const [index, item] of items.entries()) {
    if (existing[index]) renameSync(item.path, item.displaced)
    if (item.present) renameSync(item.saved, item.path)
  }
}

function assertPriorClosure(target: SwitchTarget, manifest: JsonMap, container?: Generation) {
  const { directory, dataRoot } = target, loaded = manifest.asset_load
  const contract = switchedSource(dataRoot, manifest)
  const actual = digest(appliedFiles(contract, manifest, directory))
  if (loaded?.ok !== true || loaded.verification !== 'runtime-observer' || loaded.files_digest !== actual
    || loaded.plugin_generation !== manifest.published_plugin_profile?.generation
    || container && (loaded.container_id !== container.id || loaded.started_at !== container.startedAt || container.image !== manifest.image_id)) {
    throw new Error('无法按上次装载回执重建原实例；请核对原实例资产后重新预览插件切换')
  }
  return contract
}

function checkReplacement(target: SwitchTarget, current: JsonMap, candidate: JsonMap) {
  const before = target.manifest
  if (!['instance_id', 'workspace_id', 'project', 'name', 'home_directory', 'agent_id'].every(
    key => (before[key] ?? null) === (current[key] ?? null))) throw new Error('实例登记已被替换，保留当前状态')
  const unchanged = isDeepStrictEqual(managedInstanceRegistrationIdentity(current), managedInstanceRegistrationIdentity(before))
  if (!unchanged && (current.source_id !== candidate.source_id || (current.plugin_release ?? null) !== (candidate.plugin_release ?? null)
    || current.business_control?.runtime_generation !== candidate.business_control?.runtime_generation)) {
    throw new Error('当前登记不属于这次插件切换，保留当前状态')
  }
}

export async function retainManagedPluginLaunch(program: string, dataRoot: string, name: string, schema: unknown,
  mcp: { changed: boolean; before_digest: string; after_digest: string } | undefined, signal: AbortSignal) {
  const target: SwitchTarget = readManagedInstanceTarget(program, dataRoot, name, signal)
  const previous = await observeSwitchedContainer(target, signal, true)
  if (!previous?.running) return
  const { directory, manifest } = target, home = switchHomeSnapshot(manifest, previous)
  verifySwitchHome(manifest, home, previous)
  assertPriorClosure(target, manifest, previous)
  const settings = mcp?.changed ? join(home.path, 'profiles/web/cordis.patch.yml') : undefined
  const scratch = allocatePublicationScratch(dataRoot)
  let retain = false
  try {
    const files = await saveProjections(target, scratch.path, schema, settings, signal)
    if (settings) {
      const saved = files.find(file => file.path === settings)
      if (!saved?.present || fileDigest(saved.saved) !== mcp?.before_digest) {
        throw new Error('MCP 运行配置在备份期间已变化，请重新预览重载')
      }
    }
    writeFileSync(join(scratch.path, 'previous.json'), JSON.stringify({ manifest,
      files: files.map(file => ({ ...file, path: relative(directory, file.path) })) }), { flag: 'wx', mode: 0o600 })
    await sameGeneration(target, previous, signal)
    scratch.setReferences([`managed-plugin-rollback:${name}`])
    return { target, previous, home, files, settings, mcp, scratch, preserve() { retain = true },
      close() { if (!retain) scratch.setReferences([]); scratch.close() } }
  } catch (error) {
    scratch.close()
    throw error
  }
}

type Backup = NonNullable<Awaited<ReturnType<typeof retainManagedPluginLaunch>>>

async function restorePreviousLaunch(program: string, backup: Backup, candidate: JsonMap, signal: AbortSignal, mcpWritten: boolean) {
  const { target, home, previous, files, settings, mcp } = backup
  const { dataRoot, directory, manifest, name } = target
  const registry = new InstanceRegistry(program, dataRoot)
  const current = readManagedInstanceTarget(program, dataRoot, name, signal)
  checkReplacement(target, current.manifest, candidate)
  if (await observeSwitchedContainer(current, signal, true)) {
    await unloadRegisteredManagedInstance(program, current, managedUnloadTiming, signal)
  }
  let keptMcpEdit = false
  if (settings) {
    withProfileLock(dirname(settings), ownsLock => {
      if (!ownsLock() || !physicalProjection(settings)) {
        throw new Error('原生 MCP 启动配置在切换期间已被编辑，保留当前文件')
      }
      const current = fileDigest(settings)
      const restoreSettings = mcpWritten && current === mcp?.after_digest
      keptMcpEdit = !restoreSettings && current !== mcp?.before_digest
      restoreProjections(restoreSettings ? files : files.filter(file => file.path !== settings), backup.scratch.path)
    })
  } else restoreProjections(files, backup.scratch.path)
  const contract = assertPriorClosure(target, manifest)
  const { values } = switchedEnvironment(dataRoot, directory, manifest)
  const restoring = { ...target, manifest: { ...manifest, ...(registry.postgres ? { status: 'creating', route_ready: false } : {}) } }
  await startSwitchedInstance(program, restoring, registry, contract, home, values, signal,
    { ready: () => waitForManagedInstanceListener(restoring, manifest.port, previous.id, signal) })
  const asset = registry.read(directory).asset_load
  if (asset?.files_digest !== manifest.asset_load.files_digest || asset.plugin_generation !== manifest.asset_load.plugin_generation) {
    throw new Error('恢复后未读回原装载清单')
  }
  registry.confirm(directory, 'running', manifest.business_control?.runtime_generation)
  if (manifest.business_control) {
    await registerStartedBusinessInstance(program, dataRoot, name, candidate.business_control?.source_digest, signal)
  }
  const recovered = keptMcpEdit ? '上一装载已恢复，已保留并行编辑的 MCP 设置'
    : mcp?.changed ? '上一装载及 MCP 设置已恢复并核对' : '上一发布批次已恢复并核对'
  const reloaded = registry.read(directory)
  writeSwitchedRegistration(registry, directory, { ...reloaded, asset_reload_attempt: {
    ...reloaded.asset_reload_attempt, message: recovered, recovery: 'verified',
  } })
  const temporary = current.manifest.runtime_temporary_directory
  if (temporary !== manifest.runtime_temporary_directory) {
    try { retireManagedLaunchTemporary(program, dataRoot, directory, temporary) }
    catch (error) { console.error('候选实例暂存仍保留：' + redactInstanceText((error as Error).message)) }
  }
  return recovered
}

export async function recoverManagedPluginLaunch(program: string, backup: Backup, candidate: JsonMap, failure: unknown, mcpWritten: boolean): Promise<never> {
  const reason = redactInstanceText((failure as Error).message)
  let recovered: string
  try {
    recovered = await restorePreviousLaunch(program, backup, candidate, AbortSignal.timeout(300_000), mcpWritten)
  } catch (error) {
    backup.preserve()
    throw new ManagedPluginRecoveryError(reason + '；上一批次待恢复：' + redactInstanceText((error as Error).message)
      + '；原启动备份：' + backup.scratch.path, false, failure)
  }
  throw new ManagedPluginRecoveryError(reason + '；' + recovered, true, failure)
}

export async function recoverAfterUnconfirmedStop(program: string, backup: Backup, candidate: JsonMap, failure: unknown): Promise<never> {
  let stopped = false
  try {
    const observed = await observeSwitchedContainer(backup.target, AbortSignal.timeout(30_000), true)
    stopped = !observed || (!observed.running && observed.id === backup.previous.id)
  } catch { /* 查询独立失败时，保留备份和当前状态。 */ }
  if (stopped) return recoverManagedPluginLaunch(program, backup, candidate, failure, false)
  backup.preserve()
  throw new ManagedPluginRecoveryError(redactInstanceText((failure as Error).message || '停止步骤未完成')
    + '；原实例停止状态未核实，已保留启动备份：' + backup.scratch.path, false, failure)
}
