import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { platformLifecycleEntry } from './bundle-layout.mts'
import { waitForPlatformModules } from './platform-readiness.mts'
import { setTimeout as delay } from 'node:timers/promises'
import { readInstanceRegistration } from '@harness-engineering-platform/hep-persistence-postgres/instance-registration'
import { workspaceLocalPath } from '../../host/hep-context/contracts/paths.ts'
import { workspaceOwnsCwd } from '../../host/hep-context/contracts/workspace.ts'
import { instanceContainerName, workspaceOwnsInstance } from '../../host/hep-instances/contracts/registration-identity.ts'
import { legacySdkOperationsRelative, sdkOperationPath } from '../../host/hep-instances/contracts/sdk-operation-paths.ts'
import { mcpLocalPath } from '../../host/hep-mcp/contracts/local-state-path.ts'
import { compositionExecutionFileName } from '../../host/hep-mcp/contracts/execution-receipts.ts'
import { processBirth } from '../../host/hep-context/contracts/platform-entry.ts'

export type BusyItem = { kind: string; id: string; state: string }

type ActivityOptions = { programRoot: string; dataRoot: string; clientOnly?: boolean; interruptSessions?: boolean; readTimeoutMs?: number }
type ServiceAddress = { url: string; publicUrl?: string }
type UpdateRpc = Awaited<ReturnType<typeof connectUpdateRpc>>

const json = (path: string) => JSON.parse(readFileSync(path, 'utf8'))
export const nativeUpdateReadTimeoutMs = 120_000

export async function connectUpdateRpc(options: Pick<ActivityOptions, 'dataRoot' | 'readTimeoutMs'>, state: ServiceAddress) {
  const account = json(workspaceLocalPath(options.dataRoot, 'credentials/admin.json'))
  const url = new URL(account.schemaVersion === 2 ? state.url : state.publicUrl ?? state.url)
  const request = { redirect: 'error' as const }
  // 启停通过同步子进程执行，旧连接的关闭事件可能尚未处理；核验不得复用上一进程的连接。
  const headers = { origin: url.origin, connection: 'close' }
  const authenticate = () => fetch(new URL('login', url), { ...request, signal: AbortSignal.timeout(30_000), redirect: 'manual', method: 'POST', headers: { ...headers, 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ username: account.username, password: account.password }) })
  let login = await authenticate()
  // 启动器可先返回 bootstrap；认证路由尚未装载时等待，不把错误凭据当成启动延迟。
  for (let attempt = 0; attempt < 60 && [404, 503].includes(login.status); attempt++) {
    await login.body?.cancel(); await delay(500); login = await authenticate()
  }
  const cookieName = `dsh-auth-${createHash('sha256').update(url.host).digest('base64url')}`
  const cookie = login.headers.getSetCookie().filter(value => value.startsWith(`${cookieName}=`) || value.startsWith('harness_platform_session=') && !/Max-Age=0(?:;|$)/i.test(value)).map(value => value.split(';')[0]).join('; ')
  if (login.status !== 303 || !cookie) throw new Error(`更新前平台认证失败（HTTP ${login.status}），未应用`)
  async function rpc(endpoint: string, payload: object, native = false) {
    const failure = endpoint === 'pluginManager/setPluginEnabled' ? '插件热加载失败' : '更新前只读核对失败'
    const timeout = Math.max(native ? nativeUpdateReadTimeoutMs : 30_000, options.readTimeoutMs ?? 0)
    const response = await fetch(new URL(`${native ? 'api' : 'harness-platform'}/${endpoint}`, url), { ...request, signal: AbortSignal.timeout(timeout), method: 'POST', headers: { ...headers, cookie, 'content-type': 'application/json' }, body: JSON.stringify({ type: 'client-request', rpcId: `platform-update-${randomUUID()}`, method: endpoint, payload }) })
      .catch(error => { throw new Error(`${failure}：${endpoint}（${error.cause?.code ?? error.name}）`) })
    if (!response.ok) throw new Error(`${failure}：${endpoint} HTTP ${response.status}`)
    const value = await response.json() as any
    if (value?.result?.ok !== true) throw new Error(`${failure}：${endpoint}`)
    return value.result.value
  }
  return rpc
}

