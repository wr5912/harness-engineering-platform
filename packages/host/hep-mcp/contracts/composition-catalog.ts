import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { commitCatalog, withCatalogRead, type PublicationFiles } from './catalog-transaction.ts'
import { writeWorkspaceFile } from '../../hep-context/contracts/paths.ts'
import { compositionConfig, type CompositionConfig } from './composition-config.ts'
import { compositionQueries } from './composition-queries.ts'
import { compositionContractDigest, compositionReadProofDigest, validateCompositionContract, type CompositionContract, type CompositionReadProof } from './composition-contract.ts'
import { COMPOSITION_SERVICE_ID, isReservedCompositionToolName, type PublishedCompositionReadBinding } from './connections.ts'
import { lfxCompositionId } from './lfx-python-path.ts'
export type { CompositionConfig, CompositionProviderReference, CompositionStep, ThreatBindings, ThreatStage } from './composition-config.ts'

export type LegacyCompositionContract = { contract: CompositionContract; contractDigest: string; sourceDigest: string }
export type CompositionVersion = {
  versionId: string; publishedAt?: string; implementationDigest?: string; config: CompositionConfig
  legacyContract?: LegacyCompositionContract
  readProof?: CompositionReadProof
}
export type CompositionEntry = { id: string; draft?: CompositionConfig; published?: CompositionConfig & { publishedAt?: string }; versions?: CompositionVersion[]; publishedVersionId?: string }
export type Catalog = { schema_version: '1.0'; compositions: CompositionEntry[] }

export function currentCompositionVersion(entry: CompositionEntry | undefined, versionId?: string): CompositionVersion | undefined {
  if (!entry?.published) return
  const current = entry.publishedVersionId ?? compositionVersionId(entry.published)
  if (versionId !== undefined && versionId !== current) return
  return entry.versions?.find(version => version?.versionId === current)
}

export function publishedCompositionReadBinding(entry: CompositionEntry | undefined): PublishedCompositionReadBinding | undefined {
  if (!entry?.published || isReservedCompositionToolName(entry.published.toolName)) return
  const version = currentCompositionVersion(entry)
  const proof = version?.readProof
  if (!proof || version.config.toolName !== entry.published.toolName) return
  return { compositionId: entry.id, versionId: version.versionId,
    expectedImplementationDigest: proof.implementationDigest, readProofDigest: compositionReadProofDigest(proof) }
}

export function matchesPublishedReadBinding(value: unknown, expected: PublishedCompositionReadBinding): boolean {
  if (!value || typeof value !== 'object') return false
  const binding = value as Partial<PublishedCompositionReadBinding> & { draft?: boolean }
  return !binding.draft && binding.compositionId === expected.compositionId && binding.versionId === expected.versionId
    && binding.expectedImplementationDigest === expected.expectedImplementationDigest && binding.readProofDigest === expected.readProofDigest
}

export function publishedCompositionService(catalog: Catalog, available: Catalog = catalog) {
  const published = available.compositions.filter(entry => entry.published && !isReservedCompositionToolName(entry.published.toolName))
  const publishedTools = published.map(entry => entry.published!)
  const publishedToolIds = Object.fromEntries(published.map(entry => [entry.published!.toolName, entry.id]))
  const publishedToolVersions = Object.fromEntries(published.flatMap(entry => entry.publishedVersionId
    ? [[entry.published!.toolName, entry.publishedVersionId]] : []))
  const publishedReadTools = Object.fromEntries(published.flatMap(entry => {
    const binding = publishedCompositionReadBinding(entry)
    return binding ? [[entry.published!.toolName, binding]] : []
  }))
  return { id: COMPOSITION_SERVICE_ID, serverName: 'compositions', description: '工具组合编排',
    enabled: true, platformComposition: true, publishedTools, publishedToolIds, publishedToolVersions, publishedReadTools, builtinTools: compositionQueries,
    tools: { mode: 'all', names: [...publishedTools, ...compositionQueries].map(tool => tool.toolName) } }
}

export function compositionVersionId(config: CompositionConfig) {
  return createHash('sha256').update(JSON.stringify(compositionConfig(config))).digest('hex')
}

function compositionVersionRecord(catalog: Catalog, compositionId: string, versionId: string): CompositionVersion {
  if (typeof versionId !== 'string' || !/^[a-f0-9]{64}$/.test(versionId)) throw new Error('固定发布版本 ID 无效')
  const version = currentCompositionVersion(catalog.compositions.find(entry => entry.id === compositionId), versionId)
  if (!version) throw new Error(`编排 ${compositionId} 未发布所选版本，请重新读取当前发布`)
  return version
}

