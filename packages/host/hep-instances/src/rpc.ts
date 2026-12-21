import { allocatePublicationScratch } from '@harness-engineering-platform/hep-context/migration-file'
import { createHmac, randomBytes } from 'node:crypto'
import { stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { ConnectionRpcHandler } from '@deepseek-ai/dsh-client-connection'
import { businessIdentity, businessSelector, readBusinessIdentity } from '@harness-engineering-platform/hep-assets/business-identity'
import { runtimeSource } from '@harness-engineering-platform/hep-assets/source'
import { businessProviderBindingDigest } from '@harness-engineering-platform/hep-business-control/configuration'
import { gatewayHttps, validAccessProtocol } from '@harness-engineering-platform/hep-business-control/gateway-https'
import { prepareGatewayHttps } from '@harness-engineering-platform/hep-business-control/gateway-https-control'
import { instanceModelSelection } from '@harness-engineering-platform/hep-context/business-default'
import { instanceStateRoot } from '@harness-engineering-platform/hep-context/paths'
import { programRoot } from '@harness-engineering-platform/hep-context/workspace'
import { businessGatewayEntry } from '@harness-engineering-platform/hep-instances/business-access'
import { createAgentAccessManagement, createExternalInstancesHandler } from '@harness-engineering-platform/hep-instances/instance-access'
import type { InstanceOperationRepository } from '@harness-engineering-platform/hep-persistence-postgres/instance-operations'
import { checkInstanceRegistrationAvailable, postgresInstanceRegistry, readInstanceRegistration,
  type InstanceRegistrationReader } from '@harness-engineering-platform/hep-persistence-postgres/instance-registration'
import { redactInstanceText as redact } from '@harness-engineering-platform/hep-context/redaction'
import type { InstanceActionReceipt, InstanceActionRequest, InstanceOperation, ModelSelection } from '../contracts/actions.ts'
import { businessAccess, businessAccessPath, preflightGatewayRegistration } from '../contracts/gateway-registration.ts'
import { instanceDesiredSource } from './desired-source.ts'
import { parseCommandOutput, runDsh } from './commands.ts'
import { assertKnownForMutation, deleteRegistration, instanceDetail, instanceLogs, instanceState, instanceUrl, listInstances, manifestFor, observedRegistrations } from './observations.ts'
import { actionRequest, assertName, assertSource, modelSelection, optionalBoolean, optionalPort, payloadObject } from './request.ts'
import { runtimeImageAction } from './runtime-image-rpc.ts'
import { failure, instanceError, ok } from './replies.ts'
import { providerRebind, providerRebindEndpoints } from './provider-rebind.ts'
import { listSources, validateInstalledBindings, type ProviderDirectorySource, type VariantSourceDirectory } from './sources.ts'
import { sdkEnrollmentHandler } from './sdk-enrollment.ts'
export { parseJsonObjects } from './commands.ts'
import { createInstanceOperationStore, createPostgresInstanceOperationStore, InstanceOperationError } from './operations.ts'

const MODEL_PREVIEW_KEY = randomBytes(32)
const INSTANCE_PREVIEW_ENV = { HEP_INSTANCE_PREVIEW_KEY: randomBytes(32).toString('hex') }
const instanceDatabaseEndpoints = new Set(['start-operation', 'list', 'registrations', 'url', 'detail', 'preview', 'batch-preview', 'run', 'batch',
  'sdk-enrollment/preview', 'sdk-enrollment/register'])

type WorkspaceCapability = {
  workspace_mode: 'read-only' | 'workspace-write'
  permission_mode: 'read-only' | 'workspace-write'
  project_workspace_path: string | null
  workspace_path?: string
  project_workspace_persistent?: boolean
  project_workspace_host_sha256?: string
}

type ModelPolicyProvider = (agentId: string, selected?: ModelSelection, candidatePath?: string, instance?: string) => Promise<{ policy: unknown; environment: Record<string, string> }>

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
  const scratch = allocatePublicationScratch(assetRoot), directory = scratch.path
  const file = join(directory, 'policy.json')
  try {
    await writeFile(file, JSON.stringify(projected.policy), { mode: 0o600, flag: 'wx' })
    const environment = { ...projected.environment, ...INSTANCE_PREVIEW_ENV, TMPDIR: directory, TMP: directory, TEMP: directory }
    return {
      result: await runDsh(assetRoot, [...args, '--model-policy', file], signal, environment),
      model_selection: effective,
      model_policy_hash: hash,
    }
  } finally { scratch.close() }
}

