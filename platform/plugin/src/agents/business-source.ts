import { execFile, spawnSync } from 'node:child_process'
import { closeSync, constants, openSync, existsSync, readFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, rmdirSync, lstatSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { tryConfigLock } from '../../../env/file-lock.mts'
import { workspaceLocalRelativePath } from '../../../paths.mts'
import { load } from 'js-yaml'
import { businessAgentsRoot } from '../workspace.ts'
import { candidateDigest, candidateFiles, candidateSnapshotAsync, dataPath, atomicWrite, sha256, assertAssetPath } from '../tasks/files.ts'
import { harnessSource } from './version-source.ts'
import { assetText } from './asset-text.ts'
import { AssetOperationError } from '../tasks/asset-error.ts'
import { validateCaseIds } from '../evaluation/case-ids.ts'
import { parseEvaluationDocument } from '../evaluation/document-parser.ts'
import { validateAssetSyntax } from './asset-syntax.ts'
import { readBusinessAssetContract, readBusinessManifest, validateBusinessAsset } from './business-asset-contract.ts'

import { businessAssetRootExclusions, businessGitPathspec, businessIdentity, businessIdentityPath, businessSelector,
  BUSINESS_AGENT_ID as AGENT_ID, BUSINESS_VARIANT_ID, type BusinessIdentity } from '../business-identity.ts'
export { businessIdentity } from '../business-identity.ts'
function git(repository: string, args: string[]): string {
  const result = spawnSync('git', args, { cwd: repository, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 })
  if (result.status !== 0) throw new Error(result.stderr.trim() || '业务仓 Git 读取失败')
  return result.stdout.trim()
}

/** 固定版本缓存的目录名就是其提交；恢复完整来源身份后再核对依赖。 */
export function businessSourceSelector(root: string, selector: string, candidatePath?: string) {
  const identity = businessIdentity(selector), { id, tag, variantId } = identity
  if (tag !== undefined || !candidatePath) return selector
  const cacheRoot = resolve(dataPath(root, workspaceLocalRelativePath('business-sources')))
  const [commit, ...cached] = relative(cacheRoot, resolve(candidatePath)).replaceAll('\\', '/').split('/')
  if (/^[a-f0-9]{40}$/.test(commit ?? '')) {
    if (!variantId && cached.join('/') === `${id}/agents/${id}`) return businessSelector({ id, tag: commit })
    const selected = cached[2]
    if (selected && BUSINESS_VARIANT_ID.test(selected) && (!variantId || variantId === selected)
      && cached.join('/') === `_variants/${id}/${selected}/agents/${id}`) {
      return businessSelector({ id, variantId: selected, tag: commit })
    }
  }
  // 未发布的算力版本同样必须按自身的声明计算依赖。
  const working = relative(businessAgentsRoot(root), resolve(candidatePath)).split('/')
  const selected = working[3]
  if (!variantId && selected && BUSINESS_VARIANT_ID.test(selected)
    && working.join('/') === businessIdentityPath({ id, variantId: selected })) {
    return businessSelector({ id, variantId: selected })
  }
  return selector
}

export function businessVersions(root: string, id: string) {
  if (!AGENT_ID.test(id)) throw new Error('业务智能体 ID 无效')
  const repository = businessAgentsRoot(root)
  return git(repository, ['for-each-ref', '--sort=-creatordate', '--format=%(refname:strip=2)', 'refs/tags']).split('\n').filter(Boolean).flatMap(tag => {
    const result = spawnSync('git', ['cat-file', '-e', `refs/tags/${tag}:agents/${id}/harness.yaml`], { cwd: repository })
    return result.status === 0 ? [{ tag, source_id: `business:${id}@${encodeURIComponent(tag)}`, commit: git(repository, ['rev-parse', `refs/tags/${tag}^{commit}`]) }] : []
  })
}

/** Git tag 只物化为本机运行缓存，业务仓仍是唯一资产来源。 */
export function businessSource(root: string, selector: string, originOverride?: string): Record<string, any> {
  return resolveBusinessSource(root, selector, originOverride).source
}

function parseBusinessHarness(id: string, text: string, contract: ReturnType<typeof readBusinessAssetContract>, path = `agents/${id}/harness.yaml`) {
  const harness = load(text) as Record<string, any>
  validateBusinessAsset(contract, 'harness', harness, path)
  if (harness?.agent?.id !== id) throw new Error('业务 Harness 与智能体 ID 不一致')
  return harness
}

function fixedBusinessSnapshot(root: string, origin: string, identity: BusinessIdentity, commit: string) {
  const { id, variantId } = identity
  const cacheRoot = dataPath(root, workspaceLocalRelativePath('business-sources'))
  const location = variantId ? `${commit}/_variants/${id}/${variantId}` : `${commit}/${id}`
  const repository = dataPath(cacheRoot, location)
  const base = `agents/${id}`, manifest = `${base}/harness.yaml`
  if (existsSync(dataPath(repository, manifest))) return repository
  const container = dirname(repository)
  mkdirSync(container, { recursive: true })
  const temporary = mkdtempSync(join(container, `${variantId ?? id}-`))
  try {
    const archive = spawnSync('git', ['--no-replace-objects', 'archive', commit, '--', ...businessGitPathspec(identity)], {
      cwd: origin, maxBuffer: 256 * 1024 * 1024,
    })
    if (archive.status !== 0) throw new Error('固定 Git 来源中没有所选 Harness')
    // 变体在业务仓里独立维护，发布快照沿用 DSH 的标准资产布局。
    const destination = variantId ? join(temporary, base) : temporary
    if (variantId) mkdirSync(destination, { recursive: true })
    const unpack = spawnSync('tar', ['-xf', '-', '-C', destination, ...(variantId ? ['--strip-components=4'] : [])], { input: archive.stdout })
    if (unpack.status !== 0) throw new Error('业务 Harness 缓存展开失败')
    if (!lstatSync(dataPath(temporary, manifest), { throwIfNoEntry: false })?.isFile()) throw new Error('固定 Git 来源中没有所选 Harness')
    try { renameSync(temporary, repository) }
    catch (error) { if (!existsSync(dataPath(repository, manifest))) throw error }
  } finally { rmSync(temporary, { recursive: true, force: true }) }
  return repository
}

function resolveBusinessSource(root: string, selector: string, originOverride?: string) {
  const identity = businessIdentity(selector), { id, tag, variantId } = identity
  const origin = originOverride ?? businessAgentsRoot(root), sourcePath = businessIdentityPath(identity)
  let repository = origin, base = sourcePath, commit: string | undefined
  if (tag !== undefined) {
    if (!tag) throw new Error('Git tag 不能为空')
    const pinnedCommit = /^[0-9a-f]{40}$/.test(tag)
    commit = git(origin, ['--no-replace-objects', 'rev-parse', '--verify', pinnedCommit ? `${tag}^{commit}` : `refs/tags/${tag}^{commit}`])
    repository = fixedBusinessSnapshot(root, origin, identity, commit)
    base = `agents/${id}`
  }
  const read = (path: string, optional = false) => {
    const file = dataPath(repository, path)
    return optional && !existsSync(file) ? undefined : readFileSync(file, 'utf8')
  }
  const path = `${base}/harness.yaml`, text = read(path)!
  const harness = parseBusinessHarness(id, text, readBusinessAssetContract(origin, commit), `${sourcePath}/harness.yaml`)
  const source: Record<string, any> = { ...harnessSource(id, base, harness, read, text), source_kind: 'business',
    ...(harness.loadable_assets ? { preset_id: harness.loadable_assets.preset_id } : {}),
    source_id: businessSelector(identity), source_path: sourcePath, asset_root: base, repository_root: repository,
    ...(variantId ? { variant_id: variantId } : {}),
    business_repository: origin, ...(tag === undefined ? {} : { tag, source_commit: commit }) }
  return { source, harness }
}

export function runtimeSource(root: string, selector: string, commit?: string): Record<string, any> {
  if (selector.startsWith('business:')) {
    const source = businessSource(root, selector)
    if (commit && source.source_commit !== commit.replace(/^git:/, '')) {
      throw new Error(source.variant_id ? '算力变体的固定 Git 提交不一致' : '固定提交与业务 Git tag 不一致；当前工作树不接受 source_ref')
    }
    return source
  }
  throw new Error('研究版本已停用，请选择 business-agents 中的智能体或 Git tag')
}

function activeBusinessAgents<T>(manifest: ReturnType<typeof readBusinessManifest>, read: (id: string) => T) {
  const entries: Record<string, T> = Object.create(null)
  const errors: Record<string, string> = Object.create(null)
  for (const entry of manifest?.agents ?? []) {
    if (entry.status !== 'active') continue
    const id = entry.agent_id
    try {
      if (!AGENT_ID.test(id) || entry.path !== `agents/${id}`) throw new Error('业务仓索引路径与智能体 ID 不一致')
      entries[id] = read(id)
    } catch (error) { errors[id] = (error as Error).message }
  }
  return { entries: { ...entries }, errors: { ...errors } }
}

export function businessSources(root: string) {
  const repository = businessAgentsRoot(root)
  const { entries: sources, errors } = activeBusinessAgents(readBusinessManifest(repository), id => businessSource(root, id))
  return { repository, sources, errors }
}

/** 评测摘要只需要索引中当前智能体的展示名称。 */
export function businessAgentIdentities(root: string, signal: AbortSignal) {
  const repository = businessAgentsRoot(root)
  const contract = readBusinessAssetContract(repository, null)
  const { entries, errors } = activeBusinessAgents(readBusinessManifest(repository, contract ?? null), id => {
    signal.throwIfAborted()
    const path = dataPath(repository, `agents/${id}/harness.yaml`)
    const stat = lstatSync(path)
    if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error('Harness 须为不超过 1 MiB 的普通文件')
    const harness = parseBusinessHarness(id, readFileSync(path, 'utf8'), contract)
    const name = typeof harness.agent.name === 'string' ? harness.agent.name : id
    return { id, name }
  })
  signal.throwIfAborted()
  return { agents: Object.keys(entries).sort().map(id => entries[id]!), source_catalog: { errors } }
}

export function businessDetail(root: string, selector: string, revision?: { branch: string | null; commit: string | null; asset_commit: string | null; dirty: boolean; versions: ReturnType<typeof businessVersions> }, snapshot?: { files: string[]; digest: string }) {
  const { source, harness } = resolveBusinessSource(root, selector)
  const repository = source.repository_root, id = source.agent_id as string
  const directory = dataPath(repository, source.asset_root), identity = businessIdentity(selector)
  const rootExcluded = businessAssetRootExclusions(identity.variantId), paths = businessGitPathspec(identity)
  const files = snapshot?.files ?? candidateFiles(directory, [], rootExcluded).sort()
  const origin = source.business_repository
  const info = (args: string[]) => {
    const result = spawnSync('git', args, { cwd: origin, encoding: 'utf8' })
    return result.status === 0 ? result.stdout.trim() : null
  }
  return { id, name: harness.agent.name ?? id, notes: harness.agent.notes ?? null, source_id: source.source_id,
    repository: origin, path: directory, tag: source.tag ?? null, source_path: source.source_path,
    ...(identity.variantId ? { variant_id: identity.variantId } : {}),
    ...(revision ?? { branch: source.tag ? null : info(['branch', '--show-current']), commit: source.source_commit ?? info(['rev-parse', 'HEAD']),
    asset_commit: source.source_commit ?? info(['log', '-1', '--format=%H', '--', ...paths]), dirty: !source.tag && Boolean(info(['status', '--porcelain', '--', ...paths])),
    versions: businessVersions(root, id) }),
    digest: snapshot?.digest ?? `sha256:${candidateDigest(directory, rootExcluded)}`, profile: source.profile, harness, files }
}

export function businessList(root: string) {
  const catalog = businessSources(root)
  return { repository: catalog.repository, errors: catalog.errors,
    agents: Object.keys(catalog.sources).sort().map(id => businessDetail(root, id)) }
}

function gitAsync(repository: string, args: string[], signal?: AbortSignal, input?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile('git', args, { cwd: repository, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, signal },
      (error, stdout, stderr) => error ? reject(new Error(stderr.trim() || error.message)) : resolve(stdout.trim()))
    child.stdin?.end(input)
  })
}

