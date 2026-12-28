import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import type { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'

export class Bzip2DecoderUnavailableError extends Error {}

export async function* decompressBzip2(source: Readable): AsyncGenerator<Buffer> {
  const executable = ['/usr/bin/bzip2', '/bin/bzip2'].find(existsSync)
  if (!executable) throw new Bzip2DecoderUnavailableError('缺少系统 BZIP2 解码器')
  const child = spawn(executable, ['-d', '-c'], { env: { LC_ALL: 'C' }, stdio: ['pipe', 'pipe', 'ignore'] })
  const transaction = pipeline(source, child.stdin).then(() => true, () => false)
  const completed = new Promise<boolean>(resolve => {
    child.once('error', () => resolve(false))
    child.once('close', code => resolve(code === 0))
  })
  try {
    for await (const bytes of child.stdout) yield bytes
    if (!(await completed) || !(await transaction)) throw new Error('BZIP2 数据无法完整解码')
  } finally {
    source.destroy()
    child.stdout.destroy()
    if (child.exitCode === null) child.kill()
    await completed
  }
}

export async function* archiveChunks(read: (offset: number, count: number) => Buffer, offset: number, count: number) {
  const end = offset + count
  while (offset < end) {
    const bytes = read(offset, Math.min(64 * 1024, end - offset))
    if (!bytes.length) throw new Error('归档数据在检查期间被截断')
    yield bytes
    offset += bytes.length
  }
}
