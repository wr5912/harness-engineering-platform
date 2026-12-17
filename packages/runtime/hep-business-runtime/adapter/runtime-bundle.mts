import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, readdirSync, renameSync, rmSync, symlinkSync, unlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { collectEntries, sha256File, sha256Text, verifyEntries, type FileEntry } from '@harness-engineering-platform/hep-deploy/manifest'
import { copyBusinessArtifact } from '@harness-engineering-platform/hep-deploy/agent-artifacts'
import { runtimeBundleDirectory, runtimePackageSourceContract } from './instance-assets.ts'
import { dataPath } from '../../../host/hep-assets/contracts/asset-files.ts'
import { workspaceScratchDirectory } from '../../../host/hep-context/contracts/paths.ts'
import { businessRuntimePackages, nativeBusinessRuntimeEntry } from '../contracts/boot.ts'
import { businessRuntimeV1PackageFiles } from './runtime-package-layout.mts'

const imageModules = '/opt/dsh-standalone/dependencies/node_modules'
const imageModulesEntry: FileEntry = { path: 'node_modules', type: 'symlink', target: imageModules }
const packageFiles = {
  host: ['package.json', 'dist/runtime.js'],
  control: ['package.json', 'dist/contracts.js', 'dist/core.js', 'dist/dsh-adapter.js', 'dist/runtime.js'],
  feedback: ['package.json', 'dist/client.js', 'dist/runtime.js'],
}
export const legacyBusinessRuntimeEntry = 'business/host/dist/runtime.js'
const regularFile = (path: string) => lstatSync(path, { throwIfNoEntry: false })?.isFile()

export function businessRuntimeEntry(root: string, source: 'current' | 'fixed' = 'current') {
  const manifest = businessRuntimeManifest(nativeBusinessRuntimeEntry)
  const marker = join(root, 'business/runtime-layout.json')
  const layout = lstatSync(marker, { throwIfNoEntry: false })
  if (layout || source === 'current') {
    if (!layout?.isFile()) throw new Error('独立业务 Runtime 装配声明缺失或无效')
    const { schemaVersion, layout: mode } = JSON.parse(readFileSync(marker, 'utf8'))
    if (schemaVersion !== 1 || mode !== 'independent-packages') throw new Error('独立业务 Runtime 装配声明无效')
  }
  const entry = layout || regularFile(join(root, manifest)) ? nativeBusinessRuntimeEntry : legacyBusinessRuntimeEntry
  for (const path of [businessRuntimeManifest(entry), entry]) if (!regularFile(join(root, path))) {
    throw Error(source === 'current' ? `当前业务 Runtime 缺少独立包制品 ${path}` : `固定业务 Runtime 缺少已选制品 ${path}`)
  }
  return entry
}

export function businessRuntimeManifest(entry: string) {
  return join(dirname(dirname(entry)), 'package.json')
}

function selectedPackagePaths(root: string, entry: string, selection: { control: boolean; feedback: boolean }) {
  if (entry === legacyBusinessRuntimeEntry) return Object.entries(packageFiles).flatMap(([name, files]) =>
    name === 'host' || selection[name as 'control' | 'feedback'] ? files.map(file => `business/${name}/${file}`) : [])
  const selected: (keyof typeof businessRuntimeV1PackageFiles)[] = ['host']
  if (selection.control) selected.push('control')
  if (selection.feedback) selected.push('feedback', 'client')
  return selected.flatMap(name => nativePackagePaths(root, name))
}

function nativePackagePaths(root: string, role: keyof typeof businessRuntimeV1PackageFiles) {
  const packageName = businessRuntimePackages[role]
  const prefix = `business/packages/${packageName}`
  const manifest = dataPath(root, prefix + '/package.json')
  const files = ['package.json', ...businessRuntimeV1PackageFiles[role]]
  const contract = regularFile(manifest) && runtimePackageSourceContract(packageName, manifest)
  if (contract) files.push(contract)
  return files.map(file => prefix + '/' + file)
}
const mcpFiles = ['business/package.json', 'business/mcp-manager.js', 'lib/mcp-manager.js']
const bundleDigest = (entries: FileEntry[]) => sha256Text(JSON.stringify(entries.map(entry => [entry.type, entry.path, entry.type === 'file' ? entry.sha256 : entry.target, entry.mode ?? null])))

