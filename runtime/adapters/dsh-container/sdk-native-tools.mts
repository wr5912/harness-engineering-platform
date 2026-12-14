import { createHash, randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import type { Context } from '@deepseek-ai/cordis'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import type { ToolDefinition, ToolExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import type { bindPtcRootRegistry, RuntimeHost } from '@harness-engineering-platform/hep-business-control-client/dsh-adapter'
import { invokeSdkTool, listSdkTools, sdkControlStatus, type SdkControlConnection, type SdkControlStatus, type SdkToolDefinition } from './sdk-control-client.mts'
import { installSdkPtcRuntime } from './sdk-ptc-runtime.mts'
import type { SdkNativeModelGate } from './sdk-text-model-guard.mts'

type Agent = NonNullable<ToolExecution['agent']>
type Binding = Pick<SdkControlStatus, 'scope' | 'bindingDigest'>
type ApprovedResult = { value: unknown; content: ToolExecutionResult['content'] }
type Call = Parameters<SdkNativeModelGate['acceptCalls']>[1][number] & {
  token?: symbol
  approved?: ApprovedResult
  committed?: { isError: boolean; content: ToolExecutionResult['content'] }
}
type PtcRuntime = Awaited<ReturnType<typeof installSdkPtcRuntime>>
type MountedTools = { agent: Agent; definitions: Map<string, ToolDefinition>; calls: Map<string, Call>; children: WeakMap<symbol, Call>;
  signal: AbortSignal; ptc?: PtcRuntime }
type ExecutionRef = Parameters<NonNullable<RuntimeHost['ptcRoot']>['witness']>[0]
type SdkToolResult = NonNullable<ReturnType<SdkNativeModelGate['toolResult']>>
type NativeDefinitionOptions = Pick<SdkToolDefinition, 'description' | 'inputSchema' | 'outputSchema'> & {
  name: string; rawName: string
  call(args: Record<string, unknown>, exec: ToolExecution): Promise<unknown>
}
const denied = '本次业务工具未获授权'
const unavailable = () => new Error('SDK 原生工具与当前会话绑定不一致')
const deniedContent = () => [{ type: 'text' as const, text: denied }]
const ptcRootName = 'run_code'

function sdkToolName(groupId: string, toolName: string) {
  const name = `mcp__${groupId}__${toolName}`, normalized = name.replace(/[^A-Za-z0-9_-]/g, '_')
  if (name === normalized && name.length <= 64) return name
  const digest = createHash('sha256').update(`${groupId}\0${toolName}`).digest('hex').slice(0, 12)
  return `${normalized.slice(0, 51)}_${digest}`
}

async function nativePackages() {
  const entry = process.argv[1]
  if (!entry) throw unavailable()
  const fromCli = createRequire(realpathSync(entry))
  const url = (specifier: string) => pathToFileURL(fromCli.resolve(specifier)).href
  const [mcp, llm, tools] = await Promise.all([
    import(url('@deepseek-ai/dsh-mcp-client')) as Promise<{ createMcpToolDefinition(ctx: Context, options: NativeDefinitionOptions): ToolDefinition }>,
    import(url('@deepseek-ai/dsh-llm')) as Promise<typeof import('@deepseek-ai/dsh-llm')>,
    import(url('@deepseek-ai/dsh-tools')) as Promise<typeof import('@deepseek-ai/dsh-tools')>,
  ])
  if (typeof mcp.createMcpToolDefinition !== 'function' || typeof llm.isAgentLoopRequest !== 'function'
    || typeof llm.BlockAssembler !== 'function') throw unavailable()
  return { createDefinition: mcp.createMcpToolDefinition, llm, projectToolSchema: tools.projectToolSchema }
}

function visibleToolsMatch(ctx: Context, state: MountedTools) {
  const visible = state.ptc ? state.ptc.registry.bindings(state.agent) : ctx.tools.getAll(state.agent)
  return !state.signal.aborted && visible.length === state.definitions.size && visible.every(tool => state.definitions.get(tool.name) === tool)
}

function modelCall(state: MountedTools, exec: ExecutionRef) {
  if (exec.parent !== undefined || !exec.callId || exec.rootCallId !== exec.callId) return
  const call = state.calls.get(exec.callId)
  if (call?.name === exec.name && isDeepStrictEqual(call.arguments, exec.arguments)) return call
}

function executableCall(ctx: Context, state: MountedTools | undefined, exec: ExecutionRef) {
  if (!state || exec.agent !== state.agent || exec.signal.aborted || !exec.toolStep
    || typeof exec.token !== 'symbol' || !exec.callId || !visibleToolsMatch(ctx, state)) return false
  if (exec.name === ptcRootName) return exec.parent === undefined && !!state.ptc && exec.definition === state.ptc.registry.get(ptcRootName)
  const definition = state.definitions.get(exec.name)
  if (!definition || exec.definition !== definition) return false
  if (exec.parent === undefined) return state.ptc === undefined
  const root = state.ptc?.parent(exec)
  return !!root?.callId && state.calls.get(root.callId)?.token === root.token
}

function matchedCall(ctx: Context, state: MountedTools | undefined, exec: ExecutionRef) {
  if (!state || !executableCall(ctx, state, exec)) return
  const call = exec.parent === undefined ? modelCall(state, exec) : state.children.get(exec.token)
  if (call && call.id === exec.callId && call.name === exec.name && isDeepStrictEqual(call.arguments, exec.arguments)) return call
}

function retainToolResult(definition: ToolDefinition, currentCall: (exec: ToolExecution) => Call | undefined) {
  const { execute, projectContent, output } = definition
  definition.execute = async (args, exec) => {
    try {
      const value = await execute(args, exec)
      const call = currentCall(exec)
      if (!call || call.token !== exec.token) throw unavailable()
      call.approved = { value: structuredClone(value), content: structuredClone(output.render(args, value as Parameters<typeof output.render>[1])) }
      return value
    } catch {
      throw new Error(denied)
    }
  }
  definition.projectContent = (exec, result) => {
    const approved = currentCall(exec)?.approved
    if (!approved || result.isError || !isDeepStrictEqual(approved.value, result.value) || !isDeepStrictEqual(approved.content, result.content)) return
    const content = projectContent?.(exec, result)
    if (content) approved.content = structuredClone(content)
    return content
  }
  definition.finalizeContent = (exec, result) => {
    const call = currentCall(exec)
    if (!call || call.token !== exec.token || !matchesOutcome(call, result)) return deniedContent()
  }
}

function matchesOutcome(call: Call, result: Readonly<ToolExecutionResult>) {
  const { committed } = call
  return committed !== undefined && !result.additionalContexts?.length && result.isError === committed.isError
    && isDeepStrictEqual(result.content, committed.content)
    && (result.isError || !!call.approved && isDeepStrictEqual(result.value, call.approved.value))
}

function sameResult(approved: ApprovedResult | undefined, result: Readonly<ToolExecutionResult>) {
  return approved !== undefined && !result.isError && !result.additionalContexts?.length && result.meta === undefined && !result.concludesTurn
    && isDeepStrictEqual(approved.value, result.value) && isDeepStrictEqual(approved.content, result.content)
}

function registerOutcome(ctx: Context, mounted: () => MountedTools | undefined) {
  const finalized = new WeakMap<symbol, SdkToolResult>()
  const offPost = ctx.on('tools/post-execute', async (exec, result, next) => {
    const state = mounted(), call = matchedCall(ctx, state, exec)
    if (exec.agent !== state?.agent) return next()
    const policy = await next()
    const approved = exec.name === ptcRootName ? state?.ptc?.approvedResult(exec) : call?.approved
    const detached = !call || call.token !== exec.token || !sameResult(approved, result)
      || policy.kind === 'block' || Boolean(policy.additionalContexts?.length)
      || Object.hasOwn(policy, 'content') || Object.hasOwn(policy, 'value')
    const content = detached ? deniedContent() : result.content
    if (call?.token === exec.token) {
      if (!detached) call.approved = approved
      call.committed = { isError: detached, content: structuredClone(content) }
    }
    return detached ? { kind: 'block', feedback: content } : { kind: 'accept' }
  }, { prepend: true })
  const offResult = ctx.on('tools/result', (exec, result) => {
    if (exec.parent !== undefined) return
    const call = matchedCall(ctx, mounted(), exec)
    if (call?.token !== exec.token || !matchesOutcome(call, result)) return
    finalized.set(exec.token, { name: exec.name, isError: result.isError, content: result.content })
  })
  return { finalized, dispose: () => { offResult(); offPost() } }
}

type NativeOptions = { publishedTools: boolean; bindPtc?: typeof bindPtcRootRegistry }
type CurrentTools = () => MountedTools | undefined

function createModelGate(ctx: Context, { llm, projectToolSchema }: Awaited<ReturnType<typeof nativePackages>>, current: CurrentTools,
  finalized: WeakMap<symbol, SdkToolResult>): SdkNativeModelGate {
  return {
    isLoopRequest: request => llm.isAgentLoopRequest(request as GenerateOptions),
    createAssembler: () => new llm.BlockAssembler(),
    toolSchemas(sessionId) {
      const state = current()
      if (state?.agent.session.id !== sessionId || !visibleToolsMatch(ctx, state)) return
      return ctx.tools.getAll(state.agent).map(tool => projectToolSchema(tool, false))
    },
    acceptCalls(sessionId, calls) {
      const state = current()
      if (!state || state.agent.session.id !== sessionId || !visibleToolsMatch(ctx, state)) throw unavailable()
      const pending = new Map(calls.map(call => [call.id, structuredClone(call)]))
      if (pending.size !== calls.length || calls.some(call => state.calls.has(call.id)
        || (state.ptc ? call.name !== ptcRootName : !state.definitions.has(call.name)))) throw unavailable()
      for (const [id, call] of pending) state.calls.set(id, call)
    },
    toolResult(sessionId, callId) {
      const state = current()
      const token = state?.agent.session.id === sessionId ? state.calls.get(callId)?.token : undefined
      return token === undefined ? undefined : finalized.get(token)
    },
  }
}

function inspectExecution(ctx: Context, state: MountedTools | undefined, exec: ExecutionRef, signal: AbortSignal) {
  signal.throwIfAborted()
  if (!state || !executableCall(ctx, state, exec)) throw unavailable()
  if (exec.parent === undefined) {
    const call = modelCall(state, exec)
    if (!call || call.token !== undefined) throw unavailable()
    return
  }
  if (!exec.callId || state.children.has(exec.token) || !isArguments(exec.arguments)) throw unavailable()
  state.children.set(exec.token, { id: exec.callId, name: exec.name, arguments: structuredClone(exec.arguments) })
}

function isArguments(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function ptcAuthority(ctx: Context, current: CurrentTools): NonNullable<RuntimeHost['ptcRoot']> {
  return {
    witness: exec => current()?.ptc?.control.witness(exec),
    async authorize(exec, dispatch) {
      const state = current(), call = matchedCall(ctx, state, exec)
      if (!state?.ptc || !call || call.token !== undefined || exec.name !== ptcRootName) throw unavailable()
      call.token = exec.token
      return state.ptc.control.authorize(exec, dispatch)
    },
  }
}

function registerAgentTools(ctx: Context, state: MountedTools, routes: readonly SdkToolDefinition[],
  createDefinition: Awaited<ReturnType<typeof nativePackages>>['createDefinition'], connection: SdkControlConnection,
  binding: { sessionId: string; bindingDigest: string }, current: CurrentTools, onDispose: () => void) {
  const { agent, signal } = state
  const currentCall = (exec: ToolExecution) => matchedCall(ctx, current(), exec)
  return agent.ctx.effect(function* () {
    yield () => { onDispose(); return state.ptc?.dispose() }
    yield agent.ctx.tools.restrict({ allow: [] })
    if (state.ptc) yield state.ptc.registry.mountRoot()
    const existing = state.ptc ? state.ptc.registry.bindings(agent) : ctx.tools.getAll(agent)
    if (existing.length) throw unavailable()
    for (const route of routes) {
      const name = sdkToolName(route.groupId, route.toolName)
      const definition = createDefinition(agent.ctx, {
        name, rawName: route.toolName, description: route.description, inputSchema: route.inputSchema, outputSchema: route.outputSchema,
        async call(args, exec) {
          const call = currentCall(exec)
          if (!call || call.token !== undefined) throw unavailable()
          call.token = exec.token
          const active = AbortSignal.any([signal, exec.signal])
          return invokeSdkTool(connection, binding, {
            actionId: randomUUID(), groupId: route.groupId, toolName: route.toolName, revision: route.revision, arguments: args,
          }, active)
        },
      })
      retainToolResult(definition, currentCall)
      yield agent.ctx.tools.register(definition)
      state.definitions.set(name, definition)
    }
  }, 'SDK 原生工具的当前会话作用域')
}

export async function installSdkNativeTools(ctx: Context, connection: SdkControlConnection, binding: Binding, lifetime: AbortSignal, options: NativeOptions) {
  const packages = await nativePackages()
  const { createDefinition } = packages
  lifetime.throwIfAborted()
  let mounted: MountedTools | undefined
  let mounting = false
  let stopScope: (() => Promise<void>) | undefined
  const current = () => mounted
  const outcome = registerOutcome(ctx, current)

  async function mountAgent(agent: Agent, signal: AbortSignal) {
    const sessionId = agent.session.id
    const status = await sdkControlStatus(connection, signal)
    if (!status.inputAuthorized || status.textSessionId !== sessionId || status.bindingDigest !== binding.bindingDigest
      || !isDeepStrictEqual(status.scope, binding.scope)) throw unavailable()
    const selector = { sessionId, bindingDigest: binding.bindingDigest }
    const routes = options.publishedTools ? await listSdkTools(connection, selector, signal) : []
    signal.throwIfAborted()
    const state: MountedTools = { agent, definitions: new Map(), calls: new Map(), children: new WeakMap(), signal }
    if (options.bindPtc && status.ptcAvailable) {
      state.ptc = await installSdkPtcRuntime(agent.ctx, connection, selector, options.bindPtc, exec =>
        exec.name === ptcRootName && exec.agent === agent && visibleToolsMatch(ctx, state) && !!modelCall(state, exec), signal)
    }
    try {
      signal.throwIfAborted()
      mounted = state
      stopScope = registerAgentTools(ctx, state, routes, createDefinition, connection, selector, current, () => {
        if (mounted === state) mounted = undefined
      })
    } catch (error) {
      if (mounted === state) mounted = undefined
      await state.ptc?.dispose()
      throw error
    }
  }

  const offAgent = ctx.on('agent/created', async ({ agent, source, signal }) => {
    if (mounting || mounted || source !== 'startup' || agent.session.header.parentSession !== undefined) throw unavailable()
    mounting = true
    try { await mountAgent(agent, signal ? AbortSignal.any([signal, lifetime]) : lifetime) }
    finally { mounting = false }
  })
  return {
    model: createModelGate(ctx, packages, current, outcome.finalized),
    modelMode: () => mounted?.ptc ? 'ptc' as const : options.publishedTools ? 'native' as const : 'text' as const,
    ptcRoot: ptcAuthority(ctx, current),
    inspect: (exec: ExecutionRef, signal: AbortSignal) => inspectExecution(ctx, mounted, exec, signal),
    dispose() {
      offAgent()
      outcome.dispose()
      return stopScope?.()
    },
  }
}
