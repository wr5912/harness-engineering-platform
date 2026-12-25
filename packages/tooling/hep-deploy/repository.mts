import { chmodSync, closeSync, constants, cpSync, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readlinkSync,
  readSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { networkInterfaces } from 'node:os'
import { StringDecoder } from 'node:string_decoder'
import { pathToFileURL } from 'node:url'
import { installBusinessAssetHistory, validateBusinessAssetHistory, type BusinessAssetHistory } from '../../host/hep-assets/contracts/business-git-history.ts'
import { run, safeRelative } from './fsutil.mts'

const fullCommit = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u
const maxBundleHeaderBytes = 64 * 1024 * 1024
export const repositorySnapshotPolicy = 'shallow-v1' as const
export const snapshotMetadataSuffix = '.snapshot.json'
export type SnapshotReference = { ref: string; object: string }
type SnapshotMetadata = {
  policy: typeof repositorySnapshotPolicy
  commit: string
  branch: string | null
  refs: SnapshotReference[]
  shallow: string[]
  assetHistory?: BusinessAssetHistory
}

const git = (source: string, ...args: string[]) =>
  run('git', ['--no-replace-objects', '-C', source, ...args]).trim()
const setOfLines = (text: string) => text.split('\n').filter(Boolean).sort()
const equalList = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((item, i) => item === b[i])
const shippedRef = /^refs\/(?:tags\/|hep\/(?:versions|asset|ancestors)\/).+$/u
function referenceNames(metadata: SnapshotMetadata) {
  return ['HEAD', ...(metadata.branch === null ? [] : ['refs/heads/' + metadata.branch]), ...metadata.refs.map(item => item.ref)]
}

function checkSnapshotObjects(root: string, metadata: SnapshotMetadata) {
  const actual = setOfLines(git(root, 'cat-file', '--batch-all-objects', '--batch-check=%(objectname)'))
  const expected = setOfLines(git(root, 'rev-list', '--objects', '--no-object-names', 'HEAD', '--all'))
  if (!equalList(actual, expected)) throw Error('精简 Git 快照含未声明或缺失的对象')
  const required = new Set([metadata.commit, ...metadata.refs.map(item => git(root, 'rev-parse', item.ref + '^{commit}'))])
  const commits = setOfLines(git(root, 'rev-list', 'HEAD', '--all'))
  if (!equalList(commits, [...required].sort())) throw Error('精简 Git 快照含未声明的历史提交')
}

function shallowEntries(root: string): string[] {
  const path = resolve(root, git(root, 'rev-parse', '--git-path', 'shallow'))
  return existsSync(path) ? setOfLines(readFileSync(path, 'utf8')) : []
}

/** 在独立浅仓中保留所选原始对象，生成可断网恢复的 Git bundle。 */
export function writeRepositorySnapshot(source: string, file: string, commit: string, branch: string | null,
  refs: SnapshotReference[] = [], assetHistory?: BusinessAssetHistory) {
  const origin = pathToFileURL(resolve(source)).href
  const bundle = resolve(file)
  if (!fullCommit.test(commit)) throw Error('Git 快照须指定完整提交')
  for (const { ref, object } of refs) {
    if (!shippedRef.test(ref) || !fullCommit.test(object)) throw Error('Git 快照引用无效')
    git(source, 'check-ref-format', ref)
  }
  if (new Set(refs.map(item => item.ref)).size !== refs.length) throw Error('Git 快照引用重复')
  mkdirSync(dirname(bundle), { recursive: true })
  const scratch = mkdtempSync(join(dirname(bundle), '.git-snapshot-'))
  try {
    git(scratch, 'init', '--bare', '--quiet', '--object-format=' + git(source, 'rev-parse', '--show-object-format'))
    const main = branch === null ? 'refs/hep/snapshot-head' : 'refs/heads/' + branch
    git(scratch, 'check-ref-format', main)
    const specifications = [`${commit}:${main}`, ...refs.map(({ ref, object }) => `${ref.startsWith('refs/tags/') ? ref : object}:${ref}`)]
    git(scratch, 'fetch', '--quiet', '--depth=1', '--no-tags', '--no-recurse-submodules', '--', origin, ...specifications)
    if (branch === null) {
      git(scratch, 'update-ref', '--no-deref', 'HEAD', commit)
      git(scratch, 'update-ref', '-d', main)
    } else git(scratch, 'symbolic-ref', 'HEAD', main)
    for (const { ref, object } of refs) if (git(scratch, 'rev-parse', ref) !== object) throw Error(`打包期间 Git 引用变化：${ref}`)
    const metadata: SnapshotMetadata = { policy: repositorySnapshotPolicy, commit, branch, refs, shallow: shallowEntries(scratch),
      ...(assetHistory && { assetHistory: validateBusinessAssetHistory(assetHistory) }) }
    checkSnapshotObjects(scratch, metadata)
    git(scratch, 'bundle', 'create', bundle, ...referenceNames(metadata))
    if (metadata.shallow.length) writeFileSync(bundle + '.shallow', metadata.shallow.join('\n') + '\n', { flag: 'wx' })
    writeFileSync(bundle + snapshotMetadataSuffix, JSON.stringify(metadata) + '\n', { flag: 'wx' })
    return metadata
  } finally { rmSync(scratch, { recursive: true, force: true }) }
}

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
  refs?: SnapshotReference[]
  assetHistory?: BusinessAssetHistory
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
    writeRepositorySnapshot(source, bundle, commit, branch, options.refs, options.assetHistory)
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

function regularText(path: string) {
  if (!lstatSync(path).isFile()) throw Error(`Git 快照附加文件须为普通文件：${path}`)
  return readFileSync(path, 'utf8')
}

export function readRepositorySnapshot(bundle: string, commit: string, branch: string | null | undefined, required = false) {
  const path = bundle + snapshotMetadataSuffix
  if (!lstatSync(path, { throwIfNoEntry: false })) {
    if (required) throw Error(`Git 介质缺少精简快照清单：${basename(bundle)}`)
    return
  }
  const metadata = JSON.parse(regularText(path)) as SnapshotMetadata
  if (metadata?.policy !== repositorySnapshotPolicy || metadata.commit !== commit
    || branch !== undefined && metadata.branch !== branch || metadata.branch !== null && typeof metadata.branch !== 'string'
    || !Array.isArray(metadata.refs) || !metadata.refs.every(item => item && shippedRef.test(item.ref) && fullCommit.test(item.object))
    || !Array.isArray(metadata.shallow) || !metadata.shallow.every(value => fullCommit.test(value))) {
    throw Error(`Git 介质的精简快照清单无效：${basename(bundle)}`)
  }
  if (metadata.assetHistory !== undefined) validateBusinessAssetHistory(metadata.assetHistory)
  const declared = referenceNames(metadata)
  if (new Set(declared).size !== declared.length || new Set(metadata.shallow).size !== metadata.shallow.length) throw Error('Git 快照重复声明引用或边界')
  const shallow = bundle + '.shallow'
  const actual = lstatSync(shallow, { throwIfNoEntry: false }) ? setOfLines(regularText(shallow)) : []
  if (!equalList(actual, [...metadata.shallow].sort())) throw Error('Git 介质浅克隆边界与清单不符')
  const [signature, ...header] = bundleHeaderLines(bundle)
  if (signature !== '# v2 git bundle' && signature !== '# v3 git bundle') throw Error('Git Bundle 格式无效')
  if (header.some(line => line.startsWith('-'))) throw Error('精简 Git 快照需要独立的离线对象')
  const refs = header.filter(line => !line.startsWith('@')).sort()
  const expected = [...declared.filter(ref => !shippedRef.test(ref)).map(ref => `${commit} ${ref}`),
    ...metadata.refs.map(({ object, ref }) => `${object} ${ref}`)].sort()
  if (!equalList(refs, expected)) throw Error('Git 介质的引用与精简快照清单不符')
  return metadata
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
  const metadata = readRepositorySnapshot(bundle, commit, branch ?? undefined)
  const git = (args: string[]) => run('git', ['-c', 'core.hooksPath=/dev/null', '-C', target, ...args])
  git(['init', '--quiet', ...(commit.length === 64 ? ['--object-format=sha256'] : [])])
  if (existsSync(`${bundle}.shallow`)) writeFileSync(join(target, '.git/shallow'), regularText(`${bundle}.shallow`))
  const refs = metadata ? metadata.refs.map(({ ref }) => `${ref}:${ref}`) : ['refs/tags/*:refs/tags/*']
  git(['fetch', '--quiet', '--no-tags', '--', bundle, 'HEAD', ...refs])
  if (branch === null) git(['update-ref', '--no-deref', 'HEAD', commit])
  else git(['symbolic-ref', 'HEAD', 'refs/heads/' + (branch ?? 'main')])
  git(['reset', checkout ? '--hard' : '--mixed', commit])
  git(['remote', 'add', 'origin', origin])
  if (metadata) checkSnapshotObjects(target, metadata)
  if (metadata?.assetHistory) installBusinessAssetHistory(target, metadata.commit, metadata.assetHistory)
}
