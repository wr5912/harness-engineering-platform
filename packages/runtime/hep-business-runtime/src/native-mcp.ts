import { realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import type { Context, Fiber } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { McpClientHost, McpConnectionStatusHandle } from '@deepseek-ai/dsh-mcp-client'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'

export interface NativeMcpBinding {
  serverName: string
  url: string
  credential: string
  expiresAt: number
}

type NativeClient = { McpClientHost: typeof McpClientHost }
type Slot = { expiresAt: number; fiber?: Fiber; status?: McpConnectionStatusHandle }
type ReadBindings = (signal: AbortSignal) => Promise<readonly NativeMcpBinding[]>

export async function loadNativeMcpClient(entry = process.argv[1]): Promise<NativeClient> {
  if (!entry) throw new Error('当前 DSH 宿主缺少原生 MCP 装载入口')
  return import(pathToFileURL(createRequire(realpathSync(entry)).resolve('@deepseek-ai/dsh-mcp-client')).href)
}

const credentialRef = 'HEP_BUSINESS_MCP_SESSION'

async function disposeFiber(slot: Slot) {
  const fiber = slot.fiber
  slot.fiber = undefined
  slot.status = undefined
  await fiber?.dispose()
}

async function mountOne(agent: Agent, slot: Slot, binding: NativeMcpBinding, native: NativeClient, signal: AbortSignal) {
  const { serverName, url, credential } = binding
  const fiber = slot.fiber = agent.ctx.isolate('credentials').isolate('mcpResources').isolate('mcpClientHost').plugin({
    name: 'hep-native-mcp-session-binding',
    apply(ctx: Context) {
      ctx.provide('credentials', { async resolve(ref: string) {
        return ref === credentialRef ? { value: credential } : undefined
      } } as Context['credentials'])
    },
  })
  // Cordis 在提供方激活后才向原生客户端公开该会话的凭据服务。
  await fiber.await()
  signal.throwIfAborted()
  if (slot.fiber !== fiber) throw new Error('业务 Session MCP 授权已撤销')
  const host = new native.McpClientHost(fiber.ctx)
  const server = host.mount(host.validate({
    transport: 'streamable-http', serverName, url,
    headers: { Authorization: `Bearer \${credential:${credentialRef}}` },
    expandTemplates: true, failOnStartupError: false, startupTimeoutMs: 2000,
  }, [serverName]))
  fiber.ctx.effect(() => async () => { await server.dispose() })
  slot.status = await server.ready
  signal.throwIfAborted()
  const status = slot.status?.current()
  if (status?.state === 'connected') return true
  if (status?.state !== 'connecting' && status?.state !== 'reconnecting') throw new Error('原生业务 MCP 未完成装载')
  return false
}

function mountBindings(agent: Agent, slots: Slot[], approved: readonly NativeMcpBinding[],
  native: NativeClient, active: AbortSignal, now: () => number) {
  return Promise.all(approved.map(async (binding, index) => {
    const slot = slots[index]!
    try {
      const { serverName, credential, expiresAt } = binding
      const url = new URL(binding.url)
      if (!/^[A-Za-z0-9_-]{1,32}$/.test(serverName) || !credential || !Number.isSafeInteger(expiresAt) || expiresAt <= now()
        || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash
        || !/\/mcp\/business\/groups\/[A-Za-z0-9_-]{1,32}\/v2$/.test(url.pathname)) throw new Error('业务 MCP 装载绑定无效')
      if (!await mountOne(agent, slot, binding, native, active)) return binding.serverName
    } catch {
      await disposeFiber(slot)
      return binding.serverName
    }
  }))
}

export function createNativeMcpSessions(loadClient = loadNativeMcpClient, now = Date.now) {
  const sessions = new Map<Agent, Slot[]>()
  const pending = new Map<Agent, { controller: AbortController; task: Promise<string[]> }>()
  const tracked = new WeakSet<Agent>()
  const lifetime = new AbortController()
  async function release(agent: Agent, slots: Slot[]) {
    if (sessions.get(agent) === slots) sessions.delete(agent)
    await Promise.all(slots.map(disposeFiber))
  }
  async function unmount(agent: Agent) {
    const refresh = pending.get(agent)
    pending.delete(agent)
    refresh?.controller.abort()
    const slots = sessions.get(agent)
    if (slots) await release(agent, slots)
  }
  function track(agent: Agent) {
    if (tracked.has(agent)) return
    tracked.add(agent)
    agent.ctx.effect(() => () => unmount(agent))
  }
  async function mount(agent: Agent, bindings: readonly NativeMcpBinding[], signal: AbortSignal): Promise<string[]> {
    const active = AbortSignal.any([signal, lifetime.signal])
    active.throwIfAborted()
    if (!bindings.length) return []
    if (sessions.has(agent)) throw new Error('业务 Session 已装载原生 MCP 客户端')
    if (new Set(bindings.map(row => row.serverName)).size !== bindings.length) throw new Error('业务 MCP 命名空间重复')
    const approved = bindings.map(binding => Object.freeze({ ...binding }))
    const slots = approved.map(({ expiresAt }) => ({ expiresAt }))
    track(agent)
    sessions.set(agent, slots)
    try {
      const native = await loadClient()
      active.throwIfAborted()
      const failed = await mountBindings(agent, slots, approved, native, active, now)
      active.throwIfAborted()
      return failed.filter((server): server is string => server !== undefined)
    } catch (error) {
      await release(agent, slots)
      throw error
    }
  }

  return {
    mount,
    async refresh(agent: Agent, readBindings: ReadBindings | undefined, signal: AbortSignal): Promise<string[]> {
      if (!readBindings) {
        await unmount(agent)
        return []
      }
      const existing = pending.get(agent)
      if (existing) return existing.task
      const slots = sessions.get(agent)
      if (slots?.every(slot => slot.expiresAt > now())) return []

      const controller = new AbortController()
      const active = AbortSignal.any([signal, lifetime.signal, controller.signal])
      active.throwIfAborted()
      track(agent)
      const task = Promise.resolve().then(async () => {
        if (slots) await release(agent, slots)
        active.throwIfAborted()
        const bindings = await readBindings(active)
        active.throwIfAborted()
        return mount(agent, bindings, active)
      }).finally(() => {
        if (pending.get(agent)?.task === task) pending.delete(agent)
      })
      pending.set(agent, { controller, task })
      return task
    },
    owns(agent: Agent, name: string, definition: ToolDefinition | undefined): boolean {
      return !!definition && !lifetime.signal.aborted && Boolean(sessions.get(agent)?.some(slot =>
        slot.fiber && slot.expiresAt > now() && name === definition.name
        && slot.status?.current().state === 'connected' && slot.status.registers(definition)))
    },
    async dispose() {
      lifetime.abort()
      await Promise.all([...new Set([...sessions.keys(), ...pending.keys()])].map(unmount))
    },
  }
}

export type NativeMcpSessions = ReturnType<typeof createNativeMcpSessions>
