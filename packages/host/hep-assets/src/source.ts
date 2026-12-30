import { createHash } from 'node:crypto'
import { execFile, spawnSync } from 'node:child_process'
import { readdirSync, fstatSync, renameSync, realpathSync, closeSync, constants, openSync, existsSync, readFileSync, mkdirSync, rmSync, rmdirSync, lstatSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { parseEnv } from 'node:util'
import { load } from 'js-yaml'
import { EvaluationContractError, parseEvaluationDocument, validateCaseIds } from '@harness-engineering-platform/hep-assets/evaluation-document'
import { atomicWrite, dataPath, removeAssetFile, sha256 } from '@harness-engineering-platform/hep-assets/asset-files'
import { assertAssetPath, candidateDigest, candidateFiles, candidateSnapshotAsync } from '@harness-engineering-platform/hep-assets/candidate-files'
import { businessAssetRootExclusions, businessGitPathspec, businessIdentity, businessIdentityPath, businessSelector,
  BUSINESS_AGENT_ID as AGENT_ID, BUSINESS_VARIANT_ID, type BusinessIdentity } from '@harness-engineering-platform/hep-assets/business-identity'
import { nativeHarnessBundle, parseHarnessRuntime, readHarnessDeclaration } from '@harness-engineering-platform/hep-assets/harness-runtime-config'
import { AssetOperationError } from '@harness-engineering-platform/hep-assets/asset-error'
import { assertCurrentBusinessVersion, readBusinessAssetContract, readBusinessManifest, validateAuthoredBusinessHarness,
  validateBusinessAsset, validateBusinessHarness, verifyBusinessAssetCatalog } from '@harness-engineering-platform/hep-assets/business-asset-contract'
import { businessExport } from '@harness-engineering-platform/hep-assets/business-module'
import { assetText } from './asset-text.ts'
import { readBusinessAssetHistory } from '../contracts/business-git-history.ts'
import { validateAssetSyntax } from './asset-syntax.ts'
import { tryConfigLock } from '@harness-engineering-platform/hep-context/config-lock'
import { withPublicationScratch, publishStagedDirectory } from '@harness-engineering-platform/hep-context/migration-file'
import { workspaceLocalRelativePath } from '@harness-engineering-platform/hep-context/paths'
import { sha256File } from '@harness-engineering-platform/hep-context/sha256-file'
import { businessAgentsRoot } from '@harness-engineering-platform/hep-context/workspace'
export { businessIdentity }

export function verifyBusinessCatalog(data: string, business: string) {
  verifyBusinessAssetCatalog(business)
  const { errors } = businessSources(data, business)
  if (Object.keys(errors).length) throw new Error(`业务 Harness 校验失败：${Object.keys(errors).join('、')}`)
}

export function verifyBusinessImports(data: string, business: string) {
  const file = dataPath(data, 'workspace.json')
  const descriptor = JSON.parse(readFileSync(file, 'utf8'))
  for (const item of descriptor.extensions ?? []) {
    for (const specifier of Object.keys(item.imports ?? {})) {
      let exported: ReturnType<typeof businessExport>
      try { exported = businessExport(data, specifier, '.mjs', business) }
      catch { exported = businessExport(data, specifier, '.json', business) }
      if (sha256File(exported.file) !== exported.sha256) throw new Error(`业务导出与数据仓登记摘要不符：${specifier}`)
    }
  }
}

type MapValue = Record<string, any>

function businessEntry(value: unknown) {
  if (value === undefined) return
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('business_entry 声明无效')
  const entry = value as Record<string, unknown>
  if (Object.keys(entry).length !== 3 || entry.kind !== 'native_command' || typeof entry.name !== 'string'
    || !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(entry.name) || typeof entry.definition_id !== 'string'
    || !/^[a-z][a-z0-9-]{0,63}\/[a-z][a-z0-9-]{0,63}$/.test(entry.definition_id)) throw new Error('business_entry 原生命令标识无效')
  return { kind: entry.kind, name: entry.name, definition_id: entry.definition_id }
}

function relativeHarnessAsset(value: unknown): string {
  if (typeof value !== 'string' || !value || value.startsWith('/') || value.includes('\\')
    || value.split('/').some(part => !part || part === '.' || part === '..')) throw new Error('装载入口必须是版本内的相对路径')
  return value
}

type ReadAsset = (path: string, optional?: boolean) => string | undefined

function harnessProfile(base: string, harness: MapValue) {
  assertCurrentBusinessVersion(`${base}/harness.yaml`, harness.schema_version)
  const assets = harness.loadable_assets
  if (!assets) throw new Error('业务 Harness 缺少 loadable_assets 装载声明')
  const home = 'dsh-home'
  if (assets.home !== home) throw new Error('原生装载须使用 dsh-home')
  const runtimeProfile = assets.profile
  if (runtimeProfile !== 'web' && runtimeProfile !== 'sdk') throw new Error('loadable_assets.profile 只支持 web 或 sdk')
  const presetId = assets.preset_id
  if (typeof presetId !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(presetId)) throw new Error('preset_id 格式无效')
  return { assets, home, runtimeProfile, presetId, profile: `${home}/profiles/${runtimeProfile}/package.json` }
}

function harnessEnvironment(base: string, harness: MapValue, read: ReadAsset) {
  const names = harness.credential_environment_keys ?? []
  if (!Array.isArray(names) || names.some(name => typeof name !== 'string' || !/^[A-Z][A-Z0-9_]*$/.test(name))) {
    throw new Error('credential_environment_keys 必须是环境变量名称列表')
  }
  const path = `${base}/deployment.env.example`
  const text = read(path, true)
  const defaults = text === undefined ? {} : parseEnv(text)
  const invalid = Object.keys(defaults).find(name => !/^[A-Z][A-Z0-9_]*$/.test(name))
  if (invalid) throw new Error(`${path} 包含无效环境变量名：${invalid}；请使用大写字母、数字和下划线，且以字母开头`)
  return { optional_env_names: [...new Set([...names, ...Object.keys(defaults)])], environment_defaults: defaults }
}

export function harnessSource(agentId: string, base: string, harness: MapValue, read: ReadAsset, text: string): MapValue {
  const { assets, home, runtimeProfile, presetId, profile } = harnessProfile(base, harness)
  const runtime = parseHarnessRuntime(text)
  return {
    agent_id: agentId, candidate_root: `${base}/${home}`, profile: runtimeProfile,
    ...(runtime ? { harness_runtime: runtime } : {}),
    harness_schema_version: harness.schema_version,
    patch: 'cordis.patch.yml', preset: relativeHarnessAsset(assets.preset_file ?? `${presetId}/agent.cordis.yml`),
    guard: assets.guard ? relativeHarnessAsset(assets.guard) : null,
    config_markers: ['/var/lib/dsh/' + nativeHarnessBundle(runtimeProfile, home).slice(home.length + 1) + '/presets'],
    ...(harness.business_entry === undefined ? {} : { business_entry: businessEntry(harness.business_entry) }),
    required_env_names: [], ...harnessEnvironment(base, harness, read),
    profile_manifest: `${base}/${profile}`,
  }
}


function git(repository: string, args: string[]): string {
  const result = spawnSync('git', args, { cwd: repository, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 })
  if (result.status !== 0) throw new Error(result.stderr.trim() || '业务仓 Git 读取失败')
  return result.stdout.trim()
}

export function businessSourceSelector(root: string, selector: string, candidatePath?: string) {
  const identity = businessIdentity(selector), { id, tag, variantId } = identity
  if (tag !== undefined || !candidatePath) return selector
  const cacheRoot = resolve(dataPath(root, workspaceLocalRelativePath('artifacts', 'business-sources')))
  const [commit, ...cached] = relative(cacheRoot, resolve(candidatePath)).replaceAll('\\', '/').split('/')
  if (/^[a-f0-9]{40}$/.test(commit ?? '')) {
    if (!variantId && cached.join('/') === `${id}/agents/${id}`) return businessSelector({ id, tag: commit })
    const selected = cached[2]
    if (selected && BUSINESS_VARIANT_ID.test(selected) && (!variantId || variantId === selected)
      && cached.join('/') === `_variants/${id}/${selected}/agents/${id}`) {
      return businessSelector({ id, variantId: selected, tag: commit })
    }
  }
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
  const queries = businessVersionQueries(git(repository, businessTagRefs), [id])
  if (!queries.length) return []
  const result = spawnSync('git', gitReadVersionObjects, { cwd: repository, maxBuffer: businessVersionReadLimit, input: versionQueryInput(queries) })
  if (result.status !== 0) throw new Error(result.stderr.toString().trim() || result.error?.message || '业务仓 Git 对象读取失败')
  return parseBusinessVersionObjects([id], queries, result.stdout)[id]!
}

export function businessSource(root: string, selector: string, originOverride?: string): Record<string, any> {
  return resolveBusinessSource(root, selector, originOverride).source
}

function parseBusinessHarness(id: string, text: string, repository: string, commit?: string | null, path = `agents/${id}/harness.yaml`) {
  const harness = readHarnessDeclaration(text)
  validateBusinessHarness(repository, harness, path, commit)
  if (harness.agent?.id !== id) throw new Error('业务 Harness 与智能体 ID 不一致')
  return harness
}

type FileIdentity = { mode: number; blob: string }

function fixedFiles(origin: string, identity: BusinessIdentity, commit: string) {
  const listing = git(origin, ['--no-replace-objects', 'ls-tree', '-rz', commit + ':' + businessIdentityPath(identity)])
  const files = new Map<string, FileIdentity>()
  const excluded = businessAssetRootExclusions(identity.variantId)
  for (const record of listing.split('\0').filter(Boolean)) {
    const match = /^(100644|100755) blob ([0-9a-f]{40})\t(.+)$/u.exec(record)
    if (excluded.includes(record.slice(record.indexOf('\t') + 1).split('/')[0]!)) continue
    if (!match) throw Error('固定业务来源包含未支持的文件类型或路径')
    const path = 'agents/' + identity.id + '/' + match[3]
    files.set(path, { mode: match[1] === '100755' ? 0o755 : 0o644, blob: match[2] })
  }
  if (!files.has('agents/' + identity.id + '/harness.yaml')) throw Error('固定 Git 来源中没有所选 Harness')
  return files
}

function matchesGitTree(directory: string, expected: Map<string, FileIdentity>) {
  const remaining = new Map(expected)
  function visit(prefix: string): boolean {
    for (const name of readdirSync(join(directory, prefix))) {
      const path = prefix ? prefix + '/' + name : name
      const file = join(directory, path)
      const info = lstatSync(file)
      if (info.isDirectory()) {
        if (![...remaining.keys()].some(key => key.startsWith(path + '/')) || !visit(path)) return false
        continue
      }
      const entry = remaining.get(path)
      if (!entry || !info.isFile() || (info.mode & 0o7777) !== entry.mode) return false
      const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW)
      try {
        const content = readFileSync(fd)
        const blob = createHash('sha1').update('blob ' + content.length + '\0').update(content).digest('hex')
        if (entry.blob !== blob) return false
      } finally { closeSync(fd) }
      remaining.delete(path)
    }
    return true
  }
  return visit('') && remaining.size === 0
}