async function readLaunchRegistration(assetRoot: string, request: InstanceActionRequest) {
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
  return request.operation === 'create' ? undefined : await manifestFor(assetRoot, request.name)
}

function approveSourceSwitch(assetRoot: string, request: InstanceActionRequest, recordedManifest: Record<string, unknown>, requestedSource: string) {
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
    return currentSource
  }
}

function selectedLaunchSource(assetRoot: string, request: InstanceActionRequest, recordedManifest?: Record<string, unknown> | null) {
  const replacesSource = recordedManifest != null && request.source !== undefined
  const manifest = replacesSource && request.operation !== 'reload'
    ? { ...recordedManifest, source_ref: undefined, harness_runtime: undefined } : recordedManifest
  if (request.operation !== 'create' && !manifest) throw new Error(`未找到实例 ${request.name}`)
  const recordedSource = manifest ? instanceDesiredSource(manifest) : undefined
  const recordedRef = instanceSourceRef(manifest)
  const recordedIdentity = readBusinessIdentity(recordedSource)
  if (recordedIdentity?.variantId && recordedRef !== undefined && recordedRef !== `git:${recordedIdentity.tag}`) {
    throw new Error('实例算力变体与登记的固定 Git 提交不一致')
  }
  let requestedSource = recordedSource
  if (request.source !== undefined) requestedSource = assertSource(request.source)
  else if (recordedRef && recordedIdentity) requestedSource = businessSelector({ ...recordedIdentity, tag: recordedRef.slice(4) })
  const sourceSwitchFrom = replacesSource
    ? approveSourceSwitch(assetRoot, request, recordedManifest, requestedSource!) : undefined
  const runtime = requestedSource ? runtimeSource(assetRoot, requestedSource, recordedRef?.slice(4)) : undefined
  if (manifest?.profile === 'sdk' || runtime?.profile === 'sdk') {
    throw new Error('SDK 型智能体由 TypeScript 应用启动，请使用 SDK 调试入口提交输入；不创建 Web 实例')
  }
  return { manifest, requestedSource, sourceSwitchFrom, runtime }
}

type RecordedBusiness = { launch_config_file?: unknown; config_file?: unknown; access_mode?: string; identity_mode?: string; access_protocol?: unknown }

function recordedLaunchModes(manifest: Record<string, unknown> | undefined | null, registered?: Record<string, unknown>, recorded?: RecordedBusiness) {
  if (!manifest) return { accessMode: 'anonymous', identityMode: 'development' } as const
  return {
    accessMode: (registered?.accessMode ?? recorded?.access_mode) === 'anonymous' ? 'anonymous' : 'authenticated',
    identityMode: (registered?.identityMode ?? recorded?.identity_mode) === 'development' ? 'development' : 'published',
  } as const
}

function launchAccessIdentity(request: InstanceActionRequest, manifest: Record<string, unknown> | undefined | null,
  access: Awaited<ReturnType<typeof businessAccess>> | undefined, businessControl: boolean) {
  const canSelectMode = businessControl && request.operation === 'create'
  if (request.access_mode && !canSelectMode) throw new Error('访问方式只能在创建受控实例时选择')
  if (request.identity_mode && !canSelectMode) throw new Error('智能体身份验证阶段只能在创建网关实例时选择')
  const registered = (access?.gateway.instances as Record<string, unknown>[] | undefined)
    ?.find(row => row.instanceId === request.name && row.agentId === manifest?.agent_id)
  const recordedBusiness = manifest?.business_control as RecordedBusiness | undefined
  if (recordedBusiness && typeof recordedBusiness.launch_config_file !== 'string' && typeof recordedBusiness.config_file !== 'string') {
    throw new Error('此旧受控实例未记录启动配置路径；请先核对原启动配置，不自动替换为当前网关配置')
  }
  const recordedModes = recordedLaunchModes(manifest, registered, recordedBusiness)
  const accessMode = request.access_mode ?? recordedModes.accessMode
  const identityMode = request.identity_mode ?? recordedModes.identityMode
  const accessProtocol = request.access_protocol ?? registered?.accessProtocol ?? recordedBusiness?.access_protocol ?? 'http'
  if (!validAccessProtocol(accessProtocol)) throw new Error('业务实例登记的访问协议无效')
  if (accessProtocol === 'https-only' && !gatewayHttps(access?.gateway.https)) throw new Error('业务网关未配置固定 IP 和 HTTPS 签发方式')
  if (request.feedback_mode && identityMode !== 'development') throw new Error('评测反馈模式仅用于开发调试实例')
  if (businessControl && access?.enabled !== true && accessMode !== 'anonymous') throw new Error('需要登录的实例尚未启用业务访问')
  return { accessMode, identityMode, accessProtocol, registered }
}

