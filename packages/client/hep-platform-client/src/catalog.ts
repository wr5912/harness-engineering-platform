import type { ClientConnectionRpc } from '@deepseek-ai/dsh-client-connection/client'
import { CHANNEL } from '@harness-engineering-platform/hep-context/platform-rpc'
import type { Inventory } from '@harness-engineering-platform/hep-context/platform-rpc'
import type { PlatformUpdates } from '@harness-engineering-platform/hep-web/realtime'
import { background } from '@harness-engineering-platform/hep-context/background'

export type CatalogSnapshot = {
  status: 'idle' | 'loading' | 'ready' | 'error'
  inventory?: Inventory
  error?: string
}

export function createCatalog(rpc: ClientConnectionRpc, updates?: PlatformUpdates) {
  let snapshot: CatalogSnapshot = { status: 'idle' }
  let inFlight: Promise<void> | undefined
  let pendingUpdate = false
  let disposed = false
  const listeners = new Set<() => void>()
  const publish = (next: CatalogSnapshot) => {
    snapshot = next
    for (const listener of listeners) listener()
  }
  async function read() {
    try {
      const result = await rpc.call(CHANNEL, 'workspace', {}, AbortSignal.timeout(10_000))
      if (disposed) return
      if (result.ok) publish({ status: 'ready', inventory: result.value as Inventory })
      else publish({ status: 'error', inventory: snapshot.inventory, error: result.error.message })
    } catch {
      if (!disposed) publish({ status: 'error', inventory: snapshot.inventory, error: '无法连接资产查询服务，请刷新重试。' })
    }
  }
  const catalog = {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    async refresh() {
      if (disposed) return
      if (!inFlight) {
        inFlight = Promise.resolve().then(read).finally(() => {
          inFlight = undefined
          if (!pendingUpdate || disposed) return
          pendingUpdate = false
          background('catalog/refresh', catalog.refresh)
        })
        publish({ status: 'loading', inventory: snapshot.inventory })
      }
      return inFlight
    },
  }
  const dispose = updates?.subscribe(() => {
    if (!updates.getSnapshot().domains.some(domain => domain === 'catalog' || domain === 'agents')) return
    if (inFlight) pendingUpdate = true
    else background('catalog/refresh', catalog.refresh)
  })
  return { ...catalog, dispose: () => { disposed = true; dispose?.(); listeners.clear() } }
}

export type Catalog = ReturnType<typeof createCatalog>
