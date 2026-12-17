type BackgroundOptions = { signal?: AbortSignal; onError?: (type: string) => void }

export async function background(name: string, fn: () => unknown | Promise<unknown>, options: BackgroundOptions = {}): Promise<void> {
  try { await fn() }
  catch (error) {
    if (options.signal?.aborted) return
    const type = error instanceof Error && ['Error', 'TypeError', 'RangeError', 'SyntaxError', 'AbortError', 'TimeoutError'].includes(error.name) ? error.name : 'unknown'
    if (!options.onError) {
      console.warn('%s: %s', name, type)
      return
    }
    try { options.onError(type) }
    catch { console.warn('%s: 错误报告失败 (%s)', name, type) }
  }
}
