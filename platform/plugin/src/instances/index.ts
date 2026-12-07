import { instanceDesiredSource } from '../agents/version-source.ts'
import { businessIdentity, businessSources, businessVersionCatalogAsync, runtimeSource } from '../agents/business-source.ts'
import { businessSelector, readBusinessIdentity } from '../business-identity.ts'
import { businessVariantList, businessVariantRuntime } from '../agents/business-variants.ts'
import { instanceStateRoot, programRoot, workspaceIdentity, workspaceOwnsInstance } from '../workspace.ts'
import { businessGatewayEntry } from '../business-control/entry.ts'
import { pendingInstanceDelete } from '../business-control/instance.ts'
import { businessAccessPath, businessAccess, preflightGatewayRegistration, deleteBusinessInstance } from '../business-control/registration.ts'
import { businessProviderBindingDigest } from '../business-control/configuration.ts'
import { currentBusinessContext, getBusinessControl } from '../business-control/core.ts'
import { instanceState as normalizeInstanceState } from './state.ts'
import { createInstanceOperationStore, InstanceOperationError } from './operations.ts'
import { execFile as execFileCallback } from 'node:child_process'
import { createHash, createHmac, randomBytes } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { promisify } from 'node:util'
import type { ConnectionRpcHandler, ConnectionRpcResult } from '@deepseek-ai/dsh-client-connection'
import { createExternalInstancesHandler } from './external/index.ts'
import { createAgentAccessManagement } from '../agent-access/index.ts'
import type { Arch } from '../../../deploy/manifest.mts'
import { instanceModelSelection } from '../models/business-default.ts'
import { checkInstanceRegistrationAvailable, listInstanceRegistrations, postgresInstanceRegistry, readInstanceRegistration, type InstanceRegistrationReader } from '../../../store/registration.mts'
import { withoutPlatformInjectedModelCredential } from '../../../env/model-credential.mts'
import type { InstanceProviderBindings, BusinessProviderKind } from '../business-control/contracts.ts'

const execFile = promisify(execFileCallback)
const NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const SECRET_RE = /(Bearer\s+)[^\s,)"']+|(token=)[^\s&)"']+|("(?:api[_-]?key|token|password|secret)"\s*:\s*")[^"]+(")|((?:api[_-]?key|token|password|secret)\s*[:=]\s*)[^\s,)"']+/gi
const LOG_LIMIT = 20000
const MODEL_PREVIEW_KEY = randomBytes(32)
const INSTANCE_PREVIEW_ENV = { HEP_INSTANCE_PREVIEW_KEY: randomBytes(32).toString('hex') }
const instanceDatabaseEndpoints = new Set(['start-operation', 'list', 'registrations', 'url', 'detail', 'preview', 'batch-preview', 'run', 'batch'])
const providerRebindEndpoints = new Set(['provider-rebind/preview', 'provider-rebind/apply', 'provider-rebind/recover'])

export type InstanceOperation = 'create' | 'start' | 'stop' | 'restart' | 'reload' | 'delete'

export interface ModelSelection {
  provider: string
  model: string
  reasoningEffort?: string
}

export interface InstanceActionRequest {
  operation: InstanceOperation
  name: string
  source?: string
  expected_source_id?: string
  expected_instance_id?: string
  expected_source_digest?: string
  expected_asset_digest?: string
  expected_generation_digest?: string
  expected_launch_digest?: string
  apply_source_mcp?: boolean
  expected_state?: string
  mode?: 'eval'
  /** 预期的工作区能力，由实例阶段和实际运行配置确定。 */
  workspace_mode?: 'read-only' | 'workspace-write'
  business_control?: boolean
  access_mode?: 'authenticated' | 'anonymous'
  identity_mode?: 'development' | 'published'
  /** 创建时可选的网关服务引用；省略表示实例不绑定任何新增服务。 */
  provider_bindings?: InstanceProviderBindings
  expected_provider_config_sha256?: string
  feedback_mode?: boolean
  port?: number
  allow_missing_env?: boolean
  model_selection?: ModelSelection
  expected_model_policy_hash?: string
}

export interface BatchActionRequest {
  operation: InstanceOperation
  items: InstanceActionRequest[]
}

export interface InstanceActionReceipt {
  name: string
  operation: InstanceOperation | string
  ok: boolean
  status?: 'success' | 'failed' | 'unknown' | 'not_dispatched'
  value?: unknown
  error?: { code: string, message: string, details?: unknown }
  requested_source_id?: string
}

interface RegisteredSource {
  source_id: string
  experiment_id: string
  agent_id: string
  source_ref?: string
  variant_name?: string
  profile: 'web' | 'sdk'
  selectable: boolean
  reason: string
  model_binding?: ModelSelection
}

type WorkspaceCapability = {
  workspace_mode: 'read-only' | 'workspace-write'
  permission_mode: 'read-only' | 'workspace-write'
  project_workspace_path: string | null
  workspace_path?: string
  project_workspace_persistent?: boolean
  project_workspace_host_sha256?: string
}

type InstanceRecord = Record<string, unknown> & {
  name?: unknown
  state?: unknown
  source_id?: unknown
  home_volume?: unknown
  home_preserved?: unknown
}

type ModelPolicyProvider = (agentId: string, selected?: ModelSelection, candidatePath?: string, instance?: string) => Promise<{ policy: unknown; environment: Record<string, string> }>

function ok<T>(value: T): ConnectionRpcResult<T> {
  return { ok: true, value }
}

function failure(code: string, message: string, details: Record<string, unknown> = {}): ConnectionRpcResult<never> {
  return { ok: false, error: { code, message, details } }
}

function instanceError(error: unknown, code: string) {
  const failed = error as Error & { diagnostic?: { code: string; message: string; stage?: string; path?: string; reason?: string; next_action?: string } }
  return { code: failed.diagnostic?.code ?? code, message: failed.diagnostic?.message ?? failed.message,
    ...(failed.diagnostic ? { details: failed.diagnostic } : {}) }
}

function payloadObject(payload: unknown): Record<string, unknown> {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('请求参数必须是对象')
  return payload as Record<string, unknown>
}

function assertName(name: unknown): string {
  if (typeof name !== 'string' || !NAME_RE.test(name)) throw new Error('实例名必须是小写 kebab-case')
  return name
}

function assertSource(source: unknown): string {
  if (typeof source !== 'string' || !source.trim()) throw new Error('来源必须是非空字符串')
  if (source.startsWith('business:') && !readBusinessIdentity(source)) throw new Error('请选择有效的业务来源或固定算力变体')
  return source
}

function optionalPort(port: unknown): number | undefined {
  if (port === undefined) return undefined
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('端口必须是 1..65535 的有限整数')
  }
  return port
}

function optionalBoolean(value: unknown, name: string): boolean | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'boolean') throw new Error(`${name} 必须是 boolean`)
  return value
}


