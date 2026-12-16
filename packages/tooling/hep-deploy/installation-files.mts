import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statfsSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { isSubpath, run } from './fsutil.mts'
import { readManifest, sha256File } from './manifest.mts'
import { workspaceTargets } from './workspace.mts'
import { managerTasksRelativePath } from '../../host/hep-context/contracts/manager-task-files.ts'
import { managerHome } from '../../host/hep-context/contracts/manager-home.ts'
import { bundlePaths } from './bundle-layout.mts'
import { workspaceIdentity } from '../../host/hep-context/contracts/workspace.ts'
import { verifyFrozenLfxSources } from '../../host/hep-mcp/contracts/lfx-frozen-assets.ts'
import { workspaceLocalPath } from '../../host/hep-context/contracts/paths.ts'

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

export function installedLocation(prefix: string, dataRoot: string): InstallationLocation {
  prefix = resolve(prefix)
  dataRoot = resolve(dataRoot)
  if (containedBy(prefix, dataRoot) || containedBy(dataRoot, prefix)) throw new Error('安装程序根和数据根须相互独立')
  const manifest = readManifest(workspaceLocalPath(prefix, 'installation.json'))
  const workspace = workspaceTargets(manifest, prefix, dataRoot)
  const roots: InstallationLocation['roots'] = workspace ? [{ id: 'workspace', path: workspace.root }]
    : [{ id: 'program', path: prefix }, { id: 'data', path: dataRoot }]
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

function archiveExclusions(id: string): string[] {
  if (id !== 'workspace') return []
  return [managerTasksRelativePath].map(path => `./${dirname(bundlePaths.data)}/${path}`)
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
  const fileBytes = location.roots.reduce((sum, root) => sum + pathBytes(root.path, new Set(archiveExclusions(root.id).map(path => join(root.path, path)))), 0)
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
  const exclusions = archiveExclusions(id).map(path => `--exclude=${path}`)
  run('tar', ['--create', '--sparse', '--numeric-owner', '--acls', '--xattrs', '--use-compress-program', codec.program,
    '--file', archive, '--directory', source, '--anchored', '--no-wildcards', ...exclusions, '--', '.'], { timeout: 0 })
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

function restorePlan(location: InstallationLocation, directory: string, archives: ArchiveFile[]) {
  return verifiedRootArchives(location, directory, archives).map(({ root, archive }) => {
    const target = resolve(root.path)
    const existed = existsSync(target)
    if (existed && (!lstatSync(target).isDirectory() || realpathSync(target) !== target || readdirSync(target).length)) {
      throw new Error(`恢复目标须为空目录：${target}`)
    }
    return { id: root.id, archive, target, mode: existed ? lstatSync(target).mode & 0o777 : undefined,
      staged: '', moved: false }
  })
}

function verifyStagedRoots(location: InstallationLocation, pending: ReturnType<typeof restorePlan>) {
  const workspace = pending.find(item => item.id === 'workspace')?.staged
  const data = workspace ? join(workspace, bundlePaths.data) : pending.find(item => item.id === 'data')!.staged
  const prefix = workspace ? join(workspace, bundlePaths.program) : pending.find(item => item.id === 'program')!.staged
  if (installedLocation(prefix, data).workspaceId !== location.workspaceId) throw new Error('备份数据根工作区身份与清单不符')
  verifyFrozenLfxSources(data)
}

/** 先在同一文件系统恢复所有根，校验完成后再发放，保留原有空目标。 */
export function restoreDirectories(location: InstallationLocation, directory: string, archives: ArchiveFile[]) {
  const pending = restorePlan(location, directory, archives)
  try {
    for (const item of pending) {
      mkdirSync(dirname(item.target), { recursive: true })
      if (realpathSync(dirname(item.target)) !== dirname(item.target)) throw new Error(`恢复父目录不能包含符号链接：${item.target}`)
      item.staged = mkdtempSync(join(dirname(item.target), `.hep-restore-${basename(item.target)}-`))
      run('tar', ['--extract', '--acls', '--xattrs', '--file', item.archive, '--directory', item.staged], { timeout: 0 })
    }
    verifyStagedRoots(location, pending)
    for (const item of pending) {
      renameSync(item.staged, item.target)
      item.moved = true
    }
  } catch (error) {
    for (const item of pending.filter(item => item.moved).reverse()) {
      renameSync(item.target, item.staged)
      if (item.mode !== undefined) { mkdirSync(item.target); chmodSync(item.target, item.mode) }
    }
    throw error
  } finally {
    for (const item of pending) if (item.staged && existsSync(item.staged)) rmSync(item.staged, { recursive: true, force: true })
  }
}
