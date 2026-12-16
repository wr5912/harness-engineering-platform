import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { workspaceLocalRelativePath } from '../../hep-context/contracts/paths.ts'
import { dataPath, sha256 } from '../../hep-assets/contracts/asset-files.ts'
import { readCompositions, type Catalog } from './composition-catalog.ts'

export type FrozenCompositionAsset = { id: string; publishedVersionId: string; flowDigest: string; sha256: string; bytes: number }
type FrozenFlow = Pick<FrozenCompositionAsset, 'id' | 'flowDigest'>
export type FrozenVersionRef = Pick<FrozenCompositionAsset, 'id' | 'flowDigest' | 'publishedVersionId'>
export type SourceLock = { schemaVersion: 1; asset: FrozenCompositionAsset; mode: number }
const sourceNamespace = 'lfx-compositions'
export const frozenCompositionSourceDirectory = workspaceLocalRelativePath('artifacts', sourceNamespace)
export const compositionCatalogPath = 'mcp/compositions.json'
export const maxTrackedCompositionBytes = 1024 * 1024
const digest = /^[a-f0-9]{64}$/
const compositionId = /^[a-z0-9-]{1,80}$/

export const frozenRetentionPath = 'mcp/frozen-retention.json'
const frozenFile = /^mcp\/compositions\/[a-z0-9-]+\/versions\/[0-9a-f]{64}\/(?:bundle\.json|source\.lock\.json)$/

export function retainedFrozenFiles(files: ReadonlySet<string>, read: (path: string) => Buffer | undefined,
  git: (args: string[]) => string, baseCommit = 'HEAD') {
  if (!files.has(frozenRetentionPath)) return new Set<string>()
  const receipt = JSON.parse(read(frozenRetentionPath)?.toString('utf8') ?? '')
  if (receipt?.schemaVersion !== 1 || !/^[0-9a-f]{40}$/.test(receipt.sourceCommit ?? '') || !Array.isArray(receipt.files)) {
    throw new Error('历史留存制品清单无效')
  }
  git(['merge-base', '--is-ancestor', receipt.sourceCommit, baseCommit])
  const original = new Map(git(['ls-tree', '-r', '-z', receipt.sourceCommit, '--', 'mcp/compositions'])
    .split('\0').filter(Boolean).map(row => {
      const [metadata, path] = row.split('\t')
      return [path, metadata?.split(' ')[2]]
    }))
  const retained = new Set<string>()
  for (const item of receipt.files) {
    const path = item?.path
    if (typeof path !== 'string' || !frozenFile.test(path) || !files.has(path) || retained.has(path)
      || !/^[0-9a-f]{64}$/.test(item.sha256 ?? '')) throw new Error('历史留存制品的路径或摘要无效')
    const bytes = read(path)
    if (!bytes || createHash('sha256').update(bytes).digest('hex') !== item.sha256
      || createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex') !== original.get(path)) {
      throw new Error('历史留存制品与固定来源不一致：' + path)
    }
    retained.add(path)
  }
  return retained
}

export function frozenVersionRefs(catalog: Catalog): FrozenVersionRef[] {
  return catalog.compositions.flatMap(entry => (entry.versions ?? []).flatMap(version => {
    const { flowDigest, workflow } = version.config
    return flowDigest ? [{ id: workflow ?? entry.id, flowDigest, publishedVersionId: version.versionId }] : []
  }))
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
