import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, closeSync, constants, copyFileSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync,
  readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { isDeepStrictEqual, parseArgs } from 'node:util'
import { assetRoot } from './evaluation-workspace.mts'
import { resolveSource, safeRelativePath, strictJson } from './source-contract.mts'
import { DEFAULT_LIMITS, fileSnapshot } from './tree-digest.mjs'

const names = ['workspace', 'presets', 'managed'] as const
const sentinel = join(import.meta.dirname, 'verification-home-controls/locked-bootstrap.env')
const bootstrapDigest = 'e574f8d1faf66f9167c33055ae1e2f99c70b031811f64aaac5bae1be54a19489'
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
type FileRecord = { path: string; mode: string; size: number; sha256: string }
type Tree = { files: FileRecord[]; directories: Array<{ path: string; mode: string }>;
  tree_sha256: string; directory_sha256: string; file_count: number; total_bytes: number }

export function snapshotMount(path: string): Tree {
  const root = resolve(path)
  if (!lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) throw new Error('asset root must be a real directory')
  return fileSnapshot(root, {}, { isolatedSource: true }) as Tree
}

function trees(root: string) {
  return Object.fromEntries(names.map(name => [name, snapshotMount(join(root, name))])) as Record<typeof names[number], Tree>
}

function readFrozenFile(source: string, entry: FileRecord) {
  if (!Number.isSafeInteger(entry.size) || entry.size < 0 || entry.size > DEFAULT_LIMITS.maxFileBytes) throw new Error('invalid frozen file size')
  const path = safeRelativePath(entry.path), absolute = join(source, path)
  const fd = openSync(absolute, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const before = fstatSync(fd, { bigint: true })
    if (!before.isFile() || before.nlink !== 1n || before.size !== BigInt(entry.size)) throw new Error(`source changed during materialization: ${path}`)
    const bytes = Buffer.alloc(entry.size + 1)
    let count = 0
    while (count < bytes.length) {
      const read = readSync(fd, bytes, count, bytes.length - count, null)
      if (!read) break
      count += read
    }
    const after = fstatSync(fd, { bigint: true }), result = bytes.subarray(0, count)
    if (count !== entry.size || digest(result) !== entry.sha256 || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs
      || after.size !== before.size || (before.mode & 0o7777n).toString(8).padStart(4, '0') !== entry.mode) {
      throw new Error(`source changed during materialization: ${path}`)
    }
    return result
  } finally { closeSync(fd) }
}

function copyTree(source: string, destination: string, expected: Tree, created = false) {
  if (!created) mkdirSync(destination)
  for (const record of expected.files) {
    const path = join(destination, safeRelativePath(record.path))
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, readFrozenFile(source, record), { flag: 'wx', mode: Number.parseInt(record.mode, 8) })
    chmodSync(path, Number.parseInt(record.mode, 8))
  }
  const depth = (name: string) => name === '.' ? 0 : name.split('/').length
  for (const directory of [...expected.directories].sort((a, b) => depth(b.path) - depth(a.path))) {
    const path = directory.path === '.' ? destination : join(destination, safeRelativePath(directory.path))
    if (!lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`frozen directory missing: ${directory.path}`)
    chmodSync(path, Number.parseInt(directory.mode, 8))
  }
}

function removeNewTree(path: string) {
  if (!lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`cleanup target is not the newly created directory: ${path}`)
  const pending = [path]
  while (pending.length) {
    const folder = pending.pop()!
    chmodSync(folder, (lstatSync(folder).mode & 0o7777) | 0o700)
    for (const entry of readdirSync(folder, { withFileTypes: true })) if (entry.isDirectory()) pending.push(join(folder, entry.name))
  }
  rmSync(path, { recursive: true })
}

export function verificationWorkspace(source: string, destination: string) {
  const before = snapshotMount(source)
  if (digest(readFileSync(sentinel)) !== bootstrapDigest) throw new Error('verification bootstrap sentinel differs from the locked content')
  const existing = before.files.find(row => row.path === '.env')
  if (lstatSync(join(source, '.env'), { throwIfNoEntry: false })?.isDirectory() || existing && existing.sha256 !== bootstrapDigest) {
    throw new Error('Candidate workspace .env is not the controlled comment-only sentinel')
  }
  destination = resolve(destination)
  mkdirSync(dirname(destination), { recursive: true })
  mkdirSync(destination)
  try {
    copyTree(source, destination, { ...before, files: before.files.filter(row => row.path !== '.env') }, true)
    const mode = lstatSync(destination).mode & 0o7777
    chmodSync(destination, mode | 0o200)
    try {
      const target = join(destination, '.env')
      copyFileSync(sentinel, target, constants.COPYFILE_EXCL)
      chmodSync(target, lstatSync(sentinel).mode & 0o7777)
    } finally { chmodSync(destination, mode) }
    if (!isDeepStrictEqual(snapshotMount(source), before)) throw new Error('workspace changed during verification; retry')
    return snapshotMount(destination).tree_sha256
  } catch (error) { removeNewTree(destination); throw error }
}

