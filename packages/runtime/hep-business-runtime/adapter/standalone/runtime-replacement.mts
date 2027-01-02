import { closeSync, copyFileSync, fsyncSync, linkSync, lstatSync, mkdirSync, mkdtempSync,
  openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { openConfigLock, tryConfigLock } from '../../../../host/hep-context/contracts/config-lock.ts'
import { ensureDirectory } from '../../../../host/hep-context/contracts/directory-layout.ts'
import { standaloneRuntimeAdapterPath } from '../standalone-runtime-adapter.mts'
import { standaloneSdkAdapterPath } from '../standalone-sdk-adapter.mts'
import updateProtocol from './runtime-update-protocol.json' with { type: 'json' }

export { updateProtocol as standaloneRuntimeUpdateProtocol }

const updates = 'state/runtime-updates'
const pending = updates + '/pending.json'
export const standaloneRuntimeProgram = 'runtime/dsh-dev.mjs'
const runtimePaths = new Set(['dsh-dev', 'runtime/node/bin/node', standaloneRuntimeProgram,
  'runtime/runtime-environment.mts', standaloneRuntimeAdapterPath, standaloneSdkAdapterPath,
  'config/README.md', 'manifest.json', 'SHA256SUMS'])

type ReplacementPhase = 'prepared' | 'applying' | 'restored'
type Replacement = { version: number; phase: ReplacementPhase; backup: string; staged: string;
  paths: string[]; original: string[]; directories: string[] }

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

function preserve(source: string, target: string, link: boolean) {
  const entry = lstatSync(source, { throwIfNoEntry: false })
  if (!entry) return false
  if (!entry.isFile() || realpathSync(source) !== source) throw new Error('独立运行器更新路径须为实体文件：' + source)
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
  if (link) linkSync(source, target)
  else copyFileSync(source, target)
  return true
}

function validate(value: Replacement) {
  if (!value || value.version !== updateProtocol.version || !['prepared', 'applying', 'restored'].includes(value.phase)
    || !/^update-[a-zA-Z0-9]+$/.test(value.backup)
    || !/^operation-agent-runtime-[a-zA-Z0-9]+$/.test(value.staged) || !Array.isArray(value.paths)
    || new Set(value.paths).size !== value.paths.length || !value.paths.includes('manifest.json')
    || !value.paths.every(path => runtimePaths.has(path)) || !Array.isArray(value.original)
    || !value.original.includes('manifest.json') || !value.original.includes(standaloneRuntimeProgram)
    || !value.original.every(path => value.paths.includes(path))
    || !Array.isArray(value.directories) || !value.directories.every(path => value.original.includes(path)
      && [standaloneRuntimeAdapterPath, standaloneSdkAdapterPath].includes(path))) {
    throw new Error('独立运行器更新回执无效')
  }
  return value
}

function readReplacement(root: string) {
  const journal = join(root, pending)
  const entry = lstatSync(journal, { throwIfNoEntry: false })
  if (!entry) return undefined
  if (!entry.isFile() || realpathSync(journal) !== journal) throw new Error('独立运行器更新回执须为实体文件')
  return validate(JSON.parse(readFileSync(journal, 'utf8')))
}

function writeReplacement(root: string, record: Replacement) {
  const directory = join(root, updates)
  const journal = join(directory, record.backup, '.pending.json')
  rmSync(journal, { force: true })
  writeFileSync(journal, JSON.stringify(record) + '\n', { mode: 0o600, flag: 'wx' })
  syncPath(journal)
  renameSync(journal, join(root, pending))
  syncPath(directory)
}

export function startRuntimeReplacement(root: string) {
  const record = readReplacement(root)
  if (record?.phase !== 'prepared') throw new Error('独立运行器未完成刷新准备')
  writeReplacement(root, { ...record, phase: 'applying' })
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
  try {
    const directories = paths.filter(path => lstatSync(join(root, path), { throwIfNoEntry: false })?.isDirectory())
    const files = paths.filter(path => !directories.includes(path)
      && preserve(join(root, path), join(backup, path), path === 'runtime/node/bin/node'))
    const record = validate({ version: updateProtocol.version, phase: 'prepared', backup: basename(backup), staged: basename(staged),
      paths, original: [...files, ...directories], directories })
    syncTree(backup)
    writeReplacement(root, record)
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
  const record = readReplacement(root)
  if (!record) return false
  const backup = join(root, updates, record.backup)
  if (!lstatSync(backup, { throwIfNoEntry: false })?.isDirectory() || realpathSync(backup) !== backup) throw new Error('缺少独立运行器更新回退资料')
  const directory = ensureDirectory(root, 'state/.tmp/work', 'standalone')
  const staging = join(backup, '.restore')
  rmSync(staging, { recursive: true, force: true })
  mkdirSync(staging, { mode: 0o700 })
  try {
    const restoring = record.phase === 'applying'
    const paths = restoring ? record.paths.filter(path => path !== standaloneRuntimeProgram) : []
    const files = [...paths, standaloneRuntimeProgram].filter(path => record.original.includes(path) && !record.directories.includes(path))
    for (const path of files) {
      if (!preserve(join(backup, path), join(staging, path), true)) throw new Error('独立运行器更新回退资料不完整：' + path)
    }
    for (const path of paths) {
      if (record.directories.includes(path)) restoreRuntimeDirectory(root, backup, path)
      else if (record.original.includes(path)) publishRuntimeReplacement(root, staging, path)
      else removeNewRuntimePath(root, path)
    }
    // 切回前代入口后，重入只需完成入口恢复。
    if (restoring) writeReplacement(root, { ...record, phase: 'restored' })
    publishRuntimeReplacement(root, staging, standaloneRuntimeProgram)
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
