import { createHash } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { ThreatBindings, ThreatStage } from './extension.ts'
import { compositionQueries } from './definition.ts'
import { compositionContractDigest, validateCompositionContract, type CompositionContract } from './composition-contract.ts'
import { COMPOSITION_SERVICE_ID } from './connections.ts'
export { COMPOSITION_SERVICE_ID } from './connections.ts'
export type { ThreatBindings, ThreatStage } from './extension.ts'

export type CompositionStep = { id: string; compositionId: string; versionId: string; inputMap: Record<string, unknown>; when?: 'always' | 'five_source' | 'claimed' | 'completed' }
export type CompositionProviderReference = { namespace: string; id: string; version: string; sourceDigest: string }
export type CompositionConfig = {
  toolName: string; title: string; description: string; connectionId: string; flow?: 'soc-asset-alerts'; alertsConnectionId?: string
  kind?: 'threat-stage' | 'composite' | 'workflow'; stage?: ThreatStage; bindings?: ThreatBindings; steps?: CompositionStep[]
  workflow?: string; connections?: Record<string, string>; options?: Record<string, any>
  implementation?: string
  provider?: CompositionProviderReference
  engine?: 'lfx'; flowDigest?: string
  readonly?: boolean
}

export function compositionProviderReference(value: unknown): CompositionProviderReference {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('组合提供方标识无效')
  const { namespace, id, version, sourceDigest } = value as Partial<CompositionProviderReference>
  if (typeof namespace !== 'string' || !/^[a-z][a-z0-9.-]{0,79}$/.test(namespace)
    || typeof id !== 'string' || !/^[a-z][a-z0-9-]{0,79}$/.test(id)
    || typeof version !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9.+:-]{0,127}$/.test(version)
    || typeof sourceDigest !== 'string' || !/^[0-9a-f]{64}$/.test(sourceDigest)) throw new Error('组合提供方标识无效')
  return { namespace, id, version, sourceDigest }
}
export type LegacyCompositionContract = { contract: CompositionContract; contractDigest: string; sourceDigest: string }
export type CompositionVersion = {
  versionId: string; publishedAt?: string; implementationDigest?: string; config: CompositionConfig
  legacyContract?: LegacyCompositionContract
}
export type CompositionEntry = { id: string; draft?: CompositionConfig; published?: CompositionConfig & { publishedAt?: string }; versions?: CompositionVersion[]; publishedVersionId?: string }
export type Catalog = { schema_version: '1.0'; compositions: CompositionEntry[] }

export function publishedCompositionService(catalog: Catalog, available: Catalog = catalog) {
  // 已保存分组引用服务身份；扩展装载前可暂时没有可调用工具，不能让服务 ID 消失。
  const publishedTools = available.compositions.flatMap(entry => entry.published ? [entry.published] : [])
  return { id: COMPOSITION_SERVICE_ID, serverName: 'compositions', description: '工具组合编排',
    enabled: true, platformComposition: true, publishedTools, builtinTools: compositionQueries,
    tools: { mode: 'all', names: [...publishedTools, ...compositionQueries].map(tool => tool.toolName) } }
}