export function versionConfig(catalog: Catalog, compositionId: string, versionId: string): CompositionConfig {
  return compositionVersionRecord(catalog, compositionId, versionId).config
}

export function findCompositionVersion(catalog: Catalog, config: CompositionConfig): CompositionVersion | undefined {
  const versionId = compositionVersionId(config)
  const matches = catalog.compositions.map(item => currentCompositionVersion(item, versionId)).filter(item => item !== undefined)
  return matches.length === 1 ? matches[0] : undefined
}

export function validatedLegacyContract(version: CompositionVersion | undefined): LegacyCompositionContract | undefined {
  if (!version || version.legacyContract === undefined) return undefined
  const { config, legacyContract: record } = version
  try {
    if (!record || Object.keys(record).length !== 3 || typeof record.sourceDigest !== 'string' || !/^[a-f0-9]{64}$/.test(record.sourceDigest)
      || (config.flowDigest && config.flowDigest !== record.sourceDigest)) throw new Error('来源摘要无效')
    const contract = validateCompositionContract(record.contract)
    if (compositionContractDigest(contract) !== record.contractDigest) throw new Error('合同摘要无效')
    return { ...record, contract }
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException | undefined)?.code === 'MODULE_NOT_FOUND') throw cause
    throw new Error(`编排 ${config.toolName} 固定版本 ${version.versionId} 的合同或来源摘要不符`, { cause })
  }
}

function assertVersionReadProof(version: CompositionVersion, proof: CompositionReadProof) {
  if (proof.versionId !== version.versionId || proof.implementationDigest !== version.implementationDigest) throw new Error('只读证明与发布版本不符')
  if (version.readProof && compositionReadProofDigest(version.readProof) !== compositionReadProofDigest(proof)) throw new Error('固定版本的逐叶证明不可替换')
}

export function publishCompositionVersion(entry: CompositionEntry, config: CompositionConfig, implementationDigest?: string, legacyContract?: LegacyCompositionContract,
  readProof?: CompositionReadProof) {
  if (isReservedCompositionToolName(config.toolName)) throw new Error('编排工具名为平台保留名称，请修改后发布')
  const versionId = compositionVersionId(config)
  const publishedAt = new Date().toISOString()
  const previous = currentCompositionVersion(entry, versionId)
  const version: CompositionVersion = previous ?? { versionId, publishedAt, config: compositionConfig(config) }
  if (version.implementationDigest && implementationDigest && version.implementationDigest !== implementationDigest) throw new Error('固定版本实现不可替换，请重新发布新版本')
  if (legacyContract) {
    const validated = validatedLegacyContract({ ...version, legacyContract })!
    if (version.legacyContract && JSON.stringify(version.legacyContract) !== JSON.stringify(validated)) throw new Error('固定版本合同不可替换，请重新发布新版本')
    version.legacyContract = validated
  }
  if (implementationDigest) version.implementationDigest = implementationDigest
  if (readProof) {
    assertVersionReadProof(version, readProof)
    if (!previous) version.readProof = readProof
  }
  entry.versions = [version]
  entry.published = { ...version.config, publishedAt: version.publishedAt }
  entry.publishedVersionId = versionId
  delete entry.draft
}

function validateEntry(entry: CompositionEntry, names: Map<string, string>) {
  for (const config of [entry.draft, entry.published].filter(Boolean)) {
    const valid = compositionConfig(config)
    if (names.has(valid.toolName) && names.get(valid.toolName) !== entry.id) throw new Error(`工具名称已被另一编排使用：${valid.toolName}`)
    names.set(valid.toolName, entry.id)
  }
  const ids = new Set<string>()
  for (const item of entry.versions ?? []) {
    if (!item || ids.has(item.versionId) || item.versionId !== compositionVersionId(item.config)) {
      throw new Error('固定发布版本记录无效或重复')
    }
    ids.add(item.versionId)
  }
  if (!entry.published && entry.publishedVersionId !== undefined) throw new Error('下架编排没有当前发布指针')
  if (entry.published && (!currentCompositionVersion(entry) || entry.publishedVersionId !== compositionVersionId(entry.published))) {
    throw new Error('当前发布版本记录或指针无效')
  }
}

