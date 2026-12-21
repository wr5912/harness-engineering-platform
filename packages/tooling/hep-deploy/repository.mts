import { chmodSync, closeSync, constants, cpSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readlinkSync,
  readSync, symlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { networkInterfaces } from 'node:os'
import { StringDecoder } from 'node:string_decoder'
import { run, safeRelative } from './fsutil.mts'

const fullCommit = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u
const maxBundleHeaderBytes = 64 * 1024 * 1024

export function repositoryOrigin(source: string): string {
  const remotes = run('git', ['-C', source, 'remote']).trim().split('\n')
  const internal = Object.values(networkInterfaces()).flat().some(address => address?.family === 'IPv4' && address.address.startsWith('172.16.'))
  const preferred = internal ? 'gitlab' : 'github'
  const name = remotes.includes(preferred) ? preferred : remotes.includes('origin') ? 'origin' : remotes[0]
  return run('git', ['-C', source, 'remote', 'get-url', name]).trim()
}

function currentBranch(source: string): string | null {
  const ref = run('git', ['-C', source, 'rev-parse', '--symbolic-full-name', 'HEAD']).trim()
  if (ref === 'HEAD') return null
  if (!ref.startsWith('refs/heads/')) throw new Error('源仓 HEAD 未指向本地分支或固定提交')
  return ref.slice('refs/heads/'.length)
}

type SnapshotOptions = {
  workingTree?: boolean
  runtimeFile?: (path: string) => boolean
  includeWorkingFile?: (path: string) => boolean
}

function copyWorkingFile(source: string, target: string, relative: string, runtimeFile: SnapshotOptions['runtimeFile']) {
  const from = join(source, relative), to = join(target, relative)
  const stat = lstatSync(from, { throwIfNoEntry: false })
  if (!stat || stat.isDirectory()) return
  const ancestors = relative.split('/').slice(0, -1)
  if (ancestors.some((_, index) => lstatSync(join(source, ...ancestors.slice(0, index + 1))).isSymbolicLink())) return
  if (!stat.isFile() && !stat.isSymbolicLink()) throw new Error(`工作树包含不支持的文件类型：${relative}`)
  mkdirSync(dirname(to), { recursive: true })
  if (stat.isSymbolicLink()) {
    symlinkSync(readlinkSync(from), to)
    return
  }
  cpSync(from, to, { preserveTimestamps: true })
  // 让容器读取运行文件，同时保留未声明为运行文件的原权限。
  if (runtimeFile?.(relative)) chmodSync(to, (stat.mode & 0o777) | 0o444 | ((stat.mode & 0o100) ? 0o111 : 0))
}

function copyWorkingTree(source: string, target: string, { runtimeFile, includeWorkingFile }: SnapshotOptions) {
  const files = new Set(run('git', ['-C', source, 'ls-files', '--cached', '--others', '--exclude-standard', '-z']).split('\0').filter(Boolean))
  for (const file of files) {
    const relative = safeRelative(file)
    if (includeWorkingFile?.(relative) !== false) copyWorkingFile(source, target, relative, runtimeFile)
  }
}

export function snapshotRepository(source: string, target: string, bundle: string, options: SnapshotOptions = {}) {
  const { workingTree = false } = options
  const commit = run('git', ['-C', source, 'rev-parse', 'HEAD']).trim()
  const branch = currentBranch(source)
  const dirty = Boolean(run('git', ['-C', source, 'status', '--porcelain']).trim())
  const origin = repositoryOrigin(source)
  if (/^https?:/.test(origin)) {
    const url = new URL(origin)
    if (url.username || url.password || url.search) throw new Error('Git origin 不能含凭据')
  }
  // Git 文件须能被容器的非 root 用户读取；归档和凭据另行保留私有权限。
  const previousMask = process.umask(0o022)
  try {
    mkdirSync(target, { recursive: true })
    mkdirSync(join(bundle, '..'), { recursive: true })
    // bundle 保留原始历史；工作树快照不会生成提交或带入被忽略的缓存和 HOME。
    const refs = branch === null ? ['HEAD'] : ['HEAD', 'refs/heads/' + branch]
    run('git', ['-C', source, 'bundle', 'create', bundle, ...refs, '--tags'])
    // bundle 不携带浅克隆边界；离线恢复必须同时保留原始 shallow 信息。
    const shallow = resolve(source, run('git', ['-C', source, 'rev-parse', '--git-path', 'shallow']).trim())
    if (existsSync(shallow)) writeFileSync(`${bundle}.shallow`, readFileSync(shallow))
    restoreRepository(target, bundle, commit, origin, !workingTree, branch)
    if (workingTree) copyWorkingTree(source, target, options)
    if (run('git', ['-C', source, 'rev-parse', 'HEAD']).trim() !== commit || currentBranch(source) !== branch) {
      throw new Error('仓库分支或 HEAD 在打包时变化，请重新打包')
    }
  } finally { process.umask(previousMask) }
  return { commit, branch, dirty, origin }
}

export function validateBundledBranch(target: string, bundle: string, commit: string, branch: string | null | undefined) {
  if (branch === undefined) return
  if (!fullCommit.test(commit)) throw new Error('仓库快照须提供完整提交')
  const head = run('git', ['-C', target, 'bundle', 'list-heads', bundle, 'HEAD']).trim()
  if (head !== commit + ' HEAD') throw new Error('Git Bundle 的 HEAD 与快照提交不符')
  if (branch === null) return
  if (typeof branch !== 'string' || !branch) throw new Error('Git Bundle 分支声明无效')
  const ref = 'refs/heads/' + branch
  run('git', ['check-ref-format', ref])
  const declared = run('git', ['-C', target, 'bundle', 'list-heads', bundle, ref]).trim()
  if (declared !== commit + ' ' + ref) throw new Error('Git Bundle 的分支与打包时提交不符')
}

function* bundleHeaderLines(bundle: string) {
  const fd = openSync(bundle, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    if (!fstatSync(fd).isFile()) throw new Error('Git Bundle 须为普通文件：' + basename(bundle))
    const buffer = Buffer.alloc(8192), decoder = new StringDecoder('utf8')
    let partial = '', length = 0
    while (length < maxBundleHeaderBytes) {
      const count = readSync(fd, buffer, 0, Math.min(buffer.length, maxBundleHeaderBytes - length), null)
      if (!count) break
      length += count
      const lines = (partial + decoder.write(buffer.subarray(0, count))).split('\n')
      partial = lines.pop()!
      const end = lines.indexOf('')
      if (end >= 0) {
        yield* lines.slice(0, end)
        return
      }
      yield* lines
    }
    throw new Error('Git Bundle 缺少可读取的引用头：' + basename(bundle))
  } finally { closeSync(fd) }
}

/** 冷机预检只读取 v2/v3 引用头。对象恢复仍由 Git 完成。 */
export function inspectFrozenBundleRevision(bundle: string, commit: string | undefined, branch: string | null | undefined) {
  const name = basename(bundle)
  if (!commit || !fullCommit.test(commit) || branch !== null && (typeof branch !== 'string' || !branch)) {
    throw new Error('Git Bundle 安装清单须声明完整提交和分支：' + name)
  }
  const expected = new Set(branch === null ? ['HEAD'] : ['HEAD', 'refs/heads/' + branch])
  const pending = new Set(expected)
  const header = bundleHeaderLines(bundle)
  try {
    const { value: signature } = header.next()
    if (signature !== '# v2 git bundle' && signature !== '# v3 git bundle') throw new Error('Git Bundle 格式无效：' + name)
    for (const line of header) {
      const space = line.indexOf(' ')
      if (space < 1 || line.startsWith('-') || line.startsWith('@')) continue
      const ref = line.slice(space + 1)
      if (!expected.has(ref)) continue
      if (line.slice(0, space) !== commit || !pending.delete(ref)) throw new Error('Git Bundle 的 HEAD 或分支与安装清单不符：' + name)
    }
    if (pending.size) throw new Error('Git Bundle 缺少安装清单声明的 HEAD 或分支：' + name)
  } finally { header.return(undefined) }
}

export function restoreRepository(target: string, bundle: string, commit: string, origin: string, checkout = false,
  branch?: string | null): void {
  if (existsSync(join(target, '.git'))) throw new Error(`目标已有 Git 元数据：${target}`)
  validateBundledBranch(target, bundle, commit, branch)
  const git = (args: string[]) => run('git', ['-c', 'core.hooksPath=/dev/null', '-C', target, ...args])
  git(['init', '--quiet'])
  if (existsSync(`${bundle}.shallow`)) writeFileSync(join(target, '.git/shallow'), readFileSync(`${bundle}.shallow`))
  git(['fetch', '--quiet', bundle, 'HEAD', 'refs/tags/*:refs/tags/*'])
  if (branch === null) git(['update-ref', '--no-deref', 'HEAD', commit])
  else git(['symbolic-ref', 'HEAD', 'refs/heads/' + (branch ?? 'main')])
  git(['reset', checkout ? '--hard' : '--mixed', commit])
  git(['remote', 'add', 'origin', origin])
}
