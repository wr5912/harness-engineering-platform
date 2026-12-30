import { execFile } from 'node:child_process'
import { lstatSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseArgs, promisify } from 'node:util'
import { redactInstanceText } from '../../../host/hep-context/contracts/redaction.ts'
import { atomicWrite } from '../../../host/hep-assets/contracts/asset-files.ts'
import { InstanceRegistry } from './evaluation-workspace.mts'
import { composeProcessEnvironment } from '../../../host/hep-context/contracts/docker-process-environment.ts'
import { composeArguments } from './instance-execution.mts'
import { managedInstanceCommandArgs, runManagedInstanceCli } from './managed-instance-cli.mts'
import { managedInstanceEnvironment } from './managed-instance-environment.mts'
import { acquireManagedInstanceMutationLock } from './managed-instance-host-lock.mts'
import { managedInstanceDirectory, ownedComposeRows, readManagedInstanceTarget, requireRecoveredBinding, verifyManagedDockerRegistration } from './managed-instance-target.mts'
import { runCancellableProcess } from './scenario-analysis-process.mts'
import startupPolicy from './instance-startup.json' with { type: 'json' }

const execute = promisify(execFile)
const program = resolve(import.meta.dirname, '../../../..')
const help = '用法：hep instance [--repo 数据根] stop <实例>\n停止实例，保留容器、端口与 HOME。'
const format = '{"ID":{{json .ID}},"State":{{json .State}},"Status":{{json .Status}},"Name":{{json .Names}},"Service":{{json (.Label "com.docker.compose.service")}},"ConfigFiles":{{json (.Label "com.docker.compose.project.config_files")}},"WorkingDir":{{json (.Label "com.docker.compose.project.working_dir")}}}'
const settled = new Set(['created', 'dead', 'exited'])
type Target = ReturnType<typeof readManagedInstanceTarget>
type Container = { id: string; state: string; status: string; name: string; service: string; exit_code: number | null }
type Report = {
  name: string; project: unknown; home_volume: string | null; home_preserved: boolean | null
  stopped: boolean | 'unknown'; containers?: Container[]; containers_removed?: boolean; detail?: string
}

class UnconfirmedStop extends Error {
  readonly report: Report
  constructor(report: Report, message = '') {
    super(message)
    this.report = report
  }
}

async function list(args: string[], signal: AbortSignal, timeout: number) {
  try {
    const { stdout } = await execute('docker', args, { signal, encoding: 'utf8', timeout,
      maxBuffer: 8 * 1024 * 1024, env: composeProcessEnvironment() })
    return stdout.trim().split('\n').filter(line => line.trim())
  } catch {
    signal.throwIfAborted()
    return null
  }
}

function container(row: { ID?: string; State?: string; Status?: string; Name?: string; Service?: string }): Container {
  const { ID, State, Status, Name, Service } = row
  if ([ID, State, Status, Name, Service].some(value => typeof value !== 'string')) throw new Error('Docker 容器信息缺失')
  const code = /Exited \((-?\d+)\)/.exec(Status!)
  return { id: ID!, state: State!, status: Status!, name: Name!, service: Service!, exit_code: code ? Number(code[1]) : null }
}

export async function managedInstanceContainers(target: Target, signal: AbortSignal, timeout = 300_000) {
  const rows = await list(['ps', '-a', '--filter', 'label=com.docker.compose.project=' + target.project, '--format', format], signal, timeout)
  if (!rows) return null
  try {
    const records = rows.map(line => JSON.parse(line))
    if (ownedComposeRows(records, target.file, target.dataRoot, target.legacyRoots)) return records.map(container)
  } catch { /* 无法识别状态或归属时报告未知。 */ }
  return null
}

export async function managedInstanceHome(target: Target, signal: AbortSignal, timeout = 300_000) {
  const directory = target.manifest.home_directory
  if (typeof directory === 'string' && directory) {
    return { home_volume: null, home_preserved: lstatSync(directory, { throwIfNoEntry: false })?.isDirectory() ?? false }
  }
  const expected = target.project + '-home'
  const volumes = await list(['volume', 'ls', '--filter', 'label=com.docker.compose.project=' + target.project,
    '--filter', 'label=com.docker.compose.volume=' + expected, '--format', '{{.Name}}'], signal, timeout)
  if (!volumes || volumes.length > 1) return { home_volume: null, home_preserved: null }
  if (!volumes.length) return { home_volume: expected, home_preserved: false }
  return { home_volume: volumes[0], home_preserved: true }
}