/** 一次读取全部 tag 和对象存在性，避免按智能体/tag 启动子进程。 */
export async function businessVersionCatalogAsync(root: string, ids: string[], signal?: AbortSignal) {
  for (const id of ids) if (!AGENT_ID.test(id)) throw new Error('业务智能体 ID 无效')
  const repository = businessAgentsRoot(root)
  const rows = await gitAsync(repository, ['for-each-ref', '--sort=-creatordate', '--format=%(refname:strip=2)%09%(objectname)%09%(*objectname)', 'refs/tags'], signal)
  const tags = rows.split('\n').filter(Boolean).map(row => {
    const [tag, object, peeled] = row.split('\t')
    return { tag: tag!, commit: peeled || object! }
  })
  const queries = ids.flatMap(id => tags.map(tag => ({ id, ...tag, object: `refs/tags/${tag.tag}:agents/${id}/harness.yaml` })))
  const result = Object.fromEntries(ids.map(id => [id, [] as ReturnType<typeof businessVersions>]))
  if (!queries.length) return result
  const checked = (await gitAsync(repository, ['cat-file', '--batch-check=%(objecttype)'], signal, queries.map(row => row.object).join('\n') + '\n')).split('\n')
  if (checked.length !== queries.length) throw new Error('业务仓 Git tag 对象读取不完整')
  queries.forEach((row, index) => {
    if (checked[index] === 'blob') result[row.id]!.push({ tag: row.tag, commit: row.commit, source_id: `business:${row.id}@${encodeURIComponent(row.tag)}` })
  })
  return result
}

