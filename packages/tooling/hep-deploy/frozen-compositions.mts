import { chmodSync, constants, copyFileSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { createWorkspaceOperation } from '@harness-engineering-platform/hep-context/paths'
import { assertCurrentPublicationSet, currentCompositionVersion, readCompositions, validatedLegacyContract, type Catalog } from '../../host/hep-mcp/contracts/composition-catalog.ts'
import { decodeFrozenLfxBundle, flowChildren } from '@harness-engineering-platform/hep-mcp/lfx-bundle'
import { lfxDigest } from '@harness-engineering-platform/hep-mcp/lfx-bundle-digest'
import type { LfxBundle } from '../../host/hep-mcp/contracts/composition-runtime.ts'
import { assertFrozenAsset, compositionCatalogPath as catalogPath, frozenBundlePath as assetPath, frozenCompositionSourceDirectory,
  frozenObjectStore as objectStore, frozenSourceLockPath as lockPath, frozenSourceLocks as sourceLocks, frozenStoredObject as storedObject,
  frozenRetentionPath, frozenVersionRefs, maxTrackedCompositionBytes as maxTrackedBytes, readFrozenObject, readFrozenSourceLock, retainedFrozenFiles,
  type FrozenVersionRef, type SourceLock } from '../../host/hep-mcp/contracts/lfx-source-lock.ts'
import { dataPath } from '../../host/hep-assets/contracts/asset-files.ts'
import { bundlePaths } from './bundle-layout.mts'
import { run } from './fsutil.mts'
import { sha256File, verifyEntries, type FileEntry, type FrozenCompositionAsset, type Manifest } from './manifest.mts'

const artifactRoot = `${bundlePaths.offline}/lfx-artifacts`
export { frozenCompositionSourceDirectory }
const archiveLockPath = (path: string) => path.startsWith(`${bundlePaths.data}/mcp/compositions/`) && path.endsWith('/bundle.asset.json')
const archiveBundlePattern = /^mcp\/compositions\/[a-z0-9-]{1,80}\/versions\/[a-f0-9]{64}\/(?:bundle(?:\.asset)?\.json|source\.lock\.json)$/
const objectPath = (asset: FrozenCompositionAsset) => `${artifactRoot}/${asset.sha256}.json`

function sameAsset(left: FrozenCompositionAsset, right: FrozenCompositionAsset): boolean {
  return left.id === right.id && left.publishedVersionId === right.publishedVersionId
    && left.flowDigest === right.flowDigest && left.sha256 === right.sha256 && left.bytes === right.bytes
}

function verifyObject(file: string, asset: FrozenCompositionAsset) {
  return decodeFrozenLfxBundle(readFrozenObject(file, asset), asset.flowDigest)
}

function publishOnce(dataRoot: string, target: string, prepare: (temporary: string) => void, verifyExisting: () => void): void {
  const staging = createWorkspaceOperation(dataRoot, 'write', dirname(target))
  const temporary = join(staging, 'content')
  try {
    prepare(temporary)
    try { linkSync(temporary, target) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      verifyExisting()
    }
  } finally { rmSync(staging, { recursive: true, force: true }) }
}

/** 安装介质之外使用既有 artifacts 根。内容地址只追加，旧字节不因重试或并发被覆盖。 */
function saveSourceObject(dataRoot: string, store: string, source: string, asset: FrozenCompositionAsset): string {
  const target = storedObject(store, asset)
  if (lstatSync(target, { throwIfNoEntry: false })) {
    verifyObject(target, asset)
    return target
  }
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
  publishOnce(dataRoot, target, temporary => {
    copyFileSync(source, temporary, constants.COPYFILE_EXCL)
    chmodSync(temporary, 0o400)
    verifyObject(temporary, asset)
  }, () => verifyObject(target, asset))
  return target
}

export function exportFrozenCompositionSource(dataRoot: string, id: string, artifacts?: string) {
  const { catalog } = readCompositions(dataPath(dataRoot, catalogPath))
  const entry = catalog.compositions.find(entry => entry.id === id)
  const flowDigest = entry?.published?.flowDigest, publishedVersionId = entry?.publishedVersionId
  if (!entry || !flowDigest || !publishedVersionId) throw new Error(`没有已发布的冻结组合：${id}`)
  const ref = { id: entry.published?.workflow ?? id, flowDigest, publishedVersionId }
  const from = dataPath(dataRoot, assetPath(ref))
  const path = dataPath(dataRoot, lockPath(ref))
  const store = objectStore(dataRoot, artifacts)
  const existing = readFrozenSourceLock(dataRoot, ref, catalog)
  const info = lstatSync(from, { throwIfNoEntry: false })
  if (!info && existing) {
    const object = storedObject(store, existing.asset)
    verifyObject(object, existing.asset)
    return { lock: path, object, ...existing }
  }
  if (!info?.isFile() || info.size <= maxTrackedBytes) throw new Error(`大于 1 MiB 的冻结组合源文件缺失或类型不符：${id}`)
  const asset = existing?.asset ?? { ...ref, sha256: sha256File(from), bytes: info.size }
  const mode = info.mode & 0o777
  if (existing && existing.mode !== mode) throw new Error(`冻结组合源文件权限与锁不符：${id}`)
  verifyObject(from, asset)
  const object = saveSourceObject(dataRoot, store, from, asset)
  const lock: SourceLock = { schemaVersion: 1, asset, mode }
  if (!existing) {
    publishOnce(dataRoot, path, temporary => writeFileSync(temporary, JSON.stringify(lock, null, 2) + '\n', { mode: 0o644, flag: 'wx' }),
      () => {
        const competing = readFrozenSourceLock(dataRoot, ref, catalog)
        if (!competing || !sameAsset(competing.asset, asset) || competing.mode !== mode) throw new Error(`冻结组合源制品锁并发变化：${id}`)
      })
  }
  return { lock: path, object, ...lock }
}

function verifyLegacyContracts(catalog: Catalog): void {
  for (const entry of catalog.compositions) validatedLegacyContract(currentCompositionVersion(entry))
}

function currentFiles(catalog: Catalog) {
  return new Set(frozenVersionRefs(catalog).flatMap(ref => [assetPath(ref), lockPath(ref)]))
}

function verifyCurrentFiles(files: string[], catalog: Catalog, retained: ReadonlySet<string> = new Set()) {
  const allowed = currentFiles(catalog)
  const obsolete = files.find(path => archiveBundlePattern.test(path) && !allowed.has(path) && !retained.has(path))
  if (obsolete) throw new Error(`离线包仅携带当前发布，发现已退役编排制品：${obsolete}`)
}

function stagedCompositionFiles(data: string) {
  const base = 'mcp/compositions'
  const folders = (path: string) => {
    const directory = dataPath(data, path)
    return lstatSync(directory, { throwIfNoEntry: false })?.isDirectory() ?
      readdirSync(directory, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name) : []
  }
  return folders(base).flatMap(id => folders(`${base}/${id}/versions`).flatMap(digest =>
    ['bundle.json', 'bundle.asset.json', 'source.lock.json'].map(file => `${base}/${id}/versions/${digest}/${file}`).filter(path => lstatSync(dataPath(data, path), { throwIfNoEntry: false }))))
}

function retainedIn(data: string, repository: string, files: ReadonlySet<string>, base?: string) {
  const read = (path: string) => {
    const file = dataPath(data, path)
    return lstatSync(file, { throwIfNoEntry: false })?.isFile() && realpathSync(file) === file ? readFileSync(file) : undefined
  }
  return retainedFrozenFiles(files, read, args => run('git', ['-C', repository, ...args]), base)
}

type FrozenDependencies = Map<string, ReturnType<typeof flowChildren>>

function collectDependencies(catalog: Catalog, ref: FrozenVersionRef, bundle: LfxBundle, collected: FrozenDependencies): void {
  const dependencies = flowChildren(bundle.flow)
  for (const { compositionId, versionId } of dependencies) {
    const child = currentCompositionVersion(catalog.compositions.find(entry => entry.id === compositionId), versionId)
    const embedded = bundle.children[`${compositionId}:${versionId}`]
    if (child && child.config.flowDigest !== lfxDigest(embedded)) throw new Error(`冻结组合 ${ref.id} 的子版本摘要不符：${compositionId} ${versionId}`)
  }
  collected.set(assetPath(ref), dependencies)
}

function verifyPublishedDependencies(catalog: Catalog, collected: FrozenDependencies): void {
  assertCurrentPublicationSet(catalog, config => {
    if (!config.flowDigest || !config.workflow) return config.steps ?? []
    const dependencies = collected.get(assetPath({ id: config.workflow, flowDigest: config.flowDigest }))
    if (!dependencies) throw new Error(`已发布的冻结组合制品缺失或类型不符：${config.workflow} ${config.flowDigest}`)
    return [...dependencies, ...(config.options?.fixedDependencies ?? [])]
  })
}

function* frozenCompositionInputs(data: string, originalDataRoot: string, artifacts?: string, includedFiles?: ReadonlySet<string>) {
  const { catalog } = readCompositions(dataPath(data, catalogPath))
  const locks = sourceLocks(data, catalog)
  const store = objectStore(originalDataRoot, artifacts)
  for (const [path, { asset, mode }] of locks) {
    const target = dataPath(data, path)
    const inline = !includedFiles || includedFiles.has(path) ? lstatSync(target, { throwIfNoEntry: false }) : undefined
    const source = inline ? target : storedObject(store, asset)
    verifyObject(source, asset)
    if (inline && (inline.mode & 0o777) !== mode) throw new Error(`冻结组合源文件权限与锁不符：${asset.id}`)
    yield { target, source, asset, mode }
  }
}

export function verifyFrozenCompositionSources(data: string): void {
  const included = new Set(run('git', ['-C', data, 'ls-files', '-z', '--cached', '--others', '--exclude-standard']).split('\0').filter(Boolean))
  const files = [...included].filter(path => archiveBundlePattern.test(path) && lstatSync(dataPath(data, path), { throwIfNoEntry: false }))
  verifyCurrentFiles(files, readCompositions(dataPath(data, catalogPath)).catalog, retainedIn(data, data, included))
  for (const _source of frozenCompositionInputs(data, data, undefined, included)) {
    // 早于准备阶段核对源制品，不改写工作树。
  }
}

/** 使用冻结快照中的锁，在编译扩展前物化源制品，清洁检出保留原样。 */
export function materializeFrozenCompositionSources(data: string, originalDataRoot: string, artifacts?: string, base?: string): void {
  const receipt = dataPath(data, frozenRetentionPath)
  if (lstatSync(receipt, { throwIfNoEntry: false })) {
    if (realpathSync(data) === realpathSync(originalDataRoot)) throw new Error('历史编排只在独立打包副本中筛除')
    const files = stagedCompositionFiles(data)
    const catalog = readCompositions(dataPath(data, catalogPath)).catalog
    const retained = retainedIn(data, originalDataRoot, new Set([...files, frozenRetentionPath]), base)
    verifyCurrentFiles(files, catalog, retained)
    const current = currentFiles(catalog)
    for (const path of retained) {
      if (current.has(path)) continue
      const file = dataPath(data, path), directory = dirname(file)
      unlinkSync(file)
      if (!readdirSync(directory).length) rmdirSync(directory)
    }
    unlinkSync(receipt)
  }
  const stagedStore = objectStore(data)
  for (const { target, source, asset, mode } of frozenCompositionInputs(data, originalDataRoot, artifacts)) {
    if (source !== target) {
      mkdirSync(dirname(target), { recursive: true })
      copyFileSync(source, target, constants.COPYFILE_EXCL)
      chmodSync(target, mode)
    }
    saveSourceObject(data, stagedStore, target, asset)
  }
}

function archiveLargeAsset(staging: string, source: string, asset: FrozenCompositionAsset, mode: number) {
  const target = dataPath(staging, objectPath(asset))
  mkdirSync(dirname(target), { recursive: true })
  const existing = lstatSync(target, { throwIfNoEntry: false })
  if (!existing) { renameSync(source, target); return }
  if (!existing.isFile() || (existing.mode & 0o777) !== mode || sha256File(target) !== asset.sha256) {
    throw new Error(`冻结组合制品存放路径冲突：${asset.id}`)
  }
  unlinkSync(source)
}

/** 仅移动已冻结的打包副本，保持数据 Git 来源与工作树不变。 */
export function publishFrozenCompositions(staging: string): FrozenCompositionAsset[] {
  const data = join(staging, bundlePaths.data)
  const { catalog } = readCompositions(dataPath(data, catalogPath))
  verifyCurrentFiles(stagedCompositionFiles(data), catalog)
  const locks = sourceLocks(data, catalog)
  verifyLegacyContracts(catalog)
  const targets = new Map<string, FrozenVersionRef>()
  for (const [path, lock] of locks) targets.set(path, lock.asset)
  for (const ref of frozenVersionRefs(catalog)) {
    const path = assetPath(ref)
    if (!targets.has(path)) targets.set(path, ref)
  }
  const dependencies: FrozenDependencies = new Map()
  const assets: FrozenCompositionAsset[] = []
  for (const [path, ref] of targets) {
    const { id, publishedVersionId, flowDigest } = ref
    const from = dataPath(data, path)
    const info = lstatSync(from, { throwIfNoEntry: false })
    if (!info?.isFile()) throw new Error(`已发布的冻结组合制品缺失或类型不符：${id} ${publishedVersionId}`)
    const asset = { id, publishedVersionId, flowDigest, sha256: sha256File(from), bytes: info.size }
    const lock = locks.get(path)
    if (lock && (!sameAsset(lock.asset, asset) || lock.mode !== (info.mode & 0o777))) throw new Error(`冻结组合源制品与锁不符：${id}`)
    collectDependencies(catalog, asset, verifyObject(from, asset), dependencies)
    if (info.size <= maxTrackedBytes) continue
    archiveLargeAsset(staging, from, asset, info.mode & 0o777)
    assets.push(asset)
  }
  verifyPublishedDependencies(catalog, dependencies)
  if (locks.size) rmSync(dataPath(data, frozenCompositionSourceDirectory), { recursive: true, force: true })
  return assets
}

type VerifiedAsset = { asset: FrozenCompositionAsset; source: string; mode: number; sourceLocked: boolean }

function verifySourceLocks(bundleRoot: string, files: FileEntry[], locks: Map<string, SourceLock>): void {
  const paths = new Set([...locks.values()].map(({ asset }) => `${bundlePaths.data}/${lockPath(asset)}`))
  for (const entry of files.filter(entry => archiveLockPath(entry.path))) {
    const file = dataPath(bundleRoot, entry.path)
    const info = lstatSync(file, { throwIfNoEntry: false })
    if (!paths.delete(entry.path) || entry.type !== 'file' || !info?.isFile() || sha256File(file) !== entry.sha256) {
      throw new Error(`安装包冻结组合源制品锁缺失或摘要不符：${entry.path}`)
    }
  }
  if (paths.size) throw new Error(`安装包未登记冻结组合源制品锁：${[...paths].join('、')}`)
}

function frozenManifestAssets(bundleRoot: string, manifest: Manifest) {
  const locked = manifest.frozenCompositions
  if (locked !== undefined) {
    if (!Array.isArray(locked) || !locked.length || !manifest.data) throw new Error('冻结组合制品清单无效')
    return locked
  }
  if (lstatSync(dataPath(bundleRoot, artifactRoot), { throwIfNoEntry: false }) || manifest.files.some(entry => entry.path.startsWith(artifactRoot + '/')
    || archiveLockPath(entry.path))) {
    throw new Error('安装包有未登记的冻结组合制品')
  }
  return []
}

export function inspectFrozenCompositions(bundleRoot: string, manifest: Manifest): VerifiedAsset[] {
  const locked = frozenManifestAssets(bundleRoot, manifest)
  if (!manifest.data) return []
  const data = join(bundleRoot, bundlePaths.data)
  const { catalog } = readCompositions(dataPath(data, catalogPath))
  verifyCurrentFiles(manifest.files.filter(file => file.path.startsWith(bundlePaths.data + '/')).map(file => file.path.slice(bundlePaths.data.length + 1)), catalog)
  const locks = sourceLocks(data, catalog)
  verifyLegacyContracts(catalog)
  verifySourceLocks(bundleRoot, manifest.files, locks)
  const entries = new Map(manifest.files.map(entry => [entry.path, entry]))
  const objects = new Map<string, FileEntry>()
  const seen = new Set<string>()
  const versions = frozenVersionRefs(catalog)
  const assets = locked.map(asset => {
    assertFrozenAsset(asset)
    const target = assetPath(asset), object = objectPath(asset)
    const lock = locks.get(target)
    const matchesVersion = versions.some(ref => ref.id === asset.id && ref.publishedVersionId === asset.publishedVersionId && ref.flowDigest === asset.flowDigest)
    if (seen.has(target) || (lock ? !sameAsset(lock.asset, asset) : !matchesVersion)) {
      throw new Error(`冻结组合制品与当前发布版本不符：${asset.id}`)
    }
    if (entries.has(`${bundlePaths.data}/${target}`) || lstatSync(dataPath(data, target), { throwIfNoEntry: false })) {
      throw new Error(`冻结组合制品的快照目标已有文件：${asset.id}`)
    }
    const expected = entries.get(object)
    if (expected?.type !== 'file' || expected.sha256 !== asset.sha256 || expected.mode === undefined || (lock && lock.mode !== expected.mode)) {
      throw new Error(`冻结组合制品缺少对应的文件清单：${asset.id}`)
    }
    const source = dataPath(bundleRoot, object)
    seen.add(target)
    objects.set(object, { ...expected, path: basename(object) })
    return { asset, source, mode: expected.mode, sourceLocked: Boolean(lock) }
  })
  for (const target of locks.keys()) if (!seen.has(target)) throw new Error(`安装包缺少已锁定的冻结组合源制品：${target}`)
  const dependencies: FrozenDependencies = new Map()
  verifyInlineBundles(data, catalog, entries, seen, dependencies)
  if (assets.length) {
    const store = dataPath(bundleRoot, artifactRoot)
    if (!lstatSync(store, { throwIfNoEntry: false })?.isDirectory()) throw new Error('安装包缺少冻结组合制品目录')
    const problems = verifyEntries(store, [...objects.values()])
    if (problems.length) throw new Error(`冻结组合制品校验失败：${problems.join('、')}`)
    for (const { asset, source } of assets) collectDependencies(catalog, asset, verifyObject(source, asset), dependencies)
  }
  verifyPublishedDependencies(catalog, dependencies)
  return assets
}

function verifyInlineBundles(data: string, catalog: Catalog, entries: Map<string, FileEntry>, seen: Set<string>, dependencies: FrozenDependencies): void {
  for (const ref of frozenVersionRefs(catalog)) {
    const path = assetPath(ref)
    if (seen.has(path)) continue
    seen.add(path)
    const file = dataPath(data, path)
    const listed = entries.get(`${bundlePaths.data}/${path}`)
    const info = lstatSync(file, { throwIfNoEntry: false })
    if (!info?.isFile() || listed?.type !== 'file' || !listed.sha256) throw new Error(`安装包冻结组合制品缺失或类型不符：${path}`)
    collectDependencies(catalog, ref, verifyObject(file, { ...ref, sha256: listed.sha256, bytes: info.size }), dependencies)
  }
}

export function restoreFrozenCompositions(dataRoot: string, assets: VerifiedAsset[]): void {
  for (const { asset, source, mode } of assets) {
    const target = dataPath(dataRoot, assetPath(asset))
    mkdirSync(dirname(target), { recursive: true })
    copyFileSync(source, target, constants.COPYFILE_EXCL)
    chmodSync(target, mode)
    if (sha256File(target) !== asset.sha256) throw new Error(`安装期间冻结组合制品摘要变化：${asset.id}`)
  }
}

export function retainFrozenCompositionSources(dataRoot: string, assets: VerifiedAsset[]): void {
  const sources = assets.filter(entry => entry.sourceLocked)
  if (!sources.length) return
  const store = objectStore(dataRoot)
  for (const { asset } of sources) saveSourceObject(dataRoot, store, dataPath(dataRoot, assetPath(asset)), asset)
}
