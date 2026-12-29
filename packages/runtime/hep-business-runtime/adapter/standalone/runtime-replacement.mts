import { closeSync, cpSync, fsyncSync, linkSync, lstatSync, mkdirSync, mkdtempSync,
  openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { openConfigLock, tryConfigLock } from '../../../../host/hep-context/contracts/config-lock.ts'
import { ensureDirectory } from '../../../../host/hep-context/contracts/directory-layout.ts'
import { standaloneRuntimeAdapterPath } from '../standalone-runtime-adapter.mts'
import { standaloneSdkAdapterPath } from '../standalone-sdk-adapter.mts'

const updates = 'state/runtime-updates'
const pending = updates + '/pending.json'
const runtimePaths = new Set(['dsh-dev', 'runtime/node/bin/node', 'runtime/dsh-dev.mjs',
  'runtime/runtime-environment.mts', standaloneRuntimeAdapterPath, standaloneSdkAdapterPath,
  'config/README.md', 'config/deployment.env', 'manifest.json', 'SHA256SUMS'])

type Replacement = { backup: string; staged: string; paths: string[]; original: string[] }

function syncPath(path: string) {
  const fd = openSync(path, 'r')
  try { fsyncSync(fd) } finally { closeSync(fd) }
}

function syncTree(path: string) {
  const entry = lstatSync(path)
  if (entry.isSymbolicLink()) return
  if (entry.isDirectory()) for (const name of readdirSync(path)) syncTree(join(path, name))
  syncPath(path)
}

function preserve(source: string, target: string, path: string) {
  const entry = lstatSync(source, { throwIfNoEntry: false })
  if (!entry) return false
  if (realpathSync(source) !== source) throw new Error('独立运行器更新路径须为实体文件或目录：' + source)
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
  if (!entry.isDirectory() && !entry.isFile()) throw new Error('独立运行器更新路径须为实体文件或目录：' + source)
  if (path === 'runtime/node/bin/node') linkSync(source, target)
  else cpSync(source, target, { recursive: true, verbatimSymlinks: true })
  return true
}

function validate(value: Replacement) {
  if (!value || !/^update-[a-zA-Z0-9]+$/.test(value.backup)
    || !/^operation-agent-runtime-[a-zA-Z0-9]+$/.test(value.staged) || !Array.isArray(value.paths)
    || new Set(value.paths).size !== value.paths.length || !value.paths.includes('manifest.json')
    || !value.paths.every(path => runtimePaths.has(path)) || !Array.isArray(value.original)
    || !value.original.includes('manifest.json') || !value.original.every(path => value.paths.includes(path))) {
    throw new Error('独立运行器更新回执无效')
  }
  return value
}

export function withStandalonePackageLocks<T>(root: string, action: () => T): T {
  mkdirSync(join(root, 'state'), { recursive: true, mode: 0o700 })
  const directory = ensureDirectory(root, 'state', 'standalone')
  const lock = openConfigLock(join(directory, 'package-update.lock'))
  try {
    if (!tryConfigLock(lock)) throw new Error('当前独立包正在更新')
    const instance = openConfigLock(join(directory, 'instance.lock'))
    try {
      if (!tryConfigLock(instance)) throw new Error('当前实例正在执行运维操作')
      return action()
    } finally { closeSync(instance) }
  } finally { closeSync(lock) }
}

export function beginRuntimeReplacement(root: string, staged: string, paths: string[]) {
  const directory = ensureDirectory(root, updates, 'standalone')
  syncPath(dirname(directory))
  const backup = mkdtempSync(join(directory, 'update-'))
  const journal = join(backup, '.pending.json')
  try {
    const original = paths.filter(path => preserve(join(root, path), join(backup, path), path))
    const record = validate({ backup: basename(backup), staged: basename(staged), paths, original })
    writeFileSync(journal, JSON.stringify(record) + '\n', { mode: 0o600, flag: 'wx' })
    syncTree(backup)
    renameSync(journal, join(root, pending))
    syncPath(directory)
    return backup
  } catch (error) {
    if (!lstatSync(join(root, pending), { throwIfNoEntry: false })) rmSync(backup, { recursive: true, force: true })
    throw error
  }
}

export function publishRuntimeReplacement(root: string, staged: string, relative: string) {
  const destination = join(root, relative)
  const source = join(staged, relative)
  const parent = dirname(destination)
  if (!lstatSync(parent).isDirectory() || realpathSync(parent) !== parent) throw new Error('独立运行器更新目录须为实体目录')
  syncTree(source)
  if (lstatSync(destination, { throwIfNoEntry: false })?.isDirectory()) {
    rmSync(destination, { recursive: true })
  }
  renameSync(source, destination)
  syncPath(parent)
}

function removeNewRuntimePath(root: string, path: string) {
  const target = join(root, path)
  if (!lstatSync(target, { throwIfNoEntry: false })) return
  if (realpathSync(dirname(target)) !== dirname(target)) throw new Error('独立运行器更新目录须为实体目录')
  rmSync(target, { recursive: true, force: true })
  syncPath(dirname(target))
}

export function finishRuntimeReplacement(root: string) {
  rmSync(join(root, pending))
  syncPath(join(root, updates))
}

export function restorePendingRuntimeReplacement(root: string): boolean {
  const journal = join(root, pending)
  if (!lstatSync(journal, { throwIfNoEntry: false })) return false
  if (!lstatSync(journal).isFile() || realpathSync(journal) !== journal) throw new Error('独立运行器更新回执须为实体文件')
  const record = validate(JSON.parse(readFileSync(journal, 'utf8')))
  const backup = join(root, updates, record.backup)
  if (!lstatSync(backup, { throwIfNoEntry: false })?.isDirectory() || realpathSync(backup) !== backup) throw new Error('缺少独立运行器更新回退资料')
  const directory = ensureDirectory(root, 'state/.tmp/work', 'standalone')
  const staging = mkdtempSync(join(directory, 'runtime-recovery-'))
  try {
    for (const path of record.original) {
      if (!preserve(join(backup, path), join(staging, path), path)) throw new Error('独立运行器更新回退资料不完整：' + path)
    }
    for (const path of record.paths) {
      if (record.original.includes(path)) publishRuntimeReplacement(root, staging, path)
      else removeNewRuntimePath(root, path)
    }
    rmSync(join(directory, record.staged), { recursive: true, force: true })
    finishRuntimeReplacement(root)
    rmSync(backup, { recursive: true, force: true })
    return true
  } finally { rmSync(staging, { recursive: true, force: true }) }
}

export function recoverInterruptedStandaloneRuntime(root: string) {
  if (!lstatSync(join(root, pending), { throwIfNoEntry: false })) return false
  return withStandalonePackageLocks(root, () => restorePendingRuntimeReplacement(root))
}