function reuseSnapshot(owner: string, path: string, expected: Map<string, FileIdentity>) {
  const info = lstatSync(path, { throwIfNoEntry: false })
  if (!info) return
  if (!info.isDirectory() || realpathSync(path) !== resolve(path)) throw Error('固定 Git 缓存必须是实体目录')
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try {
    if (!tryConfigLock(fd, true)) throw Error('固定 Git 缓存正在校验，请重试')
    const locked = fstatSync(fd)
    if (matchesGitTree(path, expected)) return true
    if (!tryConfigLock(fd)) throw Error('固定 Git 缓存正在恢复，请重试')
    withPublicationScratch(owner, scratch => {
      const current = lstatSync(path)
      if (current.ino !== locked.ino || current.dev !== locked.dev || realpathSync(path) !== resolve(path)) {
        throw Error('固定 Git 缓存在恢复期间发生变化，请重试')
      }
      renameSync(path, join(scratch, 'invalid-source'))
    })
  } finally { closeSync(fd) }
}

function fixedBusinessSnapshot(root: string, origin: string, identity: BusinessIdentity, commit: string) {
  const { id, variantId } = identity
  const cacheRoot = dataPath(root, workspaceLocalRelativePath('artifacts', 'business-sources'))
  const location = variantId ? `${commit}/_variants/${id}/${variantId}` : `${commit}/${id}`
  const repository = dataPath(cacheRoot, location)
  const base = `agents/${id}`
  const expected = fixedFiles(origin, identity, commit)
  if (reuseSnapshot(root, repository, expected)) return repository
  publishStagedDirectory(root, repository, 'business-source', temporary => {
    const archive = spawnSync('git', ['--no-replace-objects', '-c', 'tar.umask=0022', 'archive', commit, '--', ...businessGitPathspec(identity)], {
      cwd: origin, maxBuffer: 256 * 1024 * 1024,
    })
    if (archive.status !== 0) throw new Error('固定 Git 来源中没有所选 Harness')
    const destination = variantId ? join(temporary, base) : temporary
    if (variantId) mkdirSync(destination, { recursive: true })
    const unpack = spawnSync('tar', ['-xf', '-', '--same-permissions', '-C', destination, ...(variantId ? ['--strip-components=4'] : [])], { input: archive.stdout })
    if (unpack.status !== 0) throw new Error('业务 Harness 缓存展开失败')
  }, directory => {
    if (!matchesGitTree(directory, expected)) throw Error('固定 Git 缓存与已锁定的文件、内容或权限不符')
  })
  return repository
}