/** HTTP 列表的 Git、资产扫描和摘要读取不占用网关事件循环。 */
export async function businessListAsync(root: string, signal?: AbortSignal) {
  const catalog = businessSources(root), ids = Object.keys(catalog.sources).sort()
  const info = async (args: string[]) => {
    try { return await gitAsync(catalog.repository, args, signal) }
    catch { signal?.throwIfAborted(); return null }
  }
  const [branch, commit, versions] = await Promise.all([
    info(['branch', '--show-current']), info(['rev-parse', 'HEAD']), businessVersionCatalogAsync(root, ids, signal),
  ])
  const agents = await Promise.all(ids.map(async id => {
    const paths = businessGitPathspec({ id })
    const [asset_commit, dirty, snapshot] = await Promise.all([
      info(['log', '-1', '--format=%H', '--', ...paths]), info(['status', '--porcelain', '--', ...paths]),
      candidateSnapshotAsync(join(catalog.repository, catalog.sources[id]!.asset_root), signal, businessAssetRootExclusions()),
    ])
    return businessDetail(root, id, { branch, commit, asset_commit, dirty: Boolean(dirty), versions: versions[id]! }, snapshot)
  }))
  return { repository: catalog.repository, errors: catalog.errors, agents }
}

export async function businessDetailAsync(root: string, selector: string, signal?: AbortSignal) {
  const source = businessSource(root, selector), id = source.agent_id as string
  const info = async (args: string[]) => {
    try { return await gitAsync(source.business_repository, args, signal) }
    catch { signal?.throwIfAborted(); return null }
  }
  const identity = businessIdentity(selector), paths = businessGitPathspec(identity)
  const [branch, commit, asset_commit, dirty, versions, snapshot] = await Promise.all([
    source.tag ? null : info(['branch', '--show-current']),
    source.source_commit ?? info(['rev-parse', 'HEAD']),
    source.source_commit ?? info(['log', '-1', '--format=%H', '--', ...paths]),
    source.tag ? null : info(['status', '--porcelain', '--', ...paths]),
    businessVersionCatalogAsync(root, [id], signal),
    candidateSnapshotAsync(join(source.repository_root, source.asset_root), signal, businessAssetRootExclusions(identity.variantId)),
  ])
  return businessDetail(root, selector, { branch, commit, asset_commit, dirty: Boolean(dirty), versions: versions[id]! }, snapshot)
}