function validateCatalog(catalog: Catalog) {
  if (catalog.schema_version !== '1.0' || !Array.isArray(catalog.compositions)) throw new Error('编排目录格式无效')
  const ids = new Set<string>()
  const names = new Map<string, string>()
  for (const entry of catalog.compositions) {
    if (!entry || typeof entry.id !== 'string' || !/^[a-z0-9-]{1,80}$/.test(entry.id) || ids.has(entry.id) || (!entry.draft && !entry.published && !entry.versions?.length)) throw new Error('编排 ID 无效、重复或缺少配置')
    ids.add(entry.id)
    validateEntry(entry, names)
  }
}

const compositionFields = new Set(['id', 'draft', 'published', 'publishedVersionId', 'versions'])

export function assertSingleCompositionState(entry: CompositionEntry): void {
  if (Object.keys(entry).some(key => !compositionFields.has(key))) {
    throw new Error(`编排 ${entry.id} 的登记只允许当前状态字段`)
  }
  if (Boolean(entry.draft) === Boolean(entry.published)) {
    throw new Error(`编排 ${entry.id} 必须只保存当前草稿或当前发布`)
  }
  if ((entry.versions?.length ?? 0) !== Number(Boolean(entry.published)) || (entry.draft && entry.draft.flowDigest !== undefined)) {
    throw new Error(`编排 ${entry.id} 只能登记当前发布版本，须清理历史版本记录`)
  }
}

const emptyCatalog = JSON.stringify({ schema_version: '1.0', compositions: [] })
const catalogRevision = (text: string, contents: string[]) => createHash('sha256').update([text, ...contents].join('\0')).digest('hex')

function currentCatalogEntry(entry: CompositionEntry): CompositionEntry | undefined {
  if (!entry || typeof entry !== 'object') throw new Error('编排登记格式无效')
  const { versions, ...current } = entry
  if (!current.published) {
    if (current.publishedVersionId !== undefined) throw new Error('下架编排没有当前发布指针')
    return { ...current, ...(versions !== undefined ? { versions } : {}) }
  }
  const config = compositionConfig(current.published), versionId = compositionVersionId(config)
  const publishedAt = current.published.publishedAt
  const selected = Array.isArray(versions) ? versions.filter(version => version?.versionId === versionId) : []
  if (selected.length > 1 || (current.publishedVersionId !== undefined && (current.publishedVersionId !== versionId || !selected.length))) {
    throw new Error('当前发布版本记录或指针无效')
  }
  return { ...current, publishedVersionId: versionId, versions: selected.length ? versions : [...(versions ?? []), { versionId, publishedAt, config }] }
}

function compositionPaths(document: any): { id: string; path: string }[] {
  if (!Array.isArray(document.compositions)) throw new Error('组合包索引无效')
  const ids = new Set<string>()
  for (const item of document.compositions) {
    if (!item || typeof item.id !== 'string' || !lfxCompositionId.test(item.id) || item.path !== `compositions/${item.id}/composition.json` || ids.has(item.id)) throw new Error('组合包索引无效')
    ids.add(item.id)
  }
  return document.compositions
}

function decodeCatalog(text: string, readPackage: (path: string) => string) {
  const document = JSON.parse(text)
  const contents: string[] = []
  const catalog: Catalog = document.schema_version === '2.0' ? { schema_version: '1.0', compositions: compositionPaths(document).map(item => {
    const content = readPackage(item.path)
    contents.push(item.path, content)
    const entry = JSON.parse(content)
    if (entry.id !== item.id) throw new Error('组合包与索引身份不一致')
    return entry
  }) } : document
  if (catalog.schema_version !== '1.0' || !Array.isArray(catalog.compositions)) throw new Error('编排目录格式无效')
  catalog.compositions = catalog.compositions.map(currentCatalogEntry).filter(entry => entry !== undefined)
  validateCatalog(catalog)
  return { catalog, revision: catalogRevision(text, contents) }
}

function catalogStamp(path: string) {
  const stat = statSync(path, { bigint: true, throwIfNoEntry: false })
  return stat && `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`
}

export function readCompositions(file: string, token?: symbol) {
  return withCatalogRead(file, () => {
    const stamp = catalogStamp(file)
    const text = stamp ? readFileSync(file, 'utf8') : emptyCatalog
    const value = decodeCatalog(text, path => readFileSync(join(dirname(file), path), 'utf8'))
    if (catalogStamp(file) !== stamp) throw new Error('编排目录在读取时发生变化，请稍后重读')
    return value
  }, token)
}

