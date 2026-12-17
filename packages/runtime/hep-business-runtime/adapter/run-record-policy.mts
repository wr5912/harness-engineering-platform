import { readFileSync, realpathSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { readBusinessDefault } from '../../../host/hep-context/contracts/business-default.ts'
import { PROGRAM_ROOT, platformServiceRoot } from './evaluation-workspace.mts'
import { realFileBelow, strictJson } from './source-contract.mts'
import { digest, isFile, isObject, objectKeysAre, pathInfo, sortedJson, type JsonMap } from './run-record-files.mts'

const ENV = /^[A-Za-z_][A-Za-z0-9_]*$/
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/+@-]{0,255}$/
const PATCH_IDS = new Set(['agent-default-model', 'llm-deepseek', 'llm-pi-ai', 'llm-deepseek-account'])
const MODEL_FIELDS = new Set(['agent_id', 'allowed', 'default', 'patch', 'credential_refs', 'manifest_sha256', 'business_model_revision', 'harness_runtime', 'resolved_model_bindings', 'asset_dependencies'])
const SECRET_FIELDS = new Set(['headers', 'header', 'apikey', 'token', 'password', 'secret', 'credential', 'authorization'])
const sameRoute = (left: JsonMap, right: JsonMap) => left.provider === right.provider && left.model === right.model

function modelIdentity(value: unknown, label: string, defaultRoute = false): JsonMap {
  if (!isObject(value) || Object.keys(value).some(key => !['provider', 'model'].includes(key) && !(defaultRoute && key === 'reasoningEffort'))) throw new Error(`${label} 必须明确提供 provider 与 model`)
  if (['provider', 'model'].some(key => typeof value[key] !== 'string' || !MODEL.test(value[key]))) throw new Error(`${label} 的模型身份无效`)
  if ('reasoningEffort' in value && (typeof value.reasoningEffort !== 'string' || !MODEL.test(value.reasoningEffort))) throw new Error(`${label} 的 reasoningEffort 无效`)
  return { ...value }
}

function checkPublicModelField(key: string, item: unknown, refs: string[]) {
  if (key.length > 128) throw new Error('模型配置字段无效')
  if (SECRET_FIELDS.has(key.toLowerCase().replaceAll(/[_-]/g, ''))) throw new Error('模型策略不得包含凭据或请求头原值')
  if (['apiKeyEnv', 'baseURLEnv'].includes(key) && (typeof item !== 'string' || !ENV.test(item) || !refs.includes(item))) {
    throw new Error(`模型配置的 ${key} 未列入 credential_refs`)
  }
  if (key !== 'baseURL' || typeof item !== 'string') return
  const address = URL.parse(item)
  if (!/^https?:\/\//i.test(item) || !address || !['http:', 'https:'].includes(address.protocol) || !address.host
    || address.username || address.password || address.search || address.hash) {
    throw new Error('模型端点只能是不含凭据和查询参数的 HTTP 地址')
  }
}

function checkPublicModelConfig(value: unknown, refs: string[], depth = 0) {
  if (depth > 12) throw new Error('模型配置嵌套层级过深')
  if (isObject(value)) {
    for (const [key, item] of Object.entries(value)) {
      checkPublicModelField(key, item, refs)
      checkPublicModelConfig(item, refs, depth + 1)
    }
  } else if (Array.isArray(value)) {
    if (value.length > 512) throw new Error('模型配置列表过长')
    for (const item of value) checkPublicModelConfig(item, refs, depth + 1)
  } else if (typeof value === 'string' && value.length > 4096) throw new Error('模型配置文本过长')
}