export function compositionConfig(value: any): CompositionConfig {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('编排配置无效')
  const { toolName, title, description, flow, alertsConnectionId, kind, stage } = value
  const connectionId = value.connectionId ?? (kind ? COMPOSITION_SERVICE_ID : undefined)
  if (typeof toolName !== 'string' || !/^[A-Za-z0-9_.-]{1,64}$/.test(toolName)) throw new Error('工具名称须为 1–64 位字母、数字、点、横线或下划线')
  if (typeof title !== 'string' || !title.trim() || title.length > 80) throw new Error('编排标题须为 1–80 个字符')
  if (typeof description !== 'string' || description.length > 500) throw new Error('工具说明须不超过 500 个字符')
  if (typeof connectionId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(connectionId)) throw new Error('请选择 OpenAPI 服务器')
  if (kind !== undefined && !['threat-stage', 'composite', 'workflow'].includes(kind)) throw new Error('组合类型无效')
  const workflow = value.workflow
  if (workflow !== undefined && (typeof workflow !== 'string' || !/^[a-z][a-z0-9-]{0,79}$/.test(workflow) || !['workflow', 'composite'].includes(kind))) throw new Error('工作流标识无效')
  if (kind === 'workflow' && !workflow) throw new Error('请选择已登记工作流')
  if (value.connections !== undefined && (!value.connections || typeof value.connections !== 'object' || Array.isArray(value.connections) || Object.values(value.connections).some(id => typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(id)))) throw new Error('工作流连接绑定无效')
  if (value.options !== undefined && (!value.options || typeof value.options !== 'object' || Array.isArray(value.options))) throw new Error('工作流选项无效')
  if (value.implementation !== undefined && !/^[0-9a-f]{64}$/.test(value.implementation)) throw new Error('组合实现摘要无效')
  if (value.engine !== undefined && (value.engine !== 'lfx' || kind !== 'workflow' || !workflow)) throw new Error('LFX 需要代码工作流身份')
  if (value.flowDigest !== undefined && (value.engine !== 'lfx' || !/^[0-9a-f]{64}$/.test(value.flowDigest))) throw new Error('LFX 发布摘要无效')
  if (value.readonly !== undefined && (!workflow || typeof value.readonly !== 'boolean')) throw new Error('工作流只读声明无效')
  if (value.provider !== undefined && !workflow && kind !== 'threat-stage' && !flow) throw new Error('编排没有可绑定的提供方能力')
  const base = { toolName, title: title.trim(), description, connectionId, ...(value.readonly === undefined ? {} : { readonly: value.readonly }), ...(value.implementation ? { implementation: value.implementation } : {}), ...(workflow ? { workflow, ...(value.connections ? { connections: value.connections } : {}), ...(value.options ? { options: value.options } : {}) } : {}), ...(value.provider !== undefined ? { provider: compositionProviderReference(value.provider) } : {}) }
  if (kind === 'workflow') return { ...base, kind, ...(value.engine ? { engine: value.engine, ...(value.flowDigest ? { flowDigest: value.flowDigest } : {}) } : {}) }
  if (kind === 'threat-stage') {
    if (!['collect', 'infer', 'writeback', 'report'].includes(stage)) throw new Error('威胁分析阶段无效')
    const binding = value.bindings
    if (!binding || ![binding.socConnectionId, binding.reportConnectionId].every(id => typeof id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(id))) throw new Error('请选择 SOC 与报告连接')
    const bindings: ThreatBindings = { socConnectionId: binding.socConnectionId, reportConnectionId: binding.reportConnectionId }
    if (binding.model !== undefined) {
      if (!binding.model || !['provider', 'model'].every(key => typeof binding.model[key] === 'string' && binding.model[key].trim())) throw new Error('模型路由无效')
      if (binding.model.reasoningEffort !== undefined && typeof binding.model.reasoningEffort !== 'string') throw new Error('推理强度无效')
      bindings.model = { provider: binding.model.provider, model: binding.model.model, ...(binding.model.reasoningEffort !== undefined ? { reasoningEffort: binding.model.reasoningEffort } : {}) }
    }
    return { ...base, kind, stage, bindings }
  }
  if (kind === 'composite') {
    if (!Array.isArray(value.steps) || !value.steps.length) throw new Error('请选择子组合')
    const ids = new Set<string>()
    const steps = value.steps.map((step: any): CompositionStep => {
      if (!step || typeof step.id !== 'string' || !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(step.id) || ids.has(step.id)) throw new Error('子步骤 ID 无效或重复')
      if (['input', 'stepValues', 'latest', 'trace', 'receipts', 'errors'].includes(step.id) || Object.hasOwn(Object.prototype, step.id)) throw new Error('子步骤 ID 不能使用图状态保留字段')
      ids.add(step.id)
      if (typeof step.compositionId !== 'string' || !/^[a-z0-9-]{1,80}$/.test(step.compositionId) || typeof step.versionId !== 'string') throw new Error('子组合版本引用无效')
      if (!step.inputMap || typeof step.inputMap !== 'object' || Array.isArray(step.inputMap)) throw new Error('子组合参数映射无效')
      if (step.when !== undefined && !['always', 'five_source', 'claimed', 'completed'].includes(step.when)) throw new Error('子组合执行条件无效')
      return { id: step.id, compositionId: step.compositionId, versionId: step.versionId, inputMap: step.inputMap, ...(step.when ? { when: step.when } : {}) }
    })
    return { ...base, kind, steps }
  }
  if (flow !== undefined && flow !== 'soc-asset-alerts') throw new Error('接口流程无效')
  if (flow && (typeof alertsConnectionId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(alertsConnectionId))) throw new Error('请选择告警 OpenAPI 服务器')
  return { ...base, ...(flow ? { flow, alertsConnectionId } : {}) }
}

