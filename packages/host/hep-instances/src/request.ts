import { readBusinessIdentity } from '@harness-engineering-platform/hep-assets/business-identity'
import type { InstanceProviderBindings, BusinessProviderKind } from '@harness-engineering-platform/hep-business-control/contract'
import { validAccessProtocol } from '@harness-engineering-platform/hep-business-control/gateway-https'
import type { InstanceActionRequest, InstanceOperation, ModelSelection } from '../contracts/actions.ts'
import { instanceState as normalizeInstanceState } from '../contracts/state.ts'

export const NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

export function payloadObject(payload: unknown): Record<string, unknown> {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('请求参数必须是对象')
  return payload as Record<string, unknown>
}

export function assertName(name: unknown): string {
  if (typeof name !== 'string' || !NAME_RE.test(name)) throw new Error('实例名必须是小写 kebab-case')
  return name
}

export function assertSource(source: unknown): string {
  if (typeof source !== 'string' || !source.trim()) throw new Error('来源必须是非空字符串')
  if (source.startsWith('business:') && !readBusinessIdentity(source)) throw new Error('请选择有效的业务来源或固定算力变体')
  return source
}

export function optionalPort(port: unknown): number | undefined {
  if (port === undefined) return undefined
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('端口必须是 1..65535 的有限整数')
  }
  return port
}

export function optionalBoolean(value: unknown, name: string): boolean | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'boolean') throw new Error(`${name} 必须是 boolean`)
  return value
}


export function modelSelection(value: unknown): ModelSelection {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('模型选择必须包含提供方和模型')
  const selected = value as Record<string, unknown>
  if (typeof selected.provider !== 'string' || !selected.provider.trim()
    || typeof selected.model !== 'string' || !selected.model.trim()) throw new Error('模型选择必须包含提供方和模型')
  if (selected.reasoningEffort !== undefined && (typeof selected.reasoningEffort !== 'string' || !selected.reasoningEffort.trim())) {
    throw new Error('模型推理强度必须是非空字符串')
  }
  if (Object.keys(selected).some(key => !['provider', 'model', 'reasoningEffort'].includes(key))) throw new Error('模型选择包含未知字段')
  return {
    provider: selected.provider,
    model: selected.model,
    ...(selected.reasoningEffort === undefined ? {} : { reasoningEffort: selected.reasoningEffort as string }),
  }
}

function providerBindings(value: unknown, operation: InstanceOperation) {
  if (operation !== 'create') throw new Error('只能在创建实例时选择提供方绑定')
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('提供方绑定无效')
  const bindings: InstanceProviderBindings = {}
  for (const [kind, id] of Object.entries(value)) {
    if (!(['authentication', 'identityTrust', 'riskAssessment', 'accessAuthorization'] as BusinessProviderKind[]).includes(kind as BusinessProviderKind)
      || id !== null && (typeof id !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id))) throw new Error('提供方绑定无效')
    bindings[kind as BusinessProviderKind] = id as string | null
  }
  return bindings
}

function requestedAccessProtocol(operation: unknown, value: unknown) {
  if (value === undefined) return
  if (operation !== 'create' || !validAccessProtocol(value)) throw new Error('创建业务实例时可选择 HTTP 或仅 HTTPS')
  return value
}

function launchIdentity(request: InstanceActionRequest, object: Record<string, unknown>) {
  const { operation } = request
  if (object.access_mode !== undefined) {
    if (!['authenticated', 'anonymous'].includes(String(object.access_mode))) throw new Error('访问方式无效')
    request.access_mode = object.access_mode as 'authenticated' | 'anonymous'
  }
  if (object.identity_mode !== undefined) {
    if (!['development', 'published'].includes(String(object.identity_mode))) throw new Error('智能体身份验证阶段无效')
    request.identity_mode = object.identity_mode as 'development' | 'published'
  }
  if (object.provider_bindings !== undefined) request.provider_bindings = providerBindings(object.provider_bindings, operation)
  if (object.feedback_mode !== undefined) {
    if (operation !== 'create') throw new Error('只能在创建开发调试实例时选择评测反馈模式')
    request.feedback_mode = optionalBoolean(object.feedback_mode, 'feedback_mode')
  }
  if (object.source !== undefined) request.source = assertSource(object.source)
  if (object.apply_source_mcp !== undefined) {
    if (operation !== 'reload') throw new Error('只有重载可以同步来源 MCP 连接')
    request.apply_source_mcp = optionalBoolean(object.apply_source_mcp, 'apply_source_mcp')
  }
  if (object.expected_source_id !== undefined) request.expected_source_id = assertSource(object.expected_source_id)
}

function requiredDigest(value: unknown, message: string, format = /^sha256:[a-f0-9]{64}$/) {
  if (typeof value !== 'string' || !format.test(value)) throw new Error(message)
  return value
}

