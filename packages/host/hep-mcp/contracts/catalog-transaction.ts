import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, rmSync, unlinkSync } from 'node:fs'
import { basename, dirname, relative, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { dataPath, sha256 } from '../../hep-assets/contracts/asset-files.ts'
import { tryConfigLock } from '../../hep-context/contracts/config-lock.ts'
import { writeMigrationFile } from '../../hep-context/contracts/migration-file.ts'
import { writeWorkspaceFile } from '../../hep-context/contracts/paths.ts'
import { readCompositions, type Catalog } from './composition-catalog.ts'
import { frozenBundlePath, frozenSourceLockPath, frozenVersionRefs } from './lfx-source-lock.ts'
import { retireFrozenLfxBundle } from './lfx-frozen-assets.ts'
import { lfxPythonModulePath } from './lfx-python-path.ts'

type Ref = { id: string; flowDigest: string }
type SourceEdit = { path: string; sha256: string; content: string }
export type PublicationFiles = { prepare?: () => (() => void) | undefined; retire?: Ref;
  draft?: { compositionId: string; edits: SourceEdit[]; verify(): void } }
type Undo = { path: string; original: string | null; appliedSha256?: string }
type Transaction = { version: 1; file: string; before: string; undo: Undo[]; created: Ref[]
  previous: Catalog; committed?: string; retire?: Ref; deletedId?: string; draftSources?: string[] }

function locations(file: string) {
  const dir = dirname(resolve(file))
  const root = basename(dir) === 'mcp' ? dirname(dir) : dir
  return { dir, root, journal: file + '.lock' }
}

// 锁定稳定的目录 inode。写者退出后由内核释放，日志原子替换不改变锁的归属。
function locked<T>(file: string, shared: boolean, action: () => T) {
  const fd = openSync(dirname(file), 'r')
  try {
    if (!tryConfigLock(fd, shared)) throw new Error('组合目录正在保存，请稍后重试')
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

function safeDraftSource(path: string) {
  return /^mcp\/compositions\/[a-z0-9-]{1,80}\/(?:flow\.json|[A-Za-z0-9._/-]+\.py)$/u.test(path)
    && path.split('/').every(part => part && part !== '.' && part !== '..')
}

function readDraftSource(root: string, path: string) {
  const file = dataPath(root, path)
  if (!safeDraftSource(path) || !lstatSync(file, { throwIfNoEntry: false })?.isFile() || realpathSync(file) !== file) {
    throw new Error('草稿源码须为编排目录中的实体文件')
  }
  return readFileSync(file)
}

function stageDraftEdits(root: string, catalog: Catalog, draft: PublicationFiles['draft']) {
  if (!draft) return []
  const entry = catalog.compositions.find(item => item.id === draft.compositionId)
  const workflow = entry?.draft?.workflow
  if (!entry?.draft || entry.published || entry.draft.engine !== 'lfx' || !workflow
    || catalog.compositions.some(item => item.id !== entry.id && item.draft?.workflow === workflow)) {
    throw new Error('源码写回要求独占当前 LFX 草稿')
  }
  const directory = 'mcp/compositions/' + workflow
  const flow = directory + '/flow.json'
  const declared = JSON.parse(readDraftSource(root, flow).toString('utf8')).metadata?.hep?.modules ?? {}
  const allowed = new Set([flow, ...Object.entries(declared)
    .map(([name, value]) => lfxPythonModulePath(directory, name, value)).filter(safeDraftSource)])
  return draft.edits.map(edit => {
    if (!allowed.delete(edit.path)) throw new Error('写回文件超出当前草稿绑定的源码范围')
    const original = readDraftSource(root, edit.path)
    if (sha256(original) !== edit.sha256) throw new Error('草稿源码已变化，请重新验证候选')
    return { path: edit.path, original: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(original),
      appliedSha256: sha256(Buffer.from(edit.content)) }
  })
}

function writeDraftEdits(root: string, draft: NonNullable<PublicationFiles['draft']>) {
  for (const edit of draft.edits) {
    const target = dataPath(root, edit.path)
    writeMigrationFile(root, target, edit.content, lstatSync(target).mode & 0o777, false, () => {
      if (sha256(readDraftSource(root, edit.path)) !== edit.sha256) throw new Error('草稿源码已变化，请重新验证候选')
    })
  }
  draft.verify()
}

function restoreDraftSource(root: string, record: Undo) {
  const target = dataPath(root, record.path), stat = lstatSync(target, { throwIfNoEntry: false })
  if (!stat?.isFile() || record.original === null) return
  const needsRestore = () => sha256(readDraftSource(root, record.path)) === record.appliedSha256
  if (!needsRestore()) return
  writeMigrationFile(root, target, record.original, stat.mode & 0o777, false, () => {
    if (!needsRestore()) throw new Error('恢复时草稿源码已变化，请保留当前工作树并重试')
  })
}

function rollback(file: string, tx: Transaction) {
  const { root } = locations(file)
  for (const record of tx.undo.slice().reverse()) {
    const { path, original } = record
    const draftSource = tx.draftSources?.includes(path) && safeDraftSource(path)
    if (path !== tx.file && !draftSource && !/^(?:mcp\/)?compositions\/[a-z0-9-]{1,80}\/(?:composition\.json|versions\/[a-f0-9]{64}\/bundle\.asset\.json)$/.test(path)) {
      throw new Error('编排事务文件路径无效')
    }
    const target = dataPath(root, path)
    if (draftSource) restoreDraftSource(root, record)
    else if (original === null) rmSync(target, { force: true })
    else if (!existsSync(target) || readFileSync(target, 'utf8') !== original) writeWorkspaceFile(root, target, original)
  }
  if (readCompositions(file, writer).revision !== tx.before) throw new Error('编排目录恢复后摘要不符')
  for (const ref of tx.created) retireFrozenLfxBundle(root, ref, tx.previous, tx.previous)
}

function finish(file: string, tx: Transaction) {
  const { dir, root, journal } = locations(file)
  if (!tx.committed) rollback(file, tx)
  else {
    const current = readCompositions(file, writer)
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

const writer = Symbol('catalog writer')

export function withCatalogRead<T>(file: string, read: () => T, token?: symbol): T {
  if (token === writer) return read()
  const { dir, journal } = locations(file)
  if (!existsSync(dir)) {
    const result = read()
    if (existsSync(dir)) throw Error('编排目录在读取时发生变化，请稍后重读')
    return result
  }
  const retry = Symbol()
  const snapshot = locked(file, true, () => lstatSync(journal, { throwIfNoEntry: false }) ? retry : read())
  if (snapshot !== retry) return snapshot as T
  return locked(file, false, () => {
    recover(file)
    return read()
  })
}

export function commitCatalog(file: string, previous: Catalog, next: Catalog, before: string,
  write: (root: string) => string, deletedId?: string, files?: PublicationFiles) {
  const { root, dir } = locations(file)
  mkdirSync(dir, { recursive: true })
  return locked(file, false, () => {
    recover(file)
    if (readCompositions(file, writer).revision !== before) throw new Error('编排目录已变化，请刷新后重试')
    const draftUndo = stageDraftEdits(root, previous, files?.draft)
    const tx: Transaction = { version: 1, file: relative(root, file), before, previous, deletedId,
      retire: files?.retire, ...snapshot(file, previous, next) }
    if (draftUndo.length) {
      tx.draftSources = draftUndo.map(record => record.path)
      tx.undo.push(...draftUndo)
    }
    persist(file, tx)
    let restore, revision: string
    try {
      restore = files?.prepare?.()
      if (files?.draft) writeDraftEdits(root, files.draft)
      revision = write(root)
      if (readCompositions(file, writer).revision !== revision) throw new Error('编排目录写入后摘要不符')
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
