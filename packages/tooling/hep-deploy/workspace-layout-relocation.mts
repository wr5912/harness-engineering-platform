import { execFileSync } from 'node:child_process'
import {
  closeSync, fchmodSync, fsyncSync, lstatSync, openSync, readFileSync, readdirSync, realpathSync,
  renameSync, rmSync, writeFileSync,
} from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { businessPluginRepositoryId, businessPluginRepositoryPath } from '../../host/hep-context/contracts/business-plugin-source.ts'
import { contract, ensureDirectory, requireLayout, withPhysicalDirectory, workspaceDirectoryLayout } from '../../host/hep-context/contracts/directory-layout.ts'
import { loadEnvironment } from '../../host/hep-context/contracts/environment.ts'
import { publishStagedFile } from '../../host/hep-context/contracts/migration-file.ts'
import { createWorkspaceOperation, instanceStateRoot, sameDirectoryMount } from '../../host/hep-context/contracts/paths.ts'
import { parseStrictJson } from '../../host/hep-context/contracts/strict-json.ts'
import { inspectStorageOccupancy } from '../../host/hep-context/contracts/temporary-gc.ts'
import {
  assistantWorkspaceScope, managementCwdCanWrite, managementSessionRoots, readWorkspaceDescriptor,
} from '../../host/hep-context/contracts/workspace.ts'
import { autostartRelocation } from './platform-lifecycle.mts'
import { managedState } from './platform-service-state.mts'
import { splitAssistantWorkspaceConfig } from './workspace.mts'
import { lockSourceWorkspaceLayout, sourceWorkspaceRoot, workspaceLayoutJournal } from './workspace-layout-lock.mts'

const files = {
  scope: { data: true, path: 'config/assistant-workspace.json' },
  repositories: { data: true, path: 'config/repositories.json' },
  workspace: { data: true, path: 'workspace.json' },
  manifest: { data: false, path: '.hep/state/manifest.json' },
  runtime: { data: false, path: '.hep/state/hep-lab.yaml' },
  sources: { data: false, path: '.hep/sources.json' },
}
type FileKey = keyof typeof files
type FileChange = { key: FileKey; before: string; after: string; mode: number }
type Location = { root: string; prefix: string; fromDataRoot: string; dataRoot: string }
type Plan = {
  version: 1; workspaceId: string; device: number; inode: number; linked: boolean; commit: string; changes: FileChange[]
}
type Journal = Plan & { scratch: { name: string; device: number; inode: number } }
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
  changes.push(change(location, 'sources', value => ({ ...value, directory_layout_version: split })))
  return { version: 1, workspaceId: descriptor.id, device: directory.dev, inode: directory.ino, linked,
    commit: git(fromDataRoot, 'rev-parse', 'HEAD'), changes }
}

