import { randomUUID } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { isDeepStrictEqual, parseArgs } from 'node:util'
import { allocatePublicationScratch, publishStagedDirectory, writeMigrationFile } from '../../../host/hep-context/contracts/migration-file.ts'
import { platformServiceRoot, resolveWorkspaceLocation, workspaceLocalPath } from '../../../host/hep-context/contracts/paths.ts'
import { pendingInstanceDelete } from '../../../host/hep-instances/contracts/business-instance.ts'
import { InstanceRegistry, workspaceDescriptor } from './evaluation-workspace.mts'
import { composeArguments } from './instance-execution.mts'
import { adoptionCompose, adoptionObject } from './managed-instance-adopt-compose.mts'
import { adoptionContainers, adoptionDockerAction, assertAdoptionProjectUnused, copyAdoptionHome, undoAdoptionCopy,
  verifyAdoptionHome } from './managed-instance-adopt-docker.mts'
import { managedInstanceCommandArgs, runManagedInstanceCli } from './managed-instance-cli.mts'
import { managedInstanceEnvironment } from './managed-instance-environment.mts'
import { acquireManagedInstanceLock } from './managed-instance-host-lock.mts'
import { managedInstanceHome } from './managed-instance-stop.mts'
import { requireRecoveredBinding, managedInstanceDirectory, managedInstanceTargetFromRegistration, scopedManagedProject } from './managed-instance-target.mts'

const program = resolve(import.meta.dirname, '../../../..')
const help = '用法：hep instance [--repo 数据根] adopt <实例> [--apply]\n预览迁移已停止的旧 Compose 项目，保留原 HOME 与登记备份。'
const safeRead = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
type Snapshot = ReturnType<typeof readAdoptionFile>
type Options = { repo?: string; name: string; apply: boolean }
type Target = ReturnType<typeof managedInstanceTargetFromRegistration>
type Observe = Awaited<ReturnType<typeof adoptionContainers>>
type Rendered = ReturnType<typeof adoptionCompose>
type Adoption = { target: Target; project: string; workspace: string; record: Snapshot; compose: Snapshot;
  containers: Observe; rendered: Rendered; homeVolume: string | null; homeDirectory: string | null }

function adoptOptions(argv: string[]): Options | null {
  const { repo, args } = managedInstanceCommandArgs(argv, 'adopt', help)
  if (args.includes('-h') || args.includes('--help')) return null
  const { positionals, values } = parseArgs({ args, allowPositionals: true, options: { apply: { type: 'boolean' } } })
  if (positionals.length !== 1) throw new Error(help)
  return { repo, name: positionals[0]!, apply: Boolean(values.apply) }
}

function readAdoptionFile(path: string) {
  const fd = openSync(path, safeRead)
  try {
    const opened = fstatSync(fd), located = lstatSync(path)
    const { dev, ino, mode, uid, gid, nlink } = opened
    if (!opened.isFile() || nlink !== 1 || located.dev !== dev || located.ino !== ino) {
      throw new Error(`旧实例 ${basename(path)} 必须是普通文件`)
    }
    return { path, dev, ino, mode: mode & 0o777, uid, gid, bytes: readFileSync(fd) }
  } finally { closeSync(fd) }
}

function assertUnchanged(snapshot: Snapshot) {
  if (!isDeepStrictEqual(snapshot, readAdoptionFile(snapshot.path))) throw new Error(`旧实例 ${basename(snapshot.path)} 已变化，请重新预览迁移`)
}

function readAdoptionRegistration(directory: string, name: string) {
  try { return readAdoptionFile(join(directory, 'instance.json')) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error(`未找到实例 ${name} 的登记；先执行 hep instance up`)
    throw error
  }
}

function fileJson(value: unknown) {
  return JSON.stringify(value, null, 2) + '\n'
}

