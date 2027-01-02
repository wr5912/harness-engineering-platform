import { resolve } from 'node:path'
import { platformServiceRoot } from '../../../host/hep-context/contracts/paths.ts'
import { redactInstanceText } from '../../../host/hep-context/contracts/redaction.ts'
import { InstanceRegistry } from './evaluation-workspace.mts'
import { composeProcessEnvironment } from '../../../host/hep-context/contracts/docker-process-environment.ts'
import { composeArguments } from './instance-execution.mts'
import { runManagedInstanceWorker, type ManagedInstanceWorkerRequest } from './managed-instance-cli.mts'
import { managedInstanceEnvironment } from './managed-instance-environment.mts'
import { confirmInheritedManagedInstanceLock } from './managed-instance-host-lock.mts'
import { managedInstanceContainers, managedInstanceHome } from './managed-instance-stop.mts'
import { managedInstanceRegistrationIdentity, readManagedInstanceTarget, verifyManagedDockerRegistration } from './managed-instance-target.mts'
import { ProcessTimeoutError, runCancellableProcess } from './scenario-analysis-process.mts'

type Target = ReturnType<typeof readManagedInstanceTarget>
type Report = Record<string, unknown>
type Timings = { probeMs: number; composeSeconds: number; kind: 'stop' | 'delete' }
export const managedUnloadTiming: Timings = { probeMs: 300_000, composeSeconds: 300, kind: 'stop' }

export class UnconfirmedManagedUnload extends Error {
  readonly report: Report

  constructor(report: Report, message = '') {
    super(message)
    this.report = report
  }
}

export function unloadedTargetMetadata(target: Target) {
  return { name: target.name, project: target.manifest.project ?? null }
}

export async function removeManagedComposeContainers(program: string, target: Target, operation: 'down' | 'rm', timing: Timings, signal: AbortSignal) {
  const params = operation === 'down' ? ['down', '--remove-orphans'] : ['rm', '-f', '-s']
  const options = { signal, env: composeProcessEnvironment(managedInstanceEnvironment(program, target)), timeout: timing.composeSeconds }
  let result
  try { result = await runCancellableProcess(['docker', ...composeArguments(target, params)], options) }
  catch (error) {
    signal.throwIfAborted()
    if (error instanceof ProcessTimeoutError) {
      const tail = timing.kind === 'delete' ? '无法确认删除结果。请刷新实例状态，核对后可重试删除。' : '未确认实例已停止；请刷新实例状态。'
      throw new Error(`实例 ${target.name} 在停止和移除 Docker 容器时等待 ${timing.composeSeconds} 秒超时，${tail}`)
    }
    throw error
  }
  if (result.returncode) {
    const detail = redactInstanceText((result.stderr || result.stdout).trim()).slice(-400)
    const text = timing.kind === 'delete' ? `实例 ${target.name} 的 docker compose ${operation} 失败（退出码 ${result.returncode}）`
      : `停止 ${target.name} 失败（docker compose ${operation} 退出码 ${result.returncode}）`
    throw new Error(`${text}，实例状态未确认：${detail}`)
  }
}

export async function unloadRegisteredManagedInstance(program: string, target: Target, timing: Timings, signal: AbortSignal, onStopRequest?: () => void) {
  await verifyManagedDockerRegistration(target, signal, timing.probeMs)
  signal.throwIfAborted()
  onStopRequest?.()
  await removeManagedComposeContainers(program, target, 'down', timing, signal)
  const containers = await managedInstanceContainers(target, signal, timing.probeMs)
  const home = await managedInstanceHome(target, signal, timing.probeMs)
  const report = { ...unloadedTargetMetadata(target), ...home }
  if (!containers) throw new UnconfirmedManagedUnload({ ...report, stopped: 'unknown', detail: 'docker ps 查询失败，无法确认实例是否已停止；不报告停止成功' })
  const running = containers.filter(item => item.state === 'running')
  const result = { ...report, containers, stopped: !running.length, containers_removed: !containers.length }
  if (running.length) throw new UnconfirmedManagedUnload(result,
    'docker compose down 返回 0，但以下容器仍在运行：' + running.map(item => item.name).join('、'))
  if (target.manifest.profile !== 'sdk') {
    const control = target.manifest.business_control as { runtime_generation?: string } | undefined
    new InstanceRegistry(program, target.dataRoot).confirm(target.directory, 'stopped', control?.runtime_generation)
  }
  return result
}

async function unloadStartupInstance(request: ManagedInstanceWorkerRequest & { expected: Report }, signal: AbortSignal) {
  confirmInheritedManagedInstanceLock(request.descriptor)
  const program = platformServiceRoot(resolve(import.meta.dirname, '../../../..'))
  const target = readManagedInstanceTarget(program, request.dataRoot, request.name, signal)
  const { fields, generation } = managedInstanceRegistrationIdentity(target.manifest)
  if (Object.entries({ ...fields, generation }).some(([field, value]) => (request.expected[field] ?? null) !== (value ?? null))) {
    throw new Error('实例登记已变化，保留当前容器与 HOME')
  }
  return unloadRegisteredManagedInstance(program, target, managedUnloadTiming, signal)
}

if (import.meta.main) await runManagedInstanceWorker(async (request: Parameters<typeof unloadStartupInstance>[0], signal) => {
  console.log(JSON.stringify(await unloadStartupInstance(request, signal)))
}, error => {
  if (error instanceof UnconfirmedManagedUnload) console.error(JSON.stringify(error.report))
  if ((error as Error).message) console.error('DSH_INSTANCE_UNLOAD_ERROR:' + redactInstanceText((error as Error).message))
})
