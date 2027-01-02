import { readFileSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import { platformServiceRoot } from '../../../host/hep-context/contracts/paths.ts'
import { redactInstanceText } from '../../../host/hep-context/contracts/redaction.ts'
import { bindBusinessCommandAuthority, businessSourcePaths } from './business.ts'
import { profileManager } from './evaluation-execution-plugins.mts'
import { chooseManagedInstancePort } from './managed-instance-ports.mts'
import { assertManagedReplacementIdentity, managedInstanceDirectory, readManagedStartupTarget } from './managed-instance-target.mts'
import { registeredInstanceSource } from './managed-instance-switch-input.mts'
import { prepareManagedBusinessLaunch } from './managed-launch-business.mts'
import { launchAssetDependencies } from './managed-launch-dependencies.mts'
import { prepareManagedLaunchRequest } from './managed-launch-request.mts'
import { managedLaunchSource, materializeManagedLaunchMount } from './managed-launch-source.mts'
import { validateAnalysisWorkspace } from './managed-launch-workspace.mts'
import { usesManagedProjectWorkspace } from './managed-project-projection.mts'
import { previewNativeMcpHome } from './native-mcp-home.mts'
import { analysisModelPolicy, assertDirectModelAvailable, readModelPolicy } from './run-record-policy.mts'
import type { JsonMap } from './run-record-files.mts'
import { resolveSource } from './source-contract.mts'

export type ManagedLaunchPrepareOptions = {
  source: string; mode: string; name?: string | null; port?: number | null
  source_ref?: string | null; analysis_workspace?: string | null; replace?: boolean; dry_run?: boolean
  expected_source_switch_from?: string | null; expected_native_mcp_home_digest?: string | null
  mcp_fixture?: string | null; model_policy?: string | null; workspace_mode?: string | null
  business_control?: string | null; feedback_mode?: boolean; business_runtime_bundle?: string | null
  business_access_mode?: 'anonymous' | 'authenticated' | null; business_identity_mode?: 'development' | 'published' | null
  business_access_protocol?: 'http' | 'https-only' | null
  business_provider_bindings?: string | null; expected_provider_config_sha256?: string | null
  migrate_home?: boolean; lan_access?: boolean; unsafe_no_auth?: boolean; trusted_host?: string | null
  plugin_node_modules?: string | null
  reload_manifest?: JsonMap
}
type Current = ReturnType<typeof readManagedStartupTarget>
type LaunchRequest = ReturnType<typeof prepareManagedLaunchRequest>
type BusinessInput = Parameters<typeof prepareManagedBusinessLaunch>[0]

function launchRequest(options: ManagedLaunchPrepareOptions, analysis: string | null) {
  return prepareManagedLaunchRequest({ analysis, pluginModules: options.plugin_node_modules, businessFile: options.business_control,
    feedbackMode: options.feedback_mode, accessMode: options.business_access_mode, accessProtocol: options.business_access_protocol, identityMode: options.business_identity_mode,
    providerBindings: options.business_provider_bindings, providerDigest: options.expected_provider_config_sha256,
    migrateHome: options.migrate_home, lanAccess: options.lan_access, unsafeNoAuth: options.unsafe_no_auth, trustedHost: options.trusted_host })
}

function checkExisting(dataRoot: string, name: string, options: ManagedLaunchPrepareOptions,
  analysis: string | null, contract: JsonMap, providers: LaunchRequest['providerBindings'], current: Current) {
  if (contract.source_switch_from && current?.manifest.source_id !== contract.source_switch_from) {
    throw new Error('实例来源在变体切换前已变化，请重新预览')
  }
  if (!current) return
  if (providers !== null) throw new Error('已有实例继续使用原提供方绑定，不能通过启动参数覆盖')
  assertManagedReplacementIdentity(dataRoot, name, current.manifest, contract, options.mode, analysis)
}

function nativeHomePlan(program: string, dataRoot: string, name: string, contract: JsonMap, current: Current,
  options: ManagedLaunchPrepareOptions, analysis: string | null) {
  const business = options.business_control, expected = options.expected_native_mcp_home_digest
  const saved = Boolean(current?.manifest.native_mcp)
  const sourceProfileSeed = contract.native_home?.profile_seed
  const requested = Boolean(!analysis && !business && profileManager(contract.profile_manifest, sourceProfileSeed) === 'native')
  if (!requested && !saved) {
    if (expected) throw new Error('当前实例没有待提交的原生 MCP HOME 事务，请重新预览')
    return
  }
  if (business) throw new Error('原生 MCP 入口只用于直连 Web Profile，业务网关使用平台 MCP 入口')
  contract.native_mcp = true
  if (!current || saved) {
    if (expected) throw new Error('当前实例没有待提交的原生 MCP HOME 事务，请重新预览')
    return
  }
  if (!options.replace) throw new Error('更换原生 MCP 入口须明确使用 --replace 保留已有 HOME')
  const request = { repository: dataRoot, name, sourceRef: contract.source_ref, sourceProfile: contract.profile_manifest,
    sourceProfileSeed, sourceId: contract.source_id }
  const receipt = previewNativeMcpHome(program, request)
  if (receipt.source_ids.length && !options.dry_run && !expected) throw new Error('迁移旧 OpenAPI 连接须先预览，再提供 --expected-native-mcp-home-digest')
  if (expected && expected !== receipt.digest) throw new Error('原生 MCP HOME 事务摘要已变化，请重新预览切换')
  return { request, receipt }
}

function launchModel(dataRoot: string, contract: JsonMap, current: Current, policyPath?: string | null, analysis?: string | null) {
  const { agent_id: agent } = contract
  if (analysis) return analysisModelPolicy(agent, policyPath ? readModelPolicy(dataRoot, agent, policyPath, { contract }) : undefined)
  const prior = current?.manifest.model_policy
  const recordedDefault = prior?.default
  const selected = recordedDefault && typeof recordedDefault === 'object' && !Array.isArray(recordedDefault) ? recordedDefault : null
  if (current && prior?.source === 'platform' && !policyPath) {
    throw new Error('此实例使用平台模型连接设置；请从平台实例管理启动，或提供当前 --model-policy')
  }
  if (current && !selected && !policyPath) throw new Error('此旧实例未登记默认模型；请在平台实例管理中显式选择后再启动')
  const policy = readModelPolicy(dataRoot, agent, policyPath, { contract, selected })
  if (current && !selected && policy.default === null) throw new Error('此旧实例未登记默认模型；平台模型策略必须包含显式选择')
  assertDirectModelAvailable(contract, policy)
  if (!isDeepStrictEqual(contract.harness_runtime ?? null, policy.harness_runtime ?? null)) {
    throw new Error('所选来源的 Harness 运行声明与平台模型投影不一致，请重新预览；此来源需从平台启动')
  }
  return policy
}

function businessPlan(dataRoot: string, directory: string, name: string, contract: JsonMap, request: LaunchRequest,
  current: Current, managed: string | null, options: ManagedLaunchPrepareOptions) {
  return prepareManagedBusinessLaunch({ dataRoot, directory, name, businessFile: request.businessFile!, agentId: contract.agent_id,
    accessMode: options.business_access_mode, accessProtocol: options.business_access_protocol, identityMode: options.business_identity_mode, feedbackMode: request.feedbackMode,
    providerBindings: request.providerBindings as BusinessInput['providerBindings'], providerDigest: request.providerDigest,
    runtimeBundle: options.business_runtime_bundle, recorded: current?.manifest.business_control,
    sourceCandidate: managed ?? undefined, sourceRef: contract.source_ref, sourcePath: contract.source_path, profileManifest: contract.profile_manifest,
    profileSeed: contract.native_home?.profile_seed, sourcePaths: businessSourcePaths(contract) })
}

function prepareWorkspaceMode(expected: string | null | undefined, contract: JsonMap, analysis: string | null, current: Current) {
  if (!analysis && contract.harness_schema_version === '3.0') {
    const mode = expected ?? current?.manifest.workspace_mode ?? 'workspace-write'
    if (mode !== 'workspace-write' && mode !== 'read-only') throw new Error('工作区权限必须为 workspace-write 或 read-only')
    contract.workspace_mode = mode
    return
  }
  if (!expected) return
  const actual = !analysis && usesManagedProjectWorkspace(contract) ? 'workspace-write' : 'read-only'
  if (expected !== actual) throw new Error(`工作区能力与请求不一致：所选实例阶段的实际能力为 ${actual}；请重新预览`)
}

async function launchPort(program: string, dataRoot: string, name: string, requested: number | null | undefined, current: Current) {
  const recorded = current?.manifest.port, prior = typeof recorded === 'number' && Number.isInteger(recorded) ? recorded : null
  if (requested == null && current && prior === null) throw new Error(`实例 ${name} 没有合法的记录端口；请显式指定 --port`)
  const port = requested ?? prior ?? await chooseManagedInstancePort(program, dataRoot, name)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('--port 必须是合法 TCP 端口')
  if (prior !== null && prior !== port) {
    throw new Error(`实例 ${name} 记录端口为 ${prior}，与本次 --port ${port} 不一致；同名实例不得改端口，请保持原端口或用新的实例名`)
  }
  return port
}

export async function prepareManagedInstanceLaunch(program: string, dataRoot: string, options: ManagedLaunchPrepareOptions, stateRoot?: string) {
  if (!options.source || !options.mode) throw new Error('hep instance up 需要 --source 与 --mode')
  const analysis = validateAnalysisWorkspace(options.analysis_workspace, dataRoot), request = launchRequest(options, analysis)
  const sourceOptions = { repo: dataRoot, analysis, business: request.businessFile, fixtureFile: options.mcp_fixture,
    switchFrom: options.expected_source_switch_from, replace: options.replace, dryRun: options.dry_run }
  const contract = options.reload_manifest
    ? registeredInstanceSource(dataRoot, options.reload_manifest)
    : resolveSource(options.source, { repo: dataRoot, sourceRef: options.source_ref || undefined })
  Object.assign(contract, managedLaunchSource(contract, sourceOptions))
  const name = options.name || `${contract.agent_id}-eval`
  const current = readManagedStartupTarget(program, dataRoot, name, stateRoot)
  checkExisting(dataRoot, name, options, analysis, contract, request.providerBindings, current)
  if (options.mode !== 'verification') throw new Error('mode 只能是 eval')
  const edit = nativeHomePlan(program, dataRoot, name, contract, current, options, analysis)
  contract.model_policy = launchModel(dataRoot, contract, current, options.model_policy, analysis)
  const dependencies = analysis ? undefined : launchAssetDependencies(dataRoot, contract)
  if (dependencies != null) contract.asset_dependencies = dependencies
  if (current && Boolean(current.manifest.business_control) !== Boolean(request.businessFile)) {
    throw new Error('不能在既有实例上切换业务控制边界；请使用新实例名和独立 HOME')
  }
  const mount = materializeManagedLaunchMount(contract, sourceOptions)
  Object.assign(contract, mount.extension)
  if (request.businessFile) {
    const directory = managedInstanceDirectory(dataRoot, name, stateRoot)
    contract.business_control = businessPlan(dataRoot, directory, name, contract, request, current, mount.candidate, options)
  }
  prepareWorkspaceMode(options.workspace_mode, contract, analysis, current)
  const port = await launchPort(program, dataRoot, name, options.port, current)
  return { contract, current, args: { name, port, analysis_workspace: analysis, lan_access: request.lanAccess,
    unsafe_no_auth: request.unsafeNoAuth, skip_testing_notice: request.skipTestingNotice, ...(edit ? { native_mcp_home_edit: edit } : {}) } }
}

if (import.meta.main) {
  try {
    const { program, dataRoot, options, stateRoot } = JSON.parse(readFileSync(0, 'utf8'))
    bindBusinessCommandAuthority()
    const result = await prepareManagedInstanceLaunch(platformServiceRoot(program), dataRoot, options, stateRoot)
    console.log(JSON.stringify(result))
  } catch (error) {
    const message = error instanceof Error && error.message || '无法准备实例启动'
    console.error('DSH_LAUNCH_PREPARE_ERROR:' + redactInstanceText(message))
    process.exitCode = 1
  }
}
