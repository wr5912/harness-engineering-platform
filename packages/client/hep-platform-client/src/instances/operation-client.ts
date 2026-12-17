type Target = { operation_id: string; name: string; operation: string }
export type OperationReceipt = { name: string; operation: string; ok: boolean; status?: string; error?: { message: string } }
type Progress = 'queued' | 'running'
type Record = Target & { state: Progress | 'responded' | 'unknown'; result?: OperationReceipt; message?: string }
type Call = <T>(endpoint: string, payload: unknown) => Promise<T>

export const instanceOperationId = () => globalThis.crypto?.randomUUID?.() ?? 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, marker => {
  const value = Math.floor(Math.random() * 16)
  return (marker === 'x' ? value : (value & 3) | 8).toString(16)
})

export async function instanceOperation<T extends OperationReceipt>(call: Call, request: Target, options: {
  submit?: unknown; onProgress?(message: string, state: Progress): void; intervalMs?: number; timeoutMs?: number; signal?: AbortSignal
} = {}): Promise<T> {
  const unknown = (message: string) => ({ ...request, ok: false, status: 'unknown', error: { message } }) as unknown as T
  const matches = (value: Record) => value?.operation_id === request.operation_id && value.name === request.name && value.operation === request.operation
  let current: Record | undefined
  let progress: Progress | undefined
  const reconnecting = () => options.onProgress?.('连接暂时中断，正在查询本次操作回执。', progress ?? 'running')
  if (options.signal?.aborted) return unknown('页面已离开，重新进入后查询原回执。')
  if (options.submit) {
    try { current = await call<Record>('start-operation', options.submit) }
    catch (error) {
      const code = (error as { code?: string }).code
      if (code && code !== 'unknown') return { ...request, ok: false, status: 'failed', error: { message: (error as Error).message } } as unknown as T
      reconnecting()
    }
  }
  const executionTimeout = options.timeoutMs ?? 300_000
  let deadline = Date.now() + executionTimeout
  let failures = 0
  while (!options.signal?.aborted) {
    if (current) {
      if (!matches(current) || !['queued', 'running', 'responded', 'unknown'].includes(current.state)) return unknown('操作回执与本次请求目标不一致，请核对原操作；未重新执行。')
      if (current.state === 'responded') {
        if (!current.result || typeof current.result.ok !== 'boolean' || current.result.name !== request.name || current.result.operation !== request.operation) return unknown('操作回执目标与提交目标不一致，请核对原操作；未重新执行。')
        return { ...current.result, operation_id: request.operation_id } as unknown as T
      }
      if (current.state === 'unknown') return unknown(current.message || '原操作未留下完整回执，请核对实例与日志；不会重新执行。')
      if (progress !== current.state) {
        if (current.state === 'queued') deadline = Date.now() + (options.timeoutMs ?? 900_000)
        else if (progress === 'queued') deadline = Date.now() + executionTimeout
        progress = current.state
      }
      const message = progress === 'queued' ? '已排队，前面的实例操作完成后会自动开始。' : '后台正在执行，正在查询本次操作回执。'
      options.onProgress?.(message, progress)
    }
    if (Date.now() >= deadline) return unknown(progress === 'queued'
      ? '等待排队回执超时，后台仍可能派发。请查询原回执。' : '等待操作回执超时；请查询原操作，后台可能仍在执行。')
    if (current) await new Promise(resolve => setTimeout(resolve, options.intervalMs ?? 1000))
    try {
      current = await call<Record>('operation', request)
      failures = 0
    } catch (error) {
      current = undefined
      if ((error as { code?: string }).code === 'not_found') return unknown('当前服务端未找到本次操作回执；若环境已恢复或记录已清理，原结果可能无法找回。可稍后查询，不会重新执行。')
      if ((error as { code?: string }).code || ++failures >= 5) return unknown(`回执暂时不可读，请查询原操作；未重复提交。${(error as Error).message}`)
      reconnecting()
      await new Promise(resolve => setTimeout(resolve, options.intervalMs ?? 1000))
    }
  }
  return unknown('页面已离开，本次操作继续执行；重新进入后查询原回执。')
}