export function createCompositionReader(file: string) {
  function versions(paths: string[]) {
    return paths.map(catalogStamp)
  }
  let cached: (ReturnType<typeof readCompositions> & {
    index: ReturnType<typeof catalogStamp>; paths: string[]; stamps: ReturnType<typeof versions>
    byId: Map<string, CompositionEntry>; byName: Map<string, CompositionEntry>
  }) | undefined
  return () => withCatalogRead(file, () => {
    const index = catalogStamp(file)
    if (cached && cached.index === index && versions(cached.paths).every((value, i) => value === cached!.stamps[i])) {
      return cached
    }
    const text = index ? readFileSync(file, 'utf8') : emptyCatalog
    const document = JSON.parse(text)
    const paths = document.schema_version === '2.0' ? compositionPaths(document).map(item => join(dirname(file), item.path)) : []
    const stamps = versions(paths)
    const value = decodeCatalog(text, path => readFileSync(join(dirname(file), path), 'utf8'))
    if (catalogStamp(file) !== index || versions(paths).some((value, i) => value !== stamps[i])) throw new Error('编排目录在读取时发生变化，请稍后重读')
    const byName = new Map<string, CompositionEntry>()
    for (const entry of value.catalog.compositions) {
      if (entry.published) byName.set(entry.published.toolName, entry)
    }
    cached = { ...value, index, paths, stamps, byId: new Map(value.catalog.compositions.map(entry => [entry.id, entry])), byName }
    return cached
  })
}

function assertRetainedVersion(version: CompositionVersion, retained: CompositionVersion) {
  if (JSON.stringify(retained.config) !== JSON.stringify(version.config)
    || version.implementationDigest !== undefined && retained.implementationDigest !== version.implementationDigest
    || version.legacyContract !== undefined && JSON.stringify(retained.legacyContract) !== JSON.stringify(version.legacyContract)
    || JSON.stringify(retained.readProof) !== JSON.stringify(version.readProof)) throw new Error('当前发布的实现和合同不可就地修改')
}

function assertPublicationIntegrity(previous: Catalog, catalog: Catalog): void {
  const previousById = new Map(previous.compositions.map(entry => [entry.id, entry]))
  for (const entry of catalog.compositions) {
    const version = currentCompositionVersion(entry)
    if (!version) continue
    const existing = currentCompositionVersion(previousById.get(entry.id), version.versionId)
    if (existing) assertRetainedVersion(existing, version)
    if (existing?.legacyContract === undefined) validatedLegacyContract(version)
  }
}

function writeIndexedCatalog(root: string, file: string, catalog: Catalog, previous: Catalog) {
  const contents: string[] = []
  const previousEntries = new Map(previous.compositions.map(entry => [entry.id, entry]))
  for (const entry of catalog.compositions) {
    const path = `compositions/${entry.id}/composition.json`
    const target = join(dirname(file), path)
    const old = existsSync(target) ? readFileSync(target, 'utf8') : undefined
    const value = old !== undefined && isDeepStrictEqual(previousEntries.get(entry.id), entry)
      ? old : JSON.stringify(entry, null, 2) + '\n'
    contents.push(path, value)
    if (value === old) continue
    mkdirSync(dirname(target), { recursive: true })
    writeWorkspaceFile(root, target, value)
  }
  const index = { schema_version: '2.0', compositions: catalog.compositions.map(entry => ({ id: entry.id, path: `compositions/${entry.id}/composition.json` })) }
  const text = JSON.stringify(index, null, 2) + '\n'
  const revision = catalogRevision(text, contents)
  writeWorkspaceFile(root, file, text)
  return revision
}

function writeInlineCatalog(root: string, file: string, catalog: Catalog) {
  const text = JSON.stringify(catalog, null, 2) + '\n'
  const revision = catalogRevision(text, [])
  writeWorkspaceFile(root, file, text)
  return revision
}

export function writeCompositions(file: string, catalog: Catalog, expectedRevision: unknown, deletedId?: string, files?: PublicationFiles) {
  if (deletedId !== undefined && (!/^[a-z0-9-]{1,80}$/.test(deletedId) || catalog.compositions.some(entry => entry.id === deletedId))) throw new Error('待删除编排身份无效或仍在目录中')
  const previous = readCompositions(file)
  if (previous.revision !== expectedRevision) throw new Error('编排目录已变化，请刷新后重试；当前草稿未覆盖')
  validateCatalog(catalog)
  for (const entry of catalog.compositions) assertSingleCompositionState(entry)
  assertPublicationIntegrity(previous.catalog, catalog)
  return commitCatalog(file, previous.catalog, catalog, previous.revision, root => {
    const indexed = existsSync(file) && JSON.parse(readFileSync(file, 'utf8')).schema_version === '2.0'
    return indexed ? writeIndexedCatalog(root, file, catalog, previous.catalog) : writeInlineCatalog(root, file, catalog)
  }, deletedId, files)
}

