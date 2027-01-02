import type { TestContext } from 'node:test'

export const cancelResilienceFixture = 'hep:cancel-resilience-fixture'

// 只记录固定阶段名与单调时刻。测试的 TAP 结果仍由 node:test 判定。
export function resilienceTrace() {
  const start = performance.now()
  return (step: string, elapsedMs?: number) => {
    console.error('hep-resilience-step ' + JSON.stringify({
      step, atMs: Math.round(performance.now() - start), ...(elapsedMs === undefined ? {} : { elapsedMs }),
    }))
  }
}
export function resilienceFixture(t: TestContext) {
  const trace = resilienceTrace()
  const cancellation = new AbortController()
  const cancel = (message: unknown) => {
    if (message === cancelResilienceFixture) cancellation.abort(Error('故障验收已取消'))
  }
  const disconnect = () => cancellation.abort(Error('故障验收执行器已断开'))
  process.on('message', cancel)
  process.once('disconnect', disconnect)
  if (process.connected === false) disconnect()
  t.after(() => {
    process.off('message', cancel)
    process.off('disconnect', disconnect)
  })
  const signal = cancellation.signal
  return {
    signal, trace,
    mark(step: string, elapsedMs?: number) {
      signal.throwIfAborted()
      trace(step, elapsedMs)
    },
    registerCleanup(cleanup: () => unknown | Promise<unknown>) {
      t.after(async () => {
        trace('cleanup')
        await cleanup()
        trace('cleanup-complete')
      })
    },
  }
}

export function nativeAssistantReply(page: { records: Array<{ event: { type: string; data: unknown } }> }, expected: string) {
  return page.records.some(({ event }) => {
    if (event.type !== 'assistant/message') return false
    const data = event.data as { message?: { content?: Array<{ type: string; text?: string }> } }
    return data.message?.content?.filter(part => part.type === 'text').map(part => part.text).join('') === expected
  })
}