function assetContent(bytes: Buffer): string | null {
  if (bytes.includes(0) || bytes.length > 2 * 1024 * 1024) return null
  try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes) } catch { return null }
}

export function businessRead(root: string, id: string, path: string) {
  const source = businessSource(root, id), directory = dataPath(source.repository_root, source.asset_root)
  assertAssetPath(path)
  if (!candidateFiles(directory, [], businessAssetRootExclusions(source.variant_id)).includes(path)) throw new Error('文件不在业务 Harness 资产中')
  const bytes = readFileSync(dataPath(directory, path))
  const content = assetContent(bytes)
  if (content === null) return { path, content: null, message: '此文件请在业务仓中查看' }
  return { path, ...assetText(path, content) }
}

function assetLocation(root: string, selector: string, path: string) {
  const source = businessSource(root, selector), base = `${source.source_path}/`
  try {
    if (typeof path !== 'string' || path.startsWith('agents/') && !path.startsWith(base)) throw new Error('路径不属于所选业务智能体')
    const rel = path.startsWith(base) ? path.slice(base.length) : path
    if (businessAssetRootExclusions(source.variant_id).includes(rel.split('/')[0]!)) throw new Error('路径不属于所选 Harness 运行资产')
    const file = dataPath(dataPath(source.repository_root, source.asset_root), rel)
    assertAssetPath(rel)
    return { source, file, rel, path: base + rel }
  } catch (error) {
    if (error instanceof AssetOperationError) throw error
    throw new AssetOperationError('path_rejected', (error as Error).message)
  }
}

