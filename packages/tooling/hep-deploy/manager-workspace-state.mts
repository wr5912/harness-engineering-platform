import { createHash } from 'node:crypto'
import { lstatSync, mkdtempSync, readdirSync, renameSync, rmSync, type Stats } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { digestManagerTaskFile, isManagerTaskId, managerTaskActivityFile, managerTaskDirectory, managerTasksRelativePath,
  readManagerTaskActivity, withManagerTaskLock } from '../../host/hep-context/contracts/manager-task-files.ts'
import { workspaceScratchDirectory } from '../../host/hep-context/contracts/paths.ts'
import { workspaceDirectoryLayout } from '../../host/hep-context/contracts/directory-layout.ts'
import { bundlePaths } from './bundle-layout.mts'
import { run } from './fsutil.mts'

export const managerWorkspaceRoot = dirname(bundlePaths.business)
export const managerWorkspaceMarker = '.manager-workspace'
const markerPath = `${managerWorkspaceRoot}/${managerWorkspaceMarker}`
const archiveRepositories = new Set([basename(bundlePaths.data), basename(bundlePaths.business)])
type ManagerTaskState = { count: number; sha256: string }

export function isControlWorkingFile(path: string): boolean {
  if (/^(?:\.tmp|\.local|\.pytest_cache|\.hep-lab|skills|hep-lab\.yaml|\.hep\/(?:state|toolchain|operations|evidence|releases|workspace\.lock\.previous\.yaml))(?:\/|$)/.test(path)) return false
  return path === markerPath || (path !== managerWorkspaceRoot && !path.startsWith(`${managerWorkspaceRoot}/`))
}

/** 历史上曾使用两个相对目录链接。只允许原始链接对象留在旧提交，当前树须使用独立工作树。 */
const legacyLinks = new Map<string, string>([
  [bundlePaths.business, 'c05fae85fb625c9c6c39097e6445f72806aca1ac'],
  [bundlePaths.data, '73c9d7c347f8f57763313f8df5a7f297da316358'],
])

export function assertManagerWorkspaceHistory(root: string): void {
  const git = (...args: string[]) => run('git', ['-C', root, ...args])
  const validMarker = (path: string, mode: string) => path === markerPath && (mode === '100644' || mode === '100755')
  const reject = (path: string) => { throw new Error(`随包控制仓 Git 包含 manager-workspace 越界文件：${JSON.stringify(path)}`) }
  for (const item of git('ls-tree', '-rz', 'HEAD', '--', managerWorkspaceRoot).split('\0').filter(Boolean)) {
    const separator = item.indexOf('\t')
    const path = item.slice(separator + 1)
    if (!validMarker(path, item.slice(0, 6))) reject(path)
  }
  const changes = git('log', '--full-history', '-m', '--root', '--no-renames', '--format=', '--raw', '--no-abbrev', '-z',
    'HEAD', '--tags', '--', managerWorkspaceRoot).split('\0')
  for (let index = 0; index < changes.length - 1; index += 2) {
    const [, mode, , object] = changes[index].trim().split(' ')
    const path = changes[index + 1]
    if (mode === '000000' || validMarker(path, mode) || (mode === '120000' && legacyLinks.get(path) === object)) continue
    reject(path)
  }
}

/** 随包仅携带项目标记及两个独立仓。现场本地状态仅允许原生任务目录。 */
function assertContainer(root: string, live: boolean): void {
  if (!lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) throw new Error('manager-workspace 须为真实目录')
  const repositories = live ? liveRepositoryNames(root) : archiveRepositories
  for (const name of readdirSync(root)) {
    const stat = lstatSync(join(root, name))
    if (name === managerWorkspaceMarker && stat.isFile()) continue
    if (repositories.has(name) && stat.isDirectory()) continue
    if (live && name === managerTasksRelativePath && stat.isDirectory()) continue
    const message = live ? '现场存在无法自动保留的管理工作区条目，未更新' : '安装包管理工作区含有越界条目'
    throw new Error(`${message}：${JSON.stringify(`${managerWorkspaceRoot}/${name}`)}`)
  }
}

