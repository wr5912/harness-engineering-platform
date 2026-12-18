import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, rmSync, unlinkSync } from 'node:fs'
import { basename, dirname, relative, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { dataPath, sha256 } from '../../hep-assets/contracts/asset-files.ts'
import { tryConfigLock } from '../../hep-context/contracts/config-lock.ts'
import { writeWorkspaceFile } from '../../hep-context/contracts/paths.ts'
import { readCompositions, type Catalog } from './composition-catalog.ts'
import { frozenBundlePath, frozenSourceLockPath, frozenVersionRefs } from './lfx-source-lock.ts'
import { retireFrozenLfxBundle } from './lfx-frozen-assets.ts'

type Ref = { id: string; flowDigest: string }
export type PublicationFiles = { prepare?: () => (() => void) | undefined; retire?: Ref }
type Undo = { path: string; original: string | null }
type Transaction = { version: 1; file: string; before: string; undo: Undo[]; created: Ref[]
  previous: Catalog; committed?: string; retire?: Ref; deletedId?: string }

function locations(file: string) {
  const dir = dirname(resolve(file))
  const root = basename(dir) === 'mcp' ? dirname(dir) : dir
  return { dir, root, journal: file + '.lock' }
}

// 锁定稳定的目录 inode。写者退出后由内核释放，日志原子替换不改变锁的归属。
function exclusive<T>(file: string, action: () => T) {
  const fd = openSync(dirname(file), 'r')
  try {
    if (!tryConfigLock(fd)) throw new Error('组合目录正在保存，请稍后重试')
    return action()
  } finally { closeSync(fd) }
}

function snapshot(file: string, previous: Catalog, next: Catalog) {
  const { root, dir } = locations(file)
  const undo: Undo[] = [], created: Ref[] = []
  const remember = (path: string) => {
    const target = dataPath(root, path)
    undo.push({ path, original: existsSync(target) ? readFileSync(target, 'utf8') : null })
  }
  remember(relative(root, file))
  if (JSON.parse(undo[0]!.original ?? '{}').schema_version === '2.0') {
    const before = new Map(previous.compositions.map(entry => [entry.id, entry]))
    for (const entry of next.compositions) {
      if (isDeepStrictEqual(entry, before.get(entry.id))) continue
      remember(relative(root, dataPath(dir, 'compositions/' + entry.id + '/composition.json')))
    }
  }
  for (const ref of frozenVersionRefs(next)) {
    if (frozenVersionRefs(previous).some(old => old.id === ref.id && old.publishedVersionId === ref.publishedVersionId)) continue
    const lock = frozenSourceLockPath(ref)
    if (existsSync(dataPath(root, lock))) remember(lock)
    else if (!existsSync(dataPath(root, frozenBundlePath(ref)))) created.push(ref)
  }
  return { undo, created }
}

function persist(file: string, tx: Transaction) {
  const { root, journal } = locations(file)
  const body = JSON.stringify(tx)
  writeWorkspaceFile(root, journal, JSON.stringify({ sha256: sha256(Buffer.from(body)), body }), 0o600)
}

function rollback(file: string, tx: Transaction) {
  const { root } = locations(file)
  for (const { path, original } of tx.undo.slice().reverse()) {
    if (path !== tx.file && !/^(?:mcp\/)?compositions\/[a-z0-9-]{1,80}\/(?:composition\.json|versions\/[a-f0-9]{64}\/bundle\.asset\.json)$/.test(path)) {
      throw new Error('编排事务文件路径无效')
    }
    const target = dataPath(root, path)
    if (original === null) rmSync(target, { force: true })
    else if (!existsSync(target) || readFileSync(target, 'utf8') !== original) writeWorkspaceFile(root, target, original)
  }
  if (readCompositions(file, true).revision !== tx.before) throw new Error('编排目录恢复后摘要不符')
  for (const ref of tx.created) retireFrozenLfxBundle(root, ref, tx.previous, tx.previous)
}

function finish(file: string, tx: Transaction) {
  const { dir, root, journal } = locations(file)
  if (!tx.committed) rollback(file, tx)
  else {
    const current = readCompositions(file, true)
    if (current.revision !== tx.committed) throw new Error('待回收编排与当前目录摘要不符')
    if (tx.retire) retireFrozenLfxBundle(root, tx.retire, tx.previous, current.catalog)
    if (tx.deletedId) {
      if (!/^[a-z0-9-]{1,80}$/.test(tx.deletedId) || current.catalog.compositions.some(item => item.id === tx.deletedId)) {
        throw new Error('待回收的编排身份不符')
      }
      rmSync(dataPath(dir, 'compositions/' + tx.deletedId), { recursive: true, force: true })
    }
  }
  unlinkSync(journal)
}

function recover(file: string) {
  const { journal, root } = locations(file)
  const info = lstatSync(journal, { throwIfNoEntry: false })
  if (!info) return
  if (!info.isFile() || !info.size) throw new Error('组合目录锁缺少有效恢复记录，请核验制品')
  const { body, sha256: expected } = JSON.parse(readFileSync(journal, 'utf8'))
  if (sha256(Buffer.from(body)) !== expected) throw new Error('编排事务摘要不符')
  const tx: Transaction = JSON.parse(body)
  if (tx.version !== 1 || tx.file !== relative(root, file)) throw new Error('编排事务身份不符')
  finish(file, tx)
}

export function recoverCatalog(file: string) {
  if (existsSync(file + '.lock')) exclusive(file, () => recover(file))
}

export function commitCatalog(file: string, previous: Catalog, next: Catalog, before: string,
  write: (root: string) => string, deletedId?: string, files?: PublicationFiles) {
  const { root, dir } = locations(file)
  mkdirSync(dir, { recursive: true })
  return exclusive(file, () => {
    recover(file)
    if (readCompositions(file, true).revision !== before) throw new Error('编排目录已变化，请刷新后重试')
    const tx: Transaction = { version: 1, file: relative(root, file), before, previous, deletedId,
      retire: files?.retire, ...snapshot(file, previous, next) }
    persist(file, tx)
    let restore, revision: string
    try {
      restore = files?.prepare?.()
      revision = write(root)
      if (readCompositions(file, true).revision !== revision) throw new Error('编排目录写入后摘要不符')
      persist(file, { ...tx, committed: revision })
    } catch (error) {
      try { restore?.() } finally { finish(file, tx) }
      throw error
    }
    try { finish(file, { ...tx, committed: revision }) }
    catch (error) { return { revision, cleanupError: '当前编排记录已写入，待恢复回收：' + (error as Error).message } }
    return { revision }
  })
}
