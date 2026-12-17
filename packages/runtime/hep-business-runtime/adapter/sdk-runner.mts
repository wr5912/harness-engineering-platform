/** 容器内真实 SDK 调用程序；SDK stdout 由它自己的管道独占。 */
import { createHash, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { authorizeSdkText, sdkControlStatus, sdkTextMaxOutputBytes, type SdkControlConnection } from './sdk-control-client.mts'
import { assertSdkDirectoryTask, assertSdkPromptSession, consumeSdkDirectoryTask, isSdkDirectoryRead, sdkTaskIdentity, type SdkDirectoryTask, type SdkInput } from './sdk-task.mts'

export type { SdkInput } from './sdk-task.mts'
export type SdkOptions = {
  profile?: string; dshBin?: string; dshHome: string; cwd: string; patches: string[]
  provider: string; model: string; reasoningEffort?: string; initializeTimeoutMs?: number
  moduleLinksPath?: string; task?: SdkDirectoryTask; env?: NodeJS.ProcessEnv; control?: SdkControlConnection
}

/** 子任务回执保留在轨迹；执行终态取本次根会话的最后一个回合。 */
export function sdkRootOutcome(sessionId: string, turns: Array<{ sessionId: string; event: any }>): { status: string; message?: string } {
  const last = turns.findLast(item => item.sessionId === sessionId && item.event.type === 'turn/end')?.event
  if (!last) return { status: 'unknown', message: '未取得根会话的最终回合回执，请核对 Session 记录' }
  if (last.data?.reason?.kind === 'completed') return { status: 'completed' }
  return { status: 'failed', message: last.data?.reason?.error?.message ?? `SDK 根回合结束：${last.data?.reason?.kind ?? 'unknown'}` }
}

/** 完整事件已逐条输出并由原生 Session 持久化；IPC 终态只传摘要。 */
export function sdkCliSummary(result: any): any {
  const { events, ...summary } = result
  return { ...summary, event_count: Array.isArray(events) ? events.length : 0 }
}

type SessionTrace = {
  events: any[]
  turns: Array<{ sessionId: string; event: any }>
  rootSessionObserved: boolean
  finalResponse: string
}

function recordSessionEvent(trace: SessionTrace, root: string, { sessionId, event }: { sessionId: string; event: any }) {
  trace.events.push(event)
  if (event?.type === 'turn/end') trace.turns.push({ sessionId, event })
  if (sessionId !== root) return
  trace.rootSessionObserved = true
  if (event?.type !== 'assistant/message') return
  const content = event.data?.message?.content
  if (typeof content === 'string') trace.finalResponse = content
  else if (Array.isArray(content)) trace.finalResponse = content.filter(part => part.type === 'text').map(part => part.text ?? '').join('')
}

function publishSessionEvent(trace: SessionTrace, sessionId: string, emit: (event: any) => void, notification: any) {
  emit({ type: 'notification', notification })
  if (notification.method === 'session.event') recordSessionEvent(trace, sessionId, notification.params)
}

type SdkRequest = { kind: 'directory'; task: SdkDirectoryTask } | { kind: 'prompt'; message: string; sessionId?: string }

function admitSdkRequest(input: SdkInput, cwd: string, proof?: SdkDirectoryTask): SdkRequest {
  if (!input || typeof input !== 'object') throw new Error('SDK 输入无效')
  if (isSdkDirectoryRead(input)) {
    if (Object.keys(input).length !== 1) throw new Error('SDK 只读 Task 不接受其他操作或会话参数')
    return { kind: 'directory', task: consumeSdkDirectoryTask(proof, cwd) }
  }
  if (proof) throw new Error('SDK 只读 Task 不接受其他操作或会话参数')
  if (typeof input.input !== 'string' || !input.input.trim() || Buffer.byteLength(input.input) > 1024 * 1024) throw new Error('SDK 输入必须为非空文本且不超过 1 MiB')
  const sessionId = input.session_id
  if (sessionId !== undefined && (typeof sessionId !== 'string' || !sessionId.trim() || sessionId.length > 256)) throw new Error('SDK 会话 ID 必须为非空字符串且不超过 256 个字符')
  assertSdkPromptSession(sessionId)
  return { kind: 'prompt', message: input.input, sessionId }
}

async function controlledSdkPrompt(client: any, request: SdkRequest, control: SdkControlConnection,
  signal: AbortSignal, emit: (event: unknown) => void) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(120_000)])
  const receipt = await sdkControlStatus(control, deadline)
  emit({ type: 'sdk-control-ack', sdk_operation_id: receipt.scope.operationId,
    runtime_generation: receipt.scope.runtimeGeneration, binding_digest: receipt.bindingDigest })
  if (!receipt.textSessionId) throw new Error('SDK 控制回执已确认，当前没有可执行的动作授权')
  if (request.kind !== 'prompt' || request.sessionId !== undefined || receipt.inputAuthorized) throw new Error('受控 SDK 仅支持本次新建 Session 的文本输入')
  const sessionId = receipt.textSessionId, binding = { sessionId, bindingDigest: receipt.bindingDigest }
  const inputDigest = 'sha256:' + createHash('sha256').update(request.message).digest('hex')
  await authorizeSdkText(control, binding, { inputDigest }, deadline)
  let text: string | undefined, turns = 0, completed = false
  const stop = () => { void client.close() }
  deadline.addEventListener('abort', stop, { once: true })
  try {
    deadline.throwIfAborted()
    await promptSession(client, sessionId, request.message, notification => {
      if (notification.method !== 'session.event' || notification.params.sessionId !== sessionId) return
      const event = notification.params.event
      if (event?.type === 'turn/end') { turns++; completed = event.data?.reason?.kind === 'completed' }
      if (event?.type === 'assistant/message') text = admittedText(event.data?.message?.content)
    })
  } finally { deadline.removeEventListener('abort', stop) }
  deadline.throwIfAborted()
  if (turns !== 1 || !completed || !text?.trim()) throw new Error('受控 SDK 未取得可发布的单回合文本结果')
  await authorizeSdkText(control, binding, { text }, deadline)
  return { type: 'result', status: 'completed', session_id: sessionId, final_response: '', events: [] }
}

