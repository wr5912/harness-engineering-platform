import { linkSync, lstatSync, readFileSync, renameSync, rmdirSync, unlinkSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { dataPath } from '../../hep-assets/contracts/asset-files.ts'
import { allocatePublicationScratch } from '../../hep-context/contracts/migration-file.ts'
import { writeWorkspaceFile } from '../../hep-context/contracts/paths.ts'
import { readCompositions, type Catalog, type CompositionConfig } from './composition-catalog.ts'
import type { LfxBundle } from './composition-runtime.ts'
import { decodeFrozenLfxBundle, flowChildren } from './lfx-bundle.ts'
import { compositionCatalogPath, frozenBundlePath, frozenObjectStore, frozenSourceLockPath, frozenSourceLocks, frozenStoredObject, frozenVersionRefs, readFrozenObject, readFrozenSourceLock } from './lfx-source-lock.ts'

export function lfxBundleDependencies(bundle: LfxBundle, config: CompositionConfig): { compositionId: string; versionId: string }[] {
  return [...flowChildren(bundle.flow), ...(config.options?.fixedDependencies ?? [])]
}

export function loadLockedLfxBundle(root: string, ref: { id: string; flowDigest: string }, catalog?: Catalog): LfxBundle | undefined {
  const lock = readFrozenSourceLock(root, ref, catalog)
  if (!lock) return undefined
  const object = frozenStoredObject(frozenObjectStore(root), lock.asset)
  return decodeFrozenLfxBundle(readFrozenObject(object, lock.asset), ref.flowDigest)
}

export function loadFrozenLfxBundle(root: string, id: string, flowDigest: string, catalog?: Catalog): LfxBundle {
  if (!/^[a-z0-9-]{1,80}$/.test(id)) throw new Error('LFX 编排身份无效')
  const ref = { id, flowDigest }
  return loadLockedLfxBundle(root, ref, catalog) ?? decodeFrozenLfxBundle(readFileSync(dataPath(root, frozenBundlePath(ref))), flowDigest)
}

export function verifyFrozenLfxDirectories(root: string): string[] {
  const { catalog } = readCompositions(dataPath(root, compositionCatalogPath))
  const checked = new Set<string>()
  for (const { id, flowDigest } of frozenVersionRefs(catalog)) {
    const file = frozenBundlePath({ id, flowDigest })
    if (checked.has(file)) continue
    loadFrozenLfxBundle(root, id, flowDigest, catalog)
    checked.add(file)
  }
  return [...checked].map(file => dirname(file)).sort()
}

export function verifyFrozenLfxSources(root: string): number {
  return verifyFrozenLfxDirectories(root).length
}

function unlinkRegular(path: string) {
  const info = lstatSync(path, { throwIfNoEntry: false })
  if (!info) return
  if (!info.isFile()) throw new Error(`旧组合制品须为普通文件：${path}`)
  unlinkSync(path)
}

/** 在目录写锁下更新同一份制品的当前发布 ID，返回写入失败时的原锁恢复动作。 */
export function bindCurrentFrozenSource(root: string, ref: { id: string; flowDigest: string }, previous: Catalog, current: Catalog) {
  const candidates = frozenVersionRefs(current).filter(item => item.id === ref.id && item.flowDigest === ref.flowDigest)
  if (!candidates.length) return
  const lock = readFrozenSourceLock(root, ref, previous)
  if (!lock || candidates.some(item => item.publishedVersionId === lock.asset.publishedVersionId)) return
  const path = dataPath(root, frozenSourceLockPath(ref)), original = readFileSync(path)
  const next = { ...lock, asset: { ...lock.asset, publishedVersionId: candidates[0].publishedVersionId } }
  writeWorkspaceFile(root, path, JSON.stringify(next, null, 2) + '\n')
  return () => writeWorkspaceFile(root, path, original)
}

function retiredLfxFiles(root: string, ref: { id: string; flowDigest: string }, previous: Catalog, current: Catalog) {
  const bundle = frozenBundlePath(ref)
  if (frozenVersionRefs(current).some(item => frozenBundlePath(item) === bundle)) return []
  const lock = readFrozenSourceLock(root, ref, previous)
  const retained = lock && [...frozenSourceLocks(root, current).values()].some(item => item.asset.sha256 === lock.asset.sha256)
  return [dataPath(root, bundle), dataPath(root, frozenSourceLockPath(ref)),
    ...(lock && !retained ? [frozenStoredObject(frozenObjectStore(root), lock.asset)] : [])]
}

function removeEmptyVersion(root: string, ref: { id: string; flowDigest: string }) {
  try { rmdirSync(dirname(dataPath(root, frozenBundlePath(ref)))) }
  catch (error) {
    if (!['ENOENT', 'ENOTEMPTY'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
  }
}

/** 回收未登记的候选制品。运行快照与产物由运行存储管理。 */
export function retireFrozenLfxBundle(root: string, ref: { id: string; flowDigest: string }, previous: Catalog, current: Catalog) {
  const files = retiredLfxFiles(root, ref, previous, current)
  if (!files.length) return
  for (const file of files) unlinkRegular(file)
  removeEmptyVersion(root, ref)
}

/** 随目录事务转移失效制品。目录写入失败时恢复同一份文件。 */
export function stageFrozenLfxRetirement(root: string, ref: { id: string; flowDigest: string }, previous: Catalog, current: Catalog) {
  const files = retiredLfxFiles(root, ref, previous, current).filter(path => lstatSync(path, { throwIfNoEntry: false }))
  if (!files.length) return
  const scratch = allocatePublicationScratch(root)
  const moved: Array<{ file: string; staged: string }> = []
  const restore = () => {
    try {
      for (const { file, staged } of moved.reverse()) {
        linkSync(staged, file)
        unlinkSync(staged)
      }
    } catch (error) {
      scratch.setReferences(files.map(file => relative(root, file)))
      throw error
    } finally { scratch.close() }
  }
  try {
    for (const [index, file] of files.entries()) {
      if (!lstatSync(file).isFile()) throw new Error('旧组合制品须为普通文件：' + file)
      const staged = join(scratch.path, String(index))
      renameSync(file, staged)
      moved.push({ file, staged })
    }
  } catch (error) {
    restore()
    throw error
  }
  return { restore, finish() { scratch.close(); removeEmptyVersion(root, ref) } }
}
