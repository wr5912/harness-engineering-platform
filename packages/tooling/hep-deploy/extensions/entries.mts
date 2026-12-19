import { readFileSync, readlinkSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { historicalExtensionRegistry } from '../../../host/hep-mcp/contracts/workflow-imports.ts'

export type WorkspaceExtension = { id: string; path?: string; entry?: string | null }
export type WorkspaceExtensionPaths = { id: string; entry: string; output?: string }
type OutputRecords = { records: unknown } | { sourcesFile: string }

function relativeTo(root: string, path: string) {
  const suffix = relative(root, path)
  return !isAbsolute(suffix) && suffix !== '..' && !suffix.startsWith('../')
}

function absoluteFrom(root: string, path: string) {
  return isAbsolute(path) ? path : root + '/' + path
}

function unavailable(error: unknown) {
  return ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')
}

function isFile(path: string) {
  try { return statSync(path, { throwIfNoEntry: false })?.isFile() === true }
  catch (error) { if (unavailable(error)) return false; throw error }
}

function canonicalPath(path: string, hops = 0): string {
  try { return realpathSync.native(path) }
  catch (error) { if (!unavailable(error)) throw error }
  const parent = dirname(path)
  if (parent === path || hops >= 40) throw new Error(`无法解析扩展路径：${path}`)
  let target: string | undefined
  try { target = readlinkSync(path) }
  catch (error) {
    if (!unavailable(error) && (error as NodeJS.ErrnoException).code !== 'EINVAL') throw error
  }
  return target === undefined ? join(canonicalPath(parent, hops), basename(path))
    : canonicalPath(absoluteFrom(parent, target), hops + 1)
}

function relativeEntry(ownerRoot: string, entry: unknown, owner = '数据根') {
  if (typeof entry !== 'string' || !entry || isAbsolute(entry)) throw new Error(`工作区扩展 entry 必须是${owner}内的相对路径`)
  const parts = entry.split('/')
  if (parts.some(part => !part || part === '.' || part === '..' || /[\\:\0]/.test(part))) throw new Error('工作区扩展 entry 路径无效')
  const root = canonicalPath(resolve(ownerRoot))
  const target = resolve(root, entry)
  if (!relativeTo(root, canonicalPath(target))) throw new Error(`工作区扩展 entry 超出${owner}`)
  return target
}

export function resolveWorkspaceExtensionEntry(programRoot: string | undefined, dataRoot: string | undefined, extension: WorkspaceExtension) {
  if (extension.entry != null) {
    if (!dataRoot) throw new Error(`工作区扩展 ${extension.id} 声明了数据入口但缺少数据根`)
    return relativeEntry(dataRoot, extension.entry)
  }
  const root = canonicalPath(resolve(programRoot || process.env.HARNESS_PROGRAM_ROOT || fileURLToPath(new URL('../../../..', import.meta.url))))
  const registry = historicalExtensionRegistry(root)
  if (!registry) throw new Error(`工作区扩展 ${extension.id} 必须声明数据根内的 entry`)
  if (!/^[a-z][a-z0-9-]*$/.test(extension.id)) throw new Error('工作区扩展 ID 无效')
  const entry = Object.hasOwn(registry.entries, extension.id) ? registry.entries[extension.id] : `platform/extensions/${extension.id}/build.mjs`
  return relativeEntry(root, entry, '程序根')
}

function declaration(value: unknown, seen: Set<string>): WorkspaceExtension & { path: string } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('工作区扩展 ID 无效或重复。')
  const { id, path } = value as Record<string, unknown>
  if (typeof id !== 'string' || !/^[a-z][a-z0-9-]*$/.test(id) || id.trim() !== id || seen.has(id)) {
    throw new Error('工作区扩展 ID 无效或重复。')
  }
  seen.add(id)
  if (typeof path !== 'string' || (path !== 'mcp' && !path.startsWith('extensions/')) || path.split('/').includes('..')) {
    throw new Error('工作区扩展必须位于数据根 mcp/ 或 extensions/。')
  }
  return value as WorkspaceExtension & { path: string }
}

function sourceEntries(programRoot: string | undefined, dataRoot: string, declared: unknown): WorkspaceExtensionPaths[] {
  if (!Array.isArray(declared)) throw new Error('workspace.json extensions 必须是列表。')
  const seen = new Set<string>()
  return declared.map(value => {
    const extension = declaration(value, seen)
    const directory = canonicalPath(absoluteFrom(dataRoot, extension.path))
    if (!relativeTo(dataRoot, directory)) throw new Error('工作区扩展缺少平台构建入口或数据路径超出数据根。')
    const entry = resolveWorkspaceExtensionEntry(programRoot, dataRoot, extension)
    if (!isFile(entry)) throw new Error('工作区扩展缺少平台构建入口或数据路径超出数据根。')
    return { id: extension.id, entry: extension.entry == null ? entry : canonicalPath(entry) }
  })
}

export function extensionArtifact(dataRoot: string, outputPath: string, { requireCacheChild = false } = {}) {
  const path = canonicalPath(absoluteFrom(dataRoot, outputPath))
  const roots = ['.hep/state/build-cache', '.hep/state/mcp/build-cache']
  const inCache = roots.map(root => join(dataRoot, root))
    .some(root => relativeTo(root, path) && (!requireCacheChild || root !== path))
  const available = inCache && isFile(join(path, 'plugin.js'))
  return { path, available }
}

function loadOutputRecords(outputs: OutputRecords) {
  if ('records' in outputs) return outputs.records
  try {
    const document = JSON.parse(readFileSync(outputs.sourcesFile, 'utf8'))
    return document?.extensions === undefined ? [] : document.extensions
  }
  catch (error) {
    if (error instanceof SyntaxError || typeof (error as NodeJS.ErrnoException).code === 'string') return []
    throw error
  }
}

function recordedOutput(dataRoot: string, id: string, records: unknown[]): string {
  const matches = records.filter(record => record && typeof record === 'object' && (record as { id?: unknown }).id === id)
  const output = (matches[0] as { output?: unknown } | undefined)?.output
  if (matches.length !== 1 || typeof output !== 'string') {
    throw new Error(`扩展 ${id} 缺少已构建制品记录；请运行 prepare 或重新生成完整安装包。`)
  }
  const artifact = extensionArtifact(dataRoot, output)
  if (!artifact.available) {
    throw new Error(`扩展 ${id} 的编译制品不可用：${artifact.path}；请运行 prepare 或重新生成完整安装包。`)
  }
  return artifact.path
}

export function workspaceExtensionPaths(programRoot: string | undefined, dataRoot: string, declared: unknown, outputs?: OutputRecords) {
  const root = canonicalPath(dataRoot)
  const entries = sourceEntries(programRoot, root, declared)
  if (!outputs || !entries.length) return entries
  const records = loadOutputRecords(outputs)
  if (!Array.isArray(records)) throw new Error('扩展编译制品记录必须是列表；请重新准备平台。')
  return entries.map(entry => ({ ...entry, output: recordedOutput(root, entry.id, records) }))
}
