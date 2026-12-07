/** Web 评测复用官方 SDK 的任务树等待语义；会话、输入与任务归属由原生服务维护。 */
import { runtimeModule } from '../dsh-web/src/resolve-runtime.ts'
import { redactText } from '../../../platform/plugin/src/redact.ts'

export const name = 'harness-evaluation-wait'
export const inject = ['agents', 'connection', 'sessions', 'tools']
export const EVALUATION_WAIT_PATH = '/api/evaluation.wait'
export const EVALUATION_TOOLS_READY_PATH = '/api/evaluation.tools-ready'
const toolReadinessMs = 15_000

export interface EvaluationWaitConnection { baseUrl: string | URL; cookie?: string }

export function validEvaluationToolNames(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && new Set(value).size === value.length
    && value.every(name => typeof name === 'string' && /^mcp__[A-Za-z0-9_-]{1,59}$/.test(name))
}

function publicFailure(error: unknown) {
  const fields = (value: unknown) => {
    const item = value as { code?: unknown; message?: unknown } | null
    const message = typeof item?.message === 'string' ? item.message : String(value)
    return { code: typeof item?.code === 'string' ? item.code
      : ['evaluation-session-not-live', 'evaluation-session-replaced'].includes(message) ? message : 'evaluation-wait-failed', message }
  }
  const cause = error && typeof error === 'object' ? (error as { cause?: unknown }).cause : undefined
  return JSON.parse(redactText(JSON.stringify({ ...fields(error), ...(cause === undefined ? {} : { cause: fields(cause) }) })))
}

/** 完成条件来自原生任务树等待；定期导出仅用于保留超时、取消前的部分证据。 */
export async function waitForSessionTree(connection: EvaluationWaitConnection, sessionId: string, timeoutMs: number,
  signal?: AbortSignal, checkpoint?: () => Promise<void>): Promise<void> {
  const controller = new AbortController()
  const timeout = AbortSignal.timeout(timeoutMs)
  const bounded = AbortSignal.any([controller.signal, timeout, ...(signal ? [signal] : [])])
  const url = new URL(EVALUATION_WAIT_PATH.slice(1), connection.baseUrl)
  url.searchParams.set('sessionId', sessionId)
  let settled = false
  const waiting = (async () => {
    try {
      const response = await fetch(url, { headers: { cookie: connection.cookie ?? '' }, signal: bounded })
      if (!response.ok) {
        let diagnostic
        try {
          const value = (await response.json()).error
          if (value && typeof value === 'object' && typeof value.message === 'string') diagnostic = publicFailure(value)
        } catch { /* 非结构化正文不进入错误或证据。 */ }
        throw Object.assign(new Error('task-tree-wait-failed'), {
          rpc_method: 'evaluation.wait', http_status: response.status,
          error_code: diagnostic?.code ?? 'task-tree-wait-failed',
          ...(diagnostic ? { runtime_diagnostic: diagnostic } : {}),
        })
      }
      const value = await response.json()
      if (value?.settled !== true || value.session_id !== sessionId) throw new Error('task-tree-wait-invalid')
    } catch (error) {
      if (signal?.aborted) throw new Error('case-hard-timeout')
      if (timeout.aborted) throw new Error('task-tree-wait-timeout')
      throw error
    } finally { settled = true }
  })()
  // checkpoint 失败时仍会中止等待；拒绝回执始终由下面的 await 或 catch 消费。
  void waiting.catch(() => {})
  try {
    while (!settled) {
      await checkpoint?.()
      if (!settled) await Promise.race([waiting, new Promise(resolve => setTimeout(resolve, 300))])
    }
    await waiting
  } finally { controller.abort() }
}