export function compositionVersionId(config: CompositionConfig) {
  return createHash('sha256').update(JSON.stringify(compositionConfig(config))).digest('hex')
}

function compositionVersionRecord(catalog: Catalog, compositionId: string, versionId: string): CompositionVersion {
  const version = catalog.compositions.find(entry => entry.id === compositionId)?.versions?.find(item => item.versionId === versionId)
  if (!version) throw new Error('子组合已发布版本不存在，请选择具体版本')
  return version
}

export function versionConfig(catalog: Catalog, compositionId: string, versionId: string): CompositionConfig {
  return compositionVersionRecord(catalog, compositionId, versionId).config
}

export function findCompositionVersion(catalog: Catalog, config: CompositionConfig): CompositionVersion | undefined {
  const entry = catalog.compositions.find(item => item.published === config || item.versions?.some(version => version.config === config))
  const versionId = compositionVersionId(config)
  if (entry) return entry.versions?.find(version => version.versionId === versionId)
  const matches = catalog.compositions.flatMap(item => item.versions?.filter(version => version.versionId === versionId) ?? [])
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
    throw new Error(`编排 ${config.toolName} 固定版本 ${version.versionId} 的合同或来源摘要不符`, { cause })
  }
}

export function publishCompositionVersion(entry: CompositionEntry, config: CompositionConfig, implementationDigest?: string, legacyContract?: LegacyCompositionContract) {
  const versionId = compositionVersionId(config)
  const publishedAt = new Date().toISOString()
  const previous = entry.versions?.find(version => version.versionId === versionId)
  const version: CompositionVersion = previous ?? { versionId, publishedAt, config: compositionConfig(config) }
  if (version.implementationDigest && implementationDigest && version.implementationDigest !== implementationDigest) throw new Error('固定版本实现不可替换，请重新发布新版本')
  if (legacyContract) {
    const validated = validatedLegacyContract({ ...version, legacyContract })!
    if (version.legacyContract && JSON.stringify(version.legacyContract) !== JSON.stringify(validated)) throw new Error('固定版本合同不可替换，请重新发布新版本')
    version.legacyContract = validated
  }
  if (implementationDigest) version.implementationDigest = implementationDigest
  entry.versions ??= []
  if (!previous) entry.versions.push(version)
  entry.published = { ...compositionConfig(config), publishedAt }
  entry.publishedVersionId = versionId
  delete entry.draft
}

function validateCatalog(catalog: Catalog) {
  if (catalog.schema_version !== '1.0' || !Array.isArray(catalog.compositions)) throw new Error('编排目录格式无效')
  const ids = new Set<string>()
  const names = new Map<string, string>()
  for (const entry of catalog.compositions) {
    if (!entry || typeof entry.id !== 'string' || !/^[a-z0-9-]{1,80}$/.test(entry.id) || ids.has(entry.id) || (!entry.draft && !entry.published && !entry.versions?.length)) throw new Error('编排 ID 无效、重复或没有版本')
    ids.add(entry.id)
    for (const config of [entry.draft, entry.published].filter(Boolean)) {
      const valid = compositionConfig(config)
      if (names.has(valid.toolName) && names.get(valid.toolName) !== entry.id) throw new Error(`工具名称已被另一编排使用：${valid.toolName}`)
      names.set(valid.toolName, entry.id)
    }
    const versions = new Set<string>()
    for (const version of entry.versions ?? []) {
      if (!version || version.versionId !== compositionVersionId(version.config) || versions.has(version.versionId)) throw new Error('不可变组合版本无效或重复')
      versions.add(version.versionId)
    }
    if (entry.publishedVersionId && (!entry.published || entry.publishedVersionId !== compositionVersionId(entry.published) || !versions.has(entry.publishedVersionId))) throw new Error('当前发布版本指针无效')
  }
}

const emptyCatalog = JSON.stringify({ schema_version: '1.0', compositions: [] })
const catalogRevision = (text: string, contents: string[]) => createHash('sha256').update([text, ...contents].join('\0')).digest('hex')

