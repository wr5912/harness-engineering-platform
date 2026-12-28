import { execFileSync } from 'node:child_process'
import {
  closeSync, fchmodSync, fsyncSync, lstatSync, openSync, readFileSync, realpathSync,
  renameSync, rmSync, writeFileSync,
} from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { businessPluginRepositoryId, businessPluginRepositoryPath } from '../../host/hep-context/contracts/business-plugin-source.ts'
import { contract, ensureDirectory, requireLayout, withPhysicalDirectory, workspaceDirectoryLayout } from '../../host/hep-context/contracts/directory-layout.ts'
import { EnvironmentError, loadEnvironment, parseEnv, platformEnvPath } from '../../host/hep-context/contracts/environment.ts'
import { environmentSchema } from '../../host/hep-context/contracts/environment-schema.ts'
import { managerHome } from '../../host/hep-context/contracts/manager-home.ts'
import { publishStagedFile } from '../../host/hep-context/contracts/migration-file.ts'
import { createWorkspaceOperation, sameDirectoryMount } from '../../host/hep-context/contracts/paths.ts'
import { parseStrictJson } from '../../host/hep-context/contracts/strict-json.ts'
import { inspectStorageReferences, relocateGcDirectoryRecords } from '../../host/hep-context/contracts/temporary-gc.ts'
import {
  assistantWorkspaceScope, managementCwdCanWrite, managementSessionRoots, readWorkspaceDescriptor,
} from '../../host/hep-context/contracts/workspace.ts'
import { autostartRelocation } from './platform-lifecycle.mts'
import { managedState } from './platform-service-state.mts'
import type { InstallationLocation } from './installation-files.mts'
import { installationReplacement, prepareInstallationReplacement, type ReplacementProgress, type ReplacementSnapshot } from './installation-relocation.mts'
import { knownPathFiles, planKnownPathRewrites } from './paths.mts'
import { splitAssistantWorkspaceConfig } from './workspace.mts'
import { lockSourceWorkspaceLayout, sourceWorkspaceRoot, workspaceLayoutJournal } from './workspace-layout-lock.mts'

const files = {
  scope: { data: true, path: 'config/assistant-workspace.json' },
  repositories: { data: true, path: 'config/repositories.json' },
  workspace: { data: true, path: 'workspace.json' },
  manifest: { data: false, path: '.hep/state/manifest.json' },
  runtime: { data: false, path: '.hep/state/hep-lab.yaml' },
  sources: { data: false, path: '.hep/sources.json' },
  platformEnv: { data: false, path: 'hep-platform.env' },
}
type FileKey = keyof typeof files
type FileContents = { before: string; after: string; mode: number }
type FileChange = FileContents & { key: FileKey }
type PathChange = FileContents & { owner: 'data' | 'manager'; path: string }
type Location = { root: string; prefix: string; fromDataRoot: string; dataRoot: string }
type Plan = {
  version: 1; workspaceId: string; device: number; inode: number; linked: boolean; commit: string; changes: FileChange[]; paths?: PathChange[]
}
type RuntimeChange = { snapshot: ReplacementSnapshot; progress: ReplacementProgress; attaching: boolean }
type Journal = Plan & { scratch: { name: string; device: number; inode: number }; resources?: RuntimeChange }
type Options = { prefix: string; dryRun: boolean; resume: boolean }
const split = contract.splitWorkspace.version
const json = (value: unknown) => JSON.stringify(value, null, 2) + '\n'
const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false })

