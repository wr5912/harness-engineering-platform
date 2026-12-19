import { closeSync, constants, openSync } from 'node:fs'
import { tryConfigLock } from './config-lock.ts'

export type ReadGit = (args: string[]) => string

export interface RemoteTrackingSource { remote?: string | null }

export function requireUnchangedWorktree(expected: { branch: string | null; commit: string | null },
  current: { branch: string | null; commit: string | null; dirty: boolean; error?: string }) {
  if (current.error || current.branch !== expected.branch || current.commit !== expected.commit || current.dirty) {
    throw new Error('预览后工作树、分支或当前提交已变化，请重新预览')
  }
}

export function acquireRepositoryUpdateLock(git: ReadGit) {
  const directory = git(['rev-parse', '--absolute-git-dir']).trim()
  const fd = openSync(directory, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY)
  try {
    if (!tryConfigLock(fd)) throw new Error('该工作树已有同步操作，请稍后重新预览')
    return () => closeSync(fd)
  } catch (error) {
    closeSync(fd)
    throw error
  }
}

export function requireRepositoryTracking(git: ReadGit, branch: string, sources: RemoteTrackingSource[]) {
  const ref = 'refs/heads/' + branch
  const [remote, merge] = git(['for-each-ref', '--format=%(upstream:remotename)%09%(upstream:remoteref)', ref]).trim().split('\t')
  if (!remote || merge !== ref || !sources.some(source => source.remote === remote)) {
    throw new Error('当前分支须显式跟踪已登记来源的同名分支')
  }
}

function ancestors(file: string) {
  const paths = []
  for (let slash = file.indexOf('/'); slash >= 0; slash = file.indexOf('/', slash + 1)) paths.push(file.slice(0, slash))
  return paths
}

function pathsFrom(git: ReadGit, args: string[]) {
  return git(args).split('\0').filter(Boolean)
}

/** 从同一对已核对的提交计算变更文件，并核对现场忽略项。 */
export function compareRepositoryRevisions(git: ReadGit, current: string, target: string) {
  const commit = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u
  if (!commit.test(current) || !commit.test(target)) throw new Error('同步须绑定两个完整 Git 提交')
  if (current === target) return { current, target, relation: 'current' as const, paths: [], ignoredConflicts: [] }
  const base = git(['merge-base', current, target]).trim()
  if (base === target) return { current, target, relation: 'ahead' as const, paths: [], ignoredConflicts: [] }
  const paths = pathsFrom(git, ['diff', '--no-renames', '--name-only', '-z', current, target, '--'])
  if (base !== current) return { current, target, relation: 'diverged' as const, paths, ignoredConflicts: [] }
  const ignored = pathsFrom(git, ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'])
    .map(file => file.replace(/\/$/u, ''))
  const local = new Set(ignored), parents = new Set(ignored.flatMap(ancestors))
  const ignoredConflicts = paths.filter(file => local.has(file) || parents.has(file) || ancestors(file).some(parent => local.has(parent)))
  return { current, target, relation: 'behind' as const, paths, ignoredConflicts }
}

export function requireSafeRepositoryUpdate(comparison: ReturnType<typeof compareRepositoryRevisions>) {
  if (comparison.relation === 'diverged') throw new Error('分支历史已分叉，无法快进')
  if (comparison.ignoredConflicts.length) throw new Error('本地忽略项与远端路径冲突：' + JSON.stringify(comparison.ignoredConflicts))
}

export function fastForwardArguments(target: string) {
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(target)) throw new Error('快进需要已核对的完整 Git 提交')
  return ['merge', '--ff-only', '--no-overwrite-ignore', target]
}
