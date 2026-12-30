import { statSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { synchronizeInheritedRuntimeImageReferences } from '@harness-engineering-platform/hep-deploy/runtime-image'
import { businessAccess, preflightGatewayRegistration } from '@harness-engineering-platform/hep-instances/gateway-registration'
import { prepareGatewayHttps } from '../../../host/hep-business-control/contracts/gateway-https-control.ts'
import { redactInstanceText } from '../../../host/hep-context/contracts/redaction.ts'
import { prepareRuntimeConfiguration, registerStartedBusinessInstance } from './business.ts'
import { readStrictJson } from '../../../host/hep-context/contracts/strict-json.ts'
import { managedPluginDependencies, verifyFixedBusinessRuntimeImage, verifySelectedLegacyMcp } from './evaluation-execution-plugins.mts'
import { InstancePortConflict, sitesConfig } from './evaluation-workspace.mts'
import { inspectAssets } from './instance-assets.mts'
import { confirmManagedInstanceLaunch, LaunchConfirmationError } from './managed-instance-launch-confirmation.mts'
import { validateLaunchRuntimeImage } from './managed-instance-launch-image.mts'
import { runningManagedService } from './managed-instance-ownership.mts'
import { chooseManagedInstancePort, reservedManagedInstancePorts } from './managed-instance-ports.mts'
import { reloadSnapshot, syncRegisteredSourceMcp } from './managed-instance-reload-snapshot.mts'
import { startRegisteredManagedInstance } from './managed-instance-start.mts'
import { switchedSource } from './managed-instance-switch-input.mts'
import { writeSwitchedRegistration } from './managed-instance-switch-runtime.mts'
import { managedInstanceRegistrationIdentity, readManagedInstanceTarget, verifyManagedDockerRegistration,
  verifyUnusedManagedDockerName } from './managed-instance-target.mts'
import { managedUnloadTiming, UnconfirmedManagedUnload, unloadRegisteredManagedInstance } from './managed-instance-unload.mts'
import type { PreparedManagedUp, UpOptions } from './managed-instance-up.mts'
import { materializeManagedInstance, preflightManagedInstance, type ManagedLaunchAssemblyInput } from './managed-launch-assembly.mts'
import { launchAssetDependencies } from './managed-launch-dependencies.mts'
import { retireManagedLaunchTemporary } from './managed-launch-workspace.mts'
import { ManagedPluginRecoveryError, recoverAfterUnconfirmedStop, recoverManagedPluginLaunch, retainManagedPluginLaunch } from './managed-plugin-recovery.mts'
import { prepareNativeMcpHomeTransaction } from './native-mcp-home.mts'
import type { JsonMap } from './run-record-files.mts'
import { assertModelPolicyCurrent } from './run-record-policy.mts'
import { tcpPortAvailable } from './tcp-port-probe.mts'

export class UncertainManagedReplacement extends Error {}

type Stage = (name: string) => void
type Up = PreparedManagedUp
type Image = Awaited<ReturnType<typeof validateLaunchRuntimeImage>>

export function confirmManagedUpImage({ options, contract, override, current }: Up, identity?: Image) {
  contract.image = { ...contract.image, ...override, ...(identity ? { local_image_tag: identity.image_tag,
    image_id: identity.image_id, build_fingerprint: identity.image_build_fingerprint, platform: identity.platform } : {}) }
  contract.launch_digest = confirmManagedInstanceLaunch({ options, contract, current: current?.manifest ?? null },
    process.env.HEP_INSTANCE_PREVIEW_KEY ?? '')
}

export async function assertManagedReloadCas(programRoot: string, dataRoot: string, input: UpOptions, signal: AbortSignal) {
  const { target, status, mcp } = await reloadSnapshot(programRoot, dataRoot, input.name!, signal, Boolean(input.apply_source_mcp))
  if (status.current_digest !== input.expected_asset_digest || status.generation_digest !== input.expected_generation_digest) {
    throw new Error('资产来源或运行代次已变化，请重新预览重载；本次未执行')
  }
  if (!isDeepStrictEqual(target.manifest, input.reload_manifest)) throw new Error('实例登记已变化，请重新预览重载；本次未执行')
  return mcp
}

function previousGatewayDigest(dataRoot: string, launch: Up) {
  const { current, name, registry, directory } = launch
  const prior = current?.manifest.business_control?.source_digest
  if (!['running', 'unknown'].includes(current?.manifest.asset_reload_attempt?.status)) return prior
  try {
    if (registry.postgres) return registry.read(directory).business_control?.source_digest ?? prior
    const rows: unknown = readStrictJson(join(dataRoot, 'config/business-access.json')).gateway?.instances
    if (Array.isArray(rows)) return rows.find(row => row?.instanceId === name && typeof row.sourceDigest === 'string')?.sourceDigest ?? prior
  } catch {}
  return prior
}

function noteReload(launch: Up, status: 'running' | 'unknown', message: string) {
  const manifest = launch.registry.read(launch.directory)
  const at = new Date().toISOString().replace(/Z$/, '000+00:00')
  writeSwitchedRegistration(launch.registry, launch.directory, { ...manifest, asset_reload_attempt: { status, at, message } })
}

function reloadSourceDigest(dataRoot: string, launch: Up) {
  const manifest = launch.options.reload_manifest!
  const contract = switchedSource(dataRoot, manifest)
  const source = inspectAssets({ contract, manifest, directory: launch.directory, includeRuntimeConfiguration: false }, 'source')
  if (Array.isArray(source) || !('digest' in source)) throw new Error('无法核对重载的来源摘要')
  return source.digest
}

export function prepareConfiguration(dataRoot: string, launch: Up) {
  const home = launch.current?.manifest.home_directory
  const state = typeof home === 'string' ? statSync(home, { throwIfNoEntry: false }) : undefined
  const owner = state?.isDirectory() ? state : undefined
  const uid = owner?.uid ?? process.geteuid?.()
  const gid = uid ? owner?.gid ?? process.getegid?.() ?? 1000 : 1000
  return prepareRuntimeConfiguration(dataRoot, sitesConfig(dataRoot), uid || 1000, gid, Boolean(launch.contract.business_control))
}

function optionsForAssembly(dataRoot: string, launch: Up, imageId: string): ManagedLaunchAssemblyInput {
  const { options, directory, project, name, port, contract, current, basePath, workspacePath, required, runtimeEnvironmentNames } = launch
  return { repository: dataRoot, directory, project, name, port, contract, current: current?.manifest, imageId,
    mode: options.mode, analysis: options.analysis_workspace, basePath, workspacePath, requiredEnvironment: required,
    runtimeEnvironmentNames, migrateHome: options.migrate_home, lanAccess: options.lan_access, unsafeNoAuth: options.unsafe_no_auth,
    skipTestingNotice: options.skip_testing_notice, trustedHost: options.trusted_host ?? undefined,
    pluginNodeModules: options.plugin_node_modules ?? undefined }
}

async function verifyLaunchOwner(dataRoot: string, launch: Up, signal: AbortSignal) {
  if (!launch.current) {
    await verifyUnusedManagedDockerName(dataRoot, launch.name, signal)
    return
  }
  await verifyManagedDockerRegistration(readManagedInstanceTarget(launch.authority, dataRoot, launch.name, signal), signal)
}

async function replaceContainer(dataRoot: string, launch: Up, signal: AbortSignal, onStopRequest: () => void) {
  if (!launch.current || !launch.options.replace) return
  const { schema_version } = launch.current.manifest
  console.error(JSON.stringify({ replacing: launch.name, previous_state_schema: schema_version ?? null }))
  const target = readManagedInstanceTarget(launch.authority, dataRoot, launch.name, signal)
  const planned = managedInstanceRegistrationIdentity(launch.current.manifest)
  const actual = managedInstanceRegistrationIdentity(target.manifest)
  if (Object.entries(planned.fields).some(([field, value]) => (value ?? null) !== (actual.fields[field] ?? null))
    || planned.generation !== actual.generation) {
    throw new Error('实例登记已变化，保留当前容器与 HOME')
  }
  const stop = await unloadRegisteredManagedInstance(launch.authority, target, managedUnloadTiming, signal, onStopRequest)
  return { previous_state_schema: schema_version ?? null, stop }
}

async function assertPortReady(dataRoot: string, launch: Up, signal: AbortSignal) {
  const { authority, name, port } = launch
  if (await tcpPortAvailable(port, '0.0.0.0')) return
  const holder = await runningManagedService(authority, dataRoot, name, signal)
  if (holder === 'dsh') throw new Error(`端口 ${port} 正被本实例 ${name} 占用。请用 hep instance reload ${name} 重载，或为本次启动添加 --replace。`)
  throw new Error(`端口 ${port} 已被占用；启动阶段不会静默改用其它端口，请重试或显式指定 --port`)
}

function assetContract(contract: JsonMap) {
  const fields = ['workspace', 'presets', 'managed', 'asset_dependencies', 'harness_runtime', 'candidate_source_root',
    'profile_manifest', 'source_kind', 'source_id', 'image', 'patch', 'asset_root', 'source_ref', 'source_path',
    'harness_schema_version', 'native_home', 'runtime_presets_host']
  return Object.fromEntries(fields.filter(field => Object.hasOwn(contract, field)).map(field => [field, contract[field]]))
}

async function validateUpPlan(program: string, dataRoot: string, launch: Up, signal: AbortSignal) {
  const { authority, options, contract, override, registration, name, port } = launch
  await verifyLaunchOwner(dataRoot, launch, signal)
  if (launch.missing.length && !options.allow_missing_env) {
    throw new Error('以下运行时环境变量未注入，按 fail-closed 拒绝启动：'
      + launch.missing.join('、') + '（配置部署环境，或在首次启动时按声明注入）')
  }
  if (launch.missing.length) console.error(JSON.stringify({
    warning: '缺少运行时环境变量，按显式降级启动（仅技术装载核验）', missing_env_names: launch.missing,
  }))
  const identity = await validateLaunchRuntimeImage(program, { action: 'verify', dataRoot, contract,
    current: registration, override, replace: options.replace })
  if ((await reservedManagedInstancePorts(authority, dataRoot, name)).has(port)) {
    throw new Error(`端口 ${port} 已由其它 DSH 实例保留（包括停止的实例）；请使用新的端口或删除对应实例后重试`)
  }
  confirmManagedUpImage(launch, identity)
  signal.throwIfAborted()
  return identity
}

function preflightAssets(dataRoot: string, launch: Up, imageId: string) {
  if (launch.options.analysis_workspace) return
  const { contract } = launch
  verifyFixedBusinessRuntimeImage(dataRoot, contract.business_control?.runtime_bundle, imageId)
  const dependencies = launchAssetDependencies(dataRoot, contract, imageId)
  if (dependencies != null) contract.asset_dependencies = dependencies
  contract.optional_managed_plugins = managedPluginDependencies(contract, imageId, {})
  if (!contract.business_control) verifySelectedLegacyMcp(contract, imageId)
}

async function preflightUp(program: string, dataRoot: string, launch: Up, signal: AbortSignal) {
  const { authority, options, contract, name } = launch
  const identity = await validateUpPlan(program, dataRoot, launch, signal)
  preflightAssets(dataRoot, launch, identity.image_id)
  const assembly = optionsForAssembly(dataRoot, launch, identity.image_id)
  await preflightManagedInstance(program, assembly, signal)
  const previousDigest = previousGatewayDigest(dataRoot, launch), business = contract.business_control
  if (business) await preflightGatewayRegistration(dataRoot, { agentId: contract.agent_id, instanceId: name,
    sourceId: contract.source_id, sourceDigest: business.source_digest, accessMode: business.access_mode,
    identityMode: business.identity_mode, accessProtocol: business.access_protocol }, false, previousDigest)
  if (contract.model_policy) assertModelPolicyCurrent(contract.model_policy, dataRoot, contract)
  if (business?.access_protocol === 'https-only') await prepareGatewayHttps(dataRoot, (await businessAccess(dataRoot)).gateway.https, signal)
  signal.throwIfAborted()
  prepareConfiguration(dataRoot, launch)
  let mcpSync: Awaited<ReturnType<typeof assertManagedReloadCas>>
  let digest: string | undefined
  if (options.reload_manifest) {
    mcpSync = await assertManagedReloadCas(authority, dataRoot, options, signal)
    digest = reloadSourceDigest(dataRoot, launch)
  }
  return { identity, assembly, business, previousDigest, mcpSync, digest }
}

async function launchManagedCandidate(program: string, dataRoot: string, launch: Up, descriptor: number, signal: AbortSignal,
  preflight: Awaited<ReturnType<typeof preflightUp>>, replaced: Awaited<ReturnType<typeof replaceContainer>>,
  transaction?: ReturnType<typeof prepareNativeMcpHomeTransaction>) {
  const { authority, options, contract, name, port, project } = launch
  const { identity, assembly, business, previousDigest, digest } = preflight
  signal.throwIfAborted()
  transaction?.apply()
  const { directory, contract: materialized } = materializeManagedInstance(program, assembly)
  if (contract.model_policy) assertModelPolicyCurrent(contract.model_policy, dataRoot, contract)
  if (digest !== undefined && reloadSourceDigest(dataRoot, launch) !== digest) {
    throw new Error('重载期间来源已变化，加载结果尚未核验；请重新预览')
  }
  const analysis = options.analysis_workspace
  const { report, workspace } = await startRegisteredManagedInstance(authority, { name, dataRoot, directory, project, port, descriptor,
    compose: { analysis: analysis ?? undefined, contract: { ...materialized, image: materialized.image },
      mode: options.mode, pluginModules: assembly.pluginNodeModules, resolvedEnvironment: true },
    ...(!analysis ? { assetContract: assetContract(materialized) } : {}),
    business, previousDigest, identity, launchDigest: contract.launch_digest, replaced, nativeMcpHome: options.native_mcp_home_edit?.receipt,
    progress: Boolean(options.startup_progress),
  }, signal)
  if (replaced) {
    try { retireManagedLaunchTemporary(program, dataRoot, directory, launch.current?.manifest.runtime_temporary_directory) }
    catch (error) { console.error('旧实例暂存仍保留：' + redactInstanceText((error as Error).message)) }
  }
  console.error(JSON.stringify(workspace))
  return report
}

type ReloadPreflight = Awaited<ReturnType<typeof preflightUp>>

function verifyMcpReloadSource(launch: Up, mcpSync: ReloadPreflight['mcpSync']) {
  if (!mcpSync) return
  const current = syncRegisteredSourceMcp(launch.options.reload_manifest!, launch.directory, launch.contract)
  if (current.before_digest !== mcpSync.before_digest || current.after_digest !== mcpSync.after_digest) {
    throw new Error('MCP 运行或来源配置已变化，请重新预览重载')
  }
}

async function retainReloadBackup(launch: Up, dataRoot: string, mcpSync: ReloadPreflight['mcpSync'], signal: AbortSignal) {
  const { options, authority, contract, name } = launch
  if (!launch.current || !options.replace) return
  if (options.plugin_release === undefined && !mcpSync?.changed) return
  return retainManagedPluginLaunch(authority, dataRoot, name, contract.harness_schema_version, mcpSync, signal)
}

async function startManagedUp(program: string, dataRoot: string, launch: Up, descriptor: number, signal: AbortSignal) {
  const { authority, options, contract } = launch
  const preflight = await preflightUp(program, dataRoot, launch, signal)
  const edit = options.native_mcp_home_edit
  const transaction = edit ? prepareNativeMcpHomeTransaction(authority, edit.request, edit.receipt.digest, AbortSignal.timeout(1_500_000)) : undefined
  const backup = await retainReloadBackup(launch, dataRoot, preflight.mcpSync, signal)
  if (preflight.mcpSync?.changed && !backup) throw new Error('无法核验原装载与 MCP 回退依据，未执行重载')
  let replaced: Awaited<ReturnType<typeof replaceContainer>>
  let stopRequested = false
  let mcpWritten = false
  try {
    const { mcpSync } = preflight
    verifyMcpReloadSource(launch, mcpSync)
    if (preflight.digest !== undefined) noteReload(launch, 'running', '正在重载；连接中断后请核对实际回执，不自动重试')
    replaced = await replaceContainer(dataRoot, launch, signal, () => { stopRequested = true })
    await assertPortReady(dataRoot, launch, signal)
    signal.throwIfAborted()
    if (mcpSync) mcpWritten = syncRegisteredSourceMcp(options.reload_manifest!, launch.directory, contract, mcpSync).changed
    return await launchManagedCandidate(program, dataRoot, launch, descriptor, signal, preflight, replaced, transaction)
  } catch (error) {
    if (await transaction?.rollback()) console.error('dsh-dev: 原生 MCP 切换未完成，已恢复原有 HOME 配置与启动登记。')
    if (replaced && backup) return await recoverManagedPluginLaunch(authority, backup, contract, error, mcpWritten)
    if (stopRequested && backup) return await recoverAfterUnconfirmedStop(authority, backup, contract, error)
    throw error
  } finally { backup?.close() }
}

async function recoverFailedUp(dataRoot: string, launch: Up, error: unknown) {
  if (!launch.current) return
  const { authority, options, contract, directory, name, registry } = launch
  const latest = registry.read(directory)
  const running = options.reload_manifest && latest.asset_reload_attempt?.status === 'running'
  if (running) noteReload(launch, 'unknown', '重载未完成或加载结果尚未核验；保留 HOME 与最后回执，请检查日志后重新预览')
  const previousDigest = previousGatewayDigest(dataRoot, launch)
  if (contract.business_control && previousDigest && latest.agent_id === contract.agent_id && latest.source_id === contract.source_id
    && latest.business_control?.source_digest === contract.business_control.source_digest) {
    try { await registerStartedBusinessInstance(authority, dataRoot, name, previousDigest, AbortSignal.timeout(30_000)) }
    catch { throw new UncertainManagedReplacement('启动失败后的网关登记未同步，请核对实例与网关配置后重试', { cause: error }) }
  }
  if (running) throw new UncertainManagedReplacement((error as Error).message, { cause: error })
}

async function startWithAvailablePort(program: string, dataRoot: string, launch: Up, descriptor: number, signal: AbortSignal, attempted: number[]) {
  const automatic = launch.options.requested_port == null
  for (;;) {
    try { return await startManagedUp(program, dataRoot, launch, descriptor, signal) }
    catch (error) {
      if (!(error instanceof InstancePortConflict) || !automatic || launch.current) throw error
      attempted.push(launch.port)
      launch.options.port = launch.port = await chooseManagedInstancePort(launch.authority, dataRoot, launch.name, attempted)
    }
  }
}

async function maintainImageReferences(program: string, dataRoot: string, descriptor: number, stage: Stage) {
  stage('image-references')
  try {
    const result = await synchronizeInheritedRuntimeImageReferences(program, dataRoot, descriptor)
    for (const warning of result.warnings) console.error('dsh-dev warning: ' + redactInstanceText(warning))
  } catch (error) {
    console.error('dsh-dev warning: Runtime 工作区引用同步未完成：' + redactInstanceText((error as Error).message))
  }
}

function reportPluginRecoveryFailure(launch: Up, error: ManagedPluginRecoveryError): never {
  if (error.restored) throw error
  const previous = launch.options.reload_manifest
  if (previous) {
    try {
      const current = launch.registry.read(launch.directory)
      if (isDeepStrictEqual(managedInstanceRegistrationIdentity(current), managedInstanceRegistrationIdentity(previous))) {
        noteReload(launch, 'unknown', '停止或恢复结果尚未核实，已保留原启动依据')
      }
    } catch { /* 备份已保留。登记不可达时继续报告恢复状态未知。 */ }
  }
  throw new UncertainManagedReplacement(error.message, { cause: error })
}

export async function executeManagedUp(program: string, dataRoot: string, launch: Up, descriptor: number, signal: AbortSignal, stage: Stage) {
  const attempted: number[] = []
  let maintain = true
  try {
    return await startWithAvailablePort(program, dataRoot, launch, descriptor, signal, attempted)
  } catch (error) {
    if (error instanceof UnconfirmedManagedUnload) console.error(redactInstanceText(JSON.stringify(error.report)))
    maintain = !(error instanceof LaunchConfirmationError && !attempted.length)
    if (error instanceof ManagedPluginRecoveryError) reportPluginRecoveryFailure(launch, error)
    if (maintain) await recoverFailedUp(dataRoot, launch, error)
    throw error
  } finally {
    if (maintain) await maintainImageReferences(program, dataRoot, descriptor, stage)
  }
}
