import { background } from '@harness-engineering-platform/hep-context/background'

import { PLATFORM_DOMAINS, type PlatformDomain } from '@harness-engineering-platform/hep-context/platform-rpc'

export { PLATFORM_DOMAINS, type PlatformDomain }
export const PLATFORM_EVENT_CURSOR = '__HEP_PLATFORM_EVENT_CURSOR__'
export type PlatformEventCursor = { generation: string; revision: number }
export interface PlatformUpdateSnapshot {
  revision: number
  domains: PlatformDomain[]
  ids: string[]
  connected: boolean
}

type Generation = { subscribe(listener: () => void): () => void }
type UpdateConnection = { generation?: Generation }
type UpdateOptions = { fetch?: typeof globalThis.fetch; retryMs?: number; initialCursor?: PlatformEventCursor }

type EventFrame = { revision: number; domains: PlatformDomain[]; ids: string[]; generation?: string; snapshot?: boolean }

function parseFrame(frame: string): EventFrame | undefined {
  const data = frame.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n')
  if (!data) return
  const value = JSON.parse(data)
  if (!Number.isSafeInteger(value.revision) || !Array.isArray(value.domains) || !Array.isArray(value.ids)) return
  if (!value.domains.every((domain: unknown) => PLATFORM_DOMAINS.includes(domain as PlatformDomain))) return
  if (!value.ids.every((id: unknown) => typeof id === 'string' && /^[A-Za-z0-9_.:-]{1,200}$/.test(id))) return
  return value
}

function receiveFrame(frame: string, receive: (frame: EventFrame) => void) {
  try {
    const value = parseFrame(frame)
    if (value) receive(value)
  } catch {   }
}

async function readFrames(reader: ReadableStreamDefaultReader<Uint8Array>, signal: AbortSignal, receive: (frame: EventFrame) => void) {
  let remaining = ''
  const decoder = new TextDecoder()
  while (!signal.aborted) {
    const chunk = await reader.read()
    if (chunk.done) break
    remaining = (remaining + decoder.decode(chunk.value, { stream: true })).replace(/\r\n/g, '\n')
    let end: number
    while ((end = remaining.indexOf('\n\n')) >= 0) {
      const frame = remaining.slice(0, end)
      remaining = remaining.slice(end + 2)
      receiveFrame(frame, receive)
    }
    if (remaining.length > 64 * 1024) throw new Error('event frame too large')
  }
}

export function createPlatformUpdates(connection: UpdateConnection = {}, options: UpdateOptions = {}) {
  let snapshot: PlatformUpdateSnapshot = { revision: 0, domains: [], ids: [], connected: false }
  const listeners = new Set<() => void>()
  let controller: AbortController | undefined
  let generationDispose: (() => void) | undefined
  let initialCursor = options.initialCursor
  const publish = (domains: readonly PlatformDomain[], ids: readonly string[] = [], connected = snapshot.connected) => {
    snapshot = { revision: snapshot.revision + 1, domains: [...domains], ids: [...ids], connected }
    for (const listener of listeners) listener()
  }
  const receive = (value: EventFrame) => {
    const covered = initialCursor && value.snapshot === true
      && initialCursor.generation === value.generation && initialCursor.revision === value.revision
    const domains = snapshot.connected ? value.domains : covered ? [] : PLATFORM_DOMAINS
    initialCursor = undefined
    publish(domains, value.ids, true)
  }
  const invalidate = (domains: readonly PlatformDomain[] = PLATFORM_DOMAINS, ids: readonly string[] = []) => publish(domains, ids)
  const pause = (ms: number, signal: AbortSignal) => new Promise<void>(resolve => {
    const finish = () => { clearTimeout(timer); signal.removeEventListener('abort', finish); resolve() }
    const timer = setTimeout(finish, ms)
    signal.addEventListener('abort', finish, { once: true })
    if (signal.aborted) finish()
  })
  async function follow(signal: AbortSignal) {
    let retries = 0
    while (!signal.aborted) {
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
      try {
        const response = await (options.fetch ?? globalThis.fetch)('api/harness-platform/events', {
          credentials: 'same-origin', headers: { accept: 'text/event-stream' }, signal,
        })
        if (!response.ok || !response.body || !response.headers.get('content-type')?.startsWith('text/event-stream')) throw new Error('event stream unavailable')
        retries = 0
        reader = response.body.getReader()
        await readFrames(reader, signal, receive)
      } catch {   }
      finally {
        try { await reader?.cancel() } catch {   }
        reader?.releaseLock()
      }
      if (!signal.aborted && snapshot.connected) publish([], [], false)
      if (!signal.aborted) await pause(Math.min((options.retryMs ?? 1000) * 2 ** retries++, 15_000), signal)
    }
  }
  const stop = () => {
    controller?.abort()
    controller = undefined
    generationDispose?.()
    generationDispose = undefined
    if (snapshot.connected) publish([], [], false)
  }
  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener) } },
    invalidate,
    start() {
      if (!controller) {
        controller = new AbortController()
        generationDispose = connection.generation?.subscribe(() => invalidate())
        const signal = controller.signal
        background('订阅平台事件', () => follow(signal), { signal })
      }
      return stop
    },
    stop,
  }
}

export type PlatformUpdates = ReturnType<typeof createPlatformUpdates>
