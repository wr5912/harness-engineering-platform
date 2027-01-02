import { compositionConfig, type CompositionConfig } from '../contracts/composition-config.ts'
import { compositionWorkflow, compositionRuntime } from '../contracts/composition-definition.ts'
import { versionConfig, type Catalog } from '../contracts/composition-catalog.ts'
import type { CompositionExtension } from '../contracts/composition-runtime.ts'
import type { ContractImpact, ContractCatalog, ContractStatus } from '../contracts/contract-catalog.ts'
import { lfxDependencies } from './lfx-assets.ts'
import type { McpRegistry } from './executor.ts'

export function dependencyDefinitions(config: CompositionConfig | undefined, catalog?: Catalog, path = new Set<string>()): any {
  if (!config) return null
  const normalized = compositionConfig(config)
  if (normalized.kind !== 'composite') return normalized
  return { ...normalized, dependencies: normalized.steps!.map(step => {
    const key = `${step.compositionId}:${step.versionId}`
    if (path.has(key)) throw new Error('组合版本存在循环引用')
    if (!catalog) throw new Error('固定组合依赖需要完整版本目录')
    return { compositionId: step.compositionId, versionId: step.versionId,
      definition: dependencyDefinitions(versionConfig(catalog, step.compositionId, step.versionId), catalog, new Set([...path, key])) }
  }) }
}

export function compositionSteps(config?: CompositionConfig, extension?: CompositionExtension) {
  if (config?.flow) {
    const flow = compositionRuntime(config, extension)?.flow
    if (!flow) throw new Error('业务组合扩展尚未装载')
    return flow.steps(config)
  }
  return [
    { step: 'asset', title: '查询资产', connectionId: config?.connectionId, operationId: 'get_asset', input: { asset: '$input.asset' }, output: 'asset' },
    { step: 'alerts', title: '查询相关告警', connectionId: config?.connectionId, operationId: 'list_alerts', input: { assetId: '$state.assetId', limit: '$input.limit' }, output: 'alerts' },
  ]
}

export function contractReferences(registry: McpRegistry, definition: any, catalog?: Catalog) {
  // 未声明范围的服务保留全量依赖。空集仅用于证据指纹。
  const references = new Map<string, Set<string> | undefined>()
  const visited = new Set<string>()
  function add(id: string | undefined, operations?: Iterable<string>) {
    if (!id) return
    if (!operations) return references.set(id, undefined)
    if (!references.has(id)) references.set(id, new Set())
    const names = references.get(id)
    for (const name of operations) names?.add(name)
  }
  function workflowReferences(entry: CompositionConfig) {
    const workflow = compositionWorkflow(entry, registry.extension)
    for (const id of workflow?.connections(entry) ?? []) add(id, workflow?.native?.operations?.get(id))
    if (!workflow?.native?.bundle || !catalog) return
    for (const child of lfxDependencies('', entry, workflow.native.bundle)) {
      const key = child.compositionId + ':' + child.versionId
      if (visited.has(key)) continue
      visited.add(key)
      visit(dependencyDefinitions(versionConfig(catalog, child.compositionId, child.versionId), catalog))
    }
  }
  function visit(entry: any) {
    if (!entry) return
    if (entry.workflow) return workflowReferences(entry)
    if (entry.dependencies) {
      for (const child of entry.dependencies) visit(child.definition)
      return
    }
    if (entry.kind === 'workflow') return
    if (entry.kind === 'threat-stage') {
      add(entry.bindings.socConnectionId)
      add(entry.bindings.reportConnectionId)
      return
    }
    for (const step of compositionSteps(entry, registry.extension)) add(step.connectionId, [step.operationId])
  }
  visit(definition)
  return references
}

function impactReason(status: ContractStatus | undefined, missing: boolean) {
  if (status && !['ready', 'spec_drift'].includes(status.state)) return status.state
  if (missing) return 'missing_catalog'
  if (status?.state === 'spec_drift' && !status.drift.length) return 'missing_diff'
}

function impactOf(service: string, names: Set<string> | undefined, status: ContractStatus | undefined,
  upstream: ContractCatalog | undefined, requireCatalog: boolean): ContractImpact | undefined {
  const matches = (name: string) => !names || names.has(name)
  const tools = new Set(status?.drift.filter(matches))
  const available = new Set(upstream?.tools.map(tool => tool.name))
  for (const name of upstream && names || []) if (!available.has(name)) tools.add(name)
  const base = { service, tools: [...tools], operations: names && [...names] }
  const reason = impactReason(status, requireCatalog && (!status || !upstream))
  if (reason && names?.size !== 0) return { ...base, state: 'unverified', reason }
  if (tools.size) return { ...base, state: 'review' }
  if (!status || (status.state === 'ready' && !status.change?.changedTools.length)) return
  if (!status.change?.changedTools.some(matches)) return { ...base, state: 'unaffected' }
  return { ...base, state: status.change.action === 'mcp_contract_accepted' ? 'accepted' : 'compatible' }
}

export async function compositionContractImpact(registry: McpRegistry, config: CompositionConfig, catalog: Catalog,
  known?: Map<string, ContractStatus>, catalogs?: ReadonlyMap<string, ContractCatalog>) {
  const impacts: ContractImpact[] = []
  if (!registry.contracts && !known) return impacts
  const references = contractReferences(registry, dependencyDefinitions(config, catalog), catalog)
  const ids = [...references.keys()]
  const statuses = known ?? await registry.contracts?.status(ids, true)
  const available = catalogs ?? await registry.contracts?.catalogs?.(ids.filter(id => references.get(id)?.size !== 0))
  for (const [service, names] of references) {
    const impact = impactOf(service, names, statuses?.get(service), available?.get(service), !!registry.contracts?.catalogs)
    if (impact) impacts.push(impact)
  }
  return impacts
}

export function reviewTools(impacts: ContractImpact[]) {
  return impacts.flatMap(({ service, tools }) => tools.map(tool => ({ service, tool })))
}
