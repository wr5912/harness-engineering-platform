type Target = { operation_id: string; name: string; operation: string }
export type OperationReceipt = { name: string; operation: string; ok: boolean; status?: string; error?: { message: string } }
type Progress = 'queued' | 'running'
type Record = Target & { state: Progress | 'responded' | 'unknown'; result?: OperationReceipt; message?: string }
type Call = <T>(endpoint: string, payload: unknown) => Promise<T>
type Options = {
  submit?: unknown; onProgress?(message: string, state: Progress): void; intervalMs?: number; timeoutMs?: number; signal?: AbortSignal
}
type StopReason = 'left' | 'timeout'
type ReadResult<T> = { kind: 'read'; value: T } | { kind: 'failed'; error: unknown } | { kind: 'stopped'; reason: StopReason }
type IdentifiedReceipt = OperationReceipt & Pick<Target, 'operation_id'>

export const instanceOperationId = () => globalThis.crypto?.randomUUID?.() ?? 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, marker => {
  const value = Math.floor(Math.random() * 16)
  return (marker === 'x' ? value : (value & 3) | 8).toString(16)
})

function stopReason(deadline: number, signal?: AbortSignal): StopReason | undefined {
  if (signal?.aborted) return 'left'
  if (Date.now() >= deadline) return 'timeout'
}

// 截止时间只限制页面观察。原 RPC 迟到时仍吸收结果或错误，不取消或重放服务端操作。
async function observeBefore<T>(deadline: number, signal: AbortSignal | undefined, run: () => Promise<T>): Promise<ReadResult<T>> {
  const reason = stopReason(deadline, signal)
  if (reason) return { kind: 'stopped', reason }
  let timer: ReturnType<typeof setTimeout> | undefined
  let onAbort: (() => void) | undefined
  const stopped = new Promise<ReadResult<T>>(resolve => {
    onAbort = () => resolve({ kind: 'stopped', reason: 'left' })
    signal?.addEventListener('abort', onAbort, { once: true })
    if (deadline !== Infinity) timer = setTimeout(() => resolve({ kind: 'stopped', reason: 'timeout' }), Math.max(0, deadline - Date.now()))
  })
  const observed = Promise.resolve().then(async (): Promise<ReadResult<T>> => {
    const reason = stopReason(deadline, signal)
    if (reason) return { kind: 'stopped', reason }
    try { return { kind: 'read', value: await run() } }
    catch (error) { return { kind: 'failed', error } }
  })
  try {
    return await Promise.race([observed, stopped])
  } finally {
    clearTimeout(timer)
    if (onAbort) signal?.removeEventListener('abort', onAbort)
  }
}

async function readOriginalOperation(call: Call, request: Target, options: Options, deadline: number, pause: boolean) {
  if (pause) {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const waiting = await observeBefore(deadline, options.signal,
        () => new Promise<void>(resolve => { timer = setTimeout(resolve, options.intervalMs ?? 1000) }))
      if (waiting.kind === 'stopped') return waiting
    } finally { clearTimeout(timer) }
  }
  return observeBefore(deadline, options.signal, () => call<Record>('operation', request))
}

function unknownReceipt(request: Target, message: string): IdentifiedReceipt {
  return { ...request, ok: false, status: 'unknown', error: { message } }
}

function stoppedReceipt(request: Target, reason: StopReason, progress?: Progress) {
  if (reason === 'left') return unknownReceipt(request, '页面已离开，重新进入后查询原回执。后台可能仍在执行。')
  return unknownReceipt(request, progress === 'queued'
    ? '等待排队回执超时，后台仍可能派发。请查询原回执。' : '等待操作回执超时；请查询原操作，后台可能仍在执行。')
}

function isProgress(state: Record['state']): state is Progress {
  return state === 'queued' || state === 'running'
}

function matches(request: Target, value: Pick<Target, 'name' | 'operation'>) {
  return value?.name === request.name && value.operation === request.operation
}