function checkModelPatch(entry: JsonMap, selected: JsonMap | null, refs: string[]) {
  if ('disabled' in entry) {
    if (!objectKeysAre(entry, ['id', 'disabled']) || entry.disabled !== true || !['llm-deepseek-account', 'llm-deepseek'].includes(entry.id)) {
      throw new Error('模型 Patch 只能禁用受控的内置模型入口')
    }
    return
  }
  if (!objectKeysAre(entry, ['id', 'config']) || !isObject(entry.config)) throw new Error('模型 Patch 只允许指定模型插件的配置')
  checkPublicModelConfig(entry.config, refs)
  if (entry.id === 'agent-default-model' && !isDeepStrictEqual(entry.config, selected)) {
    throw new Error('模型 Patch 默认模型与授权默认值不一致')
  }
}

function patchRows(raw: unknown, source: string, selected: JsonMap | null, refs: string[]) {
  if (!Array.isArray(raw) || raw.length > 4) throw new Error('模型 Patch 必须是受限配置列表')
  const seen = new Set<string>()
  for (const entry of raw) {
    if (!isObject(entry) || !PATCH_IDS.has(entry.id) || seen.has(entry.id)) throw new Error('模型 Patch 包含重复或未授权的插件')
    seen.add(entry.id)
    checkModelPatch(entry, selected, refs)
  }
  if (selected && source === 'platform' && !seen.has('agent-default-model')) throw new Error('平台模型 Patch 缺少默认模型配置')
  if (source === 'business-config') {
    if (raw.length) throw new Error('业务统一模型配置不能注入运行时 Patch')
    if (selected) return [{ id: 'agent-default-model', config: selected }]
  }
  return raw
}

function validateHarnessProjection(runtime: unknown, allowed: JsonMap[]) {
  if (!isObject(runtime)) throw new Error('Harness 运行投影必须是对象')
  const bindings = runtime.model_bindings
  if (!bindings) return
  if (!isObject(bindings) || ('presets' in bindings && !isObject(bindings.presets))) throw new Error('角色模型绑定格式无效')
  modelIdentity(bindings.main, 'main binding', true)
  for (const item of Object.values(bindings.presets ?? {})) {
    const route = modelIdentity(item, 'preset binding', true)
    if (!allowed.some(candidate => sameRoute(candidate, route))) throw new Error('角色模型绑定不在当前可用模型目录中')
  }
}

function validateBindings(raw: JsonMap, policy: JsonMap, selected: JsonMap | null, allowed: JsonMap[]) {
  if (raw.harness_runtime != null) {
    validateHarnessProjection(raw.harness_runtime, allowed)
    policy.harness_runtime = raw.harness_runtime
  }
  if (raw.resolved_model_bindings != null) {
    const effective = raw.resolved_model_bindings, declared = raw.harness_runtime?.model_bindings
    if (!declared || !objectKeysAre(effective, ['main', 'presets']) || !isDeepStrictEqual(effective.main, selected)
      || !isObject(effective.presets) || !objectKeysAre(effective.presets, Object.keys(declared.presets ?? {}))) throw new Error('实际角色模型投影与当前来源绑定不一致')
    for (const [preset, item] of Object.entries(effective.presets)) {
      const route = modelIdentity(item, 'resolved preset binding', true), original = declared.presets[preset]
      if (!sameRoute(route, original) || original.reasoningEffort != null && route.reasoningEffort !== original.reasoningEffort) throw new Error('实际角色模型投影不能改写来源显式模型或推理档位')
    }
    policy.resolved_model_bindings = effective
  }
  if (raw.asset_dependencies != null) {
    if (!isObject(raw.asset_dependencies) || raw.asset_dependencies.status !== 'ready') throw new Error('业务依赖尚未准备完成')
    policy.asset_dependencies = raw.asset_dependencies
  }
}