export function businessAsset(root: string, selector: string, path: string) {
  const target = assetLocation(root, selector, path)
  if (!existsSync(target.file)) return { path: target.path, exists: false, kind: 'missing', content: '', sha256: null, editable: !target.source.tag }
  const stat = lstatSync(target.file)
  if (!stat.isFile()) return { path: target.path, kind: 'directory', editable: false }
  const bytes = readFileSync(target.file), text = assetContent(bytes)
  return { path: target.path, exists: true, size: bytes.length, kind: text !== null ? 'text' : 'binary',
    ...(text !== null ? assetText(target.path, text) : { sha256: sha256(bytes), editable: false }),
    ...(target.source.tag ? { editable: false, reason: 'Git tag 为只读快照；请切换到当前工作树编辑。' } : {}) }
}

/** 同一批先核对、后写入；失败恢复原文件，不向数据仓保存 Harness 副本。 */
export async function businessEdit(root: string, selector: string, edits: Record<string, any>[], preview = false, signal?: AbortSignal) {
  if (preview) return editBusinessAssets(root, selector, edits, true, signal)
  const source = businessSource(root, selector)
  if (source.tag) throw new AssetOperationError('read_only', 'Git tag 和固定提交为只读快照，请编辑当前工作树')
  const directory = dataPath(source.repository_root, source.asset_root)
  const descriptor = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try {
    if (!tryConfigLock(descriptor)) throw new AssetOperationError('conflict', '同一业务资产正在保存，请回读当前内容')
    return await editBusinessAssets(root, selector, edits, false, signal)
  } finally { closeSync(descriptor) }
}