function isCurrentHarnessDeclaration(text: string) {
  try {
    const harness = readHarnessDeclaration(text)
    return harness.schema_version === '3.0' && harness.loadable_assets?.home === 'dsh-home'
  } catch { return false }
}

function resolveBusinessSource(root: string, selector: string, originOverride?: string) {
  const identity = businessIdentity(selector), { id, tag, variantId } = identity
  const origin = originOverride ?? businessAgentsRoot(root), sourcePath = businessIdentityPath(identity)
  const declaration = `${sourcePath}/harness.yaml`
  let repository = origin, base = sourcePath, commit: string | undefined
  if (tag !== undefined) {
    if (!tag) throw new Error('Git tag 不能为空')
    const pinnedCommit = /^[0-9a-f]{40}$/.test(tag)
    commit = git(origin, ['--no-replace-objects', 'rev-parse', '--verify', pinnedCommit ? `${tag}^{commit}` : `refs/tags/${tag}^{commit}`])
    const text = git(origin, ['--no-replace-objects', 'cat-file', '-p', `${commit}:${declaration}`])
    parseBusinessHarness(id, text, origin, commit, declaration)
    repository = fixedBusinessSnapshot(root, origin, identity, commit)
    base = `agents/${id}`
  }
  const read = (path: string, optional = false) => {
    const file = dataPath(repository, path)
    return optional && !existsSync(file) ? undefined : readFileSync(file, 'utf8')
  }
  const path = `${base}/harness.yaml`, text = read(path)!
  const assetContract = readBusinessAssetContract(origin, commit)
  const harness = parseBusinessHarness(id, text, origin, commit, `${sourcePath}/harness.yaml`)
  const source: Record<string, any> = { ...harnessSource(id, base, harness, read, text), source_kind: 'business',
    ...(harness.loadable_assets ? { preset_id: harness.loadable_assets.preset_id } : {}),
    ...(assetContract && harness.agent.retention === 'ephemeral' ? { retention: 'ephemeral' } : {}),
    source_id: businessSelector(identity), source_path: sourcePath, asset_root: base, repository_root: repository,
    ...(variantId ? { variant_id: variantId } : {}),
    business_repository: origin, ...(tag === undefined ? {} : { tag, source_commit: commit }) }
  return { source, harness }
}

