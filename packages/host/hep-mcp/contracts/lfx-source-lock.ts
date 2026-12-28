import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { workspaceLocalRelativePath } from '../../hep-context/contracts/paths.ts'
import { dataPath, sha256 } from '../../hep-assets/contracts/asset-files.ts'
import { currentCompositionVersion, readCompositions, type Catalog } from './composition-catalog.ts'
import { lfxCompositionId as compositionId, lfxFlowDigest as digest } from './lfx-python-path.ts'

export type FrozenCompositionAsset = { id: string; publishedVersionId: string; flowDigest: string; sha256: string; bytes: number }
type FrozenFlow = Pick<FrozenCompositionAsset, 'id' | 'flowDigest'>
export type FrozenVersionRef = Pick<FrozenCompositionAsset, 'id' | 'flowDigest' | 'publishedVersionId'>
export type SourceLock = { schemaVersion: 1; asset: FrozenCompositionAsset; mode: number }
const sourceNamespace = 'lfx-compositions'
export const frozenCompositionSourceDirectory = workspaceLocalRelativePath('artifacts', sourceNamespace)
export const compositionCatalogPath = 'mcp/compositions.json'
export const maxTrackedCompositionBytes = 1024 * 1024

export const frozenRetentionPath = 'mcp/frozen-retention.json'

export function frozenVersionRefs(catalog: Catalog): FrozenVersionRef[] {
  return catalog.compositions.flatMap(entry => {
    const version = currentCompositionVersion(entry)
    if (!version?.config.flowDigest) return []
    return [{ id: version.config.workflow ?? entry.id, flowDigest: version.config.flowDigest, publishedVersionId: version.versionId }]
  })
}

export function frozenBundlePath({ id, flowDigest }: FrozenFlow): string {
  if (!compositionId.test(id) || !digest.test(flowDigest)) throw new Error('LFX 冻结编排身份或摘要无效')
  return `mcp/compositions/${id}/versions/${flowDigest}/bundle.json`
}

export const frozenSourceLockPath = (ref: FrozenFlow) => join(dirname(frozenBundlePath(ref)), 'bundle.asset.json')
export const frozenObjectStore = (dataRoot: string, directory?: string) => directory ?? dataPath(dataRoot, workspaceLocalRelativePath('artifacts'))
export function frozenStoredObject(store: string, asset: FrozenCompositionAsset): string {
  if (!digest.test(asset.sha256)) throw new Error('冻结组合源制品字节摘要无效')
  return dataPath(store, `${sourceNamespace}/${asset.sha256}.json`)
}

export function assertFrozenAsset(asset: FrozenCompositionAsset): void {
  if (!asset || typeof asset !== 'object' || !compositionId.test(asset.id)
    || !digest.test(asset.publishedVersionId) || !digest.test(asset.flowDigest) || !digest.test(asset.sha256)
    || !Number.isSafeInteger(asset.bytes) || asset.bytes <= maxTrackedCompositionBytes) {
    throw new Error('冻结组合制品的发布身份或摘要无效')
  }
}

export function readFrozenSourceLock(root: string, ref: FrozenFlow, catalog?: Catalog): SourceLock | undefined {
  const path = dataPath(root, frozenSourceLockPath(ref))
  const info = lstatSync(path, { throwIfNoEntry: false })
  if (!info) return undefined
  if (!info.isFile()) throw new Error(`冻结组合源制品锁须为普通文件：${ref.id}`)
  const lock: SourceLock = JSON.parse(readFileSync(path, 'utf8'))
  if (lock?.schemaVersion !== 1 || !Number.isSafeInteger(lock.mode) || lock.mode < 0 || lock.mode > 0o777) {
    throw new Error(`冻结组合源制品锁无效：${ref.id}`)
  }
  assertFrozenAsset(lock.asset)
  const versions = frozenVersionRefs(catalog ?? readCompositions(dataPath(root, compositionCatalogPath)).catalog)
  if (lock.asset.id !== ref.id || lock.asset.flowDigest !== ref.flowDigest || !versions.some(
    version => version.id === ref.id && version.publishedVersionId === lock.asset.publishedVersionId && version.flowDigest === ref.flowDigest,
  )) throw new Error(`冻结组合源制品锁与数据版本不符：${ref.id}`)
  return lock
}

export function frozenSourceLocks(root: string, catalog: Catalog): Map<string, SourceLock> {
  const locks = new Map<string, SourceLock>()
  for (const ref of frozenVersionRefs(catalog)) {
    const path = frozenBundlePath(ref)
    if (locks.has(path)) continue
    const lock = readFrozenSourceLock(root, ref, catalog)
    if (lock) locks.set(path, lock)
  }
  return locks
}

export function obsoleteFrozenCompositionObjects(root: string, catalog: Catalog): string[] {
  const directory = dataPath(root, frozenCompositionSourceDirectory)
  if (!lstatSync(directory, { throwIfNoEntry: false })) return []
  const allowed = new Set([...frozenSourceLocks(root, catalog).values()].map(lock => `${lock.asset.sha256}.json`))
  return readdirSync(directory, { withFileTypes: true })
    .filter(entry => !entry.isFile() || !allowed.has(entry.name))
    .map(entry => `${frozenCompositionSourceDirectory}/${entry.name}`)
}

export function readFrozenObject(file: string, asset: Pick<FrozenCompositionAsset, 'id' | 'sha256' | 'bytes'>): Buffer {
  const mismatch = () => new Error(`冻结组合源制品缺失或字节摘要不符：${asset.id}`)
  if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) throw mismatch()
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = fstatSync(fd)
    if (!info.isFile() || info.size !== asset.bytes) throw mismatch()
    const bytes = readFileSync(fd)
    if (bytes.byteLength !== asset.bytes || sha256(bytes) !== asset.sha256) throw mismatch()
    return bytes
  } finally { closeSync(fd) }
}
