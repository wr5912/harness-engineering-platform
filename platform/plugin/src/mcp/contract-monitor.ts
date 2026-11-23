import { mcpContract, type ContractStatus } from '../../../mcp/contracts.mts'
import type { McpContractStore } from '../../../store/mcp-contracts.mts'
import { DiscoveryBudget, MAX_CATALOG_ITEMS } from '../../../../plugins/mcp-manager/limits.ts'
import { withHttpClient } from './client-http.ts'
import { contractService, probeConfiguredMcp } from './contract-probe.ts'
import { McpConfigStore } from './store.ts'

export async function watchMcpContract(server: any, store: Pick<McpContractStore, 'observe'>,
  signal: AbortSignal, changed: (status: ContractStatus) => void) {
  let refresh: (() => void) | undefined
  let notified = false
  return withHttpClient({ ...server, platformSignal: signal }, async (client, transport) => {
    if (!client.getServerCapabilities()?.tools?.listChanged || signal.aborted) return false
    let active: AbortController | undefined
    let lastObservationAt = 0
    const service = contractService(server)
    refresh = () => {
      active?.abort()
      active = new AbortController()
      const attempt = AbortSignal.any([signal, active.signal])
      const started = Date.now()
      const observedAt = Math.max(started, lastObservationAt + 1)
      lastObservationAt = observedAt
      void client.listTools(undefined, { signal: attempt, cacheMode: 'refresh' }).then(async ({ tools }) => {
        if (attempt.aborted || tools.length > MAX_CATALOG_ITEMS) return
        const budget = new DiscoveryBudget('MCP 合同工具目录')
        for (const tool of tools) budget.value(tool, tool.name)
        const observation = { at: new Date(observedAt).toISOString(), latencyMs: Date.now() - started,
          catalog: mcpContract(tools, transport.protocolVersion) }
        const result = await store.observe(service, observation)
        if (!attempt.aborted) changed(result)
      }).catch(() => { /* 定时探测保留后续的刷新机会。 */ })
    }
    if (notified) refresh()
    await new Promise<void>(resolve => {
      const finish = () => {
        active?.abort()
        refresh = undefined
        signal.removeEventListener('abort', finish)
        resolve()
      }
      signal.addEventListener('abort', finish, { once: true })
      client.onclose = finish
    })
    return true
  }, { listChanged: { tools: { autoRefresh: false, onChanged(error) {
    if (error || signal.aborted) return
    notified = true
    refresh?.()
  } } } })
}

export function startMcpContractMonitor(dataRoot: string, store: McpContractStore, changed: () => void, failed: () => void) {
  const settings = new McpConfigStore(dataRoot, () => {})
  const lifetime = new AbortController()
  const watchers = new Map<string, { signature: string; controller: AbortController }>()
  let active: AbortController | undefined
  let pending = false
  const synchronizeWatchers = () => {
    const { servers } = settings.view().value
    const native = new Map(servers.filter(server => server.enabled !== false && server.url && !server.specUrl)
      .map(server => [server.id, { server, signature: JSON.stringify(server) }]))
    for (const [id, watcher] of watchers) {
      if (native.get(id)?.signature === watcher.signature) continue
      watcher.controller.abort()
      watchers.delete(id)
    }
    for (const [id, { server, signature }] of native) {
      if (watchers.has(id)) continue
      const controller = new AbortController()
      watchers.set(id, { signature, controller })
      // SDK 仅在服务声明 listChanged 时保持通知会话。
      const disconnected = () => {
        if (watchers.get(id)?.controller === controller) watchers.delete(id)
      }
      void watchMcpContract(server, store, controller.signal, changed).then(watched => {
        if (watched) disconnected()
      }, disconnected)
    }
  }
  const refresh = (configurationChanged = false) => {
    if (lifetime.signal.aborted) return
    if (active) {
      pending ||= configurationChanged
      if (configurationChanged) active.abort()
      return
    }
    const controller = new AbortController()
    active = controller
    Promise.resolve().then(async () => {
      synchronizeWatchers()
      const results = await probeConfiguredMcp(dataRoot, store, undefined, controller.signal)
      if (results.length && !controller.signal.aborted) changed()
      if (!controller.signal.aborted) await store.pruneProbes()
    }).catch(() => {
      if (!controller.signal.aborted) failed()
    }).finally(() => {
      active = undefined
      if (pending) { pending = false; refresh() }
    })
  }
  const timer = setInterval(refresh, 300_000)
  timer.unref()
  refresh()
  return { refresh: () => refresh(true), stop() {
    lifetime.abort()
    active?.abort()
    clearInterval(timer)
    for (const watcher of watchers.values()) watcher.controller.abort()
    watchers.clear()
  } }
}
