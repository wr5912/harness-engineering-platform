import { COMPOSITION_SERVICE_ID } from './connections.ts'

export type ThreatStage = 'collect' | 'infer' | 'writeback' | 'report'
export type ThreatModelRoute = { provider: string; model: string; reasoningEffort?: string }
export type ThreatBindings = { socConnectionId: string; reportConnectionId: string; model?: ThreatModelRoute }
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

function compositionIdentity(value: any) {
  const { toolName, title, description, kind } = value
  const connectionId = value.connectionId ?? (kind ? COMPOSITION_SERVICE_ID : undefined)
  if (typeof toolName !== 'string' || !/^[A-Za-z0-9_.-]{1,64}$/.test(toolName)) throw new Error('工具名称须为 1–64 位字母、数字、点、横线或下划线')
  if (typeof title !== 'string' || !title.trim() || title.length > 80) throw new Error('编排标题须为 1–80 个字符')
  if (typeof description !== 'string' || description.length > 500) throw new Error('工具说明须不超过 500 个字符')
  if (typeof connectionId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(connectionId)) throw new Error('请选择 OpenAPI 服务器')
  if (kind !== undefined && !['threat-stage', 'composite', 'workflow'].includes(kind)) throw new Error('组合类型无效')
  return { toolName, title: title.trim(), description, connectionId }
}

function assertWorkflowFields(value: any) {
  const { workflow, kind, connections, options } = value
  if (workflow !== undefined && (typeof workflow !== 'string' || !/^[a-z][a-z0-9-]{0,79}$/.test(workflow) || !['workflow', 'composite'].includes(kind))) throw new Error('工作流标识无效')
  if (kind === 'workflow' && !workflow) throw new Error('请选择已登记工作流')
  if (connections !== undefined && (!connections || typeof connections !== 'object' || Array.isArray(connections)
    || Object.values(connections).some(id => typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(id)))) throw new Error('工作流连接绑定无效')
  if (options !== undefined && (!options || typeof options !== 'object' || Array.isArray(options))) throw new Error('工作流选项无效')
}

function assertImplementationFields(value: any) {
  const { kind, workflow, engine, flowDigest, implementation, readonly, provider, flow } = value
  if (implementation !== undefined && !/^[0-9a-f]{64}$/.test(implementation)) throw new Error('组合实现摘要无效')
  if (engine !== undefined && (engine !== 'lfx' || kind !== 'workflow' || !workflow)) throw new Error('LFX 需要代码工作流身份')
  if (flowDigest !== undefined && (engine !== 'lfx' || !/^[0-9a-f]{64}$/.test(flowDigest))) throw new Error('LFX 发布摘要无效')
  if (readonly !== undefined && (!workflow || typeof readonly !== 'boolean')) throw new Error('工作流只读声明无效')
  if (provider !== undefined && !workflow && kind !== 'threat-stage' && !flow) throw new Error('编排没有可绑定的提供方能力')
}

function compositionFields(value: any) {
  const identity = compositionIdentity(value)
  assertWorkflowFields(value)
  assertImplementationFields(value)
  const { readonly, implementation, workflow, connections, options, provider } = value
  return { ...identity, ...(readonly === undefined ? {} : { readonly }), ...(implementation ? { implementation } : {}),
    ...(workflow ? { workflow, ...(connections ? { connections } : {}), ...(options ? { options } : {}) } : {}),
    ...(provider !== undefined ? { provider: compositionProviderReference(provider) } : {}) }
}

function threatStageFields(stage: any, binding: any): { stage: ThreatStage; bindings: ThreatBindings } {
  if (!['collect', 'infer', 'writeback', 'report'].includes(stage)) throw new Error('威胁分析阶段无效')
  if (!binding || ![binding.socConnectionId, binding.reportConnectionId].every(id => typeof id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(id))) throw new Error('请选择 SOC 与报告连接')
  const bindings: ThreatBindings = { socConnectionId: binding.socConnectionId, reportConnectionId: binding.reportConnectionId }
  if (binding.model !== undefined) {
    if (!binding.model || !['provider', 'model'].every(key => typeof binding.model[key] === 'string' && binding.model[key].trim())) throw new Error('模型路由无效')
    if (binding.model.reasoningEffort !== undefined && typeof binding.model.reasoningEffort !== 'string') throw new Error('推理强度无效')
    bindings.model = { provider: binding.model.provider, model: binding.model.model, ...(binding.model.reasoningEffort !== undefined ? { reasoningEffort: binding.model.reasoningEffort } : {}) }
  }
  return { stage, bindings }
}

function compositionSteps(steps: unknown): CompositionStep[] {
  if (!Array.isArray(steps) || !steps.length) throw new Error('请选择子组合')
  const ids = new Set<string>()
  return steps.map((step: any) => {
    if (!step || typeof step.id !== 'string' || !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(step.id) || ids.has(step.id)) throw new Error('子步骤 ID 无效或重复')
    if (['input', 'stepValues', 'latest', 'trace', 'receipts', 'errors'].includes(step.id) || Object.hasOwn(Object.prototype, step.id)) throw new Error('子步骤 ID 不能使用图状态保留字段')
    ids.add(step.id)
    if (typeof step.compositionId !== 'string' || !/^[a-z0-9-]{1,80}$/.test(step.compositionId) || typeof step.versionId !== 'string') throw new Error('子组合版本引用无效')
    if (!step.inputMap || typeof step.inputMap !== 'object' || Array.isArray(step.inputMap)) throw new Error('子组合参数映射无效')
    if (step.when !== undefined && !['always', 'five_source', 'claimed', 'completed'].includes(step.when)) throw new Error('子组合执行条件无效')
    return { id: step.id, compositionId: step.compositionId, versionId: step.versionId, inputMap: step.inputMap, ...(step.when ? { when: step.when } : {}) }
  })
}

export function compositionConfig(value: any): CompositionConfig {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('编排配置无效')
  const base = compositionFields(value)
  const { kind, stage, bindings, steps, flow, alertsConnectionId, engine, flowDigest } = value
  if (kind === 'workflow') return { ...base, kind, ...(engine ? { engine, ...(flowDigest ? { flowDigest } : {}) } : {}) }
  if (kind === 'threat-stage') return { ...base, kind, ...threatStageFields(stage, bindings) }
  if (kind === 'composite') return { ...base, kind, steps: compositionSteps(steps) }
  if (flow !== undefined && flow !== 'soc-asset-alerts') throw new Error('接口流程无效')
  if (flow && (typeof alertsConnectionId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(alertsConnectionId))) throw new Error('请选择告警 OpenAPI 服务器')
  return { ...base, ...(flow ? { flow, alertsConnectionId } : {}) }
}
