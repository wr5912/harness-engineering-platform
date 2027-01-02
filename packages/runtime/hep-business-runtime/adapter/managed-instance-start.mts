import { join, resolve } from 'node:path'
import { platformServiceRoot } from '../../../host/hep-context/contracts/paths.ts'
import { redactText } from '../../../host/hep-context/contracts/redaction.ts'
import { registerStartedBusinessInstance } from './business.ts'
import { InstanceRegistry } from './evaluation-workspace.mts'
import { composeProcessEnvironment } from '../../../host/hep-context/contracts/docker-process-environment.ts'
import { webComposeArgs, instanceComposeStartTimeoutMs } from './instance-compose.mts'
import { composeArguments, ExecutionError } from './instance-execution.mts'
import startupPolicy from './instance-startup.json' with { type: 'json' }
import { runManagedInstanceWorker, type ManagedInstanceWorkerRequest } from './managed-instance-cli.mts'
import { managedLaunchComposeEnvironment, type LaunchComposeRequest } from './managed-instance-environment.mts'
import { verifyManagedMcpCatalog } from './managed-mcp-catalog.mts'
import { confirmInheritedManagedInstanceLock } from './managed-instance-host-lock.mts'
import { managedWorkspaceReport } from './managed-instance-launch-report.mts'
import { waitForManagedInstanceListener, waitForManagedInstanceService } from './managed-instance-listener.mts'
import { prepareManagedAssetExpectation, RequiredManagedAssetLoadError, sameGeneration, verifyManagedAssetReceipt,
  writeSwitchedRegistration, type SwitchTarget } from './managed-instance-switch-runtime.mts'
import { managedInstanceRegistrationIdentity, readManagedInstanceTarget, verifyManagedDockerRegistration } from './managed-instance-target.mts'
import { managedUnloadTiming, UnconfirmedManagedUnload, unloadRegisteredManagedInstance } from './managed-instance-unload.mts'
import { runCancellableProcess } from './scenario-analysis-process.mts'

type Json = Record<string, unknown>
type Business = Json & { runtime_generation?: string }
type Generation = Awaited<ReturnType<typeof waitForManagedInstanceListener>>
type Request = ManagedInstanceWorkerRequest & {
  directory: string; project: string; port: number;
  compose: Pick<LaunchComposeRequest, 'analysis' | 'contract' | 'mode' | 'pluginModules' | 'resolvedEnvironment'>;
  assetContract?: Json; business?: Business; previousDigest?: string;
  identity: Json & { image_id: string }; launchDigest?: string; replaced?: Json; nativeMcpHome?: Json; progress: boolean;
}

function stage(request: Request, name: string) {
  if (request.progress) console.error(startupPolicy.stagePrefix + name)
}

function launchReport(target: SwitchTarget, request: Request): Json {
  const { manifest, directory, project } = target
  const basePath = manifest.web_base_path
  return { name: target.name, container_name: manifest.container_name, project, port: request.port,
    web_base_path: basePath, ...(!request.business ? { base_url: `http://127.0.0.1:${request.port}${basePath}` } : {}),
    state_dir: directory, agent_id: manifest.agent_id, ...(manifest.source_ref ? { source_ref: manifest.source_ref } : {}),
    ...(manifest.mcp_fixture ? { mcp_fixture: manifest.mcp_fixture } : {}),
    target_preset: manifest.target_preset, session_preset: manifest.session_preset, profile: 'web',
    ...(manifest.model_policy ? { model_policy: manifest.model_policy } : {}),
    ...(request.launchDigest ? { launch_digest: request.launchDigest } : {}),
    runtime_environment_sources: manifest.runtime_environment_sources ?? {}, lan_access: Boolean(manifest.lan_access),
    unsafe_no_auth: Boolean(manifest.unsafe_no_auth), skip_testing_notice: Boolean(manifest.skip_testing_notice),
    trusted_host: manifest.trusted_host ?? null, listen_host: manifest.lan_access ? '0.0.0.0' : '127.0.0.1', ...request.identity,
    ...(request.replaced ? { replaced: request.replaced } : {}), ...(request.nativeMcpHome ? { native_mcp_home: request.nativeMcpHome } : {}) }
}

function failLaunch(report: Json, message: string): never {
  console.error(redactText(JSON.stringify(report, null, 2)))
  throw new Error(message)
}