function launchProviderBindings(request: InstanceActionRequest, access: Awaited<ReturnType<typeof businessAccess>> | undefined, accessMode: string) {
  const providerBindings = request.operation === 'create' ? request.provider_bindings ?? {} : undefined
  const providerConfigSha256 = providerBindings && businessProviderBindingDigest(providerBindings, access?.gateway.providerRegistrations)
  if (providerConfigSha256 && access?.enabled !== true) throw new Error('使用指定的业务提供方需要启用业务访问')
  if (accessMode === 'anonymous' && (providerBindings?.authentication || providerBindings?.identityTrust)) throw new Error('请先选择需要登录的访问方式，再绑定登录认证或身份信任提供方')
  return { providerBindings, providerConfigSha256 }
}

async function launchGateway(assetRoot: string, request: InstanceActionRequest, manifest?: Record<string, unknown> | null) {
  if (manifest && request.business_control !== undefined && request.business_control !== Boolean(manifest.business_control)) {
    throw new Error('既有实例不能切换业务网关边界；请新建独立实例')
  }
  if (request.operation === 'create' && request.business_control === false) {
    throw new Error('平台创建的业务实例必须经过统一网关；独立研究评测请使用评测入口或 hep instance up --mode eval')
  }
  const businessControl = manifest ? Boolean(manifest.business_control) : true
  const access = businessControl ? await businessAccess(assetRoot) : undefined
  const { accessMode, identityMode, accessProtocol, registered } = launchAccessIdentity(request, manifest, access, businessControl)
  const { providerBindings, providerConfigSha256 } = launchProviderBindings(request, access, accessMode)
  const reloadStatus = (manifest?.asset_reload_attempt as { status?: string } | undefined)?.status
  const interruptedReload = reloadStatus === 'running' || reloadStatus === 'unknown'
  const registeredSourceDigest = interruptedReload && typeof registered?.sourceDigest === 'string' ? registered.sourceDigest : undefined
  return { businessControl, accessMode, identityMode, accessProtocol, providerBindings, providerConfigSha256, registeredSourceDigest }
}

function workspaceForUp(request: InstanceActionRequest, manifest: Record<string, unknown> | undefined | null,
  runtime: ReturnType<typeof runtimeSource> | undefined, businessControl: boolean) {
  const mounts = manifest?.mounts as Record<string, unknown> | undefined
  const nativeWorkspace = !mounts?.analysis_workspace && runtime?.harness_schema_version === '3.0'
  const persistent = !mounts?.analysis_workspace && (nativeWorkspace || businessControl)
  const mode = nativeWorkspace ? request.workspace_mode ?? observedWorkspace(manifest)?.workspace_mode ?? 'workspace-write'
    : persistent ? 'workspace-write' : 'read-only'
  const seed = runtime?.harness_runtime?.project_workspace?.path
  const capability: WorkspaceCapability = { workspace_mode: mode, permission_mode: mode,
    project_workspace_path: persistent && typeof seed === 'string' ? seed : null }
  assertWorkspaceCapability(request.workspace_mode, capability)
  return { workspace_capability: capability, ...(nativeWorkspace ? { workspace_mode: mode } : {}) }
}

