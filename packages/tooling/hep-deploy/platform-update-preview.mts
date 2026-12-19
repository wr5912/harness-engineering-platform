import { lstatSync, readlinkSync, writeFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { managerHome } from '../../host/hep-context/contracts/manager-home.ts'
import { workspaceLocalPath } from '../../host/hep-context/contracts/paths.ts'
import { bundlePaths } from './bundle-layout.mts'
import { run } from './fsutil.mts'
import { offlineManifestByteLimit, readManifest, sha256File, type FileEntry } from './manifest.mts'
import type { verifyPlatformUpdate } from './platform-update-manifest.mts'

export const inventoryName = 'files.json'
export const managerSeedPaths = ['AGENTS.md', 'profiles', 'skills'] as const
export type UpdateScope = 'program' | 'managerHome'
export type UpdateChange = { scope: UpdateScope; path: string; before: FileEntry | null; after: FileEntry | null }

export function scopedPath(path: unknown): path is string {
  return typeof path === 'string' && !isAbsolute(path) && !/[\\\u0000]/.test(path)
    && path.split('/').every(segment => segment && segment !== '.' && segment !== '..' && segment !== '.git')
}

function inventoryMap(files: FileEntry[]) {
  const result = new Map<string, FileEntry>()
  for (const entry of files) {
    if (!validUpdateFile(entry) || result.has(entry.path)) throw new Error('平台升级文件清单包含重复路径或无效内容标识')
    result.set(entry.path, entry)
  }
  return result
}

export function validUpdateFile(entry: FileEntry) {
  return scopedPath(entry?.path) && (entry.type === 'file'
    ? typeof entry.sha256 === 'string' && /^[0-9a-f]{64}$/.test(entry.sha256)
      && Number.isInteger(entry.mode) && entry.mode! >= 0 && entry.mode! <= 0o777
    : entry.type === 'symlink' && typeof entry.target === 'string' && !!entry.target
      && !isAbsolute(entry.target) && !/[\\\u0000]/.test(entry.target))
}

export function writeUpdateInventory(root: string, files: FileEntry[]) {
  inventoryMap(files)
  const content = JSON.stringify(files) + '\n'
  if (Buffer.byteLength(content) >= offlineManifestByteLimit) throw new Error('平台升级文件清单超出长度上限')
  writeFileSync(join(root, inventoryName), content, { flag: 'wx', mode: 0o600 })
}

export function readUpdateInventory(archive: string): FileEntry[] {
  const content = run('tar', ['-xOzf', archive, './' + inventoryName], { timeout: 0 })
  const files = JSON.parse(content) as FileEntry[]
  if (!Array.isArray(files) || !files.length) throw new Error('平台升级制品缺少文件清单')
  inventoryMap(files)
  return files
}

const within = (path: string, directory: string) => path === directory || path.startsWith(directory + '/')
const managerSeed = (path: string) => managerSeedPaths.some(root => within(path, root))
export const programUpdatePath = (path: string) => scopedPath(path)
  && !['.hep/state', '.hep/toolchain', '.tmp'].some(root => within(path, root))

function baselineSlice(files: FileEntry[], directory: string, include: (path: string) => boolean) {
  const prefix = directory + '/'
  return files.filter(entry => entry.path.startsWith(prefix)).map(entry => ({ ...entry, path: entry.path.slice(prefix.length) }))
    .filter(entry => include(entry.path))
}

export function matches(actual: FileEntry | null | undefined, expected: FileEntry | null | undefined) {
  return actual?.type === expected?.type && actual?.mode === expected?.mode
    && actual?.sha256 === expected?.sha256 && actual?.target === expected?.target
}

export function observed(root: string, path: string): FileEntry | 'occupied' | undefined {
  const parts = path.split('/')
  let parent = root
  for (const part of parts.slice(0, -1)) {
    parent = join(parent, part)
    const entry = lstatSync(parent, { throwIfNoEntry: false })
    if (!entry) return
    if (!entry.isDirectory()) return 'occupied'
  }
  const leaf = join(root, path), entry = lstatSync(leaf, { throwIfNoEntry: false })
  if (!entry) return
  if (entry.isSymbolicLink()) return { path, type: 'symlink', target: readlinkSync(leaf) }
  if (!entry.isFile()) return 'occupied'
  return { path, type: 'file', mode: entry.mode & 0o777, sha256: sha256File(leaf) }
}

function previewAssets(scope: UpdateScope, root: string, baseline: FileEntry[], candidate: FileEntry[], include: (path: string) => boolean) {
  const before = inventoryMap(baseline), after = inventoryMap(candidate)
  if (candidate.some(entry => !include(entry.path))) throw new Error('平台升级文件超出组件目录')
  const changes: UpdateChange[] = [], conflicts: string[] = []
  for (const path of [...new Set([...before.keys(), ...after.keys()])].sort()) {
    const previous = before.get(path), next = after.get(path)
    if (matches(previous, next)) continue
    const current = observed(root, path)
    if (current !== 'occupied' && matches(current, next)) continue
    if (current === 'occupied' || !matches(current, previous)) conflicts.push(path)
    else changes.push({ scope, path, before: previous ?? null, after: next ?? null })
  }
  return { changes, conflicts }
}

export function planPlatformAssets(media: string, verified: ReturnType<typeof verifyPlatformUpdate>, program: string, data: string) {
  const installed = readManifest(workspaceLocalPath(program, 'installation.json'))
  if (installed.package.commit !== verified.programCommit) throw new Error('当前程序提交与已安装文件清单不符')
  const read = (component: keyof typeof verified.components) => readUpdateInventory(join(media, verified.components[component].archive))
  const inventories = { program: read('program'), platformPlugins: read('platformPlugins'), managerHome: read('managerHome') }
  const programPlan = previewAssets('program', program, baselineSlice(installed.files, bundlePaths.program, programUpdatePath),
    [...inventories.program, ...inventories.platformPlugins], programUpdatePath)
  const managerPlan = previewAssets('managerHome', managerHome(data), baselineSlice(installed.files, bundlePaths.managerHome, managerSeed),
    inventories.managerHome, managerSeed)
  const preview = { status: programPlan.conflicts.length ? 'conflict' : 'ready',
    program: { changes: programPlan.changes.map(item => item.path), conflicts: programPlan.conflicts },
    managerHome: { changes: managerPlan.changes.map(item => item.path), preserveLocal: managerPlan.conflicts } }
  return { preview, installed, inventories, changes: [...programPlan.changes, ...managerPlan.changes] }
}

export function previewPlatformUpdate(media: string, verified: ReturnType<typeof verifyPlatformUpdate>, program: string, data: string) {
  return { ...verified, preview: planPlatformAssets(media, verified, program, data).preview }
}