function admittedText(content: unknown): string | undefined {
  if (typeof content === 'string') return Buffer.byteLength(content) <= sdkTextMaxOutputBytes ? content : undefined
  if (!Array.isArray(content) || content.length > 128) return
  let text = '', bytes = 0
  for (const part of content) {
    if (part?.type !== 'text' || typeof part.text !== 'string') return
    bytes += Buffer.byteLength(part.text)
    if (bytes > sdkTextMaxOutputBytes) return
    text += part.text
  }
  return text
}

export async function runSdk(options: SdkOptions, input: SdkInput, emit: (event: any) => void, installAnchor = '/opt/dsh/apps/cli/package.json'): Promise<any> {
  const { task: proof, control, ...clientOptions } = options
  const request = admitSdkRequest(input, options.cwd, proof)
  if (options.moduleLinksPath) {
    const { prepareSdkModuleLinks } = await import('./sdk-module-links.mts')
    prepareSdkModuleLinks(options.moduleLinksPath)
  }
  const inRuntime = createRequire(installAnchor)
  const sdk = await import(pathToFileURL(inRuntime.resolve('@deepseek-ai/dsh-sdk-client')).href)
  const boot = await import(pathToFileURL(inRuntime.resolve('@deepseek-ai/dsh-app-boot')).href)
  if (typeof boot.healProfilesModuleFallback === 'function') {
    await boot.healProfilesModuleFallback({ installAnchor, home: options.dshHome })
  }
  const client = new sdk.HarnessClient({ ...clientOptions, profile: options.profile ?? 'sdk', processCwd: options.cwd })
  const sessionId = request.kind === 'directory' ? request.task.sessionId : request.sessionId ?? `session-${randomUUID()}`
  let stopping = false
  const lifetime = new AbortController()
  const stop = () => {
    stopping = true
    lifetime.abort()
    void client.close().catch(() => {})
  }
  process.once('SIGTERM', stop)
  process.once('SIGINT', stop)
  const trace: SessionTrace = { events: [], turns: [], rootSessionObserved: false, finalResponse: '' }
  try {
    client.start()
    await client.initialize({ cwd: options.cwd, provider: options.provider, model: options.model,
      ...(options.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}) })
    if (control) return await controlledSdkPrompt(client, request, control, lifetime.signal, emit)
    await ordinarySdkRequest(client, request, sessionId, options.cwd, trace, emit)
  } catch (error) {
    if (!stopping) throw error
  } finally {
    lifetime.abort()
    try { await client.close() }
    finally {
      process.removeListener('SIGTERM', stop)
      process.removeListener('SIGINT', stop)
    }
  }
  if (stopping) return { type: 'result', status: 'stopped', message: 'SDK 执行已停止',
    session_id: trace.rootSessionObserved ? sessionId : null, final_response: '', events: trace.events }
  if (request.kind === 'directory') return { type: 'result', status: 'completed', session_id: request.task.sessionId, task: sdkTaskIdentity(request.task), working_directory: request.task.cwd,
    final_response: '', events: trace.events }
  return { type: 'result', ...sdkRootOutcome(sessionId, trace.turns), session_id: sessionId,
    final_response: trace.finalResponse, events: trace.events }
}