export function runtimeSource(root: string, selector: string, commit?: string): Record<string, any> {
  if (selector.startsWith('business:')) {
    const { source } = resolveBusinessSource(root, selector)
    if (commit && source.source_commit !== commit.replace(/^git:/, '')) {
      throw new Error(source.variant_id ? '算力变体的固定 Git 提交不一致' : '固定提交与业务 Git tag 不一致；当前工作树不接受 source_ref')
    }
    return source
  }
  throw new Error('研究版本已停用，请选择 business-agents 中的智能体或 Git tag')
}

export type AssetDependencyCandidate = { path: string; assertOrigin: (assetRoot: string, candidatePath: string) => string }

export function assetDependencySource(root: string, id: string, runtimeCandidate?: AssetDependencyCandidate) {
  if (runtimeCandidate && (!runtimeCandidate.path || typeof runtimeCandidate.assertOrigin !== 'function')) {
    throw new Error('运行 Candidate 缺少已声明的来源核对')
  }
  const sourceId = runtimeCandidate?.path && id.startsWith('business:') ? businessSourceSelector(root, id, runtimeCandidate.path) : id
  const selected = runtimeCandidate?.assertOrigin(root, runtimeCandidate.path)
  if (typeof sourceId !== 'string' || !sourceId) throw new Error('业务来源不能为空')
  const source = runtimeSource(root, sourceId)
  const candidate = resolve(source.repository_root, source.candidate_root, '..')
  if (selected && resolve(selected) !== candidate) throw new Error('依赖来源版本不一致')
  return { id: source.source_id as string, candidate, rootExclusions: businessAssetRootExclusions(source.variant_id) }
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

export function businessSources(root: string, repository = businessAgentsRoot(root)) {
  const { entries: sources, errors } = activeBusinessAgents(readBusinessManifest(repository), id => businessSource(root, id, repository))
  return { repository, sources, errors }
}

export function businessAgentIdentities(root: string, signal: AbortSignal) {
  const repository = businessAgentsRoot(root)
  const contract = readBusinessAssetContract(repository, null)
  const { entries, errors } = activeBusinessAgents(readBusinessManifest(repository, contract ?? null), id => {
    signal.throwIfAborted()
    const path = dataPath(repository, `agents/${id}/harness.yaml`)
    const stat = lstatSync(path)
    if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error('Harness 须为不超过 1 MiB 的普通文件')
    const harness = parseBusinessHarness(id, readFileSync(path, 'utf8'), repository, null)
    const name = typeof harness.agent.name === 'string' ? harness.agent.name : id
    return { id, name }
  })
  signal.throwIfAborted()
  return { agents: Object.keys(entries).sort().map(id => entries[id]!), source_catalog: { errors } }
}

function describeBusinessSource({ source, harness }: ReturnType<typeof resolveBusinessSource>) {
  const id = source.agent_id as string
  return {
    id, name: harness.agent.name ?? id, notes: harness.agent.notes ?? null,
    source_id: source.source_id as string, repository: source.business_repository as string,
    path: dataPath(source.repository_root, source.asset_root), tag: source.tag ?? null,
    source_path: source.source_path, profile: source.profile,
    ...(source.variant_id ? { variant_id: source.variant_id } : {}),
  }
}

export function businessDetail(root: string, selector: string, revision?: { branch: string | null; commit: string | null; asset_commit: string | null; dirty: boolean; versions: ReturnType<typeof businessVersions> }, snapshot?: { files: string[]; digest: string }) {
  const resolved = resolveBusinessSource(root, selector)
  const { source, harness } = resolved
  const summary = describeBusinessSource(resolved)
  const { id, path: directory, repository: origin } = summary
  const identity = businessIdentity(selector)
  const rootExcluded = businessAssetRootExclusions(identity.variantId), paths = businessGitPathspec(identity)
  const files = snapshot?.files ?? candidateFiles(directory, [], rootExcluded).sort()
  const info = (args: string[]) => {
    const result = spawnSync('git', args, { cwd: origin, encoding: 'utf8' })
    return result.status === 0 ? result.stdout.trim() : null
  }
  return { ...summary,
    ...(revision ?? { branch: source.tag ? null : info(['branch', '--show-current']), commit: source.source_commit ?? info(['rev-parse', 'HEAD']),
    asset_commit: source.source_commit ?? readBusinessAssetHistory(origin, identity, info(['log', '-1', '--format=%H', '--', ...paths])),
    dirty: !source.tag && Boolean(info(['status', '--porcelain', '--', ...paths])),
    versions: businessVersions(root, id) }),
    digest: snapshot?.digest ?? `sha256:${candidateDigest(directory, rootExcluded)}`, harness, files }
}

export function businessList(root: string) {
  const catalog = businessSources(root)
  return { repository: catalog.repository, errors: catalog.errors,
    agents: Object.keys(catalog.sources).sort().map(id => businessDetail(root, id)) }
}

function gitAsync(repository: string, args: string[], signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile('git', args, { cwd: repository, encoding: 'utf8', maxBuffer: businessVersionReadLimit, signal },
      (error, stdout, stderr) => error ? reject(new Error(stderr.trim() || error.message)) : resolve(stdout.trim()))
    child.stdin?.end()
  })
}

