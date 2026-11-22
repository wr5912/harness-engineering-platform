type BackgroundOptions = { signal?: AbortSignal; onError?: (type: string) => void }

/** 在产生任务的边界收敛错误，调用方继续管理失败状态和退出条件。 */
export async function background(name: string, fn: () => unknown | Promise<unknown>, options: BackgroundOptions = {}): Promise<void> {
  try { await fn() }
  catch (error) {
    if (options.signal?.aborted) return
    // 错误正文可能含凭据或输入，普通日志只记任务名与内置异常类型。
    const type = error instanceof Error && ['Error', 'TypeError', 'RangeError', 'SyntaxError', 'AbortError', 'TimeoutError'].includes(error.name) ? error.name : 'unknown'
    if (!options.onError) {
      console.warn('%s: %s', name, type)
      return
    }
    try { options.onError(type) }
    catch { console.warn('%s: 错误报告失败 (%s)', name, type) }
  }
}