async function requestForUp(assetRoot: string, request: InstanceActionRequest, requireRecordedModel: boolean): Promise<InstanceActionRequest & { manifest?: any; registered_source_digest?: string; provider_config_sha256?: string; source_switch_from?: string; workspace_capability: WorkspaceCapability }> {
  const registration = await readLaunchRegistration(assetRoot, request)
  const { manifest, requestedSource, sourceSwitchFrom, runtime } = selectedLaunchSource(assetRoot, request, registration)
  const registeredDefault = registeredModelSnapshot(manifest ?? undefined)?.default
  const selectedModel = request.model_selection ?? (requireRecordedModel ? instanceModelSelection(programRoot(), assetRoot, request.name) : undefined)
  if (requireRecordedModel && manifest && !selectedModel && registeredDefault == null) {
    throw new Error('此实例未记录默认模型，请先明确选择模型并重新预览；本次未执行。')
  }
  const { businessControl, accessMode, identityMode, accessProtocol, providerBindings, providerConfigSha256, registeredSourceDigest } = await launchGateway(assetRoot, request, manifest)
  return {
    ...request, manifest, source_switch_from: sourceSwitchFrom,
    ...workspaceForUp(request, manifest, runtime, businessControl),
    business_control: businessControl,
    ...(businessControl ? {
      access_mode: accessMode,
      access_protocol: accessProtocol,
      identity_mode: identityMode,
      ...(providerBindings !== undefined ? { provider_bindings: providerBindings } : {}),
      ...(registeredSourceDigest !== undefined ? { registered_source_digest: registeredSourceDigest } : {}),
    } : {}),
    source: requestedSource ? assertSource(requestedSource) : undefined,
    provider_config_sha256: providerConfigSha256,
    port: request.port ?? optionalPort(manifest?.port),
    model_selection: selectedModel ?? (registeredDefault == null ? undefined : modelSelection(registeredDefault)),
  }
}

function appendCreateGatewayArgs(args: string[], request: InstanceActionRequest) {
  if (request.business_control && request.operation === 'create') {
    args.push('--business-access-mode', request.access_mode!, '--business-access-protocol', request.access_protocol!, '--business-identity-mode', request.identity_mode!)
    if (request.provider_bindings) args.push('--business-provider-bindings', JSON.stringify(request.provider_bindings))
    if (request.expected_provider_config_sha256) args.push('--expected-provider-config-sha256', request.expected_provider_config_sha256)
    if (request.feedback_mode) args.push('--feedback-mode')
  }
}

function appendRegisteredMountArgs(args: string[], manifest: any) {
  if (manifest?.trusted_host) args.push('--trusted-host', manifest.trusted_host)
  if (manifest?.mounts?.analysis_workspace) args.push('--analysis-workspace', manifest.mounts.analysis_workspace)
  if (manifest?.mounts?.plugin_node_modules) args.push('--plugin-node-modules', manifest.mounts.plugin_node_modules)
}

function upArgs(assetRoot: string, request: InstanceActionRequest & { manifest?: any; source_switch_from?: string }, dryRun = false): string[] {
  const args = ['up', '--name', request.name, '--source', request.source || '', '--mode', 'eval']
  if (request.business_control) args.push('--business-control', request.manifest?.business_control?.launch_config_file
    || request.manifest?.business_control?.config_file || businessAccessPath(assetRoot))
  appendCreateGatewayArgs(args, request)
  if (request.port) args.push('--port', String(request.port))
  if (request.workspace_mode) args.push('--workspace-mode', request.workspace_mode)
  const sourceRef = instanceSourceRef(request.manifest)
  if (sourceRef) args.push('--source-ref', sourceRef)
  if (dryRun) args.push('--dry-run')
  else if (request.expected_launch_digest) args.push('--expected-launch-digest', request.expected_launch_digest)
  if (request.operation === 'restart') args.push('--replace')
  if (request.source_switch_from) args.push('--expected-source-switch-from', request.source_switch_from)
  if (request.allow_missing_env) args.push('--allow-missing-env')
  appendRegisteredMountArgs(args, request.manifest)
  return args
}