const businessVersionReadLimit = 8 * 1024 * 1024
const businessTagRefs = ['--no-replace-objects', 'for-each-ref', '--sort=-creatordate', '--format=%(refname:strip=2)%09%(objectname)%09%(*objectname)', 'refs/tags']
const gitReadVersionObjects = ['--no-replace-objects', 'cat-file', '--batch']
type BusinessVersion = { tag: string; commit: string; source_id: string }

function businessVersionQueries(refs: string, ids: string[]) {
  const tags = refs.split('\n').filter(Boolean).map(row => {
    const [tag, object, peeled] = row.split('\t')
    return { tag: tag!, commit: peeled || object! }
  })
  return ids.flatMap(id => tags.map(tag => ({ id, ...tag, object: `${tag.commit}:agents/${id}/harness.yaml` })))
}

function versionQueryInput(queries: ReturnType<typeof businessVersionQueries>) {
  return queries.map(query => query.object).join('\n') + '\n'
}

function parseBusinessVersionObjects(ids: string[], queries: ReturnType<typeof businessVersionQueries>, payload: Buffer) {
  const result = Object.fromEntries(ids.map(id => [id, [] as BusinessVersion[]]))
  let offset = 0
  for (const row of queries) {
    const lineEnd = payload.indexOf(10, offset)
    if (lineEnd < 0) throw new Error('业务仓 Git tag 对象读取不完整')
    const header = payload.toString('ascii', offset, lineEnd)
    offset = lineEnd + 1
    if (header === `${row.object} missing`) continue
    const object = /^[a-f0-9]{40} (\w+) (\d+)$/.exec(header)
    const size = Number(object?.[2])
    const end = offset + size
    if (!Number.isSafeInteger(size) || payload[end] !== 10) throw new Error('业务仓 Git tag 对象读取不完整')
    if (object?.[1] === 'blob' && isCurrentHarnessDeclaration(payload.toString('utf8', offset, end))) {
      result[row.id]!.push({ tag: row.tag, commit: row.commit, source_id: businessSelector({ id: row.id, tag: row.tag }) })
    }
    offset = end + 1
  }
  if (offset !== payload.length) throw new Error('业务仓 Git tag 对象读取不完整')
  return result
}

