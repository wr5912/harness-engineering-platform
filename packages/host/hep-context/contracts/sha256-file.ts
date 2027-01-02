import { createHash } from 'node:crypto'
import { closeSync, openSync, readSync } from 'node:fs'

const fileHashBuffer = Buffer.allocUnsafe(64 * 1024)

export function sha256Descriptor(fd: number): string {
  const hash = createHash('sha256')
  let length, position = 0
  while ((length = readSync(fd, fileHashBuffer, 0, fileHashBuffer.length, position)) > 0) {
    hash.update(fileHashBuffer.subarray(0, length))
    position += length
  }
  return hash.digest('hex')
}

export function sha256File(path: string): string {
  const fd = openSync(path, 'r')
  try { return sha256Descriptor(fd) }
  finally { closeSync(fd) }
}