function liveRepositoryNames(root: string) {
  const layout = workspaceDirectoryLayout(dirname(root))
  return new Set(Object.values(layout.repositories).filter(path => dirname(path) === managerWorkspaceRoot).map(path => basename(path)))
}

export function assertBundledManagerWorkspace(root: string): void {
  assertContainer(join(root, managerWorkspaceRoot), false)
}

export function assertLiveManagerWorkspace(root: string): ManagerTaskState | undefined {
  assertContainer(root, true)
  const reject = (path: string): never => {
    throw new Error(`现场管理工作区包含未知的本地状态，未更新：${JSON.stringify(`${managerWorkspaceRoot}/${path}`)}`)
  }
  const tasks = join(root, managerTasksRelativePath)
  const taskDirectory = lstatSync(tasks, { throwIfNoEntry: false })
  if (!taskDirectory) return undefined
  managerTaskDirectory(tasks)
  return withManagerTaskLock(tasks, true, () => { throw Error('管理任务目录正在处理，请稍后重试') },
    () => inspectTaskState(root, tasks, taskDirectory, reject))
}

function inspectTaskState(root: string, tasks: string, taskDirectory: Stats, reject: (path: string) => never): ManagerTaskState {
  const ids = readdirSync(tasks).sort()
  const digest = createHash('sha256')
  const record = (path: string, type: 'directory' | 'file', stat: Stats, sha256?: string) => {
    digest.update(JSON.stringify([path, type, stat.mode & 0o7777, stat.uid, stat.gid, sha256]) + '\n')
  }
  record(managerTasksRelativePath, 'directory', taskDirectory)
  const inspect = (path: string): void => {
    const relative = `${managerTasksRelativePath}/${path}`
    const absolute = join(root, relative)
    const stat = lstatSync(absolute)
    if (stat.isFile()) record(relative, 'file', stat, digestManagerTaskFile(absolute, stat))
    else if (stat.isDirectory()) {
      record(relative, 'directory', stat)
      for (const name of readdirSync(absolute).sort()) inspect(`${path}/${name}`)
    } else reject(relative)
  }
  for (const id of ids) {
    const relative = `${managerTasksRelativePath}/${id}`
    const directory = join(root, relative)
    if (!isManagerTaskId(id) || !lstatSync(directory).isDirectory()) reject(relative)
    const sections = readdirSync(directory).filter(name => name !== managerTaskActivityFile)
    if (sections.length !== 2 || !sections.includes('tmp') || !sections.includes('out')
      || sections.some(section => !lstatSync(join(directory, section), { throwIfNoEntry: false })?.isDirectory())) reject(relative)
    readManagerTaskActivity(directory)
    inspect(id)
  }
  return { count: ids.length, sha256: digest.digest('hex') }
}

export function restoreManagerWorkspaceTasks(previous: string, current: string, expectedDigest: string) {
  if (assertLiveManagerWorkspace(previous)?.sha256 !== expectedDigest || assertLiveManagerWorkspace(current)) {
    throw new Error('管理工作区任务来源或恢复目标已变化')
  }
  const staging = mkdtempSync(join(workspaceScratchDirectory(dirname(current), 'work'), 'operation-manager-tasks-'))
  const staged = join(staging, 'tasks')
  const target = join(current, managerTasksRelativePath)
  let published = false
  try {
    run('/bin/cp', ['-a', '--', join(previous, managerTasksRelativePath), staged], { timeout: 0 })
    if (lstatSync(target, { throwIfNoEntry: false })) throw new Error('恢复目标已出现管理任务目录')
    renameSync(staged, target)
    published = true
    if (assertLiveManagerWorkspace(current)?.sha256 !== expectedDigest) throw new Error('管理工作区任务恢复后摘要不符')
  } catch (error) {
    if (published) renameSync(target, staged)
    throw error
  } finally { rmSync(staging, { recursive: true, force: true }) }
}
