import { createHash } from 'node:crypto'
import { closeSync, constants, lstatSync, openSync, readSync } from 'node:fs'
import type { FileHandle } from 'node:fs/promises'

export const runIdPattern = /^run-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
export const shaPattern = /^[a-f0-9]{64}$/
const emptyDigest = createHash('sha256').digest('hex')

export function evaluationPath(path: string): string {
  if (!path || path.includes('\\') || path.includes('\0') || path.split('/').some(entry => !entry || entry === '.' || entry === '..')) {
    throw new Error('证据路径必须位于所属 Run 内')
  }
  return path
}

export function absentEvaluationResultsDigest(status: unknown): string | undefined {
  return status === 'failed' || status === 'cancelled' ? emptyDigest : undefined
}

export function regularDigest(path: string) {
  const stat = lstatSync(path)
  if (!stat.isFile()) throw new Error('仅允许普通证据文件')
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  const hash = createHash('sha256')
  const buffer = Buffer.allocUnsafe(256 * 1024)
  let bytes = 0
  try {
    let count: number
    while ((count = readSync(fd, buffer, 0, buffer.length, null)) > 0) {
      hash.update(buffer.subarray(0, count))
      bytes += count
    }
  } finally { closeSync(fd) }
  if (stat.size !== bytes) throw new Error('摘要计算期间证据文件大小发生变化')
  return { sha256: hash.digest('hex'), bytes, mode: stat.mode & 0o111 ? 0o755 : 0o644 }
}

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