export function modelPolicy(raw: unknown, agentId: string, source: string, manifestSha256: string | null): JsonMap {
  if (!isObject(raw) || raw.agent_id !== agentId || Object.keys(raw).some(key => !MODEL_FIELDS.has(key))) throw new Error('模型策略的 Agent 身份或字段与所选来源不一致')
  const hex = (value: unknown) => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
  if (source === 'platform' && (!hex(raw.manifest_sha256) || raw.manifest_sha256 !== manifestSha256)) throw new Error('模型策略对应的来源身份声明已变化，请刷新设置后重新启动')
  const revision = raw.business_model_revision ?? null
  if (source === 'platform' && !hex(revision) || revision !== null && !hex(revision)) throw new Error('业务默认模型配置修订摘要无效')
  const rawAllowed = 'allowed' in raw ? raw.allowed : []
  if (!Array.isArray(rawAllowed) || rawAllowed.length > 200) throw new Error('模型策略的 allowed 必须是模型列表')
  const allowed = rawAllowed.map(item => modelIdentity(item, 'allowed'))
  if (new Set(allowed.map(item => JSON.stringify([item.provider, item.model]))).size !== allowed.length) throw new Error('模型策略的 allowed 存在重复模型')
  const selected = raw.default == null ? null : modelIdentity(raw.default, 'default', true)
  if (selected && !allowed.some(item => sameRoute(item, selected))) throw new Error('实例默认模型不在当前可用模型目录中')
  if (!selected && allowed.length && source !== 'business-config') throw new Error('模型策略包含可用模型时必须指定实例默认模型')
  const refs = 'credential_refs' in raw ? raw.credential_refs : []
  if (!Array.isArray(refs) || refs.length > 32 || refs.some(name => typeof name !== 'string' || !ENV.test(name)) || new Set(refs).size !== refs.length) throw new Error('模型凭据引用必须是不重复的环境变量名称')
  const policy: JsonMap = { agent_id: agentId, allowed, default: selected, credential_refs: refs,
    patch: patchRows('patch' in raw ? raw.patch : [], source, selected, refs), source, manifest_sha256: manifestSha256, business_model_revision: revision }
  validateBindings(raw, policy, selected, allowed)
  return { ...policy, sha256: digest(sortedJson(policy)) }
}

function manifestHash(repo: string, agentId: string, contract?: JsonMap) {
  const manifest = contract?.reference_root ? join(contract.reference_root, 'harness.yaml') : join(repo, 'agents', agentId, 'manifest.yaml')
  if (!isFile(manifest) && !contract?.reference_root) return null
  const directory = dirname(manifest)
  if (!realFileBelow(directory, basename(manifest)) || realpathSync(directory) !== directory || pathInfo(manifest)!.size > 128 * 1024) throw new Error('来源身份声明不是可读取的普通文件')
  return digest(readFileSync(manifest))
}

export function readModelPolicy(repo: string, agentId: string, policyPath?: string | null, {
  contract, selected,
}: { contract?: JsonMap; selected?: JsonMap | null } = {}) {
  const manifest = manifestHash(repo, agentId, contract), business = readBusinessDefault(repo, platformServiceRoot(PROGRAM_ROOT))
  if (policyPath) {
    if (manifest === null) throw new Error('平台模型策略需要当前来源身份声明')
    const stat = pathInfo(policyPath)
    if (!isAbsolute(policyPath) || !stat?.isFile() || realpathSync(policyPath) !== policyPath || stat.size > 256 * 1024 || stat.mode & 2) throw new Error('--model-policy 必须是已存在的规范化绝对普通文件，且不能对所有用户可写')
    let raw: unknown
    try { raw = strictJson(policyPath, 256 * 1024) }
    catch { throw new Error('--model-policy 不是有效的非秘密 JSON') }
    const policy = modelPolicy(raw, agentId, 'platform', manifest)
    if (!policy.harness_runtime?.model_bindings && (business.migrationRequired || !business.default)) throw new Error('尚未确认业务智能体统一默认模型，请先在设置 → 模型中配置')
    if (policy.business_model_revision !== business.revision) throw new Error('平台模型策略与当前业务默认模型配置修订不一致，请重新预览实例计划')
    return policy
  }
  if (business.migrationRequired || !business.default) throw new Error('尚未确认业务智能体统一默认模型，请先在设置 → 模型中配置')
  if (selected != null && !isDeepStrictEqual(selected, business.default)) throw new Error('直连启动只能使用业务统一默认模型；实例另选模型请从平台预览并启动')
  const { provider, model } = business.default
  return modelPolicy({ agent_id: agentId, allowed: [{ provider, model }], default: business.default,
    business_model_revision: business.revision, harness_runtime: contract?.harness_runtime }, agentId, 'business-config', manifest)
}

