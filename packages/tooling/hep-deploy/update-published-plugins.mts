import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { allocatePublicationScratch } from '../../host/hep-context/contracts/migration-file.ts'
import { dshExecutable, profileName } from './profile/manager-context.mts'
import { overlayName, profileSourcesName, readManagementProjection } from './profile/management-projection.mts'
import { composeHostPluginOverlay, hostPluginReleasePreview, readHostPluginProfiles, stageHostPluginProfile, validateHostPluginComposition,
  verifyHostPluginLoad, type HostPluginRole } from './profile/published-plugin-profile.mts'
import { runtimeDsh } from './profile/runtime-dsh.mts'
import { runtimeImageReadiness } from './runtime-image.mts'
import { connectUpdateRpc } from './update-activity.mts'
import { acquireUpdateLock, finishUpdate, restoreUpdateArtifacts, verifyUpdateScratch, writeUpdateArtifact,
  type UpdateBackup } from './update-recovery.mts'
import type { UpdateInspection, UpdateOptions, UpdateReport, UpdateServices } from './update.mts'

export type HostPluginUpdate = { role: HostPluginRole; release: string; expected?: string }
export type HostPluginUpdateReceipt = Omit<ReturnType<typeof hostPluginReleasePreview>, 'selection'> & { loadedGeneration?: string | null }
type HostUpdateReport = UpdateReport & { hostPluginProfile: HostPluginUpdateReceipt }

function planHostPluginUpdate(options: UpdateOptions, inspection: UpdateInspection, request: HostPluginUpdate) {
  const { programRoot: program, dataRoot: data } = options
  const home = inspection.environment.DSH_HOME!
  const profile = join(home, 'profiles', profileName), path = join(profile, profileSourcesName)
  assert.ok(lstatSync(path, { throwIfNoEntry: false })?.isFile() && realpathSync(path) === path, '宿主插件装载记录须为实体文件')
  const source = readFileSync(path, 'utf8')
  const pins = readManagementProjection(profile, program).publishedPlugins ?? {}
  const sourceDigest = createHash('sha256').update(source).digest('hex')
  const planned = hostPluginReleasePreview(program, data, inspection.workspaceId, request.role, request.release, pins, sourceDigest)
  if (!options.dryRun && request.expected !== planned.expected) {
    throw new Error('宿主插件选择或现有装载记录与预览不符，请重新预览；本次未执行')
  }
  const { selection, ...receipt } = planned
  const previous = composeHostPluginOverlay(data, readHostPluginProfiles(program, data, pins))
  const overlays = [join(profile, overlayName)]
  if (inspection.state.host === '0.0.0.0') overlays.push(join(program, 'packages/tooling/hep-deploy/platform-support/profile/listen-all.patch.yml'))
  return { program, data, path, source, pins, selection, receipt, previous, home, profile, overlays, env: inspection.environment }
}

type HostPlan = ReturnType<typeof planHostPluginUpdate>

function verifyHostPluginSource(plan: HostPlan) {
  assert.equal(readFileSync(plan.path, 'utf8'), plan.source, '候选准备期间宿主插件装载记录发生变化')
}

