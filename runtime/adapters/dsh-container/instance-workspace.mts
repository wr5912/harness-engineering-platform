import { chmodSync, chownSync, cpSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

/** 在实例锁内首次创建任务工作区。后续运行沿用其文件，并继续按原路径挂载。 */
export function initializeWorkspace(directory: string, seed: string | undefined, owner: { uid: number; gid: number }) {
  if (lstatSync(directory, { throwIfNoEntry: false })) {
    if (!lstatSync(directory).isDirectory() || realpathSync(directory) !== directory) throw new Error('业务工作副本必须是普通目录')
    return
  }
  if (seed && (!lstatSync(seed, { throwIfNoEntry: false })?.isDirectory() || realpathSync(seed) !== seed)) {
    throw new Error('业务工作副本种子必须是普通 Candidate 目录')
  }
  const parent = dirname(directory)
  if (realpathSync(parent) !== parent) throw new Error('业务工作副本必须位于实体实例目录')
  const pending = mkdtempSync(join(parent, '.project-workspace-'))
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

export function initializeManagedWorkspace(directory: string, candidate: string | null, projectPath: string | null) {
  if (projectPath !== null && (!candidate || projectPath.split('/').some(segment => !segment || segment === '.' || segment === '..'))) {
    throw new Error('业务工作副本种子路径无效')
  }
  initializeWorkspace(resolve(directory), projectPath === null ? undefined : resolve(candidate!, projectPath), { uid: 1000, gid: 1000 })
}