/** 只读检查本次评测会话所需的工具注册。 */
export async function waitForSessionTools(connection: EvaluationWaitConnection, sessionId: string, requiredTools: string[],
  timeoutMs: number, signal?: AbortSignal): Promise<void> {
  const timeout = AbortSignal.timeout(Math.min(timeoutMs, toolReadinessMs))
  const bounded = signal ? AbortSignal.any([timeout, signal]) : timeout
  const url = new URL(EVALUATION_TOOLS_READY_PATH.slice(1), connection.baseUrl)
  const failure = (code: string, status?: number) => Object.assign(new Error(code), {
    rpc_method: 'evaluation.tools-ready', error_code: code, ...(status === undefined ? {} : { http_status: status }),
  })
  try {
    const response = await fetch(url, { method: 'POST', headers: { cookie: connection.cookie ?? '', 'content-type': 'application/json' },
      body: JSON.stringify({ session_id: sessionId, required_tools: requiredTools }), signal: bounded })
    if (!response.ok) throw failure(response.status === 408 ? 'evaluation-tools-timeout' : 'evaluation-tools-wait-failed', response.status)
    const value = await response.json()
    if (value?.ready !== true || value.session_id !== sessionId) throw failure('evaluation-tools-wait-invalid', response.status)
  } catch (error) {
    if (signal?.aborted) throw new Error('case-hard-timeout')
    if (timeout.aborted) throw failure('evaluation-tools-timeout')
    if (error instanceof Error && Object.hasOwn(error, 'rpc_method')) throw error
    throw failure('evaluation-tools-wait-failed')
  }
}

async function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted()
  let abort: () => void = () => {}
  try {
    return await Promise.race([work, new Promise<never>((_resolve, reject) => {
      abort = () => reject(signal.reason ?? new Error('evaluation-wait-aborted'))
      signal.addEventListener('abort', abort, { once: true })
      if (signal.aborted) abort()
    })])
  } finally { signal.removeEventListener('abort', abort) }
}

async function liveAgent(ctx: any, sessionId: string, signal: AbortSignal): Promise<any> {
  const agent = ctx.agents?.get(sessionId)
  if (agent) return agent
  // session/create/session/prompt 的成功回执可能先于 Agent 注册发布；等待
  // 这段原生注册窗口，避免把可恢复的启动竞态误报为 task-tree-wait-failed。
  const session = ctx.sessions?.get?.(sessionId)
  if (!session) throw new Error('evaluation-session-not-live')
  while (true) {
    signal.throwIfAborted()
    const current = ctx.agents?.get(sessionId)
    if (current) return current
    if (!ctx.sessions?.get?.(sessionId)) throw new Error('evaluation-session-replaced')
    await abortable(new Promise<void>(resolve => setTimeout(resolve, 25)), signal)
  }
}

/** 与锁定版 SDK session/wait 一致，子任务回报后重新等待根会话和事件序列稳定。 */
export async function waitForEvaluationTree(ctx: any, sessionId: string, signal: AbortSignal): Promise<void> {
  const agent = await liveAgent(ctx, sessionId, signal)
  const assertLive = () => {
    signal.throwIfAborted()
    if (ctx.agents.get(sessionId) !== agent) throw new Error('evaluation-session-replaced')
  }
  while (true) {
    assertLive()
    await abortable(agent.whenIdle(), signal)
    assertLive()
    const idleSeq = agent.session.seq
    const joined = await abortable(Promise.resolve(ctx.get('subagents')?.waitForTreeWork(agent) ?? false), signal)
    assertLive()
    if (!joined && agent.status === 'idle' && agent.session.seq === idleSeq) return
  }
}

async function waitForEvaluationTools(ctx: any, sessionId: string, requiredTools: string[], signal: AbortSignal) {
  const agent = await liveAgent(ctx, sessionId, signal)
  while (true) {
    signal.throwIfAborted()
    if (ctx.agents.get(sessionId) !== agent) throw new Error('evaluation-session-replaced')
    if (requiredTools.every(name => ctx.tools.get(name, agent) !== undefined)) return
    await abortable(new Promise<void>(resolve => setTimeout(resolve, 25)), signal)
  }
}