async function composeStop(target: Target, signal: AbortSignal) {
  const args = composeArguments({ ...target, environment: {} }, ['stop'])
  const env = composeProcessEnvironment(managedInstanceEnvironment(program, target))
  const result = await runCancellableProcess(['docker', ...args], { signal, env, timeout: 300 }).catch(error => {
    signal.throwIfAborted()
    throw new Error(`停止 ${target.name} 失败（docker compose stop），实例状态未确认：${redactInstanceText((error as Error).message).slice(-400)}`)
  })
  if (result.returncode !== 0) {
    const detail = redactInstanceText((result.stderr || result.stdout).trim()).slice(-400)
    throw new Error(`停止 ${target.name} 失败（docker compose stop 退出码 ${result.returncode}），实例状态未确认：${detail}`)
  }
}

function confirmLifecycle(target: Target) {
  const { directory, manifest, dataRoot } = target
  const registry = new InstanceRegistry(program, dataRoot)
  if (manifest.profile !== 'sdk') {
    const control = manifest.business_control as { runtime_generation?: string } | undefined
    registry.confirm(directory, 'stopped', control?.runtime_generation)
    return
  }
  if (manifest.status !== 'running' && manifest.status !== 'starting') return
  const latest = registry.read(directory)
  if (latest.sdk_operation_id !== manifest.sdk_operation_id || latest.profile !== 'sdk') return
  latest.status = 'stopped'
  const generation = typeof manifest.sdk_operation_id === 'string' ? manifest.sdk_operation_id : undefined
  if (registry.postgres) {
    registry.write(directory, latest, generation)
    return
  }
  const record = join(directory, 'instance.json')
  const file = lstatSync(record)
  if (!file.isFile() || file.nlink !== 1) throw new Error('实例登记已变化，无法确认本次生命周期操作')
  atomicWrite(dataRoot, record, JSON.stringify(latest, null, 2) + '\n')
}

async function stopReport(target: Target, signal: AbortSignal): Promise<Report> {
  const [containers, home] = await Promise.all([managedInstanceContainers(target, signal), managedInstanceHome(target, signal)])
  const metadata = { name: target.name, project: target.manifest.project ?? null, ...home }
  if (!containers) throw new UnconfirmedStop({ ...metadata, stopped: 'unknown',
    detail: 'docker ps 查询失败，无法确认实例是否已停止；不报告停止成功' })
  const report = { ...metadata, containers, containers_removed: !containers.length }
  const running = containers.filter(item => item.state === 'running')
  if (running.length) throw new UnconfirmedStop({ ...report, stopped: false },
    'docker compose stop 返回 0，但以下容器仍在运行：' + running.map(item => item.name).join('、'))
  if (containers.some(item => !settled.has(item.state))) throw new UnconfirmedStop({ ...report, stopped: 'unknown',
    detail: '容器仍处于过渡或未知状态，无法确认实例是否已停止；不报告停止成功' })
  return { ...report, stopped: true }
}

async function stopInstance(dataRoot: string, name: string, evaluation: boolean, expectedSdkOperation: string | undefined, signal: AbortSignal) {
  const release = await acquireManagedInstanceMutationLock(dataRoot, managedInstanceDirectory(dataRoot, name),
    evaluation ? startupPolicy.evaluationQueueSeconds * 1000 : 120_000, signal)
  try {
    const target = readManagedInstanceTarget(program, dataRoot, name, signal)
    requireRecoveredBinding(target.directory, name)
    if (expectedSdkOperation !== undefined && (target.manifest.profile !== 'sdk' || target.manifest.sdk_operation_id !== expectedSdkOperation)) {
      throw new Error('实例已被替换或不属于本次 SDK 执行，未停止当前实例；请核对原操作结果')
    }
    await verifyManagedDockerRegistration(target, signal)
    if (target.manifest.profile !== 'sdk' || target.manifest.sdk_registration_pending !== true) {
      await composeStop(target, signal)
    }
    const report = await stopReport(target, signal)
    signal.throwIfAborted()
    confirmLifecycle(target)
    return report
  } finally { release() }
}

function stopArguments(argv: string[]) {
  const { repo, args } = managedInstanceCommandArgs(argv, 'stop', help)
  if (args.includes('-h') || args.includes('--help')) return null
  const { positionals, values } = parseArgs({ args, allowPositionals: true,
    options: { 'evaluation-cleanup': { type: 'boolean' }, 'expected-sdk-operation-id': { type: 'string' } } })
  if (positionals.length !== 1) throw new Error(help)
  return { repo, name: positionals[0], evaluation: Boolean(values['evaluation-cleanup']), operation: values['expected-sdk-operation-id'] }
}

if (import.meta.main) await runManagedInstanceCli({
  help,
  parse: stopArguments,
  execute: async (dataRoot, options, signal) =>
    JSON.stringify(await stopInstance(dataRoot, options.name, options.evaluation, options.operation, signal)),
  failureReport: error => error instanceof UnconfirmedStop ? JSON.stringify(error.report) : undefined,
})
