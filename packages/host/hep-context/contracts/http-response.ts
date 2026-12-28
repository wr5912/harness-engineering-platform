export async function limitedText(response: Response, limit: number): Promise<string> {
  const reader = response.body?.getReader()
  if (!reader) return ''
  let done = false, bytes = 0, text = ''
  const decoder = new TextDecoder()
  try {
    if (Number(response.headers.get('content-length')) > limit) throw new Error(`上游响应超过 ${limit} 字节上限`)
    while (true) {
      const next = await reader.read()
      if (next.done) { done = true; return text + decoder.decode() }
      bytes += next.value.byteLength
      if (bytes > limit) throw new Error(`上游响应超过 ${limit} 字节上限（已读取 ${bytes} 字节）；请缩小响应`)
      text += decoder.decode(next.value, { stream: true })
    }
  } finally {
    if (!done) await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}