export async function businessVersionCatalogAsync(root: string, ids: string[], signal?: AbortSignal) {
  for (const id of ids) if (!AGENT_ID.test(id)) throw new Error('业务智能体 ID 无效')
  const repository = businessAgentsRoot(root)
  const queries = businessVersionQueries(await gitAsync(repository, businessTagRefs, signal), ids)
  const payload = queries.length ? await new Promise<Buffer>((resolve, reject) => {
    const child = execFile('git', gitReadVersionObjects, { cwd: repository, encoding: 'buffer', maxBuffer: businessVersionReadLimit, signal },
      (error, stdout, stderr) => error ? reject(new Error(stderr.toString().trim() || error.message)) : resolve(stdout))
    child.stdin?.on('error', () => {})
    child.stdin?.end(versionQueryInput(queries))
  }) : Buffer.alloc(0)
  return parseBusinessVersionObjects(ids, queries, payload)
}

export async function businessCatalogAsync(root: string, signal?: AbortSignal, worktreeStatus = false) {
  const repository = businessAgentsRoot(root)
  const { entries, errors } = activeBusinessAgents(readBusinessManifest(repository), id => {
    signal?.throwIfAborted()
    return resolveBusinessSource(root, id, repository)
  })
  signal?.throwIfAborted()
  const ids = Object.keys(entries).sort()
  const versions = await businessVersionCatalogAsync(root, ids, signal)
  const agents = await Promise.all(ids.map(async id => {
    const agent = describeBusinessSource(entries[id]!)
    if (!worktreeStatus) return { ...agent, versions: versions[id]! }
    const dirty = await gitAsync(repository, ['--no-optional-locks', 'status', '--porcelain', '--', ...businessGitPathspec({ id })], signal)
      .then(Boolean, () => { signal?.throwIfAborted(); return false })
    return { ...agent, versions: versions[id]!, dirty }
  }))
  return { repository, errors, agents }
}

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
    return businessDetail(root, id, { branch, commit,
      asset_commit: readBusinessAssetHistory(catalog.repository, { id }, asset_commit), dirty: Boolean(dirty), versions: versions[id]! }, snapshot)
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
  return businessDetail(root, selector, { branch, commit,
    asset_commit: source.source_commit ?? readBusinessAssetHistory(source.business_repository, identity, asset_commit),
    dirty: Boolean(dirty), versions: versions[id]! }, snapshot)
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

export async function businessEdit(root: string, selector: string, edits: Record<string, any>[], preview = false, signal?: AbortSignal, resume = false) {
  if (preview) return editBusinessAssets(root, selector, edits, true, signal)
  const source = businessSource(root, selector)
  if (source.tag) throw new AssetOperationError('read_only', 'Git tag 和固定提交为只读快照，请编辑当前工作树')
  const directory = dataPath(source.repository_root, source.asset_root)
  const descriptor = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try {
    if (!tryConfigLock(descriptor)) throw new AssetOperationError('conflict', '同一业务资产正在保存，请回读当前内容')
    return await editBusinessAssets(root, selector, edits, false, signal, resume)
  } finally { closeSync(descriptor) }
}