export function reviewModelContract(executor?: string | null, reviewMode?: string) {
  if (reviewMode === 'ai') return 'review_contract'
  return executor === 'api' ? 'judge_contract' : null
}

export function analysisModelPolicy(agentId: string, projected?: JsonMap) {
  const { allowed = [], default: selected = null, patch = [], credential_refs = ['DEEPSEEK_API_KEY'] } = projected ?? {}
  return modelPolicy({ agent_id: agentId, allowed, default: selected, patch, credential_refs }, agentId, 'analysis-runtime', null)
}

export function prepareReviewModelPolicy(repo: string, agentId: string, policyPath?: string | null, { contract }: { contract?: JsonMap } = {}): [JsonMap, JsonMap] {
  const source = policyPath || join(repo, 'config/business-model-default.json')
  const original = isFile(source) ? readFileSync(source) : Buffer.alloc(0)
  const policy = readModelPolicy(repo, agentId, policyPath, { contract })
  const business = readBusinessDefault(repo, platformServiceRoot(PROGRAM_ROOT))
  if (policy.business_model_revision !== business.revision) throw new Error('评测模型策略与当前业务默认模型配置修订不一致，请重新预览')
  const route = business.default
  if (business.migrationRequired || !route) throw new Error('评测模型策略没有明确可用的默认评审模型')
  if (!policy.allowed.some((allowed: JsonMap) => sameRoute(allowed, route))) throw new Error('业务默认评审模型不在当前可用模型范围中')
  if (!(isFile(source) ? readFileSync(source) : Buffer.alloc(0)).equals(original)) throw new Error('评测模型策略在创建 Run 时变化')
  const projected = Object.fromEntries(['agent_id', 'manifest_sha256', 'business_model_revision', 'allowed', 'default', 'patch', 'credential_refs'].map(key => [key, policy[key]]))
  projected.default = route
  projected.patch = policy.patch.map((entry: JsonMap) => entry.id === 'agent-default-model' ? { ...entry, config: route } : entry)
  return [projected, analysisModelPolicy(agentId, projected)]
}

function declaredDefault(path: string, requireRoute = false) {
  let source: string
  try {
    const stat = pathInfo(path)
    if (!stat?.isFile() || stat.size > 2 * 1024 * 1024) return
    source = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(path)).replace(/\r\n?/g, '\n')
  } catch { return }
  if ([...source.matchAll(/^-[ \t]+id:[ \t]+agent-default-model[ \t]*$/gm)].length !== 1) return
  const route = /^-[ \t]+id:[ \t]+agent-default-model[ \t]*\n[ \t]+config:[ \t]*\n[ \t]+provider:[ \t]+([A-Za-z0-9._:/+@-]+)[ \t]*\n[ \t]+model:[ \t]+([A-Za-z0-9._:/+@-]+)[ \t]*(?:\n|$)/m.exec(source)
  if (!route) return
  const [, provider, model] = route
  if (!requireRoute) return { provider, model }
  const plugins = [...source.matchAll(/^-[ \t]+id:[ \t]+llm-pi-ai[ \t]*$/gm)]
  if (plugins.length !== 1) return
  const content = source.slice(plugins[0].index + plugins[0][0].length).split(/^-[ \t]+/m, 1)[0]
  if (/^  disabled:[ \t]+true[ \t]*$/m.test(content)) return
  const entries = [...content.matchAll(/^      ([A-Za-z0-9._:/+@-]+):[ \t]*$/gm)]
  const index = entries.findIndex(item => item[1] === provider)
  if (index < 0) return
  const config = content.slice(entries[index].index + entries[index][0].length, entries[index + 1]?.index)
  if (/^        models:[ \t]*\n          - id:[ \t]+([A-Za-z0-9._:/+@-]+)[ \t]*(?:\n|$)/m.exec(config)?.[1] === model) return { provider, model }
}