function publishedPluginOptions(request: InstanceActionRequest, object: Record<string, unknown>) {
  const { plugin_release: release, expected_plugin_profile: profile } = object
  if (release === undefined && profile === undefined) return
  if (request.operation !== 'reload' || release === undefined) throw new Error('只有按发布批次重载才能确认插件选装')
  request.plugin_release = release === 'none' ? release : requiredDigest(release, '插件发布回执摘要无效')
  if (profile !== undefined) request.expected_plugin_profile = requiredDigest(profile, '插件选装预览摘要无效')
}

function confirmationDigests(request: InstanceActionRequest, object: Record<string, unknown>) {
  const { operation } = request
  if (object.expected_instance_id !== undefined) {
    const message = '实例删除预览已失效，请重新预览'
    if (operation !== 'delete') throw new Error(message)
    request.expected_instance_id = requiredDigest(object.expected_instance_id, message, /^(?:[a-f0-9]{32}|legacy:[a-f0-9]{64})$/)
  }
  if (object.expected_source_digest !== undefined) {
    request.expected_source_digest = requiredDigest(object.expected_source_digest, '来源摘要无效，请重新预览')
  }
  if (object.expected_launch_digest !== undefined) {
    const message = '启动预览摘要无效，请重新预览'
    if (!['create', 'start', 'restart', 'reload'].includes(String(operation))) throw new Error(message)
    request.expected_launch_digest = requiredDigest(object.expected_launch_digest, message)
  }
  if (object.expected_provider_config_sha256 !== undefined) {
    const message = '提供方配置摘要无效，请重新预览'
    if (operation !== 'create') throw new Error(message)
    request.expected_provider_config_sha256 = requiredDigest(object.expected_provider_config_sha256, message)
  }
  for (const field of ['expected_asset_digest', 'expected_generation_digest'] as const) {
    if (object[field] === undefined) continue
    const message = '重载预览摘要无效，请重新预览'
    if (operation !== 'reload') throw new Error(message)
    request[field] = requiredDigest(object[field], message)
  }
}

function validateActionOptions(request: InstanceActionRequest, object: Record<string, unknown>) {
  const { operation } = request
  publishedPluginOptions(request, object)
  if (operation === 'reload' && ['source', 'port', 'model_selection', 'business_control', 'access_mode', 'identity_mode', 'allow_missing_env', 'workspace_mode'].some(field => object[field] !== undefined)) {
    throw new Error('重载保留已登记的来源、端口、模型与业务身份，不接受覆盖参数')
  }
  if (object.expected_state !== undefined) {
    const state = normalizeInstanceState(object.expected_state)
    if (request.operation !== 'stop' || state === 'unknown') {
      throw new Error('预览的实例状态无效，请重新预览')
    }
    request.expected_state = state
  }
  applyModelOptions(request, object)
  if (object.mode !== undefined) {
    if (object.mode !== 'eval') throw new Error('mode 只能是 eval')
    request.mode = 'eval'
  }
  if (object.workspace_mode !== undefined) {
    if (!['read-only', 'workspace-write'].includes(String(object.workspace_mode))) throw new Error('workspace_mode 只能是 read-only 或 workspace-write')
    request.workspace_mode = object.workspace_mode as InstanceActionRequest['workspace_mode']
  }
}

function applyModelOptions(request: InstanceActionRequest, object: Record<string, unknown>) {
  if (object.model_selection !== undefined) request.model_selection = modelSelection(object.model_selection)
  if (object.expected_model_policy_hash !== undefined) {
    request.expected_model_policy_hash = requiredDigest(object.expected_model_policy_hash, '模型策略摘要无效，请重新预览', /^[0-9a-f]{64}$/)
  }
  if (!['create', 'start', 'restart', 'reload'].includes(request.operation) && (request.model_selection || request.expected_model_policy_hash)) {
    throw new Error('只有创建、启动或重启可以选择模型')
  }
}

export function actionRequest(payload: unknown): InstanceActionRequest {
  const object = payloadObject(payload)
  const operation = object.operation
  if (!['create', 'start', 'stop', 'restart', 'reload', 'delete'].includes(String(operation))) {
    throw new Error('未知实例操作')
  }
  const request: InstanceActionRequest = {
    operation: operation as InstanceOperation,
    name: assertName(object.name),
    port: optionalPort(object.port),
    allow_missing_env: optionalBoolean(object.allow_missing_env, 'allow_missing_env'),
    business_control: optionalBoolean(object.business_control, 'business_control'),
    access_protocol: requestedAccessProtocol(operation, object.access_protocol),
  }
  launchIdentity(request, object)
  confirmationDigests(request, object)
  validateActionOptions(request, object)
  return request
}
