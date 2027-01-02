import { chmodSync, chownSync, cpSync, lchownSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { workspaceScratchDirectory } from '../../../host/hep-context/contracts/paths.ts'

export function normalizeHomeOwner(path: string) {
  const file = lstatSync(path)
  if (file.isSymbolicLink()) return
  lchownSync(path, 1000, 1000)
  if (file.isDirectory()) for (const entry of readdirSync(path)) normalizeHomeOwner(join(path, entry))
}

/** 在实例锁内首次创建任务工作区。后续运行沿用其文件，并继续按原路径挂载。 */
export function initializeWorkspace(directory: string, seed: string | undefined, owner: { uid: number; gid: number }, scratchRoot: string) {
  if (basename(directory) !== 'project-workspace') throw new Error('业务工作副本须使用登记的 project-workspace')
  if (lstatSync(directory, { throwIfNoEntry: false })) {
    if (!lstatSync(directory).isDirectory() || realpathSync(directory) !== directory) throw new Error('业务工作副本必须是普通目录')
    return
  }
  if (seed && (!lstatSync(seed, { throwIfNoEntry: false })?.isDirectory() || realpathSync(seed) !== seed)) {
    throw new Error('业务工作副本种子必须是普通 Candidate 目录')
  }
  if (seed && lstatSync(join(seed, '.tmp'), { throwIfNoEntry: false })) {
    throw new Error('业务工作副本种子不能包含根级 .tmp 目录')
  }
  const parent = dirname(directory)
  if (realpathSync(parent) !== parent) throw new Error('业务工作副本必须位于实体实例目录')
  const staging = workspaceScratchDirectory(scratchRoot, 'work')
  if (lstatSync(staging).dev !== lstatSync(parent).dev) throw new Error('工作区初始化暂存与目标须在同一文件系统')
  const pending = mkdtempSync(join(staging, 'operation-workspace-seed-'))
  try {
    const staged = join(pending, 'workspace')
    if (seed) {
      cpSync(seed, staged, { recursive: true, force: false, errorOnExist: true, filter(path) {
        const stat = lstatSync(path)
        if (!stat.isDirectory() && !stat.isFile()) throw new Error('业务工作副本种子不能包含符号链接或特殊文件')
        return true
      } })
    } else {
      mkdirSync(staged, { mode: 0o700 })
    }
    function makeWritable(path: string) {
      const stat = lstatSync(path)
      chmodSync(path, (stat.mode & 0o777) | (stat.isDirectory() ? 0o700 : 0o600))
      if (process.getuid?.() === 0) chownSync(path, owner.uid, owner.gid)
      if (stat.isDirectory()) for (const entry of readdirSync(path)) makeWritable(join(path, entry))
    }
    makeWritable(staged)
    renameSync(staged, directory)
  } finally {
    rmSync(pending, { recursive: true, force: true })
  }
}

export function initializeManagedWorkspace(directory: string, candidate: string | null, projectPath: string | null, assetRoot: string) {
  if (projectPath !== null && (!candidate || projectPath.split('/').some(segment => !segment || segment === '.' || segment === '..' || segment === '.tmp'))) {
    throw new Error('业务工作副本种子路径无效')
  }
  initializeWorkspace(resolve(directory), projectPath === null ? undefined : resolve(candidate!, projectPath), { uid: 1000, gid: 1000 }, assetRoot)
}