async function startCompose(target: SwitchTarget, environment: NodeJS.ProcessEnv, signal: AbortSignal) {
  const commands = [{ args: ['config', '--quiet'], timeout: 120 }, { args: webComposeArgs(), timeout: instanceComposeStartTimeoutMs / 1000 }]
  const env = composeProcessEnvironment(environment)
  for (const { args, timeout } of commands) {
    const result = await runCancellableProcess(['docker', ...composeArguments(target, args)], { signal, env, timeout })
    if (result.returncode) throw new ExecutionError('Docker Compose ' + args[0], result.returncode,
      (result.stderr || result.stdout || '命令未完成').trim().slice(-4000))
  }
}

async function readyInstance(target: SwitchTarget, request: Request, report: Json, signal: AbortSignal) {
  stage(request, 'service-readiness')
  const containers = await waitForManagedInstanceService(target, signal)
  report.dsh_running = containers ? containers.some(item => item.service === 'dsh' && item.state === 'running') : 'unknown'
  if (!containers) failLaunch(report, '无法查询容器状态，不能确认 dsh 服务是否已启动；用 logs 查看实例日志')
  report.containers = containers.map(({ name, service, state }) => ({ name, service, state }))
  if (!report.dsh_running) failLaunch(report, 'docker compose up 返回 0，但 dsh 服务没有进入运行状态；用 logs 查看失败原因')
  stage(request, 'listener-verify')
  const generation = await waitForManagedInstanceListener(target, request.port, '', signal).catch(() => {
    signal.throwIfAborted()
  })
  report.listener_verified = generation !== undefined
  if (!generation) failLaunch(report, 'dsh 容器未确认拥有指定端口的监听；不能交付可能属于其它实例的入口，用 logs 查看失败原因')
  return generation
}

function sameRegistration(target: SwitchTarget, current: SwitchTarget) {
  const expected = managedInstanceRegistrationIdentity(target.manifest)
  const actual = managedInstanceRegistrationIdentity(current.manifest)
  return Object.entries(expected.fields).every(([field, value]) => value === actual.fields[field])
    && target.manifest.image_id === current.manifest.image_id && expected.generation === actual.generation
}

function currentLaunchTarget(program: string, target: SwitchTarget, signal: AbortSignal) {
  const current = readManagedInstanceTarget(program, target.dataRoot, target.name, signal)
  if (!sameRegistration(target, current)) throw new Error('实例登记已变化，保留当前容器与 HOME')
  return current
}

async function stopFailedStart(program: string, target: SwitchTarget, signal: AbortSignal, generation: Generation) {
  const current = currentLaunchTarget(program, target, signal)
  await sameGeneration(current, generation, signal)
  await unloadRegisteredManagedInstance(program, current, managedUnloadTiming, signal)
}

async function stopCancelledStart(program: string, target: SwitchTarget, wasEmpty: boolean, generation: Generation | undefined) {
  try {
    const signal = AbortSignal.timeout(managedUnloadTiming.probeMs)
    const current = currentLaunchTarget(program, target, signal)
    const containers = await verifyManagedDockerRegistration(current, signal)
    if (containers.length && !wasEmpty) {
      console.error('实例启动已取消，保留启动前已有容器与 HOME')
      return
    }
    if (containers.length) {
      if (generation) await sameGeneration(current, generation, signal)
      await unloadRegisteredManagedInstance(program, current, managedUnloadTiming, signal)
    } else {
      new InstanceRegistry(program, current.dataRoot).confirm(current.directory, 'stopped', current.manifest.business_control?.runtime_generation)
    }
    console.error('实例启动已取消，已确认停止并保留 HOME')
  } catch (error) {
    console.error('实例启动已取消，停止状态待核对：' + redactText((error as Error).message))
  }
}

function recordAssetAttempt(registry: InstanceRegistry, target: SwitchTarget, status: 'unknown' | 'failed', message: string) {
  const manifest = registry.read(target.directory)
  if (!sameRegistration(target, { ...target, manifest })) throw new Error('实例登记已变化，未改写当前资产回执')
  const at = new Date().toISOString().replace(/Z$/, '000+00:00')
  writeSwitchedRegistration(registry, target.directory, { ...manifest, asset_reload_attempt: { status, at, message } })
}