export function runtimeBundleRoot(dataRoot: string, digest: string) {
  if (!/^[0-9a-f]{64}$/.test(digest)) throw new Error('实例 Runtime 包摘要无效')
  return dataPath(dataRoot, runtimeBundleDirectory + '/' + digest)
}

export function verifiedRuntimeBundleRoot(dataRoot: string, digest?: string) {
  if (!digest || digest === 'current') return undefined
  const root = runtimeBundleRoot(dataRoot, digest)
  if (!lstatSync(root, { throwIfNoEntry: false })?.isDirectory() || bundleDigest(collectEntries(root)) !== digest) {
    throw new Error('已固定的实例 Runtime 包丢失或摘要改变')
  }
  return root
}

export function stageManagedRuntimeLinks(dataRoot: string): string[] {
  const store = dataPath(dataRoot, runtimeBundleDirectory)
  const status = lstatSync(store, { throwIfNoEntry: false })
  if (!status) return []
  if (!status.isDirectory()) throw new Error('固定实例 Runtime 制品库不是普通目录')
  const digests = readdirSync(store, { withFileTypes: true }).filter(entry => entry.isDirectory() && /^[a-f0-9]{64}$/.test(entry.name))
    .map(entry => entry.name).sort()
  const entries = digests.flatMap(digest => {
    const link = join(runtimeBundleRoot(dataRoot, digest), imageModulesEntry.path)
    if (!lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink() || readlinkSync(link) !== imageModules) return []
    verifiedRuntimeBundleRoot(dataRoot, digest)
    return [{ digest, link }]
  })
  for (const { link } of entries) unlinkSync(link)
  return entries.map(({ digest }) => digest)
}

function portableRuntimeBundleLink(dataRoot: string, digest: string) {
  const root = runtimeBundleRoot(dataRoot, digest), link = join(root, imageModulesEntry.path)
  if (!lstatSync(root, { throwIfNoEntry: false })?.isDirectory() || lstatSync(link, { throwIfNoEntry: false })) {
    throw new Error('安装包固定 Runtime 缺失或已含运行时依赖路径')
  }
  const entries = [...collectEntries(root), imageModulesEntry].sort((left, right) => left.path.localeCompare(right.path))
  if (bundleDigest(entries) !== digest) throw new Error('安装包固定 Runtime 摘要不符')
  return link
}

function portableRuntimeBundleDigests(dataRoot: string, value: unknown): string[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string' || !/^[a-f0-9]{64}$/.test(item))
    || new Set(value).size !== value.length) throw new Error('安装包固定 Runtime 链接清单无效')
  if (value.length && !lstatSync(dataRoot, { throwIfNoEntry: false })?.isDirectory()) throw new Error('安装包固定 Runtime 数据根无效')
  return value
}

export function inspectManagedRuntimeLinks(dataRoot: string, value: unknown): string[] {
  const digests = portableRuntimeBundleDigests(dataRoot, value)
  for (const digest of digests) portableRuntimeBundleLink(dataRoot, digest)
  return digests
}

export function restoreManagedRuntimeLinks(dataRoot: string, digests: string[]) {
  const paths = portableRuntimeBundleDigests(dataRoot, digests).flatMap(digest => {
    const link = join(runtimeBundleRoot(dataRoot, digest), imageModulesEntry.path)
    if (lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink() && readlinkSync(link) === imageModules) {
      verifiedRuntimeBundleRoot(dataRoot, digest)
      return []
    }
    return [portableRuntimeBundleLink(dataRoot, digest)]
  })
  for (const link of paths) symlinkSync(imageModules, link)
}