export function selectedComposition(catalog: Catalog, selection: any): CompositionConfig {
  if (selection?.versionId !== undefined) {
    if (selection.version !== undefined && selection.version !== 'published') throw new Error('版本 ID 只用于核对当前发布')
    return versionConfig(catalog, selection.compositionId, selection.versionId)
  }
  if (!['draft', 'published'].includes(selection?.version)) throw new Error('请选择草稿或已发布版本')
  const config = catalog.compositions.find(entry => entry.id === selection.compositionId)?.[selection.version as 'draft' | 'published']
  if (!config) throw new Error('所选编排版本不存在')
  return config
}

export function requireOwnedLfxDraft(catalog: Catalog, id: string) {
  const entry = catalog.compositions.find(item => item.id === id)
  if (entry?.published || entry?.draft?.engine !== 'lfx') throw new Error('源码写回要求当前 LFX 草稿')
  if (entry.draft.workflow !== id) throw new Error('该草稿复用其他编排的工作流，请在源码归属的编排中编辑')
  if (catalog.compositions.some(item => item.id !== id && item.draft?.workflow === id)) {
    throw new Error('源码写回要求独占当前 LFX 草稿')
  }
}

type Dependencies = (config: CompositionConfig) => { compositionId: string; versionId: string }[]
export function assertPublishedDependencies(catalog: Catalog, config: CompositionConfig, path = new Set<string>(), dependencies: Dependencies = config => config.steps ?? []) {
  for (const step of dependencies(config)) {
    const key = `${step.compositionId}:${step.versionId}`
    if (path.has(key)) throw new Error('组合版本存在循环引用')
    if (!catalog.compositions.find(entry => entry.id === step.compositionId)?.published) throw new Error(`子组合已下架或删除：${step.compositionId}`)
    assertPublishedDependencies(catalog, versionConfig(catalog, step.compositionId, step.versionId), new Set([...path, key]), dependencies)
  }
}

export function assertCurrentPublicationSet(catalog: Catalog, dependencies: Dependencies) {
  validateCatalog(catalog)
  for (const entry of catalog.compositions) {
    assertSingleCompositionState(entry)
    if (entry.published) assertPublishedDependencies(catalog, entry.published, new Set([`${entry.id}:${entry.publishedVersionId}`]), dependencies)
  }
}

export function activateCompositionCatalog(file: string, catalog: Catalog, expectedRevision: string, dependencies: Dependencies) {
  const previous = readCompositions(file)
  if (previous.revision !== expectedRevision) throw new Error('编排目录已变化，请刷新后重试')
  const versions = new Map(previous.catalog.compositions.map(entry => [entry.id, entry.publishedVersionId]))
  const changed = new Map(catalog.compositions.filter(entry => entry.publishedVersionId && entry.publishedVersionId !== versions.get(entry.id))
    .map(entry => [entry.id, entry.publishedVersionId]))
  assertCurrentPublicationSet(catalog, config => {
    const references = dependencies(config)
    for (const { compositionId, versionId } of references) {
      const current = changed.get(compositionId)
      if (current && current !== versionId) throw new Error(`子编排 ${compositionId} 未发布所选版本，请同步更新父编排`)
    }
    return references
  })
  return writeCompositions(file, catalog, expectedRevision)
}

export function compositionReferences(catalog: Catalog, id: string, publishedOnly = false, dependencies: Dependencies = config => config.steps ?? []) {
  const references = (config: CompositionConfig, path = new Set<string>()): boolean => {
    if (!publishedOnly && config.workflow === id) return true
    return dependencies(config).some(step => {
      if (step.compositionId === id) return true
      const key = `${step.compositionId}:${step.versionId}`
      if (path.has(key)) return false
      const fixed = currentCompositionVersion(catalog.compositions.find(entry => entry.id === step.compositionId), step.versionId)
      return fixed ? references(fixed.config, new Set([...path, key])) : false
    })
  }
  return catalog.compositions.filter(entry => entry.id !== id && [...(publishedOnly ? [] : [entry.draft]), entry.published].some(config => config && references(config))).map(entry => ({ id: entry.id, title: entry.published?.title ?? entry.draft?.title ?? entry.id }))
}