function verifyEvaluationHistory(dataRoot: string, workspaceId: string, errors: { path?: string; code?: string }[]) {
  for (const error of errors) {
    // 历史 Run 的证据读取失败与进程在途分开核对，避免阻塞修复读取器本身。
    const id = /^evaluation-jobs\/([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.json$/.exec(error.path ?? '')?.[1]
    let finished = false
    try {
      const path = join(workspaceLocalPath(dataRoot, 'evaluation-jobs'), `${id}.json`)
      const job = json(path)
      const birth = Number.isInteger(job.pid) && job.pid > 1 ? processBirth(job.pid) : undefined
      finished = !!id && error.code === 'run_read_failed' && lstatSync(path).isFile() && !lstatSync(path).isSymbolicLink()
        && job.schema_version === undefined && job.job_id === id && job.workspace_id === workspaceId && workspaceOwnsCwd(dataRoot, job.asset_root)
        && ['completed', 'failed', 'cancelled'].includes(job.status) && Number.isInteger(job.pid) && job.pid > 1
        && typeof job.process_start === 'string' && /^\d+$/.test(job.process_start)
        && (!existsSync(`/proc/${job.pid}`) || !!birth && birth !== job.process_start)
    } catch {}
    if (!finished) throw new Error('评测状态存在未核对项，不能判断为空闲')
  }
}

function sessionActivity(options: ActivityOptions, workspaceId: string, sessions: any[]) {
  const busy: BusyItem[] = options.clientOnly ? [{ kind: 'session', id: '*', state: 'client-update-preserved-not-enumerated' }]
    : options.interruptSessions ? [{ kind: 'session', id: '*', state: 'interruption-authorized-not-enumerated' }] : []
  for (const session of sessions) {
    if (typeof session.sessionId !== 'string' || typeof session.running !== 'boolean') throw new Error('会话运行状态缺失，不能判断为空闲')
    if (session.running) busy.push({ kind: 'session', id: session.sessionId, state: 'running' })
    const hint = session.projections?.values?.harnessPlatformAssistant
    // 子会话由 DSH 子代理路由持有，继承的助手投影不是独立管理会话；运行状态仍在上方核对。
    if (hint?.workspace_id !== workspaceId || session.origin === 'subagent') continue
    const counts = [hint.running_proposals, hint.pending_submissions]
    if (!counts.every(value => Number.isInteger(value) && value >= 0)) {
      throw new Error(`管理会话 ${session.sessionId} 缺少在途计数，不能判断为空闲；需明确允许中断会话后再更新`)
    }
    if (counts.some(value => value > 0)) busy.push({ kind: 'assistant', id: session.sessionId, state: 'pending' })
  }
  return busy
}

function evaluationActivity(evaluationRuns: any[]) {
  const busy: BusyItem[] = []
  for (const run of evaluationRuns) {
    const id = run.run_id ?? run.legacy_id ?? run.job_id
    if (typeof id !== 'string' || !['preparing', 'running', 'cancelling', 'unknown', 'completed', 'failed', 'cancelled'].includes(run.status)) throw new Error('评测运行状态不完整，不能判断为空闲')
    if (['preparing', 'running', 'cancelling', 'unknown'].includes(run.status)) busy.push({ kind: 'evaluation', id, state: run.status })
  }
  return busy
}

function sdkWorkerAlive(dataRoot: string, operation: { id: string; worker_pid?: number }) {
  if (!operation.worker_pid) return false
  try {
    const argumentsList = readFileSync(`/proc/${operation.worker_pid}/cmdline`, 'utf8').split('\0')
    return argumentsList.includes(sdkOperationPath(dataRoot, operation.id))
      || argumentsList.includes(join(dataRoot, legacySdkOperationsRelative, operation.id))
  } catch (error) {
    if (['ENOENT', 'ESRCH'].includes((error as NodeJS.ErrnoException).code ?? '')) return false
    throw new Error('未知SDK worker的存活状态无法核对，未应用')
  }
}

async function unknownSdkOperationAlive(options: ActivityOptions, operation: { id: string; instance_id?: string; worker_pid?: number }) {
  const { instance_id: instanceId } = operation
  if (typeof instanceId !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(instanceId)) throw new Error('SDK实例标识无效，未应用')
  const workerAlive = sdkWorkerAlive(options.dataRoot, operation)
  const instance = await readInstanceRegistration(options.programRoot, options.dataRoot, instanceId)
  if (!instance || instance.sdk_operation_id !== operation.id) return workerAlive
  if (!workspaceOwnsInstance(options.dataRoot, instance)) throw new Error('未知SDK实例的工作区归属无法核对，未应用')
  const container = instanceContainerName(instance, instanceId)
  const found = spawnSync('docker', ['container', 'inspect', '--format', '{{json .State.Running}}', container], { encoding: 'utf8', timeout: 10_000 })
  const observed = found.stdout?.trim()
  if (found.error || (found.status === 0 ? !/^(true|false)$/.test(observed ?? '') : !/No such (object|container)/i.test(found.stderr))) {
    throw new Error('未知SDK实例的存活状态无法核对，未应用')
  }
  return workerAlive || (found.status === 0 && observed === 'true')
}

async function sdkActivity(options: ActivityOptions, operations: any[]) {
  const busy: BusyItem[] = []
  for (const operation of operations) {
    if (typeof operation.id !== 'string' || !['starting', 'running', 'stopping', 'completed', 'failed', 'stopped', 'unknown'].includes(operation.status)) throw new Error('SDK任务状态不完整，不能判断为空闲')
    if (['starting', 'running', 'stopping'].includes(operation.status)) busy.push({ kind: 'sdk', id: operation.id, state: operation.status })
    if (operation.status === 'unknown' && await unknownSdkOperationAlive(options, operation)) {
      busy.push({ kind: 'sdk', id: operation.id, state: 'unknown-live' })
    }
  }
  return busy
}

async function compositionExecutionActivity(dataRoot: string, workspaceId: string, rpc: UpdateRpc) {
  const busy: BusyItem[] = []
  const directory = mcpLocalPath(dataRoot, 'executions')
  let receipts: string[]
  try { receipts = readdirSync(directory).filter(name => name.endsWith('.json')).sort() }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('组合执行回执目录无法读取，不能判断为空闲')
    receipts = []
  }
  for (const name of receipts) {
    let saved: { execution_id?: string; workspace_id?: string }
    try { saved = json(join(directory, name)) }
    catch { throw new Error('组合执行回执无法读取，不能判断为空闲') }
    if (!saved || saved.workspace_id !== workspaceId || !saved.execution_id
      || ![compositionExecutionFileName(saved.execution_id), `${saved.execution_id}.json`].includes(name)) throw new Error('组合执行回执身份不符，不能判断为空闲')
    // 磁盘running可能来自已退出的旧进程，只以当前服务器的只读核对为准。
    const current = await rpc('mcp/compositionExecution', { execution_id: saved.execution_id })
    if (current?.execution_id !== saved.execution_id || current.workspace_id !== workspaceId || !['running', 'responded', 'unknown'].includes(current.state)) throw new Error('组合执行状态不完整，不能判断为空闲')
    if (current.state === 'running') busy.push({ kind: 'composition', id: saved.execution_id, state: 'running' })
  }
  return busy
}

async function workflowRunActivity(dataRoot: string, rpc: UpdateRpc) {
  const busy: BusyItem[] = []
  const runs = mcpLocalPath(dataRoot, 'runs')
  if (!existsSync(runs)) return busy
  for (const name of readdirSync(runs).filter(name => /^run-[0-9a-f-]{36}\.json$/.test(name))) {
    const saved = json(join(runs, name))
    if (saved.engine !== 'workflow' || !['accepted', 'running'].includes(saved.status)) continue
    const current = await rpc('mcp/compositionRun', { run_id: saved.run_id })
    if (!current || current.run_id !== saved.run_id) throw new Error('工作流运行状态无法核对，未应用')
    if (['accepted', 'running'].includes(current.status)) busy.push({ kind: 'workflow', id: saved.run_id, state: current.status })
  }
  return busy
}

/** 读取已有会话与操作。凭据仅留在本次 HTTP 连接内。 */
export async function readUpdateActivity(options: ActivityOptions, state: ServiceAddress, workspaceId: string, connection?: UpdateRpc): Promise<BusyItem[]> {
  const rpc = connection ?? await connectUpdateRpc(options, state)
  const inventory = await rpc('inventory', {})
  if (inventory?.root !== options.dataRoot || inventory.workspace?.id !== workspaceId || inventory.workspace?.root !== options.dataRoot) throw new Error('在线工作区身份不符，未应用')
  // 仅客户端更新保留所有会话；无需扫描不会阻塞这次更新的历史记录。
  const [sessions, evaluations, operations] = await Promise.all([options.clientOnly || options.interruptSessions ? Promise.resolve({ items: [] }) : rpc('session/list', { args: { _request: {} } }, true), rpc('agents/eval/list', {}), rpc('agents/sdk/list', {})])
  const evaluationRuns = Array.isArray(evaluations?.runs) ? [...evaluations.runs, ...(Array.isArray(evaluations.pending) ? evaluations.pending : [])] : evaluations?.jobs
  if (!Array.isArray(sessions?.items) || !Array.isArray(evaluationRuns) || !Array.isArray(operations)
    || evaluations?.pending !== undefined && !Array.isArray(evaluations.pending)
    || evaluations?.errors !== undefined && !Array.isArray(evaluations.errors)) throw new Error('在途状态响应不完整，不能判断为空闲')
  verifyEvaluationHistory(options.dataRoot, workspaceId, evaluations.errors ?? [])
  return [
    ...sessionActivity(options, workspaceId, sessions.items),
    ...evaluationActivity(evaluationRuns),
    ...await sdkActivity(options, operations),
    ...await compositionExecutionActivity(options.dataRoot, workspaceId, rpc),
    ...await workflowRunActivity(options.dataRoot, rpc),
  ]
}

export async function activationSnapshot(target: { prefix: string; dataRoot: string }, readiness?: { timeoutMs?: number }): Promise<{state: any; sessions: string[]}> {
  const lifecycle = await import(pathToFileURL(platformLifecycleEntry(target.prefix)).href)
  const state = lifecycle.managedState(target.dataRoot, target.prefix)
  if (!state || !lifecycle.ownsPort(state.pid, state.host, state.port)) {
    throw new Error('平台当前不属于目标安装或尚未就绪；未更新')
  }
  if (readiness) {
    const checkProcess = () => {
      const current = lifecycle.managedState(target.dataRoot, target.prefix)
      if (current?.pid !== state.pid || current.birth !== state.birth || current.url !== state.url
        || !lifecycle.ownsPort(state.pid, state.host, state.port)) throw new Error('核对模块就绪时受管平台进程或监听地址已变化')
    }
    await waitForPlatformModules(state.url, checkProcess, readiness.timeoutMs)
  }
  const account = JSON.parse(readFileSync(workspaceLocalPath(target.dataRoot, 'credentials/admin.json'), 'utf8'))
  const headers = { connection: 'close', origin: new URL(state.url).origin, 'content-type': 'application/x-www-form-urlencoded' }
  const login = await fetch(new URL('login', state.url), { method: 'POST', headers, body: new URLSearchParams({ username: account.username, password: account.password }), redirect: 'manual', signal: AbortSignal.timeout(120_000) })
  const cookie = login.headers.getSetCookie().map(value => value.split(';')[0]).join('; ')
  if (login.status !== 303 || !cookie) throw new Error('平台登录核对失败')
  const response = await fetch(new URL('api/session/list', state.url), { method: 'POST', headers: { ...headers, cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'client-request', rpcId: 'deploy-update', method: 'session/list', payload: { args: { _request: {} } } }), signal: AbortSignal.timeout(120_000) })
  const result = await response.json() as any, sessions = result?.result?.value?.items
  if (!response.ok || !result?.result?.ok || !Array.isArray(sessions) || sessions.some((item: any) => item.running)) throw new Error('管理会话仍在运行或状态未知；未更新/重启')
  return { state, sessions: sessions.map((item: any) => item.sessionId) as string[] }
}