function git(path: string, ...args: string[]) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')))
  return execFileSync('git', ['-C', path, ...args], {
    env, encoding: 'utf8', timeout: 15_000, stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
}

function physicalFile(path: string, limit = 1024 * 1024) {
  const info = stat(path)
  if (!info?.isFile() || info.nlink !== 1 || info.size > limit || realpathSync(path) !== path) {
    throw new Error(`须使用唯一、有效的实体配置文件：${path}`)
  }
  return { text: readFileSync(path, 'utf8'), mode: info.mode & 0o777 }
}

function configPath(location: Location, key: FileKey, dataRoot: string) {
  if (key === 'platformEnv') return platformEnvPath(location.prefix)
  return join(files[key].data ? dataRoot : location.root, files[key].path)
}

function change(location: Location, key: FileKey, edit: (value: Record<string, any>) => unknown): FileChange {
  const path = configPath(location, key, location.fromDataRoot)
  const { text: before, mode } = physicalFile(path)
  return { key, before, mode, after: json(edit(parseStrictJson(before, files[key].path))) }
}

function rebaseRepositoryPath(location: Location, entry: { id: string; path?: string }, target?: string) {
  const { fromDataRoot, dataRoot } = location
  if (target) {
    if (entry.path !== relative(fromDataRoot, target)) throw new Error(`仓库登记位置异常：${entry.id}`)
    entry.path = relative(dataRoot, target)
    return
  }
  if (typeof entry.path !== 'string') return
  const path = resolve(fromDataRoot, entry.path), child = relative(fromDataRoot, path)
  const relocated = child !== '..' && !child.startsWith('../') ? join(dataRoot, child) : path
  entry.path = isAbsolute(entry.path) ? relocated : relative(dataRoot, relocated) || '.'
}

function platformEnvironmentChange({ prefix, fromDataRoot, dataRoot }: Location): FileChange | undefined {
  const path = platformEnvPath(prefix)
  if (!stat(path)) return
  const { text: before, mode } = physicalFile(path)
  const { values, issues } = parseEnv(before, 'platform', path)
  if (issues.length) throw new EnvironmentError(issues)
  if (values.HEP_DATA_ROOT !== undefined && values.HEP_DATA_ROOT !== fromDataRoot) {
    throw new Error('平台配置的数据根与待迁移的 Git 工作区不同')
  }
  const after = before.replace(/^([A-Z][A-Z0-9_]*)=([^\r\n]*)/gmu, (line, key: string, value: string) => {
    if (environmentSchema[key]?.kind !== 'file' || value !== fromDataRoot && !value.startsWith(fromDataRoot + '/')) return line
    return key + '=' + dataRoot + value.slice(fromDataRoot.length)
  })
  if (before === after) return
  const rebased = parseEnv(after, 'platform', path)
  if (rebased.issues.length) throw new EnvironmentError(rebased.issues)
  return { key: 'platformEnv', before, after, mode }
}

function relativeFile(path: string) {
  return typeof path === 'string' && !isAbsolute(path) && path.split('/').every(part => part && part !== '.' && part !== '..')
}

function configurationPaths(location: Location, changes: FileChange[]): PathChange[] {
  const { fromDataRoot, dataRoot } = location
  const primary = new Set(changes.map(item => configPath(location, item.key, fromDataRoot)))
  const home = managerHome(fromDataRoot)
  const modes = new Map<string, number>()
  const rewrites = planKnownPathRewrites(fromDataRoot, [{ from: fromDataRoot, to: dataRoot }], path => !primary.has(path), path => {
    const { text, mode } = physicalFile(path)
    modes.set(path, mode)
    return text
  })
  return rewrites.map(({ file, before, after }) => {
    const dataPath = relative(fromDataRoot, file)
    const owner = relativeFile(dataPath) ? 'data' : 'manager'
    const path = owner === 'data' ? dataPath : relative(home, file)
    if (!relativeFile(path)) throw new Error(`配置路径超出迁移范围：${file}`)
    return { owner, path, before, after, mode: modes.get(file)! }
  })
}

function buildPlan(location: Location): Plan {
  const { root, fromDataRoot, dataRoot } = location
  const descriptor = readWorkspaceDescriptor(fromDataRoot)
  if (descriptor?.schemaVersion !== 1) throw new Error('原数据根须有有效的工作区身份')
  assistantWorkspaceScope(fromDataRoot)
  const directory = lstatSync(fromDataRoot)
  const gitEntry = lstatSync(join(fromDataRoot, '.git'))
  const linked = gitEntry.isFile()
  if (!linked && (git(fromDataRoot, 'worktree', 'list', '--porcelain').match(/^worktree /gmu)?.length ?? 0) !== 1) {
    throw new Error('数据仓仍是其他链接工作树的 Git 主目录，请先通过 Git 移除依赖它的临时工作树')
  }
  const changes = [
    change(location, 'scope', splitAssistantWorkspaceConfig),
    change(location, 'repositories', registry => {
      if (registry.schemaVersion !== 1 || !Array.isArray(registry.repositories)
        || registry.repositories.some(item => !item || typeof item.id !== 'string')
        || new Set(registry.repositories.map(item => item.id)).size !== registry.repositories.length) {
        throw new Error('仓库登记须使用唯一仓库 ID')
      }
      if (!registry.repositories.some(item => item.id === 'business-agents')) throw new Error('仓库登记缺少业务仓')
      const expected = new Map([['business-agents', join(root, contract.repositories.business)],
        [businessPluginRepositoryId, businessPluginRepositoryPath(root)]])
      for (const entry of registry.repositories) rebaseRepositoryPath(location, entry, expected.get(entry.id))
      return registry
    }),
    change(location, 'workspace', value => ({ ...value, legacyRoots: [...new Set([...(value.legacyRoots ?? []), fromDataRoot])] })),
  ]
  for (const key of ['manifest', 'runtime'] as const) {
    if (!stat(configPath(location, key, fromDataRoot))) continue
    changes.push(change(location, key, value => {
      const [before, after] = key === 'runtime' ? [fromDataRoot, dataRoot] : [relative(root, fromDataRoot), relative(root, dataRoot)]
      const data = value.repositories?.data
      if (data?.path !== before) throw new Error(`${files[key].path} 的数据仓位置与原布局不一致，请先同步工作区`)
      data.path = after
      return value
    }))
  }
  const environment = platformEnvironmentChange(location)
  if (environment) changes.push(environment)
  const paths = configurationPaths(location, changes)
  changes.push(change(location, 'sources', value => ({ ...value, directory_layout_version: split })))
  return { version: 1, workspaceId: descriptor.id, device: directory.dev, inode: directory.ino, linked,
    commit: git(fromDataRoot, 'rev-parse', 'HEAD'), changes, ...(paths.length && { paths }) }
}

const validFileContents = (item: FileContents) => typeof item?.before === 'string' && typeof item.after === 'string'
  && Number.isInteger(item.mode) && item.mode >= 0 && item.mode <= 0o777

function readJournal(path: string): Journal {
  const { text, mode } = physicalFile(path, 12 * 1024 * 1024)
  const value = parseStrictJson(text, workspaceLayoutJournal) as Journal
  if (mode !== 0o600 || (process.geteuid && lstatSync(path).uid !== process.geteuid())
    || value.version !== 1 || !/^workspace-[a-zA-Z0-9-]+$/u.test(value.workspaceId)
    || !Number.isSafeInteger(value.device) || !Number.isSafeInteger(value.inode) || typeof value.linked !== 'boolean'
    || typeof value.scratch?.name !== 'string' || !/^operation-data-relocation-[a-zA-Z0-9]{6}$/u.test(value.scratch.name)
    || !Number.isSafeInteger(value.scratch.device) || !Number.isSafeInteger(value.scratch.inode)
    || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(value.commit) || !Array.isArray(value.changes)
    || value.changes.some(item => !item || !Object.hasOwn(files, item.key) || !validFileContents(item))
    || new Set(value.changes.map(item => item.key)).size !== value.changes.length
    || !(['scope', 'repositories', 'workspace', 'sources'] as const).every(key => value.changes.some(item => item.key === key))
    || value.changes.at(-1)?.key !== 'sources' || value.resources !== undefined && !validRuntimeChange(value.resources)
    || value.paths !== undefined && (!Array.isArray(value.paths) || value.paths.some(item => !validFileContents(item)
      || !['data', 'manager'].includes(item.owner) || !relativeFile(item.path)))) {
    throw new Error('源码工作区迁移记录无效')
  }
  return value
}

function validRuntimeChange(value: RuntimeChange) {
  return value?.snapshot?.scope === 'data-root' && typeof value.attaching === 'boolean'
    && Array.isArray(value.snapshot.docker?.containers) && Array.isArray(value.snapshot.docker?.instances)
    && Array.isArray(value.snapshot.docker?.volumes) && Array.isArray(value.snapshot.docker?.networks)
    && value.progress && typeof value.progress === 'object' && !Array.isArray(value.progress)
}

function syncDirectory(path: string) {
  withPhysicalDirectory(path, anchored => {
    const fd = openSync(anchored, 'r')
    try { fsyncSync(fd) } finally { closeSync(fd) }
  })
}

function publish(staging: string, path: string, text: string, mode: number, verify: () => void) {
  publishStagedFile(staging, path, file => {
    const fd = openSync(file, 'wx', 0o600)
    try {
      writeFileSync(fd, text)
      fchmodSync(fd, mode)
      fsyncSync(fd)
    } finally { closeSync(fd) }
  }, (file, target) => {
    verify()
    renameSync(file, target)
    syncDirectory(dirname(path))
  })
}

function currentDataRoot({ fromDataRoot, dataRoot }: Location, plan: Plan) {
  const paths = [fromDataRoot, dataRoot].filter(path => stat(path))
  const path = paths[0]
  const info = path && stat(path)
  if (paths.length !== 1 || !info || !info.isDirectory() || info.dev !== plan.device || info.ino !== plan.inode
    || realpathSync(path) !== path) throw new Error('新旧根的实体目录与迁移记录不一致')
  return path
}

function verifyChanges(location: Location, plan: Plan, dataRoot: string) {
  const primary = plan.changes.map(item => ({ ...item, path: configPath(location, item.key, dataRoot) }))
  const paths = plan.paths ?? []
  const home = paths.length ? managerHome(dataRoot) : ''
  const known = new Set(paths.length ? knownPathFiles(dataRoot) : [])
  const additional = paths.map(item => {
    const path = join(item.owner === 'data' ? dataRoot : home, item.path)
    if (!known.has(path)) throw new Error(`迁移目标超出已登记的配置文件：${path}`)
    return { ...item, path }
  })
  const switching = primary.pop()!
  const changes = [...primary, ...additional, switching]
  if (new Set(changes.map(item => item.path)).size !== changes.length) throw new Error('迁移计划重复声明配置文件')
  for (const item of changes) {
    const actual = physicalFile(item.path)
    if (actual.mode !== item.mode || (actual.text !== item.before && actual.text !== item.after)) {
      throw new Error(`迁移期间配置已被修改：${item.path}`)
    }
  }
  return changes
}

function applyChanges(staging: string, location: Location, plan: Plan, side: 'before' | 'after') {
  const current = currentDataRoot(location, plan)
  const changes = verifyChanges(location, plan, current)
  for (const item of changes) {
    const path = item.path
    const original = physicalFile(path)
    if (original.text === item[side]) continue
    publish(staging, path, item[side], item.mode, () => {
      const actual = physicalFile(path)
      if (actual.text !== original.text || actual.mode !== original.mode) throw new Error(`并发修改配置：${path}`)
    })
  }
}

function moveData(location: Location, plan: Plan, rollback = false) {
  const { fromDataRoot, dataRoot } = location
  const [from, to] = rollback ? [dataRoot, fromDataRoot] : [fromDataRoot, dataRoot]
  if (currentDataRoot(location, plan) === from) {
    if (git(from, 'rev-parse', 'HEAD') !== plan.commit) throw new Error(`数据仓提交已变化：${from}`)
    if (!sameDirectoryMount(dirname(from), dirname(to))) throw new Error('源码工作区数据根迁移要求同一挂载')
    if (plan.linked && !rollback) git(from, 'worktree', 'move', '--', from, to)
    else execFileSync('mv', ['--no-clobber', '--no-target-directory', '--', from, to], { timeout: 15_000 })
    syncDirectory(dirname(to))
    syncDirectory(dirname(from))
  }
  if (currentDataRoot(location, plan) !== to) throw new Error(`未能切换数据根：${to}`)
  if (plan.linked && rollback) git(to, 'worktree', 'repair', to)
  if (git(to, 'rev-parse', '--show-toplevel') !== to || git(to, 'rev-parse', 'HEAD') !== plan.commit) {
    throw new Error(`迁移后的数据仓 Git 身份已变化：${to}`)
  }
}

function verifySplitLayout(location: Location, workspaceId: string) {
  const { root, fromDataRoot, dataRoot } = location
  requireLayout(root)
  const scope = assistantWorkspaceScope(dataRoot)
  if (scope.manager_workspace_root !== join(root, contract.splitWorkspace.manager)
    || scope.roots.business_agents !== join(root, contract.repositories.business)
    || readWorkspaceDescriptor(dataRoot)?.id !== workspaceId
    || !managementSessionRoots(dataRoot).includes(fromDataRoot)
    || managementCwdCanWrite(dataRoot, fromDataRoot) || managementCwdCanWrite(dataRoot, dataRoot)) {
    throw new Error('迁移后工作区身份、仓库绑定或历史会话范围核对失败')
  }
}

function rebaseDataTemporaryRecords({ root, fromDataRoot, dataRoot }: Location, rollback = false) {
  const [source, target] = rollback ? [dataRoot, fromDataRoot] : [fromDataRoot, dataRoot]
  relocateGcDirectoryRecords(root, relative(root, source), relative(root, target))
}

function preflight(location: Location, current: string) {
  const { root, prefix, fromDataRoot, dataRoot } = location
  const configuration = loadEnvironment({ root: prefix })
  const reasons: string[] = []
  if (managedState(current, prefix)) reasons.push('当前数据根仍有运行或启动中的管理平台')
  const references = inspectStorageReferences(root, 'workspace', { skipOwnExecutable: true, allowMissingDocker: true })
  if ([fromDataRoot, dataRoot].some(references.host)) reasons.push('数据根仍被宿主进程或文件系统挂载使用')
  if ([fromDataRoot, dataRoot].some(references.fixedDocker)) reasons.push('数据根仍被 Docker 命名卷或路径别名引用，无法重新绑定')
  if (autostartRelocation(prefix, current, current === fromDataRoot ? dataRoot : fromDataRoot)) {
    reasons.push('系统服务仍绑定当前数据根，请先通过平台入口停用自启动')
  }
  const runtime = Boolean(configuration.HEP_DATABASE_URL_FILE.value)
    || Object.entries(configuration).some(([key, item]) => key.endsWith('_PG_ENABLED') && item.value === true)
    || [fromDataRoot, dataRoot].some(references.docker)
  if (!sameDirectoryMount(current, root)
    || !sameDirectoryMount(dirname(fromDataRoot), dirname(dataRoot))) reasons.push('新旧数据根及控制仓必须位于同一挂载')
  return { reasons, runtime, destinationOccupied: references.docker(dataRoot) }
}

function runtimeLocations({ root, prefix, fromDataRoot, dataRoot }: Location, current: string, workspaceId: string) {
  const home = managerHome(current)
  const location = (dataRoot: string): InstallationLocation => ({ prefix, dataRoot, home, workspaceId, roots: [{ id: 'workspace', path: root }] })
  return { source: location(fromDataRoot), target: location(dataRoot) }
}

function migrationScratch(root: string, journalPath: string, previous?: Journal['scratch']) {
  if (previous) {
    const directory = join(root, '.tmp/work', previous.name), info = stat(directory)
    if (info) {
      if (!info.isDirectory() || info.dev !== previous.device || info.ino !== previous.inode
        || realpathSync(directory) !== directory || (info.mode & 0o777) !== 0o700) throw new Error('迁移暂存目录身份已变化')
      return directory
    }
  }
  return createWorkspaceOperation(root, 'data-relocation', dirname(journalPath))
}

function describeResources(snapshot: ReplacementSnapshot | undefined) {
  if (snapshot) return { instances: snapshot.docker.instances, volumes: snapshot.docker.volumes.length,
    postgres: { configured: snapshot.databaseConfigured, local: Boolean(snapshot.postgres), authorities: snapshot.databaseInUse } }
}

function beginJournal(plan: Plan, staging: string, snapshot?: ReplacementSnapshot): Journal {
  const scratch = lstatSync(staging)
  return { ...plan, scratch: { name: basename(staging), device: scratch.dev, inode: scratch.ino },
    ...(snapshot && { resources: { snapshot, progress: {}, attaching: false } }) }
}

function assertMovableReferences(location: Location, rebindDocker: boolean) {
  const references = inspectStorageReferences(location.root, 'workspace', { skipOwnExecutable: true, allowMissingDocker: true })
  if ([location.fromDataRoot, location.dataRoot].some(path => references.host(path) || references.fixedDocker(path)
    || !rebindDocker && references.docker(path))) {
    throw new Error('迁移期间数据根新增了未纳入切换的进程或挂载引用')
  }
}

async function executeTransaction(location: Location, pending: Journal, staging: string, journalPath: string, resume: boolean) {
  let written = resume ? json(pending) : undefined
  function verifyJournal() {
    if (written === undefined ? stat(journalPath) : physicalFile(journalPath, 12 * 1024 * 1024).text !== written) {
      throw new Error('源码工作区迁移记录已变化')
    }
  }
  function checkpoint() {
    const text = json(pending)
    publish(staging, journalPath, text, 0o600, verifyJournal)
    written = text
  }
  const clearJournal = () => {
    verifyJournal()
    rmSync(journalPath)
    syncDirectory(dirname(journalPath))
  }
  const resources = pending.resources
  const before = currentDataRoot(location, pending)
  const locations = resources && runtimeLocations(location, before, pending.workspaceId)
  const replacement = resources && locations
    && installationReplacement(locations.source, locations.target, resources.snapshot, resources.progress, checkpoint)
  async function rollback() {
    const current = currentDataRoot(location, pending)
    verifyChanges(location, pending, current)
    if (resources?.attaching && current === location.dataRoot && replacement) await replacement.rollbackTarget()
    assertMovableReferences(location, Boolean(replacement))
    moveData(location, pending, true)
    applyChanges(staging, location, pending, 'before')
    requireLayout(location.root)
    rebaseDataTemporaryRecords(location, true)
    if (resources && replacement) await replacement.restoreSource(resources.attaching)
  }
  if (resume) {
    await rollback()
    clearJournal()
    if (replacement) replacement.clearDatabaseBackup()
    return { ...location, workspaceId: pending.workspaceId, status: 'rolled-back' }
  }
  checkpoint()
  try {
    if (replacement) await replacement.detach()
    assertMovableReferences(location, Boolean(replacement))
    moveData(location, pending)
    applyChanges(staging, location, pending, 'after')
    verifySplitLayout(location, pending.workspaceId)
    rebaseDataTemporaryRecords(location)
    if (resources && replacement) {
      resources.attaching = true
      checkpoint()
      await replacement.attach()
    }
  } catch (error) {
    try { await rollback() }
    catch (failure) { throw new AggregateError([error, failure], '数据根迁移需要恢复，请保留现场并使用 --resume') }
    clearJournal()
    if (replacement) replacement.clearDatabaseBackup()
    throw new Error('数据根迁移失败，已恢复原布局', { cause: error })
  }
  clearJournal()
  if (replacement) replacement.clearDatabaseBackup()
  return { ...location, workspaceId: pending.workspaceId, layoutVersion: split, status: 'completed', resources: describeResources(resources?.snapshot) }
}

/** 平台暂停后，在同一事务中切换源码数据根和已登记运行资源。 */
export async function relocateSourceWorkspace(options: Options) {
  if (process.platform !== 'linux') throw new Error('源码工作区数据根迁移当前支持 Linux')
  const prefix = realpathSync(resolve(options.prefix)), root = sourceWorkspaceRoot(prefix)
  if (!root) throw new Error('--workspace 需要源码工作区中的程序仓')
  const location = { root, prefix, fromDataRoot: join(root, contract.repositories.data), dataRoot: join(root, contract.splitWorkspace.data) }
  const unlock = lockSourceWorkspaceLayout(root, options.dryRun ? 'inspect' : 'migrate')
  try { return await relocateLocked(location, options) }
  finally { unlock() }
}

function completedReceipt(location: Location, dryRun: boolean) {
  const descriptor = readWorkspaceDescriptor(location.dataRoot)
  const workspaceId = descriptor?.id
  if (typeof workspaceId !== 'string') throw new Error('新数据根缺少工作区身份')
  verifySplitLayout(location, workspaceId)
  if (!dryRun && descriptor?.legacyRoots?.includes(location.fromDataRoot)) rebaseDataTemporaryRecords(location)
  return { ...location, workspaceId, status: 'already-completed' }
}

async function inspectRuntimeResources(location: Location, current: string, blockers: string[]) {
  try {
    const workspaceId = readWorkspaceDescriptor(current)?.id
    if (typeof workspaceId !== 'string') throw new Error('运行资源迁移需要可核对的工作区身份')
    const { source, target } = runtimeLocations(location, current, workspaceId)
    return (await prepareInstallationReplacement(source, target, undefined, 'data-root')).snapshot
  } catch (error) {
    blockers.push(error instanceof Error ? error.message : String(error))
  }
}

async function inspectRelocation(location: Location, journal?: Journal) {
  const current = journal ? currentDataRoot(location, journal) : location.fromDataRoot
  const { reasons, runtime, destinationOccupied } = preflight(location, current)
  if (!journal && destinationOccupied) reasons.push('新数据根已被 Docker 容器引用')
  const snapshot = !journal && runtime ? await inspectRuntimeResources(location, current, reasons) : undefined
  return { reasons, snapshot }
}

async function relocateLocked(location: Location, options: Options) {
  const { root } = location
  const journalPath = join(root, workspaceLayoutJournal)
  const journal = stat(journalPath) ? readJournal(journalPath) : undefined
  if (journal && !options.resume) throw new Error('上次迁移待恢复，请用 --resume 回退后重试')
  if (!journal && workspaceDirectoryLayout(root).version === split) return completedReceipt(location, options.dryRun)
  if (!journal && options.resume) throw new Error('没有待恢复的源码工作区迁移')
  if (!journal) requireLayout(root)
  const { reasons, snapshot } = await inspectRelocation(location, journal)
  const action = journal ? 'rollback' : 'move'
  if (reasons.length) {
    if (!options.dryRun) throw new Error(`数据根迁移已停止：${reasons.join('；')}`)
    return { ...location, layoutVersion: split, status: 'blocked', action, blockers: reasons }
  }
  const plan = journal ?? buildPlan(location)
  const resources = describeResources(journal?.resources?.snapshot ?? snapshot)
  if (options.dryRun) return { ...location, layoutVersion: split, status: 'planned', action, blockers: [], resources }
  if (!journal) ensureDirectory(root, dirname(workspaceLayoutJournal))
  const staging = migrationScratch(root, journalPath, journal?.scratch)
  try { return await executeTransaction(location, journal ?? beginJournal(plan, staging, snapshot), staging, journalPath, !!journal) }
  finally { rmSync(staging, { recursive: true, force: true }) }
}