function compositionPaths(document: any): { id: string; path: string }[] {
  if (!Array.isArray(document.compositions)) throw new Error('组合包索引无效')
  const ids = new Set<string>()
  for (const item of document.compositions) {
    if (!item || typeof item.id !== 'string' || !/^[a-z0-9-]{1,80}$/.test(item.id) || item.path !== `compositions/${item.id}/composition.json` || ids.has(item.id)) throw new Error('组合包索引无效')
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
  validateCatalog(catalog)
  // 旧目录只有 published；派生一个初始版本，保存时再物化，不改变旧 published 内容。
  for (const entry of catalog.compositions) if (entry.published && !entry.publishedVersionId) {
    entry.publishedVersionId = compositionVersionId(entry.published)
    entry.versions ??= []
    if (!entry.versions.some(version => version.versionId === entry.publishedVersionId)) entry.versions.push({ versionId: entry.publishedVersionId, publishedAt: entry.published.publishedAt, config: compositionConfig(entry.published) })
  }
  return { catalog, revision: catalogRevision(text, contents) }
}

export function readCompositions(file: string, ownsLock = false) {
  if (!ownsLock && existsSync(`${file}.lock`)) throw new Error('组合目录正在保存，请稍后重试')
  const text = existsSync(file) ? readFileSync(file, 'utf8') : emptyCatalog
  return decodeCatalog(text, path => readFileSync(join(dirname(file), path), 'utf8'))
}

export function createCompositionReader(file: string) {
  function stamp(path: string) {
    const stat = statSync(path, { bigint: true, throwIfNoEntry: false })
    return stat && `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`
  }
  function versions(paths: string[]) {
    return paths.map(path => stamp(path))
  }
  function checkLock() {
    if (existsSync(`${file}.lock`)) throw new Error('组合目录正在保存，请稍后重试')
  }
  let cached: (ReturnType<typeof readCompositions> & {
    index: ReturnType<typeof stamp>; paths: string[]; stamps: ReturnType<typeof versions>
    byId: Map<string, CompositionEntry>; byName: Map<string, CompositionEntry>
  }) | undefined
  return () => {
    checkLock()
    const index = stamp(file)
    if (cached && cached.index === index && versions(cached.paths).every((value, i) => value === cached!.stamps[i])) {
      checkLock()
      return cached
    }
    const text = index ? readFileSync(file, 'utf8') : emptyCatalog
    const document = JSON.parse(text)
    const paths = document.schema_version === '2.0' ? compositionPaths(document).map(item => join(dirname(file), item.path)) : []
    const stamps = versions(paths)
    const value = decodeCatalog(text, path => readFileSync(join(dirname(file), path), 'utf8'))
    checkLock()
    if (stamp(file) !== index || versions(paths).some((value, i) => value !== stamps[i])) throw new Error('编排目录在读取时发生变化，请稍后重读')
    const byName = new Map<string, CompositionEntry>()
    for (const entry of value.catalog.compositions) {
      if (entry.published) byName.set(entry.published.toolName, entry)
    }
    cached = { ...value, index, paths, stamps, byId: new Map(value.catalog.compositions.map(entry => [entry.id, entry])), byName }
    return cached
  }
}

function assertVersionHistory(previous: Catalog, catalog: Catalog, deletedId?: string): void {
  for (const entry of previous.compositions) for (const version of entry.versions ?? []) {
    if (entry.id === deletedId && !catalog.compositions.some(item => item.id === deletedId)) continue
    const retained = catalog.compositions.find(item => item.id === entry.id)?.versions?.find(item => item.versionId === version.versionId)
    if (!retained || JSON.stringify(retained.config) !== JSON.stringify(version.config)
      || version.implementationDigest !== undefined && retained.implementationDigest !== version.implementationDigest
      || version.legacyContract !== undefined && JSON.stringify(retained.legacyContract) !== JSON.stringify(version.legacyContract)) throw new Error('已发布组合版本不可修改或移除')
  }
  for (const entry of catalog.compositions) for (const version of entry.versions ?? []) {
    const existing = previous.compositions.find(item => item.id === entry.id)?.versions?.find(item => item.versionId === version.versionId)
    if (existing?.legacyContract === undefined) validatedLegacyContract(version)
  }
}

export function writeCompositions(file: string, catalog: Catalog, expectedRevision: unknown, deletedId?: string) {
  if (deletedId !== undefined && (!/^[a-z0-9-]{1,80}$/.test(deletedId) || catalog.compositions.some(entry => entry.id === deletedId))) throw new Error('待删除编排身份无效或仍在目录中')
  const previous = readCompositions(file)
  if (previous.revision !== expectedRevision) throw new Error('编排目录已变化，请刷新后重试；当前草稿未覆盖')
  validateCatalog(catalog)
  assertVersionHistory(previous.catalog, catalog, deletedId)
  mkdirSync(dirname(file), { recursive: true })
  const lock = `${file}.lock`, descriptor = openSync(lock, 'wx')
  try {
    if (readCompositions(file, true).revision !== expectedRevision) throw new Error('编排目录已变化，请刷新后重试')
    let revision: string
    if (existsSync(file) && JSON.parse(readFileSync(file, 'utf8')).schema_version === '2.0') {
      const backups = new Map<string, string | undefined>()
      const contents: string[] = []
      try {
        for (const entry of catalog.compositions) {
          const path = `compositions/${entry.id}/composition.json`
          const target = join(dirname(file), path)
          const value = JSON.stringify(entry, null, 2) + '\n'
          contents.push(path, value)
          const old = existsSync(target) ? readFileSync(target, 'utf8') : undefined
          if (value === old) continue
          backups.set(target, old)
          mkdirSync(dirname(target), { recursive: true })
          writeFileSync(`${target}.tmp`, value); renameSync(`${target}.tmp`, target)
        }
        const index = { schema_version: '2.0', compositions: catalog.compositions.map(entry => ({ id: entry.id, path: `compositions/${entry.id}/composition.json` })) }
        const text = JSON.stringify(index, null, 2) + '\n'
        revision = catalogRevision(text, contents)
        writeFileSync(`${file}.tmp`, text); renameSync(`${file}.tmp`, file)
      } catch (error) {
        for (const [target, value] of backups) { if (value === undefined) unlinkSync(target); else writeFileSync(target, value) }
        throw error
      }
    } else {
      const temp = `${file}.${process.pid}.tmp`
      const text = JSON.stringify(catalog, null, 2) + '\n'
      revision = catalogRevision(text, [])
      writeFileSync(temp, text)
      renameSync(temp, file)
    }
    if (deletedId) {
      try { rmSync(join(dirname(file), 'compositions', deletedId), { recursive: true, force: true }) }
      catch (error) { return { revision, cleanupError: `编排登记已移除，但资产目录清理失败（${(error as NodeJS.ErrnoException).code ?? '未知原因'}）；请核对目录后使用同一编排 ID 继续删除` } }
    }
    return { revision }
  } finally { closeSync(descriptor); unlinkSync(lock) }
}

export function selectedComposition(catalog: Catalog, selection: any): CompositionConfig {
  if (!['draft', 'published'].includes(selection?.version)) throw new Error('请选择草稿或已发布版本')
  const config = catalog.compositions.find(entry => entry.id === selection.compositionId)?.[selection.version as 'draft' | 'published']
  if (!config) throw new Error('所选编排版本不存在')
  return config
}

/** 下架阻止新的固定版本和父子调用；已接受运行使用自己的冻结目录。 */
type Dependencies = (config: CompositionConfig) => { compositionId: string; versionId: string }[]
export function assertPublishedDependencies(catalog: Catalog, config: CompositionConfig, path = new Set<string>(), dependencies: Dependencies = config => config.steps ?? []) {
  for (const step of dependencies(config)) {
    const key = `${step.compositionId}:${step.versionId}`
    if (path.has(key)) throw new Error('组合版本存在循环引用')
    if (!catalog.compositions.find(entry => entry.id === step.compositionId)?.published) throw new Error(`子组合已下架或删除：${step.compositionId}`)
    assertPublishedDependencies(catalog, versionConfig(catalog, step.compositionId, step.versionId), new Set([...path, key]), dependencies)
  }
}

export function compositionReferences(catalog: Catalog, id: string, publishedOnly = false, dependencies: Dependencies = config => config.steps ?? []) {
  const references = (config: CompositionConfig, path = new Set<string>()): boolean => {
    if (!publishedOnly && config.workflow === id) return true
    return dependencies(config).some(step => {
      if (step.compositionId === id) return true
      const key = `${step.compositionId}:${step.versionId}`
      if (path.has(key)) return false
      const fixed = catalog.compositions.find(entry => entry.id === step.compositionId)?.versions?.find(version => version.versionId === step.versionId)
      return fixed ? references(fixed.config, new Set([...path, key])) : false
    })
  }
  // 只从当前草稿和发布入口追踪实际固定依赖；未被引用的历史版本不阻止下架。
  return catalog.compositions.filter(entry => entry.id !== id && [...(publishedOnly ? [] : [entry.draft]), entry.published].some(config => config && references(config))).map(entry => ({ id: entry.id, title: entry.published?.title ?? entry.draft?.title ?? entry.id }))
}
