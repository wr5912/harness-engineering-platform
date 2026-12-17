import { execFileSync } from 'node:child_process'
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { join, relative } from 'node:path'
import type { Context, Point } from './types.mts'

export const splitNul = (content: string) => content.split('\0').filter(Boolean)
const limits = { stdio: ['pipe', 'pipe', 'pipe'] as const, timeout: 4000, maxBuffer: 32 * 1024 * 1024 }

export function repositoryContext(root: string, point: Point, changed: boolean, fastCommit: boolean): Context {
  const rawGit = (args: string[], input?: string) => execFileSync('git', ['-C', root, ...args], { ...limits, input })
  const git = (args: string[], input?: string) => rawGit(args, input).toString('utf8')
  if (git(['rev-parse', '--show-toplevel']).trimEnd() !== realpathSync(root)) throw Error(`目录不是独立 Git 仓库：${root}`)
  const atIndex = point === 'H' && !fastCommit
  const index = new Map<string, string>()
  const added = new Set<string>()
  let allFiles: string[] = []
  let files: string[] = []
  if (atIndex) {
    for (const entry of splitNul(git(['ls-files', '--stage', '-z']))) {
      const delimiter = entry.indexOf('\t')
      const [mode, oid, stage] = entry.slice(0, delimiter).split(' ')
      if (stage === '0' && (mode.startsWith('100') || mode === '120000')) index.set(entry.slice(delimiter + 1), oid)
    }
    allFiles = [...index.keys()]
    const diff = (filter: string) => splitNul(git(['diff', '--cached', '--find-renames', `--diff-filter=${filter}`, '--name-only', '-z']))
    files = diff('ACMRT').filter(path => index.has(path))
    for (const path of diff('AC')) added.add(path)
  } else if (!fastCommit) {
    const untracked = splitNul(git(['ls-files', '--others', '--exclude-standard', '-z']))
    allFiles = [...new Set([...splitNul(git(['ls-files', '-z'])), ...untracked])]
    const diff = (filter: string) => splitNul(git(['diff', '--find-renames', `--diff-filter=${filter}`, '--name-only', '-z', 'HEAD']))
    let delta: string[] = [], edited: string[] = []
    try { delta = diff('ACMRT'); edited = diff('AC') } catch { delta = allFiles; edited = allFiles }
    files = changed ? [...new Set([...delta, ...untracked])] : allFiles
    for (const path of [...untracked, ...edited]) added.add(path)
  }
  let sizes: Map<string, number> | undefined
  const worktreeStat = (path: string) => {
    try {
      const absolute = join(root, path)
      const fromRoot = relative(root, realpathSync(absolute))
      if (fromRoot === '..' || fromRoot.startsWith('../')) return
      const stat = lstatSync(absolute)
      if (stat.isFile()) return stat
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
    }
  }
  return {
    root, point, added, allFiles, files, git,
    read(path) {
      if (atIndex && index.has(path)) return rawGit(['cat-file', 'blob', index.get(path)!])
      if (!atIndex && worktreeStat(path)) return readFileSync(join(root, path))
    },
    size(path) {
      if (!atIndex) return worktreeStat(path)?.size ?? 0
      if (!sizes) {
        const objects = files.map(item => index.get(item)!).filter(Boolean)
        const rows = objects.length ? git(['cat-file', '--batch-check=%(objectname) %(objectsize)'], objects.join('\n') + '\n').trim().split('\n') : []
        sizes = new Map(rows.map(line => {
          const [oid, count] = line.split(' ')
          return [oid, Number(count)]
        }))
      }
      return sizes.get(index.get(path)!) ?? 0
    },
  }
}