function readJournal(path: string): Journal {
  const { text, mode } = physicalFile(path, 12 * 1024 * 1024)
  const value = parseStrictJson(text, workspaceLayoutJournal) as Journal
  if (mode !== 0o600 || value.version !== 1 || !/^workspace-[a-zA-Z0-9-]+$/u.test(value.workspaceId)
    || !Number.isSafeInteger(value.device) || !Number.isSafeInteger(value.inode) || typeof value.linked !== 'boolean'
    || typeof value.scratch?.name !== 'string' || !/^operation-data-relocation-[a-zA-Z0-9]{6}$/u.test(value.scratch.name)
    || !Number.isSafeInteger(value.scratch.device) || !Number.isSafeInteger(value.scratch.inode)
    || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(value.commit) || !Array.isArray(value.changes)
    || value.changes.some(item => !item || !Object.hasOwn(files, item.key) || typeof item.before !== 'string'
      || typeof item.after !== 'string' || !Number.isInteger(item.mode) || item.mode < 0 || item.mode > 0o777)
    || new Set(value.changes.map(item => item.key)).size !== value.changes.length
    || !(['scope', 'repositories', 'workspace', 'sources'] as const).every(key => value.changes.some(item => item.key === key))
    || value.changes.at(-1)?.key !== 'sources') throw new Error('源码工作区迁移记录无效')
  return value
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

function verifyChanges(location: Location, plan: Plan, path: string) {
  for (const item of plan.changes) {
    const actual = physicalFile(configPath(location, item.key, path))
    if (actual.mode !== item.mode || (actual.text !== item.before && actual.text !== item.after)) {
      throw new Error(`迁移期间配置已被修改：${files[item.key].path}`)
    }
  }
}

function applyChanges(staging: string, location: Location, plan: Plan, side: 'before' | 'after') {
  const current = currentDataRoot(location, plan)
  verifyChanges(location, plan, current)
  for (const item of plan.changes) {
    const path = configPath(location, item.key, current)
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

function blockers(location: Location, current: string) {
  const { root, prefix, fromDataRoot, dataRoot } = location
  const configuration = loadEnvironment({ root: prefix })
  const reasons: string[] = []
  if (managedState(current, prefix)) reasons.push('当前数据根仍有运行或启动中的管理平台')
  const occupied = inspectStorageOccupancy(root, 'workspace', { skipOwnExecutable: true, allowMissingDocker: true })
  if (occupied(fromDataRoot) || occupied(dataRoot)) reasons.push('数据根被进程、挂载或 Docker 容器使用，含仍保留绑定的已停止容器')
  if (autostartRelocation(prefix, current, current === fromDataRoot ? dataRoot : fromDataRoot)) {
    reasons.push('系统服务仍绑定当前数据根，请先通过平台入口停用自启动')
  }
  const instances = instanceStateRoot(current)
  if (stat(instances) && readdirSync(instances).length) reasons.push('源码工作区仍含托管实例目录，需要带实例对账的安装迁移')
  if (configuration.HEP_DATABASE_URL_FILE.value
    || Object.entries(configuration).some(([key, item]) => key.endsWith('_PG_ENABLED') && item.value === true)) {
    reasons.push('工作区已配置 PostgreSQL，需要带数据库对账的安装迁移')
  }
  if (Object.values(configuration).some(item => typeof item.value === 'string'
    && (item.value === fromDataRoot || item.value.startsWith(fromDataRoot + '/')))) {
    reasons.push('平台持久配置引用原数据根，需要随安装迁移调整')
  }
  if (!sameDirectoryMount(current, root)
    || !sameDirectoryMount(dirname(fromDataRoot), dirname(dataRoot))) reasons.push('新旧数据根及控制仓必须位于同一挂载')
  return reasons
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

function executeTransaction(location: Location, plan: Plan, staging: string, journalPath: string, resume: boolean) {
  const rollback = () => {
    verifyChanges(location, plan, currentDataRoot(location, plan))
    moveData(location, plan, true)
    applyChanges(staging, location, plan, 'before')
    requireLayout(location.root)
  }
  const clearJournal = () => {
    rmSync(journalPath)
    syncDirectory(dirname(journalPath))
  }
  if (resume) {
    rollback()
    clearJournal()
    return { ...location, workspaceId: plan.workspaceId, status: 'rolled-back' }
  }
  const scratch = lstatSync(staging)
  const pending: Journal = { ...plan, scratch: { name: basename(staging), device: scratch.dev, inode: scratch.ino } }
  publish(staging, journalPath, json(pending), 0o600, () => {
    if (stat(journalPath)) throw new Error('源码工作区迁移记录已存在')
  })
  try {
    moveData(location, plan)
    applyChanges(staging, location, plan, 'after')
    verifySplitLayout(location, plan.workspaceId)
  } catch (error) {
    try { rollback() }
    catch (failure) { throw new AggregateError([error, failure], '数据根迁移需要恢复，请保留现场并使用 --resume') }
    clearJournal()
    throw new Error('数据根迁移失败，已恢复原布局', { cause: error })
  }
  clearJournal()
  return { ...location, workspaceId: plan.workspaceId, layoutVersion: split, status: 'completed' }
}

/** 源码工作区只迁移静止的本地 Git 数据仓，安装迁移负责有运行资源的部署。 */
export function relocateSourceWorkspace(options: Options) {
  if (process.platform !== 'linux') throw new Error('源码工作区数据根迁移当前支持 Linux')
  const prefix = realpathSync(resolve(options.prefix)), root = sourceWorkspaceRoot(prefix)
  if (!root) throw new Error('--workspace 需要源码工作区中的程序仓')
  const location = { root, prefix, fromDataRoot: join(root, contract.repositories.data), dataRoot: join(root, contract.splitWorkspace.data) }
  const unlock = lockSourceWorkspaceLayout(root, options.dryRun ? 'inspect' : 'migrate')
  try { return relocateLocked(location, options) }
  finally { unlock() }
}

function completedReceipt(location: Location) {
  const workspaceId = readWorkspaceDescriptor(location.dataRoot)?.id
  if (typeof workspaceId !== 'string') throw new Error('新数据根缺少工作区身份')
  verifySplitLayout(location, workspaceId)
  return { ...location, workspaceId, status: 'already-completed' }
}

function relocateLocked(location: Location, options: Options) {
  const { root, fromDataRoot } = location
  const journalPath = join(root, workspaceLayoutJournal)
  const journal = stat(journalPath) ? readJournal(journalPath) : undefined
  if (journal && !options.resume) throw new Error('上次迁移待恢复，请用 --resume 回退后重试')
  if (!journal && workspaceDirectoryLayout(root).version === split) return completedReceipt(location)
  if (!journal && options.resume) throw new Error('没有待恢复的源码工作区迁移')
  if (!journal) requireLayout(root)
  const current = journal ? currentDataRoot(location, journal) : fromDataRoot
  const reasons = blockers(location, current)
  const action = journal ? 'rollback' : 'move'
  if (reasons.length) {
    if (!options.dryRun) throw new Error(`数据根迁移已停止：${reasons.join('；')}`)
    return { ...location, layoutVersion: split, status: 'blocked', action, blockers: reasons }
  }
  const transaction = journal ?? buildPlan(location)
  if (options.dryRun) return { ...location, layoutVersion: split, status: 'planned', action, blockers: [] }
  if (!journal) ensureDirectory(root, dirname(workspaceLayoutJournal))
  const staging = migrationScratch(root, journalPath, journal?.scratch)
  try { return executeTransaction(location, transaction, staging, journalPath, !!journal) }
  finally { rmSync(staging, { recursive: true, force: true }) }
}