async function ordinarySdkRequest(client: any, request: SdkRequest, sessionId: string, cwd: string, trace: SessionTrace, emit: (event: any) => void) {
  emit({ type: 'initialized', session_id: sessionId })
  if (request.kind === 'directory') return readTaskDirectory(client, request.task, cwd, trace)
  if (request.sessionId) {
    await client.resumeSession(sessionId)
    trace.rootSessionObserved = true
  }
  await promptSession(client, sessionId, request.message, notification => publishSessionEvent(trace, sessionId, emit, notification))
}

async function readTaskDirectory(client: { getWorkingDirectory(sessionId: string): Promise<string> }, task: SdkDirectoryTask, cwd: string, trace: SessionTrace) {
  assertSdkDirectoryTask(task, cwd)
  const workingDirectory = await client.getWorkingDirectory(task.sessionId)
  trace.rootSessionObserved = true
  assertSdkDirectoryTask(task, cwd)
  if (workingDirectory !== task.cwd) throw new Error('SDK 原生 Session 的工作目录与 Task 不一致')
}

async function promptSession(client: any, sessionId: string, input: string, observe: (notification: any) => void) {
  const subscription = client.subscribeSessionTree(sessionId)
  const drain = () => {
    for (let notification = subscription.tryNext(); notification; notification = subscription.tryNext()) {
      observe(notification)
    }
  }
  const timer = setInterval(drain, 100)
  try {
    await client.prompt(sessionId, [{ type: 'text', text: input }])
    await client.request('session/wait', { sessionId })
  } finally { clearInterval(timer); drain(); subscription.close() }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const emit = (event: any) => process.stdout.write(JSON.stringify(event) + '\n')
  try {
    const options = JSON.parse(readFileSync(process.argv[2], 'utf8'))
    const input = JSON.parse(readFileSync(process.argv[3], 'utf8'))
    const result = await runSdk(options, input, emit)
    emit(sdkCliSummary(result))
    if (result.status !== 'completed') process.exitCode = 1
  } catch (error) {
    // SDK 错误可能带 stderr 尾部；上层仍须使用现有凭据脱敏器。
    emit({ type: 'error', status: 'failed', message: error instanceof Error ? error.message : String(error) })
    process.exitCode = 1
  }
}
