import { closeSync, cpSync, fsyncSync, linkSync, lstatSync, mkdirSync, mkdtempSync,
  openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { openConfigLock, tryConfigLock } from '../../../../host/hep-context/contracts/config-lock.ts'
import { ensureDirectory } from '../../../../host/hep-context/contracts/directory-layout.ts'
import { standaloneRuntimeAdapterPath } from '../standalone-runtime-adapter.mts'
import { standaloneSdkAdapterPath } from '../standalone-sdk-adapter.mts'

const updates = 'state/runtime-updates'
const pending = updates + '/pending.json'
const runtimeProgram = 'runtime/dsh-dev.mjs'
const runtimePaths = new Set(['dsh-dev', 'runtime/node/bin/node', runtimeProgram,
  'runtime/runtime-environment.mts', standaloneRuntimeAdapterPath, standaloneSdkAdapterPath,
  'config/README.md', 'config/deployment.env', 'manifest.json', 'SHA256SUMS'])

type Replacement = { backup: string; staged: string; paths: string[]; original: string[]; directories: string[] }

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
    || !value.original.includes('manifest.json') || !value.original.every(path => value.paths.includes(path))
    || !Array.isArray(value.directories) || !value.directories.every(path => value.original.includes(path)
      && [standaloneRuntimeAdapterPath, standaloneSdkAdapterPath].includes(path))) {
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
    const directories = paths.filter(path => lstatSync(join(root, path), { throwIfNoEntry: false })?.isDirectory())
    const files = paths.filter(path => !directories.includes(path) && preserve(join(root, path), join(backup, path), path))
    const record = validate({ backup: basename(backup), staged: basename(staged), paths, original: [...files, ...directories], directories })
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

export function publishRuntimeReplacement(root: string, staged: string, relative: string, backup?: string) {
  const destination = join(root, relative)
  const source = join(staged, relative)
  const parent = dirname(destination)
  if (!lstatSync(parent).isDirectory() || realpathSync(parent) !== parent) throw new Error('独立运行器更新目录须为实体目录')
  syncTree(source)
  if (lstatSync(destination, { throwIfNoEntry: false })?.isDirectory()) {
    if (!backup) throw new Error('替换独立适配目录需要保留原运行目录')
    const retained = join(backup, relative)
    mkdirSync(dirname(retained), { recursive: true, mode: 0o700 })
    renameSync(destination, retained)
    syncPath(dirname(retained))
    syncPath(backup)
    syncPath(parent)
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

function restoreRuntimeDirectory(root: string, backup: string, path: string) {
  const prior = join(backup, path), target = join(root, path)
  if (!lstatSync(prior, { throwIfNoEntry: false })) {
    if (!lstatSync(target, { throwIfNoEntry: false })?.isDirectory()) throw new Error('缺少独立运行器原适配目录：' + path)
    return
  }
  removeNewRuntimePath(root, path)
  publishRuntimeReplacement(root, backup, path)
  syncPath(dirname(prior))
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
  const staging = join(backup, '.restore')
  rmSync(staging, { recursive: true, force: true })
  mkdirSync(staging, { mode: 0o700 })
  try {
    for (const path of record.original.filter(path => !record.directories.includes(path))) {
      if (!preserve(join(backup, path), join(staging, path), path)) throw new Error('独立运行器更新回退资料不完整：' + path)
    }
    // 保留能接管此次回执的启动代码，直到其他文件全部恢复。
    const paths = record.paths.filter(path => path !== runtimeProgram)
    if (record.paths.includes(runtimeProgram)) paths.push(runtimeProgram)
    for (const path of paths) {
      if (record.directories.includes(path)) restoreRuntimeDirectory(root, backup, path)
      else if (record.original.includes(path)) publishRuntimeReplacement(root, staging, path)
      else removeNewRuntimePath(root, path)
    }
    rmSync(join(directory, record.staged), { recursive: true, force: true })
    finishRuntimeReplacement(root)
    rmSync(backup, { recursive: true, force: true })
    return true
  } finally { rmSync(staging, { recursive: true, force: true }) }
}

export function recoverInterruptedStandaloneRuntime(root: string, { reloadEntrypoint = false } = {}) {
  if (!lstatSync(join(root, pending), { throwIfNoEntry: false })) return false
  const recovered = withStandalonePackageLocks(root, () => restorePendingRuntimeReplacement(root))
  if (recovered && reloadEntrypoint) throw new Error('已恢复中断前的独立运行器，请重新执行命令')
  return recovered
}

export function assertRuntimeReplacementSettled(root: string) {
  if (lstatSync(join(root, pending), { throwIfNoEntry: false })) {
    throw new Error('独立运行器有待恢复的刷新，请重新执行命令')
  }
}