async function finishAssets(program: string, target: SwitchTarget, registry: InstanceRegistry, request: Request, generation: Generation,
  expected: ReturnType<typeof prepareManagedAssetExpectation>, signal: AbortSignal) {
  stage(request, 'asset-verification')
  try {
    const current = readManagedInstanceTarget(program, target.dataRoot, target.name, signal)
    if (!sameRegistration(target, current)) throw new Error('实例登记已变化，尚未核验本次装载')
    return await verifyManagedAssetReceipt(current, registry, request.assetContract!, generation, expected, signal)
  } catch (error) {
    if (error instanceof RequiredManagedAssetLoadError) {
      await stopFailedStart(program, target, signal, generation)
      recordAssetAttempt(registry, target, 'failed', error.message)
      throw new Error(error.message + '；已停止本次容器并保留 HOME')
    }
    recordAssetAttempt(registry, target, 'unknown', '本次装载尚未核验；保留当前服务、HOME 与会话，请刷新实例状态')
    console.error('已保留当前服务、HOME 与会话；装载结果尚未核验，请刷新实例状态，不自动重试。')
    throw error
  }
}

export async function startRegisteredManagedInstance(program: string, request: Request, signal: AbortSignal) {
  confirmInheritedManagedInstanceLock(request.descriptor)
  const target: SwitchTarget = readManagedInstanceTarget(program, request.dataRoot, request.name, signal)
  const { manifest, directory } = target
  if (directory !== request.directory || target.project !== request.project || manifest.port !== request.port
    || manifest.image_id !== request.identity.image_id || manifest.profile !== 'web'
    || manifest.business_control?.runtime_generation !== request.business?.runtime_generation) {
    throw new Error('实例登记与本次启动计划不一致，未启动容器')
  }
  const configRevision = manifest.business_control?.mcp_config_revision
  if (configRevision !== undefined) verifyManagedMcpCatalog(program, target.dataRoot, target.name, configRevision)
  const registry = new InstanceRegistry(program, request.dataRoot)
  const report = launchReport(target, request)
  const environment = managedLaunchComposeEnvironment({ ...request.compose, program: resolve(import.meta.dirname, '../../../..'),
    repository: target.dataRoot, directory, project: target.project, imageId: request.identity.image_id })
  const expected = request.assetContract && prepareManagedAssetExpectation(target, request.assetContract)
  let generation: Generation | undefined
  let wasEmpty = false
  try {
    wasEmpty = !(await verifyManagedDockerRegistration(target, signal)).length
    stage(request, 'compose-up')
    await startCompose(target, environment, signal)
    generation = await readyInstance(target, request, report, signal)
    registry.confirm(directory, 'running', request.business?.runtime_generation)
    if (request.business) {
      stage(request, 'gateway-registration')
      try { report.base_url = await registerStartedBusinessInstance(program, request.dataRoot, request.name, request.previousDigest,
        AbortSignal.any([signal, AbortSignal.timeout(30_000)])) }
      catch {
        signal.throwIfAborted()
        await stopFailedStart(program, target, signal, generation)
        throw new Error('业务网关登记失败，已停止本次实例并保留 HOME；修复登记后以同名重试')
      }
      report.access_url = report.base_url
      report.business_control = request.business
    }
    if (expected) report.asset_status = await finishAssets(program, target, registry, request, generation, expected, signal)
    signal.throwIfAborted()
  } catch (error) {
    if (signal.aborted) await stopCancelledStart(program, target, wasEmpty, generation)
    throw error
  }
  const { capability, ...workspace } = managedWorkspaceReport({ stateDir: directory,
    workspacePath: manifest.workspace_path, projectPath: manifest.project_workspace_path, workspaceMode: manifest.workspace_mode, business: request.business })
  return { report: { ...report, ...capability }, workspace }
}

if (import.meta.main) await runManagedInstanceWorker(async (request: Request, signal) => {
  const { report, workspace } = await startRegisteredManagedInstance(platformServiceRoot(resolve(import.meta.dirname, '../../../..')), request, signal)
  console.log(JSON.stringify(report, null, 2))
  console.error(JSON.stringify(workspace))
}, error => {
  if (error instanceof UnconfirmedManagedUnload) console.error(redactText(JSON.stringify(error.report)))
  console.error('dsh-dev failed: ' + redactText((error as Error).message))
})