function publishAdoption(data: Adoption, manifest: Record<string, unknown>, rendered: string) {
  const { compose, record, target: { dataRoot } } = data
  assertUnchanged(record)
  writeMigrationFile(dataRoot, compose.path, rendered, compose.mode, false, () => assertUnchanged(compose), compose)
  try {
    writeMigrationFile(dataRoot, record.path, fileJson(manifest), record.mode, false, () => assertUnchanged(record), record)
  } catch (error) {
    writeMigrationFile(dataRoot, compose.path, compose.bytes, compose.mode, false, () => {
      if (!readAdoptionFile(compose.path).bytes.equals(Buffer.from(rendered))) throw new Error('迁移后的 Compose 已被外部修改，请按备份核对')
    }, compose)
    throw error
  }
}

async function adoptHome(target: Target, rendered: Rendered, signal: AbortSignal) {
  const probe = await managedInstanceHome(target, signal, 10_000)
  const bind = target.manifest.home_directory
  if (probe.home_preserved !== true || bind && (bind !== join(target.directory, 'dsh-home') || rendered.homeKey)
    || !bind && (!rendered.homeKey || !probe.home_volume)) {
    throw new Error('旧实例 HOME 缺失或归属不明，不能用空 HOME 替代')
  }
  return { homeVolume: probe.home_volume, homeDirectory: typeof bind === 'string' ? bind : null }
}

