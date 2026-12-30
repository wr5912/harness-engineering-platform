import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statfsSync, writeFileSync, type Stats } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { isSubpath, run } from './fsutil.mts'
import { requireInstalledPlatformGeneration } from '../../host/hep-context/contracts/installed-workspace-identity.ts'
import { readManifest, sha256File } from './manifest.mts'
import { workspaceInstallDataPath, workspaceTargets } from './workspace.mts'
import { managerTasksRelativePath } from '../../host/hep-context/contracts/manager-task-files.ts'
import { managerWorkspaceRoot } from './manager-workspace-state.mts'
import { managerHome } from '../../host/hep-context/contracts/manager-home.ts'
import { bundlePaths } from './bundle-layout.mts'
import { workspaceIdentity } from '../../host/hep-context/contracts/workspace.ts'
import { verifyFrozenLfxSources } from '../../host/hep-mcp/contracts/lfx-frozen-assets.ts'
import { createWorkspaceOperation, workspaceLocalPath } from '../../host/hep-context/contracts/paths.ts'
import { contract, requireLayoutIdentity } from '../../host/hep-context/contracts/directory-layout.ts'
import { restoreTemporaryState, withCommandArchiveExclusions } from '../../host/hep-context/contracts/temporary-gc.ts'
import { installationHome } from '../../runtime/hep-business-runtime/adapter/install-location.mts'

export interface InstallationLocation {
  prefix: string
  dataRoot: string
  home: string
  workspaceId: string
  roots: { id: 'workspace' | 'program' | 'data'; path: string }[]
}

export interface ArchiveFile {
  id: string
  file: string
  bytes: number
  sha256: string
}

export const containedBy = (parent: string, path: string) => path === parent || isSubpath(parent, path)

export type DirectoryStamp = { device: number; inode: number; mode: number }

export function stampDirectory(path: string) {
  const entry = lstatSync(path, { throwIfNoEntry: false })
  if (!entry) return
  if (!entry.isDirectory() || realpathSync(path) !== path || process.geteuid && entry.uid !== process.geteuid()) {
    throw new Error(`安装事务目录须为当前账户拥有的实体目录：${path}`)
  }
  return { device: entry.dev, inode: entry.ino, mode: entry.mode & 0o777 }
}

export function sameDirectory(left?: DirectoryStamp, right?: DirectoryStamp) {
  return Boolean(left && right && left.device === right.device && left.inode === right.inode)
}

export function installationWorkspaceRoot(location: InstallationLocation, layoutVersion: number) {
  const [root] = location.roots
  if (location.roots.length !== 1 || root?.id !== 'workspace' || root.path !== resolve(root.path) || containedBy(root.path, installationHome())
    || location.prefix !== join(root.path, bundlePaths.program) || location.home !== join(root.path, bundlePaths.managerHome)
    || layoutVersion !== contract.splitWorkspace.version
    || location.dataRoot !== join(root.path, workspaceInstallDataPath(layoutVersion))) {
    throw new Error('待恢复操作的平台安装路径无效')
  }
  return root.path
}

export function installationRoots(prefix: string, dataRoot: string, workspace?: string): InstallationLocation['roots'] {
  return workspace ? [{ id: 'workspace', path: workspace }] : [{ id: 'program', path: prefix }, { id: 'data', path: dataRoot }]
}

export function installedLocation(prefix: string, dataRoot: string): InstallationLocation {
  prefix = resolve(prefix)
  dataRoot = resolve(dataRoot)
  if (containedBy(prefix, dataRoot) || containedBy(dataRoot, prefix)) throw new Error('安装程序根和数据根须相互独立')
  const manifest = readManifest(workspaceLocalPath(prefix, 'installation.json'))
  const workspace = workspaceTargets(manifest, prefix, dataRoot)
  const roots = installationRoots(prefix, dataRoot, workspace?.root)
  for (const path of [...roots.map(item => item.path), prefix, dataRoot]) {
    if (path === dirname(path) || containedBy(path, homedir()) || realpathSync(path) !== path || !lstatSync(path).isDirectory()) {
      throw new Error(`安装目录须是归属明确的实际目录：${path}`)
    }
  }
  if (!existsSync(join(dataRoot, 'workspace.json'))) throw new Error('安装缺少可核对的工作区 ID')
  return { prefix, dataRoot, home: workspace?.managerHome ?? managerHome(dataRoot), workspaceId: workspaceIdentity(dataRoot).id, roots }
}

export function repositoryState(location: InstallationLocation) {
  const workspace = location.roots[0].id === 'workspace' ? location.roots[0].path : undefined
  const roots = [location.prefix, location.dataRoot, ...(workspace ? [workspace, location.home, join(workspace, bundlePaths.business)] : [])]
  return roots.filter(path => existsSync(join(path, '.git'))).map(path => ({ path,
    changes: run('git', ['-C', path, 'status', '--porcelain']).trimEnd().split('\n').filter(Boolean),
    unpushed: Number(run('git', ['-C', path, 'rev-list', '--count', 'HEAD', '--not', '--remotes']).trim()),
  }))
}