async function stageHostPluginUpdate(plan: HostPlan, stage: string) {
  const { program, data, selection } = plan
  const pins = { ...plan.pins }, role = plan.receipt.role
  const dsh = dshExecutable(plan.env)
  if (selection) {
    const runtime = await runtimeImageReadiness(program, data)
    assert.ok(runtime.state === 'ready' && runtime.image_id, '宿主插件离线装配需要已核验的本机标准 Runtime 镜像')
    const version = runtimeDsh(program, dsh, 'probe', plan.env)
    assert.ok(version, '宿主插件离线装配需要已核验的 DSH 版本')
    const { release, generation } = await stageHostPluginProfile(program, data, selection, runtime.image_id, version, dsh)
    pins[role] = { release, generation }
  } else delete pins[role]
  const selections = readHostPluginProfiles(program, data, pins)
  const candidate = composeHostPluginOverlay(data, selections, stage)
  await validateHostPluginComposition(plan.home, plan.profile, plan.overlays, dsh, selections, candidate)
  verifyHostPluginSource(plan)
  const source = join(stage, profileSourcesName)
  writeFileSync(source, JSON.stringify({ ...JSON.parse(plan.source), publishedPlugins: pins }, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
  return { entries: [{ source, target: plan.path }], candidate, pins }
}

async function verifyHostPluginUpdate(plan: HostPlan, inspection: UpdateInspection,
  expected: HostPlan['previous'], previous: HostPlan['previous'] = []) {
  if (!expected.length && !previous.length) return
  const rpc = await connectUpdateRpc({ dataRoot: plan.data }, inspection.state)
  const rows = await rpc('pluginManager/listPlugins', { args: {} }, true)
  assert.ok(Array.isArray(rows), '原生 DSH 没有返回宿主插件清单')
  verifyHostPluginLoad(rows, expected, previous)
}

function assertSameService(before: UpdateInspection, after: UpdateInspection) {
  assert.deepEqual([after.workspaceId, after.state.host, after.state.port, after.state.publicUrl, after.environment.DSH_HOME],
    [before.workspaceId, before.state.host, before.state.port, before.state.publicUrl, before.environment.DSH_HOME],
    '更新前后平台工作区、监听或管理 HOME 身份不符')
}

async function verifyActivatedProfiles(options: UpdateOptions, services: UpdateServices, before: UpdateInspection,
  plan: HostPlan, expected: HostPlan['previous'], removed: HostPlan['previous'], requireRestart: boolean) {
  const current = await services.verify(options, 'managed-restart')
  assertSameService(before, current)
  if (requireRestart) {
    assert.ok(current.state.pid !== before.state.pid || current.state.birth !== before.state.birth, '平台仍是旧进程代次')
  }
  await verifyHostPluginUpdate(plan, current, expected, removed)
  return current.state.pid
}

function sourceBackup(plan: HostPlan, record: string, prepared: Awaited<ReturnType<typeof stageHostPluginUpdate>>): UpdateBackup {
  verifyUpdateScratch(plan.data, plan.path)
  const path = join(record, 'previous-profile.json')
  verifyHostPluginSource(plan)
  writeFileSync(path, plan.source, { mode: 0o600, flag: 'wx' })
  const candidateDigest = createHash('sha256').update(readFileSync(prepared.entries[0].source)).digest('hex')
  return { target: plan.path, path, mode: lstatSync(plan.path).mode & 0o777, existed: true, workspaceRoot: plan.data, candidateDigest }
}

async function restoreHostProfile(options: UpdateOptions, services: UpdateServices, before: UpdateInspection,
  plan: HostPlan, prepared: Awaited<ReturnType<typeof stageHostPluginUpdate>>, backup: UpdateBackup, wrote: boolean) {
  if (wrote) {
    await restoreUpdateArtifacts({ backups: [backup], retiredBackups: [],
      stop: () => services.lifecycle('stop', options, before) })
  } else {
    try {
      await verifyActivatedProfiles(options, services, before, plan, plan.previous, [], false)
      return
    } catch { /* 已尝试停止旧进程，继续使用原启动记录恢复。 */ }
  }
  await services.lifecycle('restore', options, before)
  verifyHostPluginSource(plan)
  await verifyActivatedProfiles(options, services, before, plan, plan.previous, wrote ? prepared.candidate : [], false)
}

async function activateHostPluginUpdate(options: UpdateOptions, services: UpdateServices, before: UpdateInspection,
  plan: HostPlan, prepared: Awaited<ReturnType<typeof stageHostPluginUpdate>>, report: HostUpdateReport, backup: UpdateBackup) {
  const bytes = readFileSync(prepared.entries[0].source)
  let wrote = false
  try {
    report.activation = 'managed-restart'
    await services.lifecycle('stop', options, before)
    verifyHostPluginSource(plan)
    assert.equal(createHash('sha256').update(bytes).digest('hex'), backup.candidateDigest, '应用前宿主插件候选摘要已变化')
    assert.deepEqual(readFileSync(prepared.entries[0].source), bytes, '停机期间宿主插件候选装载记录发生变化')
    wrote = true
    writeUpdateArtifact(backup, bytes)
    await services.lifecycle('start', options, before)
    report.pid = await verifyActivatedProfiles(options, services, before, plan, prepared.candidate, plan.previous, true)
    assert.deepEqual(readFileSync(plan.path), bytes, '更新后宿主插件装载记录与候选不符')
    report.hostPluginProfile.loadedGeneration = prepared.pins[plan.receipt.role]?.generation ?? null
    report.status = 'applied'
  } catch (error) {
    report.status = 'failed'
    report.error = (error as Error).message
    report.recovery = 'unknown'
    try {
      await restoreHostProfile(options, services, before, plan, prepared, backup, wrote)
      report.recovery = 'verified'
    } catch { /* 保留候选与原始失败，恢复状态由回执说明。 */ }
    throw new Error(`${report.error}；原宿主插件配置${report.recovery === 'verified' ? '已恢复并核验' : '恢复未确认'}：${report.stage}`)
  }
}

export async function updatePublishedHostPlugins(input: UpdateOptions, services: UpdateServices, request: HostPluginUpdate): Promise<HostUpdateReport> {
  if (input.clientOnly || input.managementOnly || input.preparedArtifact || input.interruptSessionId || input.interruptSessions) {
    throw new Error('宿主插件批次须单独更新，并保留在途任务')
  }
  const options = { ...input, programRoot: realpathSync(input.programRoot), dataRoot: realpathSync(input.dataRoot) }
  const before = await services.inspect(options)
  const plan = planHostPluginUpdate(options, before, request)
  const report: HostUpdateReport = { programRoot: plan.program, dataRoot: plan.data, workspaceId: before.workspaceId,
    status: options.dryRun ? 'planned' : 'unchanged', pid: before.state.pid, busy: before.busy,
    activation: 'none', changed: [], hostPluginProfile: plan.receipt }
  await verifyHostPluginUpdate(plan, before, plan.previous)
  if (plan.receipt.release !== (plan.receipt.previous?.release ?? null)) report.changed.push(relative(plan.program, plan.path))
  if (before.busy.length) { report.status = 'busy'; return report }
  if (options.dryRun || !report.changed.length) return report
  const lock = acquireUpdateLock(plan.program)
  let scratch: ReturnType<typeof allocatePublicationScratch> | undefined
  try {
    verifyHostPluginSource(plan)
    const record = join(lock.directory, randomUUID())
    mkdirSync(record, { mode: 0o700 })
    report.stage = record
    scratch = allocatePublicationScratch(plan.data)
    const staged = await stageHostPluginUpdate(plan, scratch.path)
    const current = await services.inspect(options)
    assertSameService(before, current)
    assert.deepEqual([current.state.pid, current.state.birth], [before.state.pid, before.state.birth], '平台进程在准备期间变化，未应用')
    report.busy = current.busy
    if (current.busy.length) { report.status = 'busy'; return report }
    await verifyHostPluginUpdate(plan, current, plan.previous)
    await activateHostPluginUpdate(options, services, current, plan, staged, report, sourceBackup(plan, record, staged))
    return report
  } catch (error) {
    report.status = 'failed'
    report.error ??= (error as Error).message
    throw error
  } finally {
    try {
      if (scratch && report.recovery === 'unknown') {
        scratch.setReferences([`platform-update:${report.stage!.split('/').at(-1)}`])
        report.scratch = scratch.path
      }
      scratch?.close()
    } finally { finishUpdate(plan.program, undefined, lock, report) }
  }
}
