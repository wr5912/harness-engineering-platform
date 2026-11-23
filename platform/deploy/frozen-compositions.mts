import { randomUUID } from 'node:crypto'
import { chmodSync, constants, copyFileSync, linkSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { readCompositions, type Catalog } from '../plugin/src/mcp/compositions.ts'
import { lfxDigest, validateLfxFlow } from '../plugin/src/mcp/lfx-assets.ts'
import { dataPath } from '../plugin/src/tasks/files.ts'
import { workspaceLocalRelativePath } from '../paths.mts'
import { bundlePaths } from './bundle-layout.mts'
import { sha256File, verifyEntries, type FileEntry, type FrozenCompositionAsset, type Manifest } from './manifest.mts'

const artifactRoot = `${bundlePaths.offline}/lfx-artifacts`
const sourceNamespace = 'lfx-compositions'
export const frozenCompositionSourceDirectory = workspaceLocalRelativePath('artifacts', sourceNamespace)
const catalogPath = 'mcp/compositions.json'
const maxTrackedBytes = 1024 * 1024
const digest = /^[a-f0-9]{64}$/
const assetPath = (asset: Pick<FrozenCompositionAsset, 'id' | 'flowDigest'>) =>
  `mcp/compositions/${asset.id}/versions/${asset.flowDigest}/bundle.json`
const archiveLockPath = (path: string) => path.startsWith(`${bundlePaths.data}/mcp/compositions/`) && path.endsWith('/bundle.asset.json')
const objectPath = (asset: FrozenCompositionAsset) => `${artifactRoot}/${asset.sha256}.json`
const lockPath = (asset: Pick<FrozenCompositionAsset, 'id' | 'flowDigest'>) => join(dirname(assetPath(asset)), 'bundle.asset.json')
const objectStore = (dataRoot: string, directory?: string) => directory ?? dataPath(dataRoot, workspaceLocalRelativePath('artifacts'))
const storedObject = (store: string, asset: FrozenCompositionAsset) => dataPath(store, `${sourceNamespace}/${asset.sha256}.json`)

type SourceLock = { schemaVersion: 1; asset: FrozenCompositionAsset; mode: number }

function identity(asset: FrozenCompositionAsset): void {
  if (!asset || typeof asset !== 'object' || !/^[a-z0-9-]{1,80}$/.test(asset.id)
    || !digest.test(asset.publishedVersionId) || !digest.test(asset.flowDigest) || !digest.test(asset.sha256)
    || !Number.isSafeInteger(asset.bytes) || asset.bytes <= maxTrackedBytes) {
    throw new Error('冻结组合制品的发布身份或摘要无效')
  }
}

function validateBundle(file: string, asset: FrozenCompositionAsset): void {
  if (lstatSync(file).size !== asset.bytes) throw new Error(`冻结组合制品大小不符：${asset.id}`)
  const bundle = JSON.parse(readFileSync(file, 'utf8'))
  if (lfxDigest(bundle) !== asset.flowDigest) throw new Error(`冻结组合制品语义摘要不符：${asset.id}`)
  validateLfxFlow(bundle.flow)
}

function sameAsset(left: FrozenCompositionAsset, right: FrozenCompositionAsset): boolean {
  return left.id === right.id && left.publishedVersionId === right.publishedVersionId
    && left.flowDigest === right.flowDigest && left.sha256 === right.sha256 && left.bytes === right.bytes
}

function verifyObject(file: string, asset: FrozenCompositionAsset): void {
  if (!lstatSync(file, { throwIfNoEntry: false })?.isFile() || sha256File(file) !== asset.sha256) {
    throw new Error(`冻结组合源制品缺失或字节摘要不符：${asset.id}`)
  }
  validateBundle(file, asset)
}

function readSourceLock(dataRoot: string, entry: Catalog['compositions'][number], flowDigest: string): SourceLock | undefined {
  const path = dataPath(dataRoot, lockPath({ id: entry.id, flowDigest }))
  const info = lstatSync(path, { throwIfNoEntry: false })
  if (!info) return undefined
  if (!info.isFile()) throw new Error(`冻结组合源制品锁须为普通文件：${entry.id}`)
  const lock: SourceLock = JSON.parse(readFileSync(path, 'utf8'))
  if (lock?.schemaVersion !== 1 || !Number.isSafeInteger(lock.mode) || lock.mode < 0 || lock.mode > 0o777) {
    throw new Error(`冻结组合源制品锁无效：${entry.id}`)
  }
  identity(lock.asset)
  if (lock.asset.id !== entry.id || lock.asset.flowDigest !== flowDigest || !entry.versions?.some(
    version => version.versionId === lock.asset.publishedVersionId && version.config.flowDigest === flowDigest,
  )) throw new Error(`冻结组合源制品锁与数据版本不符：${entry.id}`)
  return lock
}

function sourceLocks(dataRoot: string, catalog: Catalog): Map<string, SourceLock> {
  const locks = new Map<string, SourceLock>()
  for (const entry of catalog.compositions) {
    const digests = new Set(entry.versions?.map(version => version.config.flowDigest).filter((digest): digest is string => Boolean(digest)))
    for (const flowDigest of digests) {
      const lock = readSourceLock(dataRoot, entry, flowDigest)
      if (lock) locks.set(assetPath(lock.asset), lock)
    }
  }
  return locks
}

function publishOnce(target: string, prepare: (temporary: string) => void, verifyExisting: () => void): void {
  const temporary = `${target}.${randomUUID()}`
  try {
    prepare(temporary)
    try { linkSync(temporary, target) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      verifyExisting()
    }
  } finally { rmSync(temporary, { force: true }) }
}

/** 安装介质之外使用既有 artifacts 根。内容地址只追加，旧字节不因重试或并发被覆盖。 */
function saveSourceObject(store: string, source: string, asset: FrozenCompositionAsset): string {
  const target = storedObject(store, asset)
  if (lstatSync(target, { throwIfNoEntry: false })) {
    verifyObject(target, asset)
    return target
  }
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
  publishOnce(target, temporary => {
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
  const from = dataPath(dataRoot, assetPath({ id, flowDigest }))
  const path = dataPath(dataRoot, lockPath({ id, flowDigest }))
  const store = objectStore(dataRoot, artifacts)
  const existing = readSourceLock(dataRoot, entry, flowDigest)
  const info = lstatSync(from, { throwIfNoEntry: false })
  if (!info && existing) {
    const object = storedObject(store, existing.asset)
    verifyObject(object, existing.asset)
    return { lock: path, object, ...existing }
  }
  if (!info?.isFile() || info.size <= maxTrackedBytes) throw new Error(`大于 1 MiB 的冻结组合源文件缺失或类型不符：${id}`)
  const asset = existing?.asset ?? { id, publishedVersionId, flowDigest, sha256: sha256File(from), bytes: info.size }
  const mode = info.mode & 0o777
  if (existing && existing.mode !== mode) throw new Error(`冻结组合源文件权限与锁不符：${id}`)
  verifyObject(from, asset)
  const object = saveSourceObject(store, from, asset)
  const lock: SourceLock = { schemaVersion: 1, asset, mode }
  if (!existing) {
    publishOnce(path, temporary => writeFileSync(temporary, JSON.stringify(lock, null, 2) + '\n', { mode: 0o644, flag: 'wx' }),
      () => {
        const competing = readSourceLock(dataRoot, entry, flowDigest)
        if (!competing || !sameAsset(competing.asset, asset) || competing.mode !== mode) throw new Error(`冻结组合源制品锁并发变化：${id}`)
      })
  }
  return { lock: path, object, ...lock }
}

/** 使用冻结快照中的锁，在编译扩展前物化源制品，清洁检出保留原样。 */
export function materializeFrozenCompositionSources(data: string, originalDataRoot: string, artifacts?: string): void {
  const { catalog } = readCompositions(dataPath(data, catalogPath))
  const locks = sourceLocks(data, catalog)
  if (!locks.size) return
  const store = objectStore(originalDataRoot, artifacts)
  for (const [path, { asset, mode }] of locks) {
    const target = dataPath(data, path)
    const present = lstatSync(target, { throwIfNoEntry: false })
    if (present) {
      verifyObject(target, asset)
      if ((present.mode & 0o777) !== mode) throw new Error(`冻结组合源文件权限与锁不符：${asset.id}`)
      continue
    }
    const object = storedObject(store, asset)
    verifyObject(object, asset)
    mkdirSync(dirname(target), { recursive: true })
    copyFileSync(object, target, constants.COPYFILE_EXCL)
    chmodSync(target, mode)
    if (sha256File(target) !== asset.sha256) throw new Error(`冻结组合源制品在物化时发生变化：${asset.id}`)
  }
}

/** 仅移动已冻结的打包副本，保持数据 Git 来源与工作树不变。 */
export function publishFrozenCompositions(staging: string): FrozenCompositionAsset[] {
  const data = join(staging, bundlePaths.data)
  const { catalog } = readCompositions(dataPath(data, catalogPath))
  const locks = sourceLocks(data, catalog)
  const targets = new Map<string, Pick<FrozenCompositionAsset, 'id' | 'flowDigest' | 'publishedVersionId'>>()
  for (const [path, lock] of locks) targets.set(path, lock.asset)
  for (const entry of catalog.compositions) {
    if (!entry.published?.flowDigest || !entry.publishedVersionId) continue
    const ref = { id: entry.id, flowDigest: entry.published.flowDigest, publishedVersionId: entry.publishedVersionId }
    const path = assetPath(ref)
    if (!targets.has(path)) targets.set(path, ref)
  }
  const assets: FrozenCompositionAsset[] = []
  for (const [path, ref] of targets) {
    const { id, publishedVersionId, flowDigest } = ref
    const from = dataPath(data, path)
    const info = lstatSync(from, { throwIfNoEntry: false })
    if (!info?.isFile()) throw new Error(`已发布的冻结组合制品缺失或类型不符：${id}`)
    if (info.size <= maxTrackedBytes) continue
    const asset = { id, publishedVersionId, flowDigest, sha256: sha256File(from), bytes: info.size }
    const lock = locks.get(path)
    if (lock && (!sameAsset(lock.asset, asset) || lock.mode !== (info.mode & 0o777))) throw new Error(`冻结组合源制品与锁不符：${id}`)
    validateBundle(from, asset)
    const to = dataPath(staging, objectPath(asset))
    mkdirSync(dirname(to), { recursive: true })
    const previous = lstatSync(to, { throwIfNoEntry: false })
    if (previous) {
      if (!previous.isFile() || (previous.mode & 0o777) !== (info.mode & 0o777) || sha256File(to) !== asset.sha256) {
        throw new Error(`冻结组合制品存放路径冲突：${id}`)
      }
      unlinkSync(from)
    } else renameSync(from, to)
    assets.push(asset)
  }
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

export function inspectFrozenCompositions(bundleRoot: string, manifest: Manifest): VerifiedAsset[] {
  const locked = manifest.frozenCompositions
  if (locked === undefined) {
    if (lstatSync(dataPath(bundleRoot, artifactRoot), { throwIfNoEntry: false }) || manifest.files.some(entry => entry.path.startsWith(artifactRoot + '/')
      || archiveLockPath(entry.path))) {
      throw new Error('安装包有未登记的冻结组合制品')
    }
    return []
  }
  if (!Array.isArray(locked) || !locked.length || !manifest.data) throw new Error('冻结组合制品清单无效')
  const data = join(bundleRoot, bundlePaths.data)
  const { catalog } = readCompositions(dataPath(data, catalogPath))
  const locks = sourceLocks(data, catalog)
  verifySourceLocks(bundleRoot, manifest.files, locks)
  const entries = new Map(manifest.files.map(entry => [entry.path, entry]))
  const objects = new Map<string, FileEntry>()
  const seen = new Set<string>()
  const assets = locked.map(asset => {
    identity(asset)
    const published = catalog.compositions.find(entry => entry.id === asset.id)
    const target = assetPath(asset), object = objectPath(asset)
    const lock = locks.get(target)
    const matchesPublished = published?.publishedVersionId === asset.publishedVersionId && published.published?.flowDigest === asset.flowDigest
    if (seen.has(target) || (lock ? !sameAsset(lock.asset, asset) : !matchesPublished)) {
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
  const store = dataPath(bundleRoot, artifactRoot)
  if (!lstatSync(store, { throwIfNoEntry: false })?.isDirectory()) throw new Error('安装包缺少冻结组合制品目录')
  const problems = verifyEntries(store, [...objects.values()])
  if (problems.length) throw new Error(`冻结组合制品校验失败：${problems.join('、')}`)
  for (const { asset, source } of assets) validateBundle(source, asset)
  return assets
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
  for (const { asset } of sources) saveSourceObject(store, dataPath(dataRoot, assetPath(asset)), asset)
}