function withArchiveExclusions<T>(id: string, root: string, use: (paths: string[]) => T, preview = false) {
  if (id !== 'workspace') return use([])
  return withCommandArchiveExclusions(root, paths => use([`${managerWorkspaceRoot}/${managerTasksRelativePath}`, ...paths]), preview)
}

export function pathBytes(root: string, excluded = new Set<string>()): number {
  if (excluded.has(root)) return 0
  const stat = lstatSync(root)
  if (stat.isDirectory()) return readdirSync(root).reduce((total, file) => total + pathBytes(join(root, file), excluded), 0)
  return stat.isFile() ? stat.size : 0
}

export function backupCapacity(location: InstallationLocation, directory: string) {
  const target = resolve(directory)
  if (location.roots.some(root => containedBy(root.path, target))) throw new Error('备份目录须位于安装目录之外')
  let parent = target
  while (!existsSync(parent)) parent = dirname(parent)
  const canonical = resolve(realpathSync(parent), target.slice(parent.length).replace(/^\//, ''))
  if (canonical !== target) throw new Error('备份目录路径不能包含符号链接')
  const { bsize, bavail } = statfsSync(parent)
  const fileBytes = location.roots.reduce((sum, root) => sum + withArchiveExclusions(root.id, root.path,
    paths => pathBytes(root.path, new Set(paths.map(path => join(root.path, path)))), true), 0)
  return { backupDir: target, availableBytes: bsize * bavail, fileBytes }
}

function compression() {
  return spawnSync('zstd', ['--version'], { stdio: 'ignore', timeout: 5_000 }).status === 0
    ? { extension: 'zst', program: 'zstd -1' } : { extension: 'gz', program: 'gzip -1' }
}

/** 保留 Git 元数据、权限和符号链接，归档始终存储于安装目录外。 */
export function archiveDirectory(id: string, source: string, destination: string): ArchiveFile {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(id)) throw new Error('备份资源 ID 无效')
  const codec = compression()
  const file = `${id}.tar.${codec.extension}`, archive = join(destination, file)
  writeFileSync(archive, '', { mode: 0o600, flag: 'wx' })
  withArchiveExclusions(id, source, paths => {
    const exclusions = paths.map(path => `--exclude=./${path}`)
    run('tar', ['--create', '--sparse', '--numeric-owner', '--acls', '--xattrs', '--use-compress-program', codec.program,
      '--file', archive, '--directory', source, '--anchored', '--no-wildcards', ...exclusions, '--', '.'], { timeout: 0 })
  })
  return { id, file, bytes: lstatSync(archive).size, sha256: sha256File(archive) }
}

export function verifiedArchive(directory: string, entry: ArchiveFile): string {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*\.tar\.(?:gz|zst)$/.test(entry.file) || !/^[a-f0-9]{64}$/.test(entry.sha256)) {
    throw new Error('备份归档名或摘要无效')
  }
  const archive = join(directory, entry.file), details = lstatSync(archive)
  if (!details.isFile() || details.size !== entry.bytes || sha256File(archive) !== entry.sha256) {
    throw new Error(`备份归档摘要或大小不符：${entry.file}`)
  }
  for (const file of run('tar', ['--list', '--file', archive], { timeout: 0 }).split('\n')) {
    if (file.startsWith('/') || file.split('/').includes('..')) throw new Error(`备份归档中存在越界路径：${entry.file}`)
  }
  return archive
}

export function verifiedRootArchives(location: InstallationLocation, directory: string, archives: ArchiveFile[]) {
  if (archives.length !== location.roots.length || new Set(archives.map(entry => entry.id)).size !== archives.length) {
    throw new Error('备份文件根清单不完整')
  }
  return location.roots.map(root => {
    const item = archives.find(entry => entry.id === root.id)
    if (!item) throw new Error(`缺少 ${root.id} 备份归档`)
    return { root, archive: verifiedArchive(directory, item) }
  })
}

type RestoreRoot = ReturnType<typeof restoreRoot>

function emptyRestoreTarget(target: string) {
  const entry = lstatSync(target, { throwIfNoEntry: false })
  if (entry && (!entry.isDirectory() || realpathSync(target) !== target || readdirSync(target).length)) {
    throw new Error(`恢复目标须为空目录：${target}`)
  }
  return entry
}

function restoreRoot(root: InstallationLocation['roots'][number], archive: string) {
  const target = resolve(root.path)
  return {
    id: root.id, archive, target, previous: emptyRestoreTarget(target),
    operation: '', staged: '', previousMoved: false, published: undefined as Stats | undefined, keepStage: false,
  }
}

function restorePlan(location: InstallationLocation, directory: string, archives: ArchiveFile[]): RestoreRoot[] {
  return verifiedRootArchives(location, directory, archives).map(({ root, archive }) => restoreRoot(root, archive))
}

