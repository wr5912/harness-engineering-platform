import { createHash } from 'node:crypto'
import type { FileHandle } from 'node:fs/promises'

/** 详情展示仅使用轨迹首行。已归档文件仍流式校验完整摘要，不在内存中保留其余事件。 */
export async function firstEvaluationLine(handle: FileHandle, signal?: AbortSignal, expectedSha256?: string) {
  const hash = expectedSha256 ? createHash('sha256') : undefined
  const line: Buffer[] = []
  let complete = false
  const buffer = Buffer.allocUnsafe(64 * 1024)
  while (true) {
    signal?.throwIfAborted()
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, null)
    if (!bytesRead) break
    const chunk = buffer.subarray(0, bytesRead)
    hash?.update(chunk)
    if (complete) continue
    const newline = chunk.indexOf(10)
    complete = newline >= 0
    line.push(Buffer.from(complete ? chunk.subarray(0, newline) : chunk))
    if (complete && !hash) break
  }
  if (hash && hash.digest('hex') !== expectedSha256) throw new Error('评测证据在读取期间发生变化')
  return Buffer.concat(line)
}
