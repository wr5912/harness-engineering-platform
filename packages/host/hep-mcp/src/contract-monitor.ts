import type { ContractStatus } from '../contracts/contract-catalog.ts'
import type { McpContractStore } from '@harness-engineering-platform/hep-persistence-postgres/mcp-contracts'
import { withHttpClient } from '@harness-engineering-platform/hep-mcp/client-http'
import { contractService, nativeContractCatalog, probeConfiguredMcp, type ContractProbeServer } from './contract-probe.ts'

export async function watchMcpContract(server: any, store: Pick<McpContractStore, 'observe'>,
  signal: AbortSignal, changed: (status: ContractStatus) => void) {
  let refresh: (() => void) | undefined
  let notified = false
  return withHttpClient({ ...server, platformSignal: signal }, async (client, transport) => {
    const capabilities = client.getServerCapabilities()
    if (!(capabilities?.tools?.listChanged || capabilities?.resources?.listChanged) || signal.aborted) return false
    let active: AbortController | undefined
    let lastObservationAt = 0
    const service = contractService(server)
    refresh = () => {
      active?.abort()
      active = new AbortController()
      const attempt = AbortSignal.any([signal, active.signal, AbortSignal.timeout(20_000)])
      const started = Date.now()
      const observedAt = Math.max(started, lastObservationAt + 1)
      lastObservationAt = observedAt
      void nativeContractCatalog(server, client, transport.protocolVersion, attempt).then(async catalog => {
        if (attempt.aborted) return
        const observation = { at: new Date(observedAt).toISOString(), latencyMs: Date.now() - started,
          catalog }
        const result = await store.observe(service, observation)
        if (!attempt.aborted) changed(result)
      }).catch(() => {   })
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
  }, { listChanged: {
    tools: { autoRefresh: false, onChanged },
    resources: { autoRefresh: false, onChanged },
  } })
  function onChanged(error: unknown) {
    if (error || signal.aborted) return
    notified = true
    refresh?.()
  }
}

export function startMcpContractMonitor(readServers: () => readonly ContractProbeServer[],
  store: Pick<McpContractStore, 'observe' | 'pruneProbes'>, changed: () => void, failed: () => void) {
  const lifetime = new AbortController()
  const watchers = new Map<string, { signature: string; controller: AbortController }>()
  const schedule = new Map<string, { at: number; failures: number }>()
  let lastPruned = 0
  let active: AbortController | undefined
  let pending = false
  const synchronizeWatchers = (configured: readonly ContractProbeServer[], configurationChanged: boolean) => {
    const native = new Map(configured.filter(server => server.enabled !== false && server.url && !server.specUrl)
      .map(server => [server.id, { server, signature: JSON.stringify(server) }]))
    for (const [id, watcher] of watchers) {
      if (native.get(id)?.signature === watcher.signature) continue
      watcher.controller.abort()
      watchers.delete(id)
    }
    for (const [id, { server, signature }] of native) {
      if (watchers.has(id) || (!configurationChanged && (schedule.get(id)?.at ?? 0) > Date.now())) continue
      const controller = new AbortController()
      watchers.set(id, { signature, controller })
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
      const configured = readServers()
      synchronizeWatchers(configured, configurationChanged)
      const servers = new Map(configured.map(server => [server.id, server]))
      for (const id of schedule.keys()) if (!servers.has(id)) schedule.delete(id)
      await probeConfiguredMcp(configured, store, undefined, controller.signal,
        server => configurationChanged || (schedule.get(server.id)?.at ?? 0) <= Date.now(),
        (id, status) => {
          if (controller.signal.aborted) return
          const failures = ['unreachable', 'auth_failed', 'protocol_incompatible'].includes(status.state) ? (schedule.get(id)?.failures ?? 0) + 1 : 0
          const interval = failures ? Math.min(300_000, 60_000 * 2 ** (failures - 1))
            : servers.get(id)?.specUrl ? 60_000 : 300_000
          schedule.set(id, { at: Date.now() + interval, failures })
          changed()
        })
      if (!controller.signal.aborted && Date.now() - lastPruned >= 3_600_000) {
        await store.pruneProbes()
        lastPruned = Date.now()
      }
    }).catch(() => {
      if (!controller.signal.aborted) failed()
    }).finally(() => {
      active = undefined
      if (pending) { pending = false; refresh(true) }
    })
  }
  const timer = setInterval(refresh, 15_000)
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