async function editBusinessAssets(root: string, selector: string, edits: Record<string, any>[], preview: boolean, signal?: AbortSignal) {
  if (!Array.isArray(edits) || !edits.length) throw new AssetOperationError('invalid_request', '缺少 edits')
  const paths = new Set<string>()
  const rows = edits.map(edit => {
    const original = assetLocation(root, selector, edit.path)
    if (original.source.tag) throw new AssetOperationError('read_only', 'Git tag 为只读快照，请编辑当前工作树')
    const moved = edit.move_to !== undefined
    if (moved && (typeof edit.move_to !== 'string' || !edit.move_to || edit.content === null || original.rel === 'harness.yaml')) {
      throw new AssetOperationError('invalid_request', '移动需要目标路径和完整正文，不能移动 Harness 声明或同时删除')
    }
    const target = moved ? assetLocation(root, selector, edit.move_to) : original
    if (moved && target.path === original.path) throw new AssetOperationError('invalid_request', '移动目标不能与原路径相同')
    for (const path of moved ? [original.path, target.path] : [original.path]) {
      if (paths.has(path)) throw new AssetOperationError('invalid_request', '同一次写入不能包含重复或交叉路径')
      paths.add(path)
    }
    if (existsSync(original.file) && !lstatSync(original.file).isFile()) throw new AssetOperationError('path_rejected', '编辑目标必须是普通文件')
    const before = existsSync(original.file) ? readFileSync(original.file) : null
    if (edit.expected_sha256 !== (before === null ? null : sha256(before))) throw new AssetOperationError('conflict', '资产已变化，请重新读取后保存')
    if (moved && (before === null || existsSync(target.file))) throw new AssetOperationError('conflict', '移动来源不存在或目标已存在，请重新读取')
    if (edit.content === null && before === null) throw new AssetOperationError('invalid_request', '只能按原摘要删除已有文件')
    if (edit.content !== null && typeof edit.content !== 'string') throw new AssetOperationError('invalid_request', 'content 必须为文本或 null')
    const beforeContent = before === null ? null : assetContent(before)
    if (before !== null && edit.content !== null && (beforeContent === null || !assetText(original.rel, beforeContent).editable)) {
      throw new AssetOperationError('read_only', '二进制、大文件或含凭据的只读预览不能覆盖源码')
    }
    if (edit.content !== null) {
      assertAssetPath(target.rel, edit.content)
      if (!assetText(target.rel, edit.content).editable) throw new AssetOperationError('invalid_request', '凭据请通过运行配置维护')
    } else if (target.rel === 'harness.yaml') throw new AssetOperationError('invalid_request', '不能删除 Harness 声明')
    return { ...target, original, moved, before, mode: before === null ? undefined : lstatSync(original.file).mode & 0o777, content: edit.content as string | null }
  })
  await validateAssetSyntax(rows.map(row => ({ rel: row.path, content: row.content })), signal)
  if (signal?.aborted) throw new AssetOperationError('aborted', '草稿保存已取消')
  for (const row of rows) {
    assetLocation(root, selector, row.original.path)
    assetLocation(root, selector, row.path)
    if (row.rel === 'evaluation.md' && row.content !== null) {
      const parsed = await parseEvaluationDocument(root, row.content, signal)
      const before = row.original.rel === 'evaluation.md' ? row.before : null
      const existing = before ? (await parseEvaluationDocument(root, before.toString('utf8'), signal)).catalog : []
      try { validateCaseIds(existing, parsed.catalog) }
      catch (error) { throw new AssetOperationError('invalid_request', (error as Error).message) }
    }
    if (row.rel === 'harness.yaml') {
      let harness: Record<string, any>
      try { harness = load(row.content!) as Record<string, any> }
      catch { throw new AssetOperationError('invalid_request', '草稿格式无效', { path: row.path, checker: 'js-yaml', reason: 'Harness YAML 语法无效；未执行源码' }) }
      if (harness?.agent?.id !== row.source.agent_id) throw new AssetOperationError('invalid_request', 'Harness 的智能体 ID 不能改变')
      try { validateBusinessAsset(readBusinessAssetContract(row.source.business_repository), 'harness', harness, row.path) }
      catch (error) { throw new AssetOperationError('invalid_request', (error as Error).message) }
    }
    const current = existsSync(row.original.file) ? readFileSync(row.original.file) : null
    if ((current === null ? null : sha256(current)) !== (row.before === null ? null : sha256(row.before))) {
      throw new AssetOperationError('conflict', '资产已变化，请重新读取后保存')
    }
    if (row.moved && existsSync(row.file)) throw new AssetOperationError('conflict', '移动目标已变化，请重新读取后保存')
  }
  if (!preview) {
    const written: typeof rows = []
    const createdDirectories = new Set<string>()
    try {
      for (const row of rows) {
        if (row.content === null) rmSync(row.file)
        else {
          for (let directory = dirname(row.file); !existsSync(directory); directory = dirname(directory)) createdDirectories.add(directory)
          atomicWrite(row.file, row.content, row.mode)
        }
        written.push(row)
        if (row.moved) rmSync(row.original.file)
      }
      for (const row of written) {
        const current = existsSync(row.file) ? sha256(readFileSync(row.file)) : null
        if (current !== (row.content === null ? null : sha256(row.content)) || row.moved && existsSync(row.original.file)) {
          throw new AssetOperationError('conflict', '保存后回读发现变化，请核对业务仓中的实际内容')
        }
      }
    } catch (error) {
      for (const row of written.reverse()) {
        if (row.content === null) { if (!existsSync(row.file)) atomicWrite(row.file, row.before!, row.mode); continue }
        if (!existsSync(row.file) || sha256(readFileSync(row.file)) !== sha256(row.content)) continue
        if (row.moved) {
          if (!existsSync(row.original.file)) atomicWrite(row.original.file, row.before!, row.mode)
          rmSync(row.file)
        } else if (row.before === null) rmSync(row.file)
        else atomicWrite(row.file, row.before, row.mode)
      }
      for (const directory of [...createdDirectories].sort((left, right) => right.length - left.length)) {
        try { rmdirSync(directory) } catch { /* 只移除本次创建且仍为空的目录。 */ }
      }
      throw error
    }
  }
  return { written: rows.map(row => ({ path: row.path, sha256: row.content === null ? null : sha256(row.content),
      ...(row.moved ? { previous_path: row.original.path } : {}), ...(row.content === null ? { deleted: true } : {}) })),
    edits: rows.map(row => {
      const beforeContent = row.before === null ? null : assetContent(row.before)
      const before = beforeContent === null ? '' : assetText(row.original.path, beforeContent).content.split('\n').map(line => '-' + line).join('\n')
      const after = row.content?.split('\n').map(line => '+' + line).join('\n') ?? ''
      return { path: row.path, before_sha256: row.before === null ? null : sha256(row.before), after_sha256: row.content === null ? null : sha256(row.content),
        changed: row.moved || row.before === null || row.content === null || !row.before.equals(Buffer.from(row.content)),
        ...(row.moved ? { previous_path: row.original.path } : {}), ...(row.content === null ? { deleted: true } : {}),
        diff: `--- ${row.original.path}\n+++ ${row.path}\n@@\n${before}\n${after}` }
    }), dry_run: preview }
}