function reloadArgs(request: InstanceActionRequest, dryRun = false): string[] {
  const plugins = request.plugin_release ? ['--plugin-release', request.plugin_release] : []
  return ['reload', request.name, ...plugins, ...(request.apply_source_mcp ? ['--apply-source-mcp'] : []), ...(dryRun ? ['--dry-run'] : [
    '--expected-asset-digest', request.expected_asset_digest!, '--expected-generation-digest', request.expected_generation_digest!,
    ...(request.expected_plugin_profile ? ['--expected-plugin-profile', request.expected_plugin_profile] : []),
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
      ...(prepared.business_control ? { access_mode: prepared.access_mode, access_protocol: prepared.access_protocol, identity_mode: prepared.identity_mode } : {}),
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

async function confirmMutationSource(assetRoot: string, request: InstanceActionRequest, name: string) {
  const { expected_instance_id: expectedInstanceId, expected_source_id: expectedSourceId } = request
  if (expectedSourceId === undefined) return expectedInstanceId
  if (request.operation === 'create') {
    if (request.source !== expectedSourceId) throw new Error('创建来源与预览来源不一致，请重新预览；本次未执行。')
    return expectedInstanceId
  }
  const registration = request.operation === 'delete' ? await deleteRegistration(assetRoot, name) : undefined
  const current = registration ? registration.manifest : await manifestFor(assetRoot, name)
  if (current?.source_id !== expectedSourceId) throw new Error('实例来源已变化，请刷新后重新预览；本次未执行。')
  return expectedInstanceId ?? registration?.instanceId
}

function verifyPublishedPluginReload(request: InstanceActionRequest, profile?: { status?: string; release?: string }) {
  const release = request.plugin_release
  if (release === undefined) return
  if (release === 'none' ? profile !== undefined : profile?.release !== release || profile?.status !== 'active') {
    throw new Error('实例回执未确认指定插件发布批次，刷新状态后核对实际装载')
  }
}

async function executeReload(assetRoot: string, request: InstanceActionRequest, name: string, signal?: AbortSignal, modelPolicy?: ModelPolicyProvider): Promise<InstanceActionReceipt> {
  if (!request.expected_asset_digest || !request.expected_generation_digest) throw new Error('请先预览资产与运行代次，再执行重载；本次未执行')
  if (request.plugin_release && !request.expected_plugin_profile) throw new Error('请先预览插件选装，再提交对应确认摘要；本次未执行')
  signal?.throwIfAborted()
  const projected = await reloadWithPolicy(assetRoot, request, false, modelPolicy)
  const parsed = parseCommandOutput(projected.result.stdout, projected.result.stderr)
  const result = parsed.value as { name?: string; asset_status?: { status?: string; current_digest?: string;
    loaded?: { digest?: string; verification?: string }; plugin_profile?: { status?: string; release?: string } } }
  if (result.name !== name || !result.asset_status || !['current', 'pending_reload'].includes(result.asset_status.status ?? '')
    || result.asset_status.loaded?.verification !== 'runtime-observer'
    || !result.asset_status.loaded.digest || (result.asset_status.status === 'current'
      && result.asset_status.current_digest !== result.asset_status.loaded.digest)) {
    throw new Error('重载命令已返回，但实际加载结果尚未核验；请刷新实例回执，不要自动重试')
  }
  verifyPublishedPluginReload(request, result.asset_status.plugin_profile)
  const manifest = await manifestFor(assetRoot, name)
  return { name, operation: request.operation, ok: true, requested_source_id: String(manifest?.source_id ?? ''), value: parsed }
}

type PreparedLaunch = Awaited<ReturnType<typeof requestForUp>>

async function inspectGatewayBeforeLaunch(assetRoot: string, request: InstanceActionRequest, prepared: PreparedLaunch, source: string,
  agentId: string, signal?: AbortSignal, modelPolicy?: ModelPolicyProvider) {
  const { name } = request
  const previousSourceDigest = prepared.registered_source_digest
  ?? (prepared.manifest?.business_control as { source_digest?: string } | undefined)?.source_digest
  if (!prepared.business_control) return
  const preview = await runUpWithModelPolicy(assetRoot, upArgs(assetRoot, { ...prepared, name, source }, true), prepared, agentId,
    modelPolicy, prepared.model_selection, request.expected_model_policy_hash, registeredModelSnapshot(prepared.manifest), signal)
  const plan = JSON.parse(preview.result.stdout) as { business_control?: { source_digest?: string } }
  if (!request.expected_source_digest || plan.business_control?.source_digest !== request.expected_source_digest) {
    throw new Error('业务来源摘要与预览不一致，请重新预览；本次未执行')
  }
  await preflightGatewayRegistration(assetRoot, { agentId, instanceId: name, sourceId: source,
    sourceDigest: request.expected_source_digest,
    accessMode: prepared.access_mode, accessProtocol: prepared.access_protocol, identityMode: prepared.identity_mode,
    providerBindings: prepared.provider_bindings }, false, previousSourceDigest)
  if (prepared.access_protocol === 'https-only') await prepareGatewayHttps(assetRoot, (await businessAccess(assetRoot)).gateway.https, signal)
}

async function verifyGatewayAfterLaunch(assetRoot: string, request: InstanceActionRequest, source: string, agentId: string, workspace: WorkspaceCapability | undefined) {
  const { name } = request
  try {
    const manifest = await manifestFor(assetRoot, name)
    const registration = manifest?.business_control as { source_digest?: string } | undefined
    const sourceDigest = registration?.source_digest
    if (manifest?.source_id !== source || manifest?.agent_id !== agentId
      || !sourceDigest || sourceDigest !== request.expected_source_digest) {
      throw new Error('受控实例启动后来源登记与预览不一致')
    }
    const access_url = await businessGatewayEntry(assetRoot, agentId, name)
    return { workspace: observedWorkspace(manifest) ?? workspace, access_url }
  } catch (error) {
    try { await runDsh(assetRoot, ['stop', name]) }
    catch { throw new Error(`实例已启动但网关登记失败，回退状态未知；请刷新实例与网关配置。${(error as Error).message}`) }
    throw new Error(`实例已停止并保留 HOME；网关登记失败，请修复配置后重启。${(error as Error).message}`)
  }
}

async function executeLaunch(assetRoot: string, request: InstanceActionRequest, signal?: AbortSignal, modelPolicy?: ModelPolicyProvider): Promise<InstanceActionReceipt> {
  const { name } = request
  const prepared = await requestForUp(assetRoot, request, Boolean(modelPolicy))
  if (request.operation === 'create' && prepared.provider_config_sha256 !== request.expected_provider_config_sha256) {
    throw new Error('提供方绑定或配置与预览不一致，请重新预览；本次未执行')
  }
  const source = prepared.source
  if (!source) throw new Error('创建、启动或重启需要来源')
  const agentId = await ensureRealSource(assetRoot, source, instanceSourceRef(prepared.manifest))
  await inspectGatewayBeforeLaunch(assetRoot, request, prepared, source, agentId, signal, modelPolicy)
  signal?.throwIfAborted()
  const projected = await runUpWithModelPolicy(assetRoot, upArgs(assetRoot, { ...prepared, name, source }), prepared, agentId,
    modelPolicy, prepared.model_selection, request.expected_model_policy_hash, registeredModelSnapshot(prepared.manifest))
  const output = parseCommandOutput(projected.result.stdout, projected.result.stderr)
  const observed = observedWorkspace(output.value)
  const verified = prepared.business_control ? await verifyGatewayAfterLaunch(assetRoot, request, source, agentId, observed) : undefined
  return { name, operation: request.operation, ok: true, requested_source_id: source,
    ...(verified ? { access_url: verified.access_url } : {}),
    value: { ...output, workspace_capability: verified?.workspace ?? observed ?? prepared.workspace_capability } }
}

async function dispatchMutation(assetRoot: string, request: InstanceActionRequest, name: string, signal?: AbortSignal, modelPolicy?: ModelPolicyProvider): Promise<InstanceActionReceipt> {
  const expectedInstanceId = await confirmMutationSource(assetRoot, request, name)
  if (modelPolicy && ['create', 'start', 'restart', 'reload'].includes(request.operation) && !request.expected_model_policy_hash) {
    throw new Error('请先预览当前模型设置，再确认实例操作；本次未执行。')
  }
  if (request.operation === 'reload') return executeReload(assetRoot, request, name, signal, modelPolicy)
  if (request.operation !== 'create' && request.operation !== 'delete') {
    const state = await assertKnownForMutation(assetRoot, name, signal)
    if (request.operation === 'stop' && request.expected_state !== undefined && state !== request.expected_state) {
      throw new Error('实例状态已变化，请重新预览；本次未执行。')
    }
  }
  if (request.operation === 'create' || request.operation === 'start' || request.operation === 'restart') return executeLaunch(assetRoot, request, signal, modelPolicy)
  const command = request.operation === 'delete' ? 'delete' : 'stop'
  signal?.throwIfAborted()
  const result = await runDsh(assetRoot, [command, name,
    ...(command === 'delete' && expectedInstanceId ? ['--expected-instance-id', expectedInstanceId] : [])])
  return { name, operation: request.operation, ok: true, value: parseCommandOutput(result.stdout, result.stderr) }
}

async function runOne(assetRoot: string, request: InstanceActionRequest, signal?: AbortSignal, modelPolicy?: ModelPolicyProvider): Promise<InstanceActionReceipt> {
  const name = assertName(request.name)
  try {
    return await withInstanceLock([name], () => dispatchMutation(assetRoot, request, name, signal, modelPolicy))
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

function invalidItem(item: unknown, error: unknown): InstanceActionReceipt {
  const object = item && typeof item === 'object' && !Array.isArray(item) ? item as Record<string, unknown> : {}
  return {
    name: typeof object.name === 'string' ? object.name : '<invalid>',
    operation: typeof object.operation === 'string' ? object.operation : '<invalid>',
    ok: false,
    error: instanceError(error, 'invalid_request'),
  }
}

async function runtimeImageResponse(assetRoot: string, endpoint: string, payload: unknown, signal: AbortSignal) {
  if (signal.aborted) return failure('aborted', 'Runtime 镜像操作已取消')
  try { return ok(await runtimeImageAction(assetRoot, endpoint.slice('runtime-images/'.length), payload, signal)) }
  catch (error) { return failure('runtime_image_operation_failed', error instanceof Error ? error.message : String(error)) }
}

type Preview = (request: InstanceActionRequest, signal: AbortSignal) => ReturnType<typeof previewOne>
type Run = (payload: unknown, signal: AbortSignal) => Promise<InstanceActionReceipt>

async function batchPreview(payload: unknown, signal: AbortSignal, preview: Preview) {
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

async function batchRun(payload: unknown, signal: AbortSignal, runWhenReady: Run) {
  const object = payloadObject(payload)
  if (!Array.isArray(object.items)) throw new Error('批量操作需要 items')
  const receipts: InstanceActionReceipt[] = []
  for (const item of object.items) {
    if (receipts.at(-1)?.status === 'unknown' || receipts.at(-1)?.status === 'not_dispatched') {
      receipts.push({ ...invalidItem(item, new Error('前项结果未知，本项未派发；请刷新核对后继续。')), status: 'not_dispatched' })
      continue
    }
    try {
      receipts.push(await runWhenReady(item, signal))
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

function instancesRpcFailure(error: unknown, endpoint: string, signal: AbortSignal) {
  if (signal.aborted) return failure('aborted', '实例操作已取消')
  if ((error as NodeJS.ErrnoException).code === 'postgres_unavailable') return failure('postgres_unavailable',
    ['list', 'overview', 'registrations'].includes(endpoint) ? '暂时无法读取实例登记，请刷新重试。' : '数据服务不可用，实例管理操作暂停')
  if (error instanceof InstanceOperationError) return failure(error.code, error.message)
  const failed = instanceError(error, 'instances_failed')
  return failure(failed.code, failed.message, failed.details)
}

export function createInstancesHandler(assetRoot: string, modelPolicy?: ModelPolicyProvider,
  reader?: InstanceRegistrationReader & { operationReceipts?(): InstanceOperationRepository }, directory?: ProviderDirectorySource,
  variants?: VariantSourceDirectory): ConnectionRpcHandler {
  const external = createExternalInstancesHandler(assetRoot)
  const agentAccess = createAgentAccessManagement(assetRoot)
  const enrollSdk = sdkEnrollmentHandler(assetRoot, directory)
  const sanitize = (receipt: InstanceActionReceipt) => JSON.parse(redact(JSON.stringify(receipt))) as InstanceActionReceipt
  const fileOperations = createInstanceOperationStore(assetRoot, sanitize)
  const postgresOperations = createPostgresInstanceOperationStore(assetRoot, () => reader?.operationReceipts?.(), sanitize)
  const operations = () => postgresInstanceRegistry(programRoot()) ? postgresOperations : fileOperations
  const preview = (request: InstanceActionRequest, signal: AbortSignal) => {
    validateInstalledBindings(directory, request.provider_bindings)
    return previewOne(assetRoot, request, signal, modelPolicy)
  }
  const execute = (request: InstanceActionRequest, signal?: AbortSignal) => {
    validateInstalledBindings(directory, request.provider_bindings)
    return runOne(assetRoot, request, signal, modelPolicy)
  }
  const runWhenReady = (payload: unknown, signal: AbortSignal) => {
    const object = payloadObject(payload), request = actionRequest(object)
    const run = () => { signal.throwIfAborted(); return execute(request, signal) }
    return postgresInstanceRegistry(programRoot()) ? postgresOperations.run(object.operation_id, request, run) : fileOperations.enqueue(run)
  }
  const handlers: Record<string, (payload: unknown, signal: AbortSignal) => ReturnType<ConnectionRpcHandler>> = {
    'start-operation': async payload => {
      const object = payloadObject(payload)
      const request = actionRequest(object)
      return ok(await operations().start(object.operation_id, request, () => execute(request)))
    },
    operation: async payload => {
      const object = payloadObject(payload)
      const name = assertName(object.name)
      const operation = String(object.operation)
      if (!['create', 'start', 'stop', 'restart', 'reload', 'delete'].includes(operation)) throw new Error('未知实例操作')
      const receipt = await operations().read(object.operation_id, { name, operation: operation as InstanceOperation })
      return receipt ? ok(receipt) : failure('not_found', '当前无法找到原操作回执；请核对实例状态和日志，平台不会重新执行原操作')
    },
    list: async (_payload, signal) => ok(await listInstances(assetRoot, signal)),
    overview: (_payload, signal) => observedRegistrations(assetRoot, 'overview', signal, reader),
    registrations: (_payload, signal) => observedRegistrations(assetRoot, 'registrations', signal, reader),
    sources: async (_payload, signal) => ok(await listSources(assetRoot, signal, directory, variants)),
    url: (payload, signal) => instanceUrl(assetRoot, payload, signal),
    logs: (payload, signal) => instanceLogs(assetRoot, payload, signal),
    detail: (payload, signal) => instanceDetail(assetRoot, payload, signal),
    preview: async (payload, signal) => ok(await preview(actionRequest(payload), signal)),
    'batch-preview': (payload, signal) => batchPreview(payload, signal, preview),
    'sdk-enrollment/preview': async (payload, signal) => ok(await enrollSdk('preview', payload, signal)),
    'sdk-enrollment/register': async (payload, signal) => ok(await enrollSdk('register', payload, signal)),
    run: async (payload, signal) => ok(await runWhenReady(payload, signal)),
    batch: (payload, signal) => batchRun(payload, signal, runWhenReady),
  }
  return async (endpoint, payload, signal, peer) => {
    if (endpoint.startsWith('runtime-images/')) return runtimeImageResponse(assetRoot, endpoint, payload, signal)
    if (endpoint.startsWith('external/')) return external(endpoint.slice('external/'.length), payload, signal, peer)
    if (endpoint.startsWith('agentAccess/')) return agentAccess(endpoint.slice('agentAccess/'.length), payload, signal, peer)
    if (signal.aborted) return failure('aborted', '实例操作已取消')
    try {
      if (providerRebindEndpoints.has(endpoint)) return await providerRebind(assetRoot, endpoint, payload, signal, peer, reader, directory)
      if (instanceDatabaseEndpoints.has(endpoint)) await checkInstanceRegistrationAvailable(programRoot(), assetRoot, reader)
      if (Object.hasOwn(handlers, endpoint)) return await handlers[endpoint]!(payload, signal)
      return failure('not_found', '未知的实例操作')
    } catch (error) {
      return instancesRpcFailure(error, endpoint, signal)
    }
  }
}