function businessAssetEditDestination(root: string, selector: string, original: ReturnType<typeof assetLocation>, edit: Record<string, any>) {
  if (edit.move_to === undefined) return original
  if (typeof edit.move_to !== 'string' || !edit.move_to || edit.content === null || original.rel === 'harness.yaml') {
    throw new AssetOperationError('invalid_request', '移动需要目标路径和完整正文，不能移动 Harness 声明或同时删除')
  }
  const target = assetLocation(root, selector, edit.move_to)
  if (target.path === original.path) throw new AssetOperationError('invalid_request', '移动目标不能与原路径相同')
  return target
}

function validateBusinessEditContent(original: string, target: string, before: Buffer | null, content: unknown): asserts content is string | null {
  if (content === null) {
    if (before === null) throw new AssetOperationError('invalid_request', '只能按原摘要删除已有文件')
    if (target === 'harness.yaml') throw new AssetOperationError('invalid_request', '不能删除 Harness 声明')
    return
  }
  if (typeof content !== 'string') throw new AssetOperationError('invalid_request', 'content 必须为文本或 null')
  if (before !== null) {
    const beforeContent = assetContent(before)
    if (beforeContent === null || !assetText(original, beforeContent).editable) {
      throw new AssetOperationError('read_only', '二进制、大文件或含凭据的只读预览不能覆盖源码')
    }
  }
  if (!assetText(target, content).editable) throw new AssetOperationError('invalid_request', '凭据请通过运行配置维护')
}

function businessEditAlreadyApplied(edit: Record<string, any>, current: string | null, resume: boolean) {
  if (!resume) return false
  if (edit.move_to !== undefined || typeof edit.content !== 'string') {
    throw new AssetOperationError('invalid_request', '工程续跑只接受已批准的原位文本写入')
  }
  return current === sha256(edit.content)
}

function planBusinessAssetEdits(root: string, selector: string, edits: Record<string, any>[], resume: boolean) {
  if (!Array.isArray(edits) || !edits.length) throw new AssetOperationError('invalid_request', '缺少 edits')
  const paths = new Set<string>()
  return edits.map(edit => {
    const original = assetLocation(root, selector, edit.path)
    if (original.source.tag) throw new AssetOperationError('read_only', 'Git tag 为只读快照，请编辑当前工作树')
    const target = businessAssetEditDestination(root, selector, original, edit)
    const moved = edit.move_to !== undefined
    for (const path of moved ? [original.path, target.path] : [original.path]) {
      if (paths.has(path)) throw new AssetOperationError('invalid_request', '同一次写入不能包含重复或交叉路径')
      paths.add(path)
    }
    if (existsSync(original.file) && !lstatSync(original.file).isFile()) throw new AssetOperationError('path_rejected', '编辑目标必须是普通文件')
    const before = existsSync(original.file) ? readFileSync(original.file) : null
    const current = before === null ? null : sha256(before)
    const applied = businessEditAlreadyApplied(edit, current, resume)
    if (edit.expected_sha256 !== current && !applied) throw new AssetOperationError('conflict', '资产已变化，请重新读取后保存')
    if (moved && (before === null || existsSync(target.file))) throw new AssetOperationError('conflict', '移动来源不存在或目标已存在，请重新读取')
    const content: unknown = edit.content
    validateBusinessEditContent(original.rel, target.rel, before, content)
    return { ...target, original, moved, before, applied, mode: before === null ? undefined : lstatSync(original.file).mode & 0o777, content }
  })
}

type PlannedBusinessAssetEdit = ReturnType<typeof planBusinessAssetEdits>[number]

function validateEditedEvaluation(row: PlannedBusinessAssetEdit, signal?: AbortSignal) {
  if (row.rel !== 'evaluation.md' || row.content === null) return
  const before = row.original.rel === 'evaluation.md' ? row.before : null
  try {
    const parsed = parseEvaluationDocument(row.content, signal)
    const existing = before ? parseEvaluationDocument(before.toString('utf8'), signal).catalog : []
    validateCaseIds(existing, parsed.catalog)
  } catch (error) {
    throw new AssetOperationError(error instanceof EvaluationContractError ? error.code : 'invalid_request', (error as Error).message)
  }
}