/** 只归档评测目标在唯一已打开原生命令中收到的 DSH 最终工具回执。 */
export function observeCommandTools(ctx: any, target: string, append: (session: any, type: string, data: unknown) => unknown) {
  type Session = { header: { agentPreset?: string } }
  const active = new WeakMap<Session, Set<string>>()
  const inModelTurn = new WeakSet<Session>()
  ctx.on('session/event', (session: Session, event: {type: string; data: any}) => {
    if (session.header.agentPreset !== target) return
    if (event.type === 'turn/start') { inModelTurn.add(session); return }
    if (event.type === 'turn/end') { inModelTurn.delete(session); return }
    if (event.type === 'command/done') { active.get(session)?.delete(event.data.commandId); return }
    if (event.type !== 'command/run' || event.data.source?.kind !== 'user' || typeof event.data.commandId !== 'string') return
    const commands = active.get(session) ?? new Set<string>()
    commands.add(event.data.commandId)
    active.set(session, commands)
  })
  ctx.on('tools/result', (execution: any, result: any) => {
    const session: Session | undefined = execution.agent?.session
    if (!session || inModelTurn.has(session) || execution.parent || !Array.isArray(result.content)) return
    const commands = active.get(session)
    if (commands?.size !== 1) return
    append(session, 'plugin:hep-evaluation/command-tool-result', {
      command_id: [...commands][0], call_id: execution.callId, name: execution.name,
      is_error: result.isError,
      content: result.content.filter((block: any) => block.type === 'text' && typeof block.text === 'string')
        .map((block: any) => ({ type: 'text', text: redactText(block.text) })),
    })
  })
}

export async function apply(ctx: any): Promise<void> {
  if (process.env.DSH_EVAL_TARGET_PRESET) {
    const native = await runtimeModule('@deepseek-ai/dsh-session', '/opt/dsh/apps/cli/package.json')
    observeCommandTools(ctx, process.env.DSH_EVAL_TARGET_PRESET, native.appendPluginRecord)
  }
  // 认证、Host、Origin 和连接策略继续由原生 connection 处理。
  ctx.connection.fetch.register({
    path: EVALUATION_WAIT_PATH, methods: ['GET'], requestBody: 'buffered',
    fetch: async (request: Request) => {
      const sessionId = new URL(request.url).searchParams.get('sessionId')
      if (!sessionId || sessionId.length > 256) return Response.json({ error: 'invalid-session-id' }, { status: 400 })
      try {
        await waitForEvaluationTree(ctx, sessionId, request.signal)
        return Response.json({ session_id: sessionId, settled: true })
      } catch (error) {
        request.signal.throwIfAborted()
        return Response.json({ error: publicFailure(error) }, { status: 409 })
      }
    },
  })
  ctx.connection.fetch.register({
    path: EVALUATION_TOOLS_READY_PATH, methods: ['POST'], requestBody: 'buffered',
    fetch: async (request: Request) => {
      const body = await request.json().catch(() => null)
      const sessionId = body?.session_id
      if (typeof sessionId !== 'string' || !sessionId || sessionId.length > 256 || !validEvaluationToolNames(body.required_tools)) {
        return Response.json({ error: 'invalid-session-tool-request' }, { status: 400 })
      }
      const timeout = AbortSignal.timeout(toolReadinessMs)
      try {
        await waitForEvaluationTools(ctx, sessionId, body.required_tools, AbortSignal.any([request.signal, timeout]))
        return Response.json({ session_id: sessionId, ready: true }, { headers: { 'Cache-Control': 'no-store' } })
      } catch (error) {
        request.signal.throwIfAborted()
        return timeout.aborted
          ? Response.json({ error: 'evaluation-tools-timeout' }, { status: 408 })
          : Response.json({ error: publicFailure(error) }, { status: 409 })
      }
    },
  })
}
