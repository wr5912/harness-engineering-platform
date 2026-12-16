import { createHash } from 'node:crypto'
import { closeSync, openSync, readSync } from 'node:fs'

const fileHashBuffer = Buffer.allocUnsafe(64 * 1024)

export function sha256File(path: string): string {
  const fd = openSync(path, 'r')
  try {
    const hash = createHash('sha256')
    let length: number
    while ((length = readSync(fd, fileHashBuffer, 0, fileHashBuffer.length, null)) > 0) {
      hash.update(fileHashBuffer.subarray(0, length))
    }
    return hash.digest('hex')
  } finally { closeSync(fd) }
}