function checkFreezeInputs(root: string, repo: string, mounts: ReturnType<typeof trees>) {
  const env = join(root, 'workspace/.env')
  const info = lstatSync(env, { throwIfNoEntry: false })
  if (info && (!info.isFile() || !readFileSync(env).equals(readFileSync(sentinel)))) {
    throw new Error('Candidate workspace .env is not the controlled comment-only sentinel')
  }
  const location = relative(repo, root)
  if (isAbsolute(location) || location === '..' || location.startsWith('../')) return
  const files = names.flatMap(name => mounts[name].files.map(record => join(location, name, record.path)))
  const result = spawnSync('git', ['-C', repo, 'check-ignore', '--no-index', '-z', '--stdin'],
    { input: files.join('\0') + '\0', timeout: 20_000, maxBuffer: 48 * 1024 * 1024 })
  if (result.error || result.status !== 0 && result.status !== 1) throw new Error('cannot verify Candidate files against Git ignore rules')
  if (result.stdout.length) throw new Error('Candidate includes Git-ignored files; review before freezing')
}

function capture(contract: Record<string, any>, repo: string) {
  const root: string = contract.candidate_root, location = relative(repo, root)
  const reference = isAbsolute(location) || location === '..' || location.startsWith('../') ? root : location
  const frozen = join(dirname(dirname(root)), 'snapshots/frozen-sources')
  const identity = { schema_version: '1.0', source_id: contract.source_id, agent_id: contract.agent_id, source_candidate_root: reference }
  const verify = (path: string) => {
    const absolute = resolve(path), file = join(absolute, 'snapshot.json')
    if (dirname(absolute) !== frozen || !basename(absolute).startsWith('fr-') || !lstatSync(absolute, { throwIfNoEntry: false })?.isDirectory()
      || !lstatSync(file, { throwIfNoEntry: false })?.isFile()) throw new Error('frozen source must be a direct directory under selected Experiment')
    const manifest = strictJson(file, 64 * 1024 * 1024)
    if (Object.entries({ ...identity, freeze_id: basename(absolute) }).some(([key, value]) => manifest[key] !== value)) throw new Error('frozen source identity mismatch')
    if (!isDeepStrictEqual(trees(absolute), manifest.mount_snapshots)) throw new Error('frozen source bytes or file modes drifted')
    return { path: absolute, mounts: manifest.mount_snapshots as Record<typeof names[number], Tree> }
  }
  return { root, frozen, identity, verify }
}

function freeze(captureState: ReturnType<typeof capture>, repo: string) {
  const { root, frozen, identity } = captureState, mounts = trees(root), id = `fr-${randomUUID()}`
  checkFreezeInputs(root, repo, mounts)
  const temporary = join(frozen, `.tmp-${id}`), final = join(frozen, id)
  mkdirSync(frozen, { recursive: true })
  mkdirSync(temporary)
  try {
    for (const name of names) copyTree(join(root, name), join(temporary, name), mounts[name])
    if (!isDeepStrictEqual(trees(temporary), mounts) || !isDeepStrictEqual(trees(root), mounts)) throw new Error('Candidate changed during materialization; retry')
    writeFileSync(join(temporary, 'snapshot.json'), JSON.stringify({ ...identity, freeze_id: id,
      created_at: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'), mount_snapshots: mounts,
      scope: 'materialized Candidate source only; not an evaluated baseline or Release' }, null, 2) + '\n', { flag: 'wx' })
    renameSync(temporary, final)
    return final
  } catch (error) { removeNewTree(temporary); throw error }
}

function restore(root: string, { path, mounts }: ReturnType<ReturnType<typeof capture>['verify']>) {
  if (lstatSync(root, { throwIfNoEntry: false })) throw new Error('restore refuses to overwrite an existing Candidate root')
  mkdirSync(dirname(root), { recursive: true })
  mkdirSync(root)
  try {
    for (const name of names) copyTree(join(path, name), join(root, name), mounts[name])
    if (!isDeepStrictEqual(trees(root), mounts)) throw new Error('restored bytes differ from frozen source')
    return root
  } catch (error) { removeNewTree(root); throw error }
}

function main() {
  const { values, positionals: [command, path, mount, ...extra] } = parseArgs({ allowPositionals: true,
    options: { source: { type: 'string' }, help: { type: 'boolean' } } })
  if (values.help) return '用法：mutation-receipt.mts [--source SOURCE] digest|verification-workspace|freeze|frozen-digest|restore [路径] [挂载名]'
  if (extra.length || !['digest', 'verification-workspace', 'freeze', 'frozen-digest', 'restore'].includes(command)
    || command !== 'freeze' && !path || command !== 'frozen-digest' && mount) throw new Error('未知命令或缺少规范路径')
  const repo = assetRoot(), contract = resolveSource(values.source ?? '', { repo, requireAssets: !['restore', 'frozen-digest'].includes(command) })
  const state = capture(contract, repo)
  if (command === 'digest') {
    if (!names.some(name => join(state.root, name) === resolve(path))) throw new Error('only the three exact selected DSH mount sources are allowed')
    return snapshotMount(path).tree_sha256
  }
  if (command === 'verification-workspace') return verificationWorkspace(contract.workspace, path)
  if (command === 'freeze') return freeze(state, repo)
  const recorded = state.verify(path)
  if (command === 'restore') return restore(state.root, recorded)
  if (!names.some(name => name === mount)) throw new Error('invalid frozen mount')
  return recorded.mounts[mount as typeof names[number]].tree_sha256
}

if (import.meta.main) {
  try { console.log(main())
  } catch (error) {
    console.error(`candidate source failed: ${(error as Error).message}`)
    process.exitCode = 1
  }
}
