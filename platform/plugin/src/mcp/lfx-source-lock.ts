import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { workspaceLocalRelativePath } from '../../../paths.mts'
import { dataPath, sha256 } from '../tasks/files.ts'
import { readCompositions, type Catalog } from './compositions.ts'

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

/** 同一读取缓冲用于字节校验与解码，避免验证后重新打开得到另一份内容。 */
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

/** 从现有版本目录发现锁，使恢复能拒绝缺失组合索引或失配的版本。 */
export function installedFrozenSourceRefs(root: string): FrozenFlow[] {
  const base = dataPath(root, 'mcp/compositions')
  const dirs = (path: string) => lstatSync(path, { throwIfNoEntry: false })?.isDirectory()
    ? readdirSync(path, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name) : []
  const refs: FrozenFlow[] = []
  for (const id of dirs(base).filter(name => compositionId.test(name))) {
    for (const flowDigest of dirs(join(base, id, 'versions')).filter(name => digest.test(name))) {
      const ref = { id, flowDigest }
      if (lstatSync(join(root, frozenSourceLockPath(ref)), { throwIfNoEntry: false })) refs.push(ref)
    }
  }
  return refs
}
