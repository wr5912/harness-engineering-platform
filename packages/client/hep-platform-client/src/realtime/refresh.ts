import { useEffect, useRef } from 'react'
import { background } from '@harness-engineering-platform/hep-context/background'

export function useQueuedRefresh(active: boolean, read: () => Promise<unknown>, scope = '') {
  const current = useRef({ active, read })
  current.current = { active, read }
  const queue = useRef({ pending: false, running: false, mounted: true, scope })
  if (queue.current.scope !== scope) {
    queue.current.mounted = false
    queue.current = { pending: false, running: false, mounted: true, scope }
  }
  async function refresh() {
    const state = queue.current
    state.pending = true
    if (state.running || !current.current.active || !state.mounted) return
    state.running = true
    try {
      while (state.pending && current.current.active && state.mounted) {
        state.pending = false
        await current.current.read()
      }
    } finally { state.running = false }
  }
  useEffect(() => {
    const state = queue.current
    state.mounted = true
    return () => { state.mounted = false }
  }, [scope])
  useEffect(() => { if (active && queue.current.pending) background('realtime/refresh/refresh', refresh) }, [active])
  return refresh
}