function verifyStagedRoots(location: InstallationLocation, pending: RestoreRoot[]) {
  const workspace = pending.find(item => item.id === 'workspace')?.staged
  const prefix = workspace ? join(workspace, bundlePaths.program) : pending.find(item => item.id === 'program')!.staged
  const record = workspaceLocalPath(prefix, 'installation.json')
  if (!lstatSync(record, { throwIfNoEntry: false })?.isFile() || realpathSync(record) !== record) {
    throw new Error(`备份缺少实体安装记录：${record}`)
  }
  const manifest = readManifest(record)
  const dataPath = workspaceInstallDataPath(manifest.workspace?.directoryLayoutVersion)
  if (workspace && join(location.roots[0].path, dataPath) !== location.dataRoot) {
    throw new Error('备份登记的数据根与归档内目录合同不符')
  }
  const data = workspace ? join(workspace, dataPath)
    : pending.find(item => item.id === 'data')!.staged
  const descriptor = join(data, 'workspace.json')
  if (!lstatSync(descriptor, { throwIfNoEntry: false })?.isFile() || realpathSync(descriptor) !== descriptor) {
    throw new Error(`备份缺少实体工作区记录：${descriptor}`)
  }
  const declared = workspaceTargets(manifest, prefix, data)
  if (declared?.root !== workspace) throw new Error('备份归档的安装根与安装清单不符')
  if (workspace) {
    requireLayoutIdentity(workspace)
    requireInstalledPlatformGeneration(prefix, data)
  }
  if (workspaceIdentity(data).id !== location.workspaceId) throw new Error('备份数据根工作区身份与清单不符')
  verifyFrozenLfxSources(data)
  return workspace
}

function sameRestoreDirectory(left: Stats | undefined, right: Stats | undefined) {
  return left?.ino === right?.ino && left?.dev === right?.dev && left?.isDirectory() === right?.isDirectory()
}

function physicalRestoreParent(target: string) {
  const parent = dirname(target)
  if (realpathSync(parent) !== parent) throw new Error(`恢复父目录不能包含符号链接：${target}`)
  return parent
}

function publishRestoreRoot(item: RestoreRoot) {
  physicalRestoreParent(item.target)
  const current = emptyRestoreTarget(item.target)
  if (!sameRestoreDirectory(current, item.previous) || current?.mode !== item.previous?.mode) {
    throw new Error(`恢复期间目标目录已变化：${item.target}`)
  }
  const publication = lstatSync(item.staged)
  if (current) {
    renameSync(item.target, join(item.operation, 'previous'))
    item.previousMoved = true
  }
  if (lstatSync(item.target, { throwIfNoEntry: false })) throw new Error(`恢复期间目标目录已出现：${item.target}`)
  renameSync(item.staged, item.target)
  item.published = publication
}

function rollBackRestoreRoot(item: RestoreRoot) {
  if (item.published) {
    if (!sameRestoreDirectory(lstatSync(item.target, { throwIfNoEntry: false }), item.published)) {
      throw new Error('已发放目录已变化')
    }
    renameSync(item.target, item.staged)
  }
  if (item.previousMoved) {
    if (lstatSync(item.target, { throwIfNoEntry: false })) throw new Error('原目录位置已被占用')
    renameSync(join(item.operation, 'previous'), item.target)
  }
}

function rollBackRestore(pending: RestoreRoot[]) {
  const errors: Error[] = []
  for (const item of [...pending].reverse()) {
    try { rollBackRestoreRoot(item) }
    catch (error) {
      item.keepStage = true
      errors.push(new Error(`恢复回退失败，请核对 ${item.target} 与暂存 ${item.operation}`, { cause: error }))
    }
  }
  return errors
}

/** 在目标同盘的私有暂存解包，检查完成后发布，回退时保留原有空目录的身份。 */
export function restoreDirectories(location: InstallationLocation, directory: string, archives: ArchiveFile[]) {
  const pending = restorePlan(location, directory, archives)
  try {
    for (const item of pending) {
      mkdirSync(dirname(item.target), { recursive: true })
      const parent = physicalRestoreParent(item.target)
      item.operation = createWorkspaceOperation(parent, 'installation-restore', parent)
      item.staged = join(item.operation, 'root')
      mkdirSync(item.staged, { mode: 0o700 })
      run('tar', ['--extract', '--acls', '--xattrs', '--file', item.archive, '--directory', item.staged], { timeout: 0 })
    }
    const workspace = verifyStagedRoots(location, pending)
    if (workspace) restoreTemporaryState(workspace)
    for (const item of pending) publishRestoreRoot(item)
  } catch (error) {
    const failures = rollBackRestore(pending)
    if (failures.length) throw new AggregateError(failures, failures.map(failure => failure.message).join('\n'), { cause: error })
    throw error
  } finally {
    for (const item of pending) if (item.operation && !item.keepStage) rmSync(item.operation, { recursive: true, force: true })
  }
}