function finalRecord(request: Target, value: Record): IdentifiedReceipt | undefined {
  if (value.operation_id !== request.operation_id || !matches(request, value)) {
    return unknownReceipt(request, '操作回执与本次请求目标不一致，请核对原操作；未重新执行。')
  }
  if (isProgress(value.state)) return undefined
  if (value.state === 'unknown') return unknownReceipt(request, value.message || '原操作未留下完整回执，请核对实例与日志；不会重新执行。')
  if (value.state === 'responded' && value.result && typeof value.result.ok === 'boolean' && matches(request, value.result)) {
    return { ...value.result, operation_id: request.operation_id }
  }
  return unknownReceipt(request, '操作回执目标与提交目标不一致，请核对原操作；未重新执行。')
}

function errorCode(error: unknown) {
  return (error as { code?: string } | null)?.code
}

function errorMessage(error: unknown) {
  return (error as { message?: string } | null)?.message ?? String(error)
}

function readFailure(request: Target, error: unknown, failures: number) {
  const code = errorCode(error)
  if (code === 'not_found') {
    return unknownReceipt(request, '当前服务端未找到本次操作回执；若环境已恢复或记录已清理，原结果可能无法找回。可稍后查询，不会重新执行。')
  }
  if (code || failures >= 5) return unknownReceipt(request, `回执暂时不可读，请查询原操作；未重复提交。${errorMessage(error)}`)
}

function advancePhase(current: Record | undefined, previous: Progress | undefined, deadline: number, options: Options) {
  if (!current || !isProgress(current.state)) return { progress: previous, deadline }
  const progress = current.state
  if (progress !== previous) {
    if (progress === 'queued') deadline = Date.now() + (options.timeoutMs ?? 900_000)
    else if (previous === 'queued') deadline = Date.now() + (options.timeoutMs ?? 300_000)
  }
  const message = progress === 'queued' ? '已排队，前面的实例操作完成后会自动开始。' : '后台正在执行，正在查询本次操作回执。'
  options.onProgress?.(message, progress)
  return { progress, deadline }
}

async function watchOriginalOperation(call: Call, request: Target, options: Options, current: Record | undefined, deadline: number) {
  let progress: Progress | undefined
  let failures = 0
  for (;;) {
    const final = current && finalRecord(request, current)
    if (final) return final
    const phase = advancePhase(current, progress, deadline, options)
    progress = phase.progress
    deadline = phase.deadline
    const next = await readOriginalOperation(call, request, options, deadline, Boolean(current) || failures > 0)
    if (next.kind === 'stopped') return stoppedReceipt(request, next.reason, progress)
    if (next.kind === 'read') {
      current = next.value
      failures = 0
      continue
    }
    current = undefined
    const failed = readFailure(request, next.error, ++failures)
    if (failed) return failed
    options.onProgress?.('连接暂时中断，正在查询本次操作回执。', progress ?? 'running')
  }
}

async function readOperationResult(call: Call, request: Target, options: Options): Promise<IdentifiedReceipt> {
  const deadline = Date.now() + (options.timeoutMs ?? 300_000)
  const submitted = options.submit
    ? await observeBefore(deadline, options.signal, () => call<Record>('start-operation', options.submit))
    : undefined
  if (submitted?.kind === 'stopped') return stoppedReceipt(request, submitted.reason)
  if (submitted?.kind === 'failed') {
    const code = errorCode(submitted.error)
    if (code && code !== 'unknown') return { ...request, ok: false, status: 'failed', error: { message: errorMessage(submitted.error) } }
    options.onProgress?.('连接暂时中断，正在查询本次操作回执。', 'running')
  }
  return watchOriginalOperation(call, request, options, submitted?.kind === 'read' ? submitted.value : undefined, deadline)
}

export async function instanceOperation<T extends OperationReceipt>(call: Call, request: Target, options: Options = {}): Promise<T> {
  return await readOperationResult(call, request, options) as unknown as T
}