function validateEditedHarness(row: PlannedBusinessAssetEdit) {
  if (row.rel !== 'harness.yaml') return
  let harness: Record<string, any>
  try { harness = load(row.content!) as Record<string, any> }
  catch { throw new AssetOperationError('invalid_request', '草稿格式无效', { path: row.path, checker: 'js-yaml', reason: 'Harness YAML 语法无效；未执行源码' }) }
  if (harness?.agent?.id !== row.source.agent_id) throw new AssetOperationError('invalid_request', 'Harness 的智能体 ID 不能改变')
  try { validateAuthoredBusinessHarness(row.source.business_repository, harness, row.path) }
  catch (error) { throw new AssetOperationError('invalid_request', (error as Error).message) }
}

function verifyBusinessEditBeforeWrite(root: string, selector: string, row: PlannedBusinessAssetEdit, signal?: AbortSignal) {
  assetLocation(root, selector, row.original.path)
  assetLocation(root, selector, row.path)
  validateEditedEvaluation(row, signal)
  validateEditedHarness(row)
  const current = existsSync(row.original.file) ? readFileSync(row.original.file) : null
  if ((current === null ? null : sha256(current)) !== (row.before === null ? null : sha256(row.before))) {
    throw new AssetOperationError('conflict', '资产已变化，请重新读取后保存')
  }
  if (row.moved && existsSync(row.file)) throw new AssetOperationError('conflict', '移动目标已变化，请重新读取后保存')
}

function revertBusinessAssetEdit(root: string, row: PlannedBusinessAssetEdit) {
  if (row.content === null) {
    if (!existsSync(row.file)) atomicWrite(root, row.file, row.before!, row.mode, null)
    return
  }
  const written = Buffer.from(row.content)
  if (!existsSync(row.file) || !readFileSync(row.file).equals(written)) return
  if (row.moved) {
    if (!existsSync(row.original.file)) atomicWrite(root, row.original.file, row.before!, row.mode, null)
    removeAssetFile(row.file, written)
  } else if (row.before === null) removeAssetFile(row.file, written)
  else atomicWrite(root, row.file, row.before, row.mode, written)
}

function writeBusinessAssetEdit(root: string, row: PlannedBusinessAssetEdit, createdDirectories: Set<string>) {
  if (row.content === null) {
    removeAssetFile(row.file, row.before!)
    return
  }
  for (let directory = dirname(row.file); !existsSync(directory); directory = dirname(directory)) {
    createdDirectories.add(directory)
  }
  atomicWrite(root, row.file, row.content, row.mode, row.moved ? null : row.before)
}

function verifyPersistedBusinessAssetEdit(row: PlannedBusinessAssetEdit) {
  const current = existsSync(row.file) ? sha256(readFileSync(row.file)) : null
  if (current !== (row.content === null ? null : sha256(row.content)) || row.moved && existsSync(row.original.file)) {
    throw new AssetOperationError('conflict', '保存后回读发现变化，请核对业务仓中的实际内容')
  }
}

function rollbackBusinessAssetEdits(root: string, written: PlannedBusinessAssetEdit[], createdDirectories: Set<string>) {
  const unresolved = []
  for (const row of written.reverse()) {
    try { revertBusinessAssetEdit(root, row) }
    catch { unresolved.push(row.path) }
  }
  for (const directory of [...createdDirectories].sort((left, right) => right.length - left.length)) {
    try { rmdirSync(directory) } catch { /* 保留仍包含文件的目录。 */ }
  }
  if (unresolved.length) throw new AssetOperationError('conflict', '回退时部分资产已变化，请核对现场', { paths: unresolved })
}

function persistBusinessAssetEdits(root: string, rows: PlannedBusinessAssetEdit[]) {
  const written: PlannedBusinessAssetEdit[] = []
  const createdDirectories = new Set<string>()
  try {
    for (const row of rows.filter(item => !item.applied)) {
      writeBusinessAssetEdit(root, row, createdDirectories)
      written.push(row)
      if (row.moved) removeAssetFile(row.original.file, row.before!)
    }
    for (const row of rows) verifyPersistedBusinessAssetEdit(row)
  } catch (error) {
    rollbackBusinessAssetEdits(root, written, createdDirectories)
    throw error
  }
}

async function editBusinessAssets(root: string, selector: string, edits: Record<string, any>[], preview: boolean, signal?: AbortSignal, resume = false) {
  const rows = planBusinessAssetEdits(root, selector, edits, resume)
  await validateAssetSyntax(rows.map(row => ({ rel: row.path, content: row.content })), signal)
  if (signal?.aborted) throw new AssetOperationError('aborted', '草稿保存已取消')
  for (const row of rows) verifyBusinessEditBeforeWrite(root, selector, row, signal)
  if (!preview) persistBusinessAssetEdits(root, rows)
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