function publishBundle(dataRoot: string, root: string, entries: FileEntry[], sources: Map<string, string>, verify: (directory: string) => void) {
  mkdirSync(dirname(root), { recursive: true })
  const stage = mkdtempSync(join(workspaceScratchDirectory(dataRoot, 'work'), 'operation-runtime-bundle-'))
  try {
    for (const entry of entries) {
      const target = join(stage, entry.path)
      const parents = entry.path.split('/').slice(0, -1)
      let parent = stage
      for (const name of parents) { parent = join(parent, name); mkdirSync(parent, { recursive: true }); chmodSync(parent, 0o755) }
      if (entry.type === 'symlink') symlinkSync(imageModules, target)
      else copyBusinessArtifact({ path: entry.path, inline: target, sha256: entry.sha256! }, sources.get(entry.path)!, target, 0o644, stage)
    }
    chmodSync(stage, 0o755)
    verify(stage)
    try { renameSync(stage, root) }
    catch (error) {
      if (!['EEXIST', 'ENOTEMPTY'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
      verify(root)
    }
  } finally { rmSync(stage, { recursive: true, force: true }) }
}

export function bindRuntimeBundle(dataRoot: string, pluginRoot: string, selection: { control: boolean; feedback: boolean; mcp: boolean },
  previous?: string, materialize = false, expected?: string) {
  const retained = verifiedRuntimeBundleRoot(dataRoot, previous)
  const runtimeEntry = businessRuntimeEntry(retained ?? pluginRoot, retained ? 'fixed' : 'current')
  const paths = selectedPackagePaths(retained ?? pluginRoot, runtimeEntry, selection)
  if (selection.mcp) paths.push(...mcpFiles)
  if (retained) {
    const missing = paths.find(path => !regularFile(dataPath(retained, path)))
    if (missing) throw new Error('固定实例 Runtime 缺少已选制品 ' + missing)
    if (expected !== undefined && expected !== previous) throw new Error('实例 Runtime 包与预览不一致，请重新预览')
    return { sha256: previous!, root: retained }
  }
  return bindRuntimeFiles(dataRoot, pluginRoot, paths, selection.mcp || runtimeEntry === nativeBusinessRuntimeEntry, materialize, expected)
}

export function bindSdkControlBundle(dataRoot: string, pluginRoot: string, previous?: string) {
  const retained = verifiedRuntimeBundleRoot(dataRoot, previous)
  const paths = nativePackagePaths(retained ?? pluginRoot, 'control')
  if (retained) {
    const entries = collectEntries(retained)
    if (entries.length !== paths.length || entries.some(entry => entry.type !== 'file' || !paths.includes(entry.path))) {
      throw new Error('固定 SDK 控制包缺少已核对的 R02 制品')
    }
  }
  const bundle = retained ? { sha256: previous!, root: retained } : bindRuntimeFiles(dataRoot, pluginRoot, paths, false, true)
  return { sha256: bundle.sha256, root: dataPath(bundle.root, `business/packages/${businessRuntimePackages.control}`) }
}

function bindRuntimeFiles(dataRoot: string, pluginRoot: string, paths: string[], includeImageModules: boolean, materialize: boolean, expected?: string) {
  const sources = new Map<string, string>()
  const entries: FileEntry[] = paths.map(path => {
    const source = dataPath(pluginRoot, path)
    if (!regularFile(source)) throw new Error('实例 Runtime 缺少已选制品 ' + path)
    sources.set(path, source)
    return { path, type: 'file', sha256: sha256File(source), mode: 0o644 }
  })
  if (includeImageModules) entries.push(imageModulesEntry)
  entries.sort((a, b) => a.path.localeCompare(b.path))
  const sha256 = bundleDigest(entries), root = runtimeBundleRoot(dataRoot, sha256)
  if (expected !== undefined && expected !== sha256) throw new Error('实例 Runtime 包与预览不一致，请重新预览')
  const verify = (directory: string) => {
    if (!lstatSync(directory).isDirectory() || verifyEntries(directory, entries).length) throw new Error('实例 Runtime 包文件或摘要不符')
  }
  if (lstatSync(root, { throwIfNoEntry: false })) verify(root)
  else if (materialize) publishBundle(dataRoot, root, entries, sources, verify)
  return { sha256, root }
}