async function resolveAdoption(programRoot: string, dataRoot: string, name: string, signal: AbortSignal) {
  if (new InstanceRegistry(programRoot, dataRoot).postgres) throw new Error('采用 PostgreSQL 实例登记前完成旧 Compose 项目迁移')
  const directory = managedInstanceDirectory(dataRoot, name)
  if (resolveWorkspaceLocation(directory) !== directory || lstatSync(directory, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Error('实例目录不是登记的实体路径')
  }
  if (lstatSync(pendingInstanceDelete(dataRoot, name), { throwIfNoEntry: false })) throw new Error(`实例 ${name} 有未完成的删除，请重试删除`)
  requireRecoveredBinding(directory, name)
  const record = readAdoptionRegistration(directory, name)
  const manifest: unknown = JSON.parse(record.bytes.toString('utf8'))
  if (!adoptionObject(manifest)) throw new Error('实例登记必须为 JSON 对象')
  const target = managedInstanceTargetFromRegistration(dataRoot, name, manifest)
  const workspace = workspaceDescriptor(dataRoot)?.id
  if (!workspace) throw new Error('工作区需要有效的 workspace.json 才能迁移实例')
  const project = scopedManagedProject(name, workspace), old = scopedManagedProject(name)
  if (manifest.project === project) return { status: 'already-adopted', name, project } as const
  if (target.project !== old) throw new Error('旧 Compose 项目与实例登记不匹配')
  const compose = readAdoptionFile(target.file)
  const rendered = adoptionCompose(compose.bytes, { old, project, name, workspace })
  const containers = await adoptionContainers(target, signal)
  const home = await adoptHome(target, rendered, signal)
  return { target, project, workspace, containers, record, compose, rendered, ...home } satisfies Adoption
}

function saveAdoptionBackup(data: Adoption) {
  const root = data.target.dataRoot
  const backup = workspaceLocalPath(root, 'backups', 'instance-adoptions', randomUUID())
  const files = [['compose.yaml', data.compose], ['instance.json', data.record]] as const
  publishStagedDirectory(root, backup, 'instance-adoption', temporary => {
    for (const [name, snapshot] of files) {
      assertUnchanged(snapshot)
      writeFileSync(join(temporary, name), snapshot.bytes, { mode: 0o600, flag: 'wx' })
    }
  }, directory => {
    for (const [name, snapshot] of files) {
      const file = readAdoptionFile(join(directory, name))
      if (file.mode !== 0o600 || !file.bytes.equals(snapshot.bytes)) throw new Error('接管备份内容或权限不符：' + name)
    }
  })
  return backup
}

function sameAdoptionContainers(left: Observe, right: Observe) {
  const identities = (items: Observe) => items.map(item => [item.id, item.state]).sort()
  return isDeepStrictEqual(identities(left), identities(right))
}

async function removeOldContainers(programRoot: string, data: Adoption, signal: AbortSignal, onDispatch: () => void) {
  const { target, containers } = data
  const current = await adoptionContainers(target, signal)
  if (!sameAdoptionContainers(current, containers)) throw new Error('旧 Compose 容器身份或停止状态已变化，请重新预览迁移')
  if (!current.length) return
  const environment = managedInstanceEnvironment(programRoot, target)
  onDispatch()
  await adoptionDockerAction(composeArguments(target, ['down', '--remove-orphans']), signal, '卸载旧 Compose 容器失败', environment)
  if ((await adoptionContainers(target, signal)).length) throw new Error('旧 Compose 容器尚未全部移除，保留原登记')
  const home = await adoptHome(target, data.rendered, signal)
  if (home.homeVolume !== data.homeVolume) throw new Error('迁移过程中原 HOME 卷身份变化，保留原登记')
}

async function mayUndoAdoption(data: Adoption, unloading: boolean) {
  if (!unloading) return true
  try { return sameAdoptionContainers(data.containers, await adoptionContainers(data.target, AbortSignal.timeout(11_000))) }
  catch { return false }
}

async function applyAdoption(programRoot: string, data: Adoption, signal: AbortSignal) {
  const { target, project, workspace, rendered, homeVolume } = data
  await assertAdoptionProjectUnused(project, signal)
  const copy = homeVolume && rendered.homeKey && rendered.copiedHome ? {
    source: homeVolume, target: rendered.copiedHome,
    image: await verifyAdoptionHome(homeVolume, rendered.copiedHome, target.manifest.image_id, data.containers, signal),
    labels: { ...rendered.labels, 'com.docker.compose.project': project, 'com.docker.compose.volume': rendered.homeKey, 'io.hep.adoption': randomUUID() },
  } : undefined
  const backup = saveAdoptionBackup(data)
  const manifest = { ...target.manifest, project, workspace_id: workspace, container_name: project + '-dsh' }
  const payload = fileJson(rendered.compose)
  const scratch = allocatePublicationScratch(target.dataRoot), file = join(scratch.path, 'compose.new.json')
  let copying = false, unloading = false
  try {
    writeFileSync(file, payload, { mode: 0o600, flag: 'wx' })
    const draft = { ...target, project, manifest, file }
    await adoptionDockerAction(composeArguments(draft, ['config', '--quiet']), signal, '校验迁移后的 Compose 失败', managedInstanceEnvironment(programRoot, draft))
    if (copy) { copying = true; await copyAdoptionHome(copy, signal) }
    await assertAdoptionProjectUnused(project, signal)
    assertUnchanged(data.compose)
    assertUnchanged(data.record)
    await removeOldContainers(programRoot, data, signal, () => { unloading = true })
    signal.throwIfAborted()
    publishAdoption(data, manifest, payload)
  } catch (error) {
    if (copy && copying && await mayUndoAdoption(data, unloading)) {
      try { await undoAdoptionCopy(copy) }
      catch (cleanup) { throw new Error(`迁移未完成，请按备份 ${backup} 确认 HOME。${(error as Error).message}；${(cleanup as Error).message}`) }
    }
    throw new Error(`迁移未完成，旧配置保留于 ${backup}。${(error as Error).message}`)
  } finally { scratch.close() }
  return { status: 'adopted', backup, ...(copy ? { copiedHomeVolume: copy.target } : {}) }
}

export async function adoptManagedInstance(programRoot: string, dataRoot: string, options: Options, signal: AbortSignal) {
  const { name, apply } = options
  const release = await acquireManagedInstanceLock(120_000, signal)
  try {
    const data = await resolveAdoption(programRoot, dataRoot, name, signal)
    if ('status' in data) return data
    const report = { name, previousProject: data.target.project, project: data.project, homeVolume: data.homeVolume, homeDirectory: data.homeDirectory }
    return { ...report, ...(apply ? await applyAdoption(programRoot, data, signal) : { status: 'planned' }) }
  } finally { release() }
}

if (import.meta.main) await runManagedInstanceCli({
  help,
  parse: adoptOptions,
  execute: async (dataRoot, options, signal) => JSON.stringify(await adoptManagedInstance(platformServiceRoot(program), dataRoot, options, signal)),
})