export function assertDirectModelAvailable(contract: JsonMap, policy: JsonMap) {
  if (policy.source !== 'business-config') return
  const selected = policy.default
  if (!selected) throw new Error('业务统一默认模型未设置；请先在设置 → 模型中配置')
  const direct = declaredDefault(join(import.meta.dirname, 'runtime-model.patch.yml'))
  const prefix = '/opt/dsh-managed/'
  const source = contract.managed && typeof contract.patch === 'string' && contract.patch.startsWith(prefix)
    ? declaredDefault(join(contract.managed, contract.patch.slice(prefix.length)), true) : undefined
  if (![direct, source].some(item => item && sameRoute(item, selected))) throw new Error('业务统一默认模型在当前来源中没有可用的直连模型连接；请从平台实例管理启动，或提供当前 --model-policy')
}

export function assertModelPolicyCurrent(policy: JsonMap, repo: string, contract?: JsonMap) {
  if (policy.source === 'analysis-runtime') return
  if (manifestHash(repo, policy.agent_id, contract) !== policy.manifest_sha256) throw new Error('来源身份声明已在启动过程中变化，请重新预览实例计划')
  const business = readBusinessDefault(repo, platformServiceRoot(PROGRAM_ROOT))
  if (business.migrationRequired && !policy.harness_runtime?.model_bindings || policy.business_model_revision !== business.revision) throw new Error('业务默认模型配置已在启动过程中变化，请重新预览实例计划')
}

const SOURCE_MODEL_ENV = new Set(['DEEPSEEK_API_KEY', 'LOCAL_LLM_API_KEY', 'LOCAL_LLM_BASE_URL'])
export function requiredEnvNames(contract: JsonMap, analysisWorkspace?: string | null): string[] {
  const policy = contract.model_policy ?? {}
  let required = analysisWorkspace ? (policy.source === 'analysis-runtime' ? [] : ['DEEPSEEK_API_KEY']) : (contract.required_env_names ?? []) as string[]
  if (!analysisWorkspace && policy.source === 'platform') required = required.filter(name => !SOURCE_MODEL_ENV.has(name))
  return [...new Set<string>([...required, ...(policy.credential_refs ?? [])])]
}

export function sourceOptionalEnvNames(contract: JsonMap): string[] {
  const optional = (contract.optional_env_names ?? []) as string[]
  return contract.model_policy?.source === 'platform' ? optional.filter(name => !SOURCE_MODEL_ENV.has(name)) : [...optional]
}

export function modelPolicyPatch(policy: JsonMap, localRoutes?: JsonMap[] | null, { business = false }: { business?: boolean } = {}) {
  const observing = policy.source === 'analysis-runtime'
  if (observing && (business || localRoutes != null)) throw new Error('独立评审模型计量不能与业务模型授权合并')
  const config = { agentId: policy.agent_id, allowed: observing ? [] : policy.allowed,
    ...(observing ? { observationOnly: true } : {}), ...(business ? { assetRoot: '/opt/harness-business-assets' } : {}),
    ...(localRoutes?.length ? { localRoutes } : {}) }
  return JSON.stringify([...policy.patch, { insert: [{ id: 'harness-model-runtime', name: 'file:///opt/harness-model-runtime/model-runtime.mjs', config }] }], null, 2) + '\n'
}

export function modelPolicySummary(policy: JsonMap) {
  return { source: policy.source, sha256: policy.sha256, agent_manifest_sha256: policy.manifest_sha256,
    allowed_model_count: policy.allowed.length, default: policy.default, credential_env_names: policy.credential_refs,
    enforced: policy.source !== 'analysis-runtime', platform_sync: policy.source === 'platform',
    ...Object.fromEntries(['harness_runtime', 'resolved_model_bindings', 'asset_dependencies'].filter(key => policy[key]).map(key => [key, policy[key]])) }
}