function modelSelection(value: unknown): ModelSelection {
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

function sameModel(a: ModelSelection, b: ModelSelection): boolean {
  return a.provider === b.provider && a.model === b.model && a.reasoningEffort === b.reasoningEffort
}

function registeredModelSnapshot(manifest: Record<string, unknown> | undefined) {
  if (!manifest) return null
  const policy = manifest.model_policy && typeof manifest.model_policy === 'object' && !Array.isArray(manifest.model_policy)
    ? manifest.model_policy as Record<string, unknown> : {}
  return { default: policy.default ?? null, sha256: policy.sha256 ?? null }
}

function policyHash(policy: unknown, registered: ReturnType<typeof registeredModelSnapshot>, environment: Record<string, string>): string {
  const orderedEnvironment = Object.fromEntries(Object.entries(environment).sort(([a], [b]) => a.localeCompare(b)))
  return createHmac('sha256', MODEL_PREVIEW_KEY)
    .update(JSON.stringify({ policy, registered, environment: orderedEnvironment })).digest('hex')
}

function dshDev(): string {
  return join(programRoot(), 'runtime/adapters/dsh-container/dsh-dev')
}

function runtimeImageArch(value: unknown): Arch {
  const arch = value === undefined ? (process.arch === 'arm64' ? 'arm64' : 'amd64') : value
  if (arch !== 'amd64' && arch !== 'arm64') throw new Error('arch 只能是 amd64 或 arm64')
  return arch
}

function runtimeImageText(value: unknown, name: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${name} 必须是非空字符串`)
  return value
}

/** 同一 deploy CLI 作为执行入口；耗时 Docker 操作不能阻塞平台事件循环。 */
async function runtimeImageAction(assetRoot: string, endpoint: string, payload: unknown, signal: AbortSignal) {
  const input = payloadObject(payload)
  const environment = input.environment === undefined ? 'lab' : runtimeImageText(input.environment, 'environment')
  const arch = runtimeImageArch(input.arch), program = resolve(programRoot())
  const known = ['readiness', 'list', 'inspect', 'validate', 'register', 'import', 'select', 'usage', 'prune', 'update-instance', 'rollback']
  if (!known.includes(endpoint)) throw new Error('未知 Runtime 镜像操作')
  const args = [join(program, 'platform/deploy/cli.mts'), `runtime-image-${endpoint}`, '--data-root', resolve(assetRoot)]
  if (!['readiness', 'usage'].includes(endpoint)) args.push('--environment', environment)
  if (!['usage', 'prune'].includes(endpoint)) args.push('--program-root', program)
  if (!['readiness', 'usage', 'prune', 'rollback'].includes(endpoint)) args.push('--arch', arch)
  if (['inspect', 'validate', 'register', 'select'].includes(endpoint)) args.push('--image', runtimeImageText(input.image, 'image'))
  if (endpoint === 'import') args.push('--archive', resolve(runtimeImageText(input.archive, 'archive')))
  if (['import', 'validate', 'select'].includes(endpoint) && input.evidence !== undefined) args.push('--evidence', resolve(runtimeImageText(input.evidence, 'evidence')))
  if (endpoint === 'register' && input.evidence !== undefined) args.push('--evidence', runtimeImageText(input.evidence, 'evidence'))
  if (endpoint === 'usage') args.push('--image-id', runtimeImageText(input.image_id, 'image_id'))
  if (endpoint === 'update-instance') {
    args.push('--instance', assertName(input.instance), '--image-id', runtimeImageText(input.image_id, 'image_id'),
      '--image-tag', runtimeImageText(input.image_tag ?? input.image_id, 'image_tag'))
    if (input.fingerprint) args.push('--fingerprint', runtimeImageText(input.fingerprint, 'fingerprint'))
    if (optionalBoolean(input.dry_run, 'dry_run')) args.push('--dry-run')
  }
  if (endpoint === 'rollback') args.push('--instance', assertName(input.instance))
  if (endpoint === 'prune') {
    if (optionalBoolean(input.dry_run, 'dry_run') !== false) args.push('--dry-run')
    if (input.image_ids !== undefined) {
      if (!Array.isArray(input.image_ids) || input.image_ids.some(id => typeof id !== 'string')) throw new Error('image_ids 必须是镜像 ID 数组')
      args.push('--image-ids-json', JSON.stringify(input.image_ids))
    }
  }
  signal.throwIfAborted()
  try {
    // 写请求开始后等待其确定回执；浏览器断线不杀死正在切换/恢复的实例进程。
    const result = await execFile(process.env.HEP_NODE || process.env.HARNESS_NODE || process.execPath, args, {
      cwd: program, env: { ...process.env, HEP_NODE: process.env.HEP_NODE || process.execPath },
      encoding: 'utf8', maxBuffer: 32 * 1024 * 1024,
      ...(['readiness', 'list', 'inspect', 'usage'].includes(endpoint) ? { signal } : {}),
    })
    return JSON.parse(result.stdout)
  } catch (error) {
    const failed = error as Error & { stderr?: string; code?: string | number }
    throw new Error(bounded(failed.stderr || `Runtime 镜像命令失败（${failed.code ?? 'unknown'}）：${failed.message}`))
  }
}

function redact(text: string): string {
  return text.replace(SECRET_RE, (_match, bearerPrefix, tokenPrefix, jsonPrefix, jsonSuffix, secretPrefix) =>
    `${bearerPrefix || tokenPrefix || jsonPrefix || secretPrefix}<redacted>${jsonSuffix || ''}`)
}

function bounded(text: string, limit = LOG_LIMIT): string {
  const clean = redact(text)
  return clean.length <= limit ? clean : clean.slice(-limit)
}

export function parseJsonObjects(text: string): unknown[] {
  const values: unknown[] = []
  let start = -1
  let depth = 0
  let inString = false
  let escape = false
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]
    if (start === -1) {
      if (char === '{' || char === '[') {
        start = index
        depth = 1
      }
      continue
    }
    if (escape) {
      escape = false
      continue
    }
    if (char === '\\') {
      escape = inString
      continue
    }
    if (char === '"') {
      inString = !inString
      continue
    }
    if (inString) continue
    if (char === '{' || char === '[') depth += 1
    if (char === '}' || char === ']') depth -= 1
    if (depth === 0) {
      values.push(JSON.parse(text.slice(start, index + 1)))
      start = -1
    }
  }
  return values
}

async function runDsh(assetRoot: string, args: string[], signal?: AbortSignal, modelEnvironment: Record<string, string> = {}) {
  try {
    return await execFile(process.env.HEP_PYTHON || process.env.HARNESS_PYTHON || '/usr/bin/python3.10', [dshDev(), ...args], {
      cwd: assetRoot,
      env: { ...withoutPlatformInjectedModelCredential(), ...modelEnvironment, HARNESS_ASSET_ROOT: resolve(assetRoot), HARNESS_PROGRAM_ROOT: programRoot() },
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
      signal,
    })
  } catch (error) {
    const failed = error as NodeJS.ErrnoException & { stdout?: string, stderr?: string }
    const removeValues = (text: string) => Object.values(modelEnvironment).filter(value => value.length >= 4)
      .reduce((value, secret) => value.replaceAll(secret, '<redacted>'), text)
    const message = failed.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ? '实例命令输出超过读取上限，请检查实例响应规模。'
      : failed.stderr || failed.message
    let diagnostic: Record<string, unknown> | undefined
    try {
      const line = message.split('\n').find(line => line.startsWith('dsh-dev failed: {'))
      const parsed = line && JSON.parse(removeValues(line.slice('dsh-dev failed: '.length)))
      if (['candidate_assets_invalid', 'provider_binding_rolled_back', 'provider_binding_recovery_required'].includes(parsed?.code)) diagnostic = parsed
    } catch { /* 非结构化命令错误保留原始说明。 */ }
    throw Object.assign(new Error(bounded(removeValues(message))), {
      code: diagnostic?.code ?? failed.code,
      ...(diagnostic ? { diagnostic } : {}),
      stdout: bounded(removeValues(failed.stdout || '')),
      stderr: bounded(removeValues(failed.stderr || '')),
    })
  }
}

async function readJson(path: string): Promise<Record<string, unknown> | null> {
  try {
    const value = JSON.parse(await readFile(path, 'utf8'))
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
  } catch {
    return null
  }
}

function instanceSourceRef(manifest?: Record<string, unknown> | null): string | undefined {
  if (typeof manifest?.source_id === 'string' && manifest.source_id.startsWith('experiment:')) return undefined
  const ref = manifest?.source_ref
  if (ref === undefined) return undefined
  if (typeof ref !== 'string' || !/^git:[a-f0-9]{40}$/.test(ref)) throw new Error('实例固定来源必须是 git:<40位提交>')
  return ref
}

function observedWorkspace(input: unknown): WorkspaceCapability | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined
  const value = input as Record<string, unknown>
  const mode = value.workspace_mode
  if ((mode !== 'workspace-write' && mode !== 'read-only') || value.permission_mode !== mode) return undefined
  return {
    workspace_mode: mode, permission_mode: mode,
    project_workspace_path: typeof value.project_workspace_path === 'string' ? value.project_workspace_path : null,
    ...(typeof value.workspace_path === 'string' ? { workspace_path: value.workspace_path } : {}),
    ...(typeof value.project_workspace_persistent === 'boolean' ? { project_workspace_persistent: value.project_workspace_persistent } : {}),
    ...(typeof value.project_workspace_host_sha256 === 'string' ? { project_workspace_host_sha256: value.project_workspace_host_sha256 } : {}),
  }
}

function assertWorkspaceCapability(requested: InstanceActionRequest['workspace_mode'], capability: WorkspaceCapability): void {
  if (!requested || requested === capability.workspace_mode) return
  const write = requested === 'workspace-write'
  const error = new Error(write ? '此实例阶段的工作区只读。请使用开发调试实例保存文件。' : '此实例阶段使用可写任务工作区。请核对实例阶段后重新预览。') as Error & { diagnostic?: Record<string, unknown> }
  error.diagnostic = { code: write ? 'workspace_write_unavailable' : 'workspace_mode_mismatch', message: error.message,
    requested_workspace_mode: requested, ...capability }
  throw error
}

async function ensureRealSource(assetRoot: string, source: string, sourceRef?: string): Promise<string> {
  return runtimeSource(assetRoot, source, sourceRef?.replace(/^git:/, '')).agent_id
}

async function runUpWithModelPolicy(assetRoot: string, args: string[], request: InstanceActionRequest & { manifest?: Record<string, unknown> }, agentId: string, provider: ModelPolicyProvider | undefined,
  selected?: ModelSelection, expectedHash?: string, registered?: ReturnType<typeof registeredModelSnapshot>, signal?: AbortSignal) {
  if (!provider) {
    if (selected || expectedHash) throw new Error('当前实例入口无法核对模型选择，请刷新页面后重试')
    return { result: await runDsh(assetRoot, args, signal, INSTANCE_PREVIEW_ENV) }
  }
  const ref = instanceSourceRef(request.manifest)
  const source = runtimeSource(assetRoot, request.source!, ref?.slice(4))
  const candidate = join(source.repository_root, source.asset_root)
  const projected = await provider(agentId, selected, candidate, request.name)
  const policy = projected.policy && typeof projected.policy === 'object' && !Array.isArray(projected.policy)
    ? projected.policy as Record<string, unknown> : {}
  const effective = modelSelection(policy.default)
  if (selected && !sameModel(selected, effective)) throw new Error('实例模型选择与实际投影不一致，请重新预览')
  const hash = policyHash(projected.policy, registered ?? null, projected.environment)
  if (expectedHash && hash !== expectedHash) throw new Error('模型设置或实例默认模型已变化，请重新预览；本次未执行。')
  const directory = await mkdtemp(join(tmpdir(), 'hep-model-policy-'))
  const file = join(directory, 'policy.json')
  try {
    await writeFile(file, JSON.stringify(projected.policy), { mode: 0o600, flag: 'wx' })
    return {
      result: await runDsh(assetRoot, [...args, '--model-policy', file], signal, { ...projected.environment, ...INSTANCE_PREVIEW_ENV }),
      model_selection: effective,
      model_policy_hash: hash,
    }
  } finally { await rm(directory, { recursive: true, force: true }) }
}

type ProviderDirectory = Pick<import('@deepseek-ai/cordis').Context['platformBusinessControl'], 'listServices' | 'resolveBindings'>
type ProviderDirectorySource = () => ProviderDirectory | undefined
function validateInstalledBindings(source: ProviderDirectorySource | undefined, bindings: InstanceActionRequest['provider_bindings']) {
  if (!source || !bindings || !Object.values(bindings).some(Boolean)) return
  const directory = source()
  if (!directory) throw new Error('已选择控制提供方，但业务控制目录尚未装载')
  directory.resolveBindings(bindings, 'web')
}

async function listSources(assetRoot: string, signal?: AbortSignal, directory?: ProviderDirectorySource): Promise<{ sources: RegisteredSource[]; business_gateway_available: boolean; provider_registrations?: Array<{ id: string; kind: string; name?: string; description?: string }> }> {
  const sources: RegisteredSource[] = []
  const business = businessSources(assetRoot)
  const versions = await businessVersionCatalogAsync(assetRoot, Object.keys(business.sources), signal)
  const variants = businessVariantList(assetRoot, signal).variants
  const variantSources = new Set(variants.map(variant => variant.source_id))
  for (const id of [...new Set([...Object.keys(business.sources), ...Object.keys(business.errors)])].sort()) {
    const source = business.sources[id]
    const ordinaryVersions = Object.hasOwn(versions, id) ? versions[id]!.filter(version => !variantSources.has(version.source_id)) : []
    for (const version of [{ source_id: `business:${id}`, tag: '当前工作树' }, ...ordinaryVersions]) sources.push({
      source_id: version.source_id, experiment_id: version.source_id, agent_id: id,
      ...('commit' in version ? { source_ref: `git:${version.commit}` } : {}),
      profile: source?.profile === 'sdk' ? 'sdk' : 'web', selectable: !business.errors[id],
      reason: business.errors[id] ?? `业务仓 · ${version.tag}`,
      ...(source?.harness_runtime?.model_bindings?.main ? { model_binding: source.harness_runtime.model_bindings.main } : {}),
    })
  }
  for (const variant of variants) {
    signal?.throwIfAborted()
    const source = { source_id: variant.source_id, experiment_id: variant.source_id, agent_id: variant.agent_id,
      source_ref: `git:${variant.source_commit}`, variant_name: variant.variant_name }
    try {
      const runtime = businessVariantRuntime(assetRoot, variant)
      sources.push({ ...source, ...runtime, selectable: true, reason: variant.compute_tier === 'low' ? '低算力变体' : '中算力变体' })
    } catch (error) {
      sources.push({ ...source, profile: 'web', selectable: false, reason: redact((error as Error).message) })
    }
  }
  const access = await businessAccess(assetRoot).then(value => value, () => undefined)
  const businessGatewayAvailable = !!access
  const installed = directory?.()?.listServices()
  const providerRegistrations = (access?.gateway as { providerRegistrations?: Array<{ id: string; kind: string; name?: string; description?: string }> } | undefined)?.providerRegistrations
  return { sources: sources.sort((a, b) => a.agent_id.localeCompare(b.agent_id)
      || Number(b.source_id.startsWith('business:')) - Number(a.source_id.startsWith('business:'))
      || b.experiment_id.localeCompare(a.experiment_id, 'en', { numeric: true })),
    business_gateway_available: businessGatewayAvailable, ...(providerRegistrations ? { provider_registrations: installed ?? providerRegistrations.map(({ id, kind, name, description }) => ({ id, kind, ...(name ? { name } : {}), ...(description ? { description } : {}), ...(directory ? { available: false } : {}) })) } : {}) }
}

async function manifestFor(assetRoot: string, name: string): Promise<Record<string, unknown> | null> {
  const program = programRoot()
  const manifest = postgresInstanceRegistry(program)
    ? await readInstanceRegistration(program, assetRoot, name)
    : await readJson(join(instanceStateRoot(assetRoot), name, 'instance.json'))
  if (manifest && !workspaceOwnsInstance(assetRoot, manifest)) throw new Error(`实例 ${name} 不属于当前工作区或缺少可确认的迁移来源`)
  return manifest
}

async function deleteRegistration(assetRoot: string, name: string) {
  const pending = await readJson(pendingInstanceDelete(assetRoot, name))
  const authoritative = postgresInstanceRegistry(programRoot())
  const raw = pending || authoritative ? undefined : await readFile(join(instanceStateRoot(assetRoot), name, 'instance.json'))
  const manifest = pending ? pending.manifest : authoritative ? await manifestFor(assetRoot, name) : JSON.parse(raw!.toString('utf8'))
  if (!manifest) throw new Error('未找到实例登记')
  if (!workspaceOwnsInstance(assetRoot, manifest)) throw new Error(`实例 ${name} 不属于当前工作区`)
  const instanceId = pending ? pending.instance_id
    : manifest.instance_id || `legacy:${createHash('sha256').update(raw ?? JSON.stringify(manifest)).digest('hex')}`
  return { manifest, instanceId }
}

async function listInstances(assetRoot: string, signal?: AbortSignal, target?: { name: string; lifecycleOnly?: boolean }): Promise<{
  schema_version: '1.0'
  workspace_id: string
  observed_at: string
  state_root: string
  instances: InstanceRecord[]
}> {
  const result = await runDsh(assetRoot, ['ps', '--all', ...(target ? ['--name', target.name] : []), ...(target?.lifecycleOnly ? ['--lifecycle-only'] : [])], signal)
  const parsed = JSON.parse(result.stdout || '{}') as { instances?: Record<string, unknown>[] }
  const observedAt = new Date().toISOString()
  const gatewayRows = await businessAccess(assetRoot, false).then(value => value.gateway.instances as Record<string, unknown>[], () => [])
  const gatewayUrl = async (instance: Record<string, unknown>): Promise<string | undefined> => {
    if (!instance.business_gateway || typeof instance.agent_id !== 'string' || typeof instance.name !== 'string') return undefined
    try { return await businessGatewayEntry(assetRoot, instance.agent_id, instance.name) }
    catch { return undefined }
  }
  return {
    schema_version: '1.0',
    workspace_id: workspaceIdentity(assetRoot).id,
    observed_at: observedAt,
    state_root: instanceStateRoot(assetRoot),
    instances: await Promise.all((parsed.instances || []).map(async instance => ({ observed_at: observedAt, ...instance, state: normalizeInstanceState(instance.state),
      ...(instance.business_gateway ? {
        access_mode: gatewayRows.find(row => row.instanceId === instance.name && row.agentId === instance.agent_id)?.accessMode ?? instance.access_mode,
        identity_mode: gatewayRows.find(row => row.instanceId === instance.name && row.agentId === instance.agent_id)?.identityMode ?? instance.identity_mode,
        access_url: await gatewayUrl(instance),
      } : {}) }) as InstanceRecord)),
  }
}

async function instanceState(assetRoot: string, name: string, signal?: AbortSignal): Promise<string | null> {
  const listing = await listInstances(assetRoot, signal, { name, lifecycleOnly: true })
  const item = listing.instances.find(instance => instance.name === name)
  return typeof item?.state === 'string' ? item.state : null
}

async function assertKnownForMutation(assetRoot: string, name: string, signal?: AbortSignal): Promise<string | null> {
  const state = await instanceState(assetRoot, name, signal)
  if (state === 'unknown') throw new Error(`实例 ${name} 状态未知，拒绝执行生命周期操作`)
  return state
}

async function requestForUp(assetRoot: string, request: InstanceActionRequest, requireRecordedModel: boolean): Promise<InstanceActionRequest & { manifest?: any; registered_source_digest?: string; provider_config_sha256?: string; source_switch_from?: string; workspace_capability: WorkspaceCapability }> {
  const program = programRoot()
  const hasRegistration = request.operation === 'create' && (postgresInstanceRegistry(program)
    ? await readInstanceRegistration(program, assetRoot, request.name) !== null
    : await stat(join(instanceStateRoot(assetRoot), request.name, 'instance.json')).then(() => true, error => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
      throw error
    }))
  if (hasRegistration) {
    throw new Error(`实例 ${request.name} 已有登记；请打开实例详情使用启动，或选择新的实例名称`)
  }
  const recordedManifest = request.operation === 'create' ? undefined : await manifestFor(assetRoot, request.name)
  // 显式选择来源重新解析其版本；未选择时继续使用实例登记的固定来源。
  const manifest = recordedManifest && request.source !== undefined && request.operation !== 'reload'
    ? { ...recordedManifest, source_ref: undefined, harness_runtime: undefined } : recordedManifest
  if (request.operation !== 'create' && !manifest) throw new Error(`未找到实例 ${request.name}`)
  const recordedSource = manifest ? instanceDesiredSource(assetRoot, manifest) : undefined
  const recordedRef = instanceSourceRef(manifest)
  const recordedIdentity = readBusinessIdentity(recordedSource)
  if (recordedIdentity?.variantId && recordedRef !== undefined && recordedRef !== `git:${recordedIdentity.tag}`) {
    throw new Error('实例算力变体与登记的固定 Git 提交不一致')
  }
  const requestedSource = request.source !== undefined ? assertSource(request.source)
    : recordedRef && recordedIdentity
      ? businessSelector({ ...recordedIdentity, tag: recordedRef.slice(4) }) : recordedSource
  let sourceSwitchFrom: string | undefined
  if (recordedManifest && request.source !== undefined) {
    if (request.operation === 'reload') throw new Error('重载沿用已登记来源；切换业务版本请使用重启并选择来源')
    const registeredAgent = recordedManifest.agent_id ?? (typeof recordedManifest.source_id === 'string' && recordedManifest.source_id.startsWith('business:')
      ? businessIdentity(recordedManifest.source_id).id : undefined)
    if (!registeredAgent || runtimeSource(assetRoot, requestedSource!).agent_id !== registeredAgent) {
      throw new Error('既有实例只能切换同一业务智能体的来源；其他智能体请创建新实例')
    }
    const currentSource = recordedManifest.source_id
    if (typeof currentSource !== 'string') throw new Error('实例缺少已登记的业务来源，请先核对实例状态')
    const current = businessIdentity(currentSource), selected = businessIdentity(requestedSource!)
    if (current.variantId !== selected.variantId) {
      const currentFixed = /^[a-f0-9]{40}$/.test(current.tag ?? '') || Boolean(instanceSourceRef(recordedManifest))
      if (request.operation !== 'restart' || request.expected_source_id !== currentSource
        || !currentFixed || !/^[a-f0-9]{40}$/.test(selected.tag ?? '')) {
        throw new Error('切换算力变体须通过重启选择固定 Git 版本，并核对当前实例来源')
      }
      sourceSwitchFrom = currentSource
    }
  }
  const runtime = requestedSource && runtimeSource(assetRoot, requestedSource, recordedRef?.slice(4))
  if (manifest?.profile === 'sdk' || runtime && runtime.profile === 'sdk') {
    throw new Error('SDK 型智能体由 TypeScript 应用启动，请使用 SDK 调试入口提交输入；不创建 Web 实例')
  }
  const registeredDefault = manifest?.model_policy && typeof manifest.model_policy === 'object' && !Array.isArray(manifest.model_policy)
    ? (manifest.model_policy as Record<string, unknown>).default : undefined
  const selectedModel = request.model_selection ?? (requireRecordedModel ? instanceModelSelection(programRoot(), assetRoot, request.name) : undefined)
  if (requireRecordedModel && manifest && !selectedModel && registeredDefault == null) {
    throw new Error('此实例未记录默认模型，请先明确选择模型并重新预览；本次未执行。')
  }
  if (manifest && request.business_control !== undefined && request.business_control !== Boolean(manifest.business_control)) {
    throw new Error('既有实例不能切换业务网关边界；请新建独立实例')
  }
  if (request.operation === 'create' && request.business_control === false) {
    throw new Error('平台创建的业务实例必须经过统一网关；独立研究评测请使用评测入口或 dsh-dev --mode eval')
  }
  const businessControl = manifest ? Boolean(manifest.business_control) : true
  const access = businessControl ? await businessAccess(assetRoot) : undefined
  if (request.access_mode && (!businessControl || request.operation !== 'create')) throw new Error('访问方式只能在创建受控实例时选择')
  if (request.identity_mode && (!businessControl || request.operation !== 'create')) throw new Error('智能体身份验证阶段只能在创建网关实例时选择')
  const registered = (access?.gateway.instances as Record<string, unknown>[] | undefined)
    ?.find(row => row.instanceId === request.name && row.agentId === manifest?.agent_id)
  const recordedBusiness = manifest?.business_control as { launch_config_file?: unknown; config_file?: unknown; access_mode?: string; identity_mode?: string } | undefined
  if (recordedBusiness && typeof recordedBusiness.launch_config_file !== 'string' && typeof recordedBusiness.config_file !== 'string') {
    throw new Error('此旧受控实例未记录启动配置路径；请先核对原启动配置，不自动替换为当前网关配置')
  }
  const accessMode = request.access_mode ?? (manifest ? (registered?.accessMode ?? recordedBusiness?.access_mode) === 'anonymous' ? 'anonymous' : 'authenticated' : 'anonymous')
  const identityMode = request.identity_mode ?? (manifest ? (registered?.identityMode ?? recordedBusiness?.identity_mode) === 'development' ? 'development' : 'published' : 'development')
  if (request.feedback_mode && identityMode !== 'development') throw new Error('评测反馈模式仅用于开发调试实例')
  if (businessControl && access?.enabled !== true && accessMode !== 'anonymous') throw new Error('需要登录的实例尚未启用业务访问')
  const providerBindings = request.operation === 'create' ? request.provider_bindings ?? {} : undefined
  const providerConfigSha256 = providerBindings && businessProviderBindingDigest(providerBindings, access?.gateway.providerRegistrations)
  if (providerConfigSha256 && access?.enabled !== true) throw new Error('使用指定的业务提供方需要启用业务访问')
  if (accessMode === 'anonymous' && (providerBindings?.authentication || providerBindings?.identityTrust)) throw new Error('请先选择需要登录的访问方式，再绑定登录认证或身份信任提供方')
  const mounts = manifest?.mounts as Record<string, unknown> | undefined
  const write = businessControl && !mounts?.analysis_workspace
  const mode = write ? 'workspace-write' : 'read-only'
  const seed = runtime && runtime.harness_runtime?.project_workspace?.path
  const workspace: WorkspaceCapability = { workspace_mode: mode, permission_mode: mode,
    project_workspace_path: write && typeof seed === 'string' ? seed : null }
  assertWorkspaceCapability(request.workspace_mode, workspace)
  const reloadStatus = (manifest?.asset_reload_attempt as { status?: string } | undefined)?.status
  const interruptedReload = reloadStatus === 'running' || reloadStatus === 'unknown'
  return {
    ...request, manifest, source_switch_from: sourceSwitchFrom,
    business_control: businessControl,
    ...(businessControl ? {
      access_mode: accessMode,
      identity_mode: identityMode,
      ...(providerBindings !== undefined ? { provider_bindings: providerBindings } : {}),
      ...(interruptedReload && typeof registered?.sourceDigest === 'string' ? { registered_source_digest: registered.sourceDigest } : {}),
    } : {}),
    source: requestedSource ? assertSource(requestedSource) : undefined,
    provider_config_sha256: providerConfigSha256,
    workspace_capability: workspace,
    port: request.port ?? optionalPort(manifest?.port),
    model_selection: selectedModel ?? (registeredDefault == null ? undefined : modelSelection(registeredDefault)),
  }
}

function upArgs(assetRoot: string, request: InstanceActionRequest & { manifest?: any; source_switch_from?: string }, dryRun = false): string[] {
  const args = ['up', '--name', request.name, '--source', request.source || '', '--mode', 'eval']
  if (request.business_control) args.push('--business-control', request.manifest?.business_control?.launch_config_file
    || request.manifest?.business_control?.config_file || businessAccessPath(assetRoot))
  if (request.business_control && request.operation === 'create') {
    args.push('--business-access-mode', request.access_mode!, '--business-identity-mode', request.identity_mode!)
    if (request.provider_bindings) args.push('--business-provider-bindings', JSON.stringify(request.provider_bindings))
    if (request.expected_provider_config_sha256) args.push('--expected-provider-config-sha256', request.expected_provider_config_sha256)
    if (request.feedback_mode) args.push('--feedback-mode')
  }
  if (request.port) args.push('--port', String(request.port))
  if (request.workspace_mode) args.push('--workspace-mode', request.workspace_mode)
  const sourceRef = instanceSourceRef(request.manifest)
  if (sourceRef) args.push('--source-ref', sourceRef)
  if (dryRun) args.push('--dry-run')
  else if (request.expected_launch_digest) args.push('--expected-launch-digest', request.expected_launch_digest)
  if (request.operation === 'restart') args.push('--replace')
  if (request.source_switch_from) args.push('--expected-source-switch-from', request.source_switch_from)
  if (request.allow_missing_env) args.push('--allow-missing-env')
  if (request.manifest?.trusted_host) args.push('--trusted-host', request.manifest.trusted_host)
  if (request.manifest?.mounts?.analysis_workspace) args.push('--analysis-workspace', request.manifest.mounts.analysis_workspace)
  if (request.manifest?.mounts?.plugin_node_modules) args.push('--plugin-node-modules', request.manifest.mounts.plugin_node_modules)
  return args
}

function parseCommandOutput(stdout: string, stderr: string) {
  const stdout_objects = parseJsonObjects(redact(stdout))
  const stderr_objects = parseJsonObjects(redact(stderr))
  const json_objects = [...stdout_objects, ...stderr_objects]
  return {
    json_objects,
    value: stdout_objects.at(-1) ?? stderr_objects.at(-1) ?? {},
    stdout: bounded(stdout),
    stderr: bounded(stderr),
  }
}

function reloadArgs(request: InstanceActionRequest, dryRun = false): string[] {
  return ['reload', request.name, ...(request.apply_source_mcp ? ['--apply-source-mcp'] : []), ...(dryRun ? ['--dry-run'] : [
    '--expected-asset-digest', request.expected_asset_digest!, '--expected-generation-digest', request.expected_generation_digest!,
    ...(request.expected_launch_digest ? ['--expected-launch-digest', request.expected_launch_digest] : []),
  ])]
}

async function reloadWithPolicy(assetRoot: string, request: InstanceActionRequest, dryRun: boolean, modelPolicy?: ModelPolicyProvider, signal?: AbortSignal) {
  const prepared = await requestForUp(assetRoot, request, Boolean(modelPolicy))
  const agentId = await ensureRealSource(assetRoot, prepared.source!, instanceSourceRef(prepared.manifest))
  return { ...(await runUpWithModelPolicy(assetRoot, reloadArgs(request, dryRun), prepared, agentId, modelPolicy,
    prepared.model_selection, dryRun ? undefined : request.expected_model_policy_hash, registeredModelSnapshot(prepared.manifest), signal)),
    workspace_capability: prepared.workspace_capability }
}

async function previewOne(assetRoot: string, request: InstanceActionRequest, signal?: AbortSignal, modelPolicy?: ModelPolicyProvider) {
  const name = assertName(request.name)
  if (request.operation === 'reload') {
    const projected = await reloadWithPolicy(assetRoot, request, true, modelPolicy, signal)
    const plan = JSON.parse(projected.result.stdout)
    return { operation: request.operation, name, plan, retention: retention(request.operation),
      workspace_capability: observedWorkspace(plan) ?? projected.workspace_capability,
      model_selection: projected.model_selection, model_policy_hash: projected.model_policy_hash }
  }
  if (request.operation === 'create' || request.operation === 'start' || request.operation === 'restart') {
    const prepared = await requestForUp(assetRoot, request, Boolean(modelPolicy))
    const source = prepared.source
    if (!source) throw new Error('创建、启动或重启需要来源')
    const agentId = await ensureRealSource(assetRoot, source, instanceSourceRef(prepared.manifest))
    const projected = await runUpWithModelPolicy(assetRoot, upArgs(assetRoot, { ...prepared, name, source }, true), prepared, agentId,
      modelPolicy, prepared.model_selection, undefined, registeredModelSnapshot(prepared.manifest), signal)
    const plan = JSON.parse(projected.result.stdout)
    return { operation: request.operation, name, plan, retention: retention(request.operation),
      workspace_capability: observedWorkspace(plan) ?? prepared.workspace_capability,
      ...(prepared.business_control ? { access_mode: prepared.access_mode, identity_mode: prepared.identity_mode } : {}),
      ...(prepared.provider_config_sha256 ? { provider_config_sha256: prepared.provider_config_sha256 } : {}),
      model_selection: projected.model_selection, model_policy_hash: projected.model_policy_hash }
  }
  const deletion = request.operation === 'delete' ? await deleteRegistration(assetRoot, name) : undefined
  const manifest = deletion?.manifest ?? await manifestFor(assetRoot, name)
  if (!manifest) throw new Error(`未找到实例 ${name}`)
  const observed = request.operation === 'stop' ? await listInstances(assetRoot, signal, { name, lifecycleOnly: true }) : null
  const row = observed?.instances.find(instance => instance.name === name)
  if (request.operation === 'stop' && (typeof row?.state !== 'string' || row.state === 'unknown')) {
    throw new Error(`实例 ${name} 当前状态无法确认，请刷新后重新预览`)
  }
  return {
    operation: request.operation,
    name,
    source_id: manifest.source_id,
    image_tag: manifest.image_tag,
    port: manifest.port,
    ...(deletion ? { instance_id: deletion.instanceId } : {}),
    ...(observed ? { observed_state: row?.state, observed_at: observed.observed_at } : {}),
    mounts: manifest.mounts,
    retention: retention(request.operation),
  }
}

function retention(operation: InstanceOperation) {
  return {
    home: '保留',
    sessions: '保留在实例 HOME',
    source: '保留',
    runs: '保留',
    registration: operation === 'delete' ? '删除本实例管理登记' : '保留',
  }
}

const locks = new Map<string, Promise<unknown>>()

async function withInstanceLock<T>(names: string[], fn: () => Promise<T>): Promise<T> {
  const key = [...new Set(names)].sort().join(',')
  const previous = locks.get(key) || Promise.resolve()
  let release!: () => void
  const current = previous.catch(() => undefined).then(() => new Promise<void>(resolveRelease => {
    release = resolveRelease
  }))
  locks.set(key, current)
  await previous.catch(() => undefined)
  try {
    return await fn()
  } finally {
    release()
    if (locks.get(key) === current) locks.delete(key)
  }
}

async function runOne(assetRoot: string, request: InstanceActionRequest, signal?: AbortSignal, modelPolicy?: ModelPolicyProvider): Promise<InstanceActionReceipt> {
  const name = assertName(request.name)
  try {
    return await withInstanceLock([name], async () => {
      let expectedInstanceId = request.expected_instance_id
      if (request.expected_source_id !== undefined) {
        if (request.operation === 'create') {
          if (request.source !== request.expected_source_id) throw new Error('创建来源与预览来源不一致，请重新预览；本次未执行。')
        } else {
          const registration = request.operation === 'delete' ? await deleteRegistration(assetRoot, name) : undefined
          const current = registration ? registration.manifest : await manifestFor(assetRoot, name)
          if (current?.source_id !== request.expected_source_id) throw new Error('实例来源已变化，请刷新后重新预览；本次未执行。')
          expectedInstanceId ??= registration?.instanceId
        }
      }
      if (modelPolicy && ['create', 'start', 'restart', 'reload'].includes(request.operation) && !request.expected_model_policy_hash) {
        throw new Error('请先预览当前模型设置，再确认实例操作；本次未执行。')
      }
      if (request.operation === 'reload') {
        if (!request.expected_asset_digest || !request.expected_generation_digest) throw new Error('请先预览资产与运行代次，再执行重载；本次未执行')
        signal?.throwIfAborted()
        // 写入开始后继续取得实际回执；断线不得自动重放。
        const projected = await reloadWithPolicy(assetRoot, request, false, modelPolicy)
        const parsed = parseCommandOutput(projected.result.stdout, projected.result.stderr)
        const result = parsed.value as { name?: string; asset_status?: { status?: string; current_digest?: string; loaded?: { digest?: string; verification?: string } } }
        if (result.name !== name || !result.asset_status || !['current', 'pending_reload'].includes(result.asset_status.status ?? '')
          || result.asset_status.loaded?.verification !== 'runtime-observer'
          || !result.asset_status.loaded.digest || (result.asset_status.status === 'current'
            && result.asset_status.current_digest !== result.asset_status.loaded.digest)) {
          throw new Error('重载命令已返回，但实际加载结果尚未核验；请刷新实例回执，不要自动重试')
        }
        const manifest = await manifestFor(assetRoot, name)
        return { name, operation: request.operation, ok: true, requested_source_id: String(manifest?.source_id ?? ''), value: parsed }
      }
      // delete 在 CLI 内按目标实例核验容器状态，避免逐项扫描整个实例列表。
      if (request.operation !== 'create' && request.operation !== 'delete') {
        const state = await assertKnownForMutation(assetRoot, name, signal)
        if (request.operation === 'stop' && request.expected_state !== undefined && state !== request.expected_state) {
          throw new Error('实例状态已变化，请重新预览；本次未执行。')
        }
      }
      if (request.operation === 'create' || request.operation === 'start' || request.operation === 'restart') {
        const prepared = await requestForUp(assetRoot, request, Boolean(modelPolicy))
        if (request.operation === 'create' && prepared.provider_config_sha256 !== request.expected_provider_config_sha256) {
          throw new Error('提供方绑定或配置与预览不一致，请重新预览；本次未执行')
        }
        const source = prepared.source
        if (!source) throw new Error('创建、启动或重启需要来源')
        const agentId = await ensureRealSource(assetRoot, source, instanceSourceRef(prepared.manifest))
        const previousSourceDigest = prepared.registered_source_digest
          ?? (prepared.manifest?.business_control as { source_digest?: string } | undefined)?.source_digest
        if (prepared.business_control) {
          const preview = await runUpWithModelPolicy(assetRoot, upArgs(assetRoot, { ...prepared, name, source }, true), prepared, agentId,
            modelPolicy, prepared.model_selection, request.expected_model_policy_hash, registeredModelSnapshot(prepared.manifest), signal)
          const plan = JSON.parse(preview.result.stdout) as { business_control?: { source_digest?: string } }
          if (!request.expected_source_digest || plan.business_control?.source_digest !== request.expected_source_digest) {
            throw new Error('业务来源摘要与预览不一致，请重新预览；本次未执行')
          }
          await preflightGatewayRegistration(assetRoot, { agentId, instanceId: name, sourceId: source,
            sourceDigest: request.expected_source_digest,
            accessMode: prepared.access_mode, identityMode: prepared.identity_mode, providerBindings: prepared.provider_bindings }, false, previousSourceDigest)
        }
        signal?.throwIfAborted()
        // 写入开始后完成 CLI 与网关登记，连接中断不能中止父进程而遗留 Docker 操作和模型锁。
        const projected = await runUpWithModelPolicy(assetRoot, upArgs(assetRoot, { ...prepared, name, source }), prepared, agentId,
          modelPolicy, prepared.model_selection, request.expected_model_policy_hash, registeredModelSnapshot(prepared.manifest))
        const output = parseCommandOutput(projected.result.stdout, projected.result.stderr)
        let workspace = observedWorkspace(output.value)
        if (prepared.business_control) {
          try {
            const manifest = await manifestFor(assetRoot, name)
            const registration = manifest?.business_control as { source_digest?: string } | undefined
            const sourceDigest = registration?.source_digest
            if (manifest?.source_id !== source || manifest?.agent_id !== agentId
              || !sourceDigest || sourceDigest !== request.expected_source_digest) {
              throw new Error('受控实例启动后来源登记与预览不一致')
            }
            await businessGatewayEntry(assetRoot, agentId, name)
            workspace = observedWorkspace(manifest) ?? workspace
          } catch (error) {
            try { await runDsh(assetRoot, ['stop', name]) }
            catch { throw new Error(`实例已启动但网关登记失败，回退状态未知；请刷新实例与网关配置。${(error as Error).message}`) }
            throw new Error(`实例已停止并保留 HOME；网关登记失败，请修复配置后重启。${(error as Error).message}`)
          }
        }
        return { name, operation: request.operation, ok: true, requested_source_id: source,
          value: { ...output, workspace_capability: workspace ?? prepared.workspace_capability } }
      }
      const command = request.operation === 'delete' ? 'delete' : 'stop'
      const before = command === 'delete' ? await manifestFor(assetRoot, name) : undefined
      signal?.throwIfAborted()
      const result = before?.business_control
        ? await deleteBusinessInstance(assetRoot, name, signal, expectedInstanceId)
        : await runDsh(assetRoot, [command, name,
          ...(command === 'delete' && expectedInstanceId ? ['--expected-instance-id', expectedInstanceId] : [])])
      return { name, operation: request.operation, ok: true, value: parseCommandOutput(result.stdout, result.stderr) }
    })
  } catch (error) {
    const failed = instanceError(error, 'operation_failed')
    return {
      name,
      operation: request.operation,
      ok: false,
      status: /未知|未确认|未核验|无法确认|无法复查/.test(failed.message) ? 'unknown' : 'failed',
      error: failed,
    }
  }
}

async function detail(assetRoot: string, name: string, signal?: AbortSignal, expectedGeneration?: string) {
  const listing = await listInstances(assetRoot, signal, { name })
  const instance = listing.instances.find(item => item.name === name)
  if (!instance) throw new Error(`未找到实例 ${name}`)
  if (expectedGeneration !== undefined) {
    const manifest = await manifestFor(assetRoot, name)
    if (!manifest) throw new Error(`未找到实例 ${name}`)
    const control = manifest.business_control as { runtime_generation?: string } | undefined
    if (control?.runtime_generation !== expectedGeneration) {
      throw new Error('当前登记的运行代次与反馈记录不一致，请返回反馈查看原始证据。')
    }
  }
  return {
    instance,
    runs: [],
    session_scope: {
      home_volume: instance.home_volume,
      preserved: instance.home_preserved,
      note: '会话数据位于实例 HOME；平台不读取会话内容或凭据。',
    },
  }
}

function actionRequest(payload: unknown): InstanceActionRequest {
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
  }
  if (object.access_mode !== undefined) {
    if (!['authenticated', 'anonymous'].includes(String(object.access_mode))) throw new Error('访问方式无效')
    request.access_mode = object.access_mode as 'authenticated' | 'anonymous'
  }
  if (object.identity_mode !== undefined) {
    if (!['development', 'published'].includes(String(object.identity_mode))) throw new Error('智能体身份验证阶段无效')
    request.identity_mode = object.identity_mode as 'development' | 'published'
  }
  if (object.provider_bindings !== undefined) {
    if (operation !== 'create') throw new Error('只能在创建实例时选择提供方绑定')
    if (!object.provider_bindings || typeof object.provider_bindings !== 'object' || Array.isArray(object.provider_bindings)) throw new Error('提供方绑定无效')
    const bindings: InstanceProviderBindings = {}
    for (const [kind, id] of Object.entries(object.provider_bindings)) {
      if (!(['authentication', 'identityTrust', 'riskAssessment', 'accessAuthorization'] as BusinessProviderKind[]).includes(kind as BusinessProviderKind)
        || id !== null && (typeof id !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id))) throw new Error('提供方绑定无效')
      bindings[kind as BusinessProviderKind] = id as string | null
    }
    request.provider_bindings = bindings
  }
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
  if (object.expected_instance_id !== undefined) {
    if (operation !== 'delete' || typeof object.expected_instance_id !== 'string'
      || !/^(?:[a-f0-9]{32}|legacy:[a-f0-9]{64})$/.test(object.expected_instance_id)) throw new Error('实例删除预览已失效，请重新预览')
    request.expected_instance_id = object.expected_instance_id
  }
  if (object.expected_source_digest !== undefined) {
    if (typeof object.expected_source_digest !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(object.expected_source_digest)) throw new Error('来源摘要无效，请重新预览')
    request.expected_source_digest = object.expected_source_digest
  }
  if (object.expected_launch_digest !== undefined) {
    if (!['create', 'start', 'restart', 'reload'].includes(String(operation)) || typeof object.expected_launch_digest !== 'string'
      || !/^sha256:[a-f0-9]{64}$/.test(object.expected_launch_digest)) throw new Error('启动预览摘要无效，请重新预览')
    request.expected_launch_digest = object.expected_launch_digest
  }
  if (object.expected_provider_config_sha256 !== undefined) {
    if (operation !== 'create' || typeof object.expected_provider_config_sha256 !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(object.expected_provider_config_sha256)) {
      throw new Error('提供方配置摘要无效，请重新预览')
    }
    request.expected_provider_config_sha256 = object.expected_provider_config_sha256
  }
  for (const field of ['expected_asset_digest', 'expected_generation_digest'] as const) {
    if (object[field] !== undefined) {
      if (operation !== 'reload' || typeof object[field] !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(object[field] as string)) throw new Error('重载预览摘要无效，请重新预览')
      request[field] = object[field] as string
    }
  }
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
  if (object.model_selection !== undefined) request.model_selection = modelSelection(object.model_selection)
  if (object.expected_model_policy_hash !== undefined) {
    if (typeof object.expected_model_policy_hash !== 'string' || !/^[0-9a-f]{64}$/.test(object.expected_model_policy_hash)) {
      throw new Error('模型策略摘要无效，请重新预览')
    }
    request.expected_model_policy_hash = object.expected_model_policy_hash
  }
  if (!['create', 'start', 'restart', 'reload'].includes(request.operation) && (request.model_selection || request.expected_model_policy_hash)) {
    throw new Error('只有创建、启动或重启可以选择模型')
  }
  if (object.mode !== undefined) {
    if (object.mode !== 'eval') throw new Error('mode 只能是 eval')
    request.mode = 'eval'
  }
  if (object.workspace_mode !== undefined) {
    if (!['read-only', 'workspace-write'].includes(String(object.workspace_mode))) throw new Error('workspace_mode 只能是 read-only 或 workspace-write')
    request.workspace_mode = object.workspace_mode as InstanceActionRequest['workspace_mode']
  }
  return request
}

function invalidItem(item: unknown, error: unknown): InstanceActionReceipt {
  const object = item && typeof item === 'object' && !Array.isArray(item) ? item as Record<string, unknown> : {}
  return {
    name: typeof object.name === 'string' ? object.name : '<invalid>',
    operation: typeof object.operation === 'string' ? object.operation : '<invalid>',
    ok: false,
    error: instanceError(error, 'invalid_request'),
  }
}

export function createInstancesHandler(assetRoot: string, modelPolicy?: ModelPolicyProvider, reader?: InstanceRegistrationReader, directory?: ProviderDirectorySource): ConnectionRpcHandler {
  const external = createExternalInstancesHandler(assetRoot)
  const agentAccess = createAgentAccessManagement(assetRoot)
  const operations = createInstanceOperationStore(assetRoot, receipt => JSON.parse(redact(JSON.stringify(receipt))))
  const preview = (request: InstanceActionRequest, signal: AbortSignal) => {
    validateInstalledBindings(directory, request.provider_bindings)
    return previewOne(assetRoot, request, signal, modelPolicy)
  }
  const execute = (request: InstanceActionRequest, signal?: AbortSignal) => {
    validateInstalledBindings(directory, request.provider_bindings)
    return runOne(assetRoot, request, signal, modelPolicy)
  }
  const runWhenReady = (request: InstanceActionRequest, signal: AbortSignal) => operations.enqueue(() => {
    signal.throwIfAborted()
    return execute(request, signal)
  })
  return async (endpoint, payload, signal, peer) => {
    if (endpoint.startsWith('runtime-images/')) {
      if (signal.aborted) return failure('aborted', 'Runtime 镜像操作已取消')
      try { return ok(await runtimeImageAction(assetRoot, endpoint.slice('runtime-images/'.length), payload, signal)) }
      catch (error) { return failure('runtime_image_operation_failed', error instanceof Error ? error.message : String(error)) }
    }
    if (endpoint.startsWith('external/')) return external(endpoint.slice('external/'.length), payload, signal, peer)
    if (endpoint.startsWith('agentAccess/')) return agentAccess(endpoint.slice('agentAccess/'.length), payload, signal, peer)
    if (signal.aborted) return failure('aborted', '实例操作已取消')
    try {
      if (providerRebindEndpoints.has(endpoint)) {
        const context = currentBusinessContext()
        if (context ? !getBusinessControl(assetRoot).isManagement(context) : peer?.principal.kind !== 'owner') return failure('forbidden', '提供方改绑要求管理身份')
        await checkInstanceRegistrationAvailable(programRoot(), assetRoot, reader)
        const input = payloadObject(payload)
        const name = assertName(input.name)
        const preview = endpoint === 'provider-rebind/preview'
        const recover = endpoint === 'provider-rebind/recover'
        if (!recover && !preview && (typeof input.digest !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(input.digest))) throw new Error('提供方绑定预览无效，请重新预览')
        const bindings = recover ? undefined : payloadObject(input.providerBindings)
        if (bindings && (Object.keys(bindings).length > 4 || Object.entries(bindings).some(([kind, id]) =>
          !['authentication', 'identityTrust', 'riskAssessment', 'accessAuthorization'].includes(kind)
          || id !== null && (typeof id !== 'string' || id.length > 100 || !NAME_RE.test(id))))) throw new Error('业务实例提供方绑定无效')
        validateInstalledBindings(directory, bindings as InstanceActionRequest['provider_bindings'])
        const args = recover ? ['--recover'] : ['--bindings', JSON.stringify(bindings), ...(preview ? ['--preview'] : ['--expected', input.digest as string])]
        const result = await runDsh(assetRoot, ['provider-rebind', name, ...args], preview ? signal : undefined)
        return ok(JSON.parse(result.stdout))
      }
      if (instanceDatabaseEndpoints.has(endpoint)) await checkInstanceRegistrationAvailable(programRoot(), assetRoot, reader)
      if (endpoint === 'start-operation') {
        const object = payloadObject(payload)
        const request = actionRequest(object)
        return ok(operations.start(object.operation_id, request, () => execute(request)))
      }
      if (endpoint === 'operation') {
        const object = payloadObject(payload)
        const name = assertName(object.name)
        const operation = String(object.operation)
        if (!['create', 'start', 'stop', 'restart', 'reload', 'delete'].includes(operation)) throw new Error('未知实例操作')
        const receipt = operations.read(object.operation_id, { name, operation: operation as InstanceOperation })
        return receipt ? ok(receipt) : failure('not_found', '尚未受理此实例操作；原请求没有回执，请刷新实例状态后重新预览')
      }
      if (endpoint === 'list') return ok(await listInstances(assetRoot, signal))
      if (endpoint === 'overview' && postgresInstanceRegistry(programRoot())) {
        try {
          const registrations = await listInstanceRegistrations(programRoot(), assetRoot, reader)
          if (signal.aborted) return failure('aborted', '实例操作已取消')
          if (!registrations.length) return ok({ instances: [] })
        } catch (error) {
          if (signal.aborted) return failure('aborted', '实例操作已取消')
          const problem = error as NodeJS.ErrnoException
          const reason = problem.message === 'Connection terminated due to connection timeout' ? 'connection_timeout' : problem.code ?? problem.name
          console.warn('[harness-platform] 实例登记读取失败（%s）', reason)
          return failure('postgres_unavailable', '暂时无法读取实例登记，请刷新重试。')
        }
      }
      if (endpoint === 'overview' || endpoint === 'registrations') {
        const result = await runDsh(assetRoot, ['ps', '--all', '--lifecycle-only'], signal)
        const { instances } = JSON.parse(result.stdout) as { instances: Array<Record<string, unknown>> }
        if (endpoint === 'overview') return ok({ instances: instances.map(row => ({ state: normalizeInstanceState(row.state) })) })
        return ok({ observed_at: new Date().toISOString(), instances: instances.filter(row => row.business_gateway).map(row => ({
          name: row.name, agent_id: row.agent_id, state: normalizeInstanceState(row.state), provider_rebind_available: row.provider_rebind_available === true,
        })) })
      }
      if (endpoint === 'sources') return ok(await listSources(assetRoot, signal, directory))
      if (endpoint === 'url') {
        const name = assertName(payloadObject(payload).name)
        const manifest = await manifestFor(assetRoot, name)
        if (!manifest) throw new Error(`未找到实例 ${name}`)
        if (manifest.profile === 'sdk') throw new Error('SDK 型实例通过本地 stdio 调用，没有 Web 地址；请查看 SDK 接入文档')
        const port = optionalPort(manifest.port)
        if (!port) throw new Error('实例未记录有效 Web 端口')
        const result = await runDsh(assetRoot, ['url', name, '--non-interactive'], signal)
        const url = new URL(result.stdout.trim())
        if (manifest.business_control) {
          if (typeof manifest.agent_id !== 'string') throw new Error('业务实例缺少 Agent 登记')
          const entry = await businessGatewayEntry(assetRoot, manifest.agent_id, name)
          if (url.href !== entry) throw new Error('实例返回的业务网关地址与登记入口不一致')
          return ok({ url: entry, lan_access: false })
        }
        if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || Number(url.port || 80) !== port || url.username || url.password) {
          throw new Error('实例返回的 Web 地址与登记端口不一致')
        }
        return ok({ url: url.href, lan_access: manifest.lan_access === true })
      }
      if (endpoint === 'logs') {
        const object = payloadObject(payload)
        const name = assertName(object.name)
        const tail = object.tail === undefined ? 200 : object.tail
        if (typeof tail !== 'number' || !Number.isInteger(tail) || tail < 1 || tail > 500) {
          throw new Error('tail 必须是 1..500 的有限整数')
        }
        const result = await runDsh(assetRoot, ['logs', name, '--tail', String(tail)], signal)
        return ok({ name, logs: bounded(result.stdout), stderr: bounded(result.stderr) })
      }
      if (endpoint === 'detail') {
        const object = payloadObject(payload)
        const generation = object.expected_runtime_generation
        if (generation !== undefined && (typeof generation !== 'string' || !/^[A-Za-z0-9_.:-]{1,200}$/.test(generation))) throw new Error('实例运行代次无效')
        return ok(await detail(assetRoot, assertName(object.name), signal, generation))
      }
      if (endpoint === 'preview') return ok(await preview(actionRequest(payload), signal))
      if (endpoint === 'batch-preview') {
        const object = payloadObject(payload)
        if (!Array.isArray(object.items)) throw new Error('批量预览需要 items')
        const previews = []
        for (const item of object.items) {
          try {
            const request = actionRequest(item)
            previews.push({ name: request.name, operation: request.operation, ok: true,
              value: await preview(request, signal) })
          } catch (error) {
            previews.push(invalidItem(item, error))
          }
        }
        return ok({
          ok: previews.every(item => item.ok),
          partial_success: previews.some(item => item.ok) && previews.some(item => !item.ok),
          previews,
        })
      }
      if (endpoint === 'run') return ok(await runWhenReady(actionRequest(payload), signal))
      if (endpoint === 'batch') {
        const object = payloadObject(payload)
        if (!Array.isArray(object.items)) throw new Error('批量操作需要 items')
        const receipts: InstanceActionReceipt[] = []
        for (const item of object.items) {
          if (receipts.at(-1)?.status === 'unknown' || receipts.at(-1)?.status === 'not_dispatched') {
            receipts.push({ ...invalidItem(item, new Error('前项结果未知，本项未派发；请刷新核对后继续。')), status: 'not_dispatched' })
            continue
          }
          try {
            receipts.push(await runWhenReady(actionRequest(item), signal))
          } catch (error) {
            receipts.push(invalidItem(item, error))
          }
        }
        return ok({
          ok: receipts.every(item => item.ok),
          partial_success: receipts.some(item => item.ok) && receipts.some(item => !item.ok),
          receipts,
        })
      }
      return failure('not_found', '未知的实例操作')
    } catch (error) {
      if (signal.aborted) return failure('aborted', '实例操作已取消')
      if ((error as NodeJS.ErrnoException).code === 'postgres_unavailable') return failure('postgres_unavailable',
        ['list', 'overview', 'registrations'].includes(endpoint) ? '暂时无法读取实例登记，请刷新重试。' : '数据服务不可用，实例管理操作暂停')
      if (error instanceof InstanceOperationError) return failure(error.code, error.message)
      const failed = instanceError(error, 'instances_failed')
      return failure(failed.code, failed.message, failed.details)
    }
  }
}
