import { createHash } from 'node:crypto'
import { existsSync, lstatSync, type Stats } from 'node:fs'
import { ensurePublicationParent, writeMigrationFile } from '@harness-engineering-platform/hep-context/migration-file'
import { join, relative, resolve, sep } from 'node:path'
import { AssetOperationError } from './asset-error.ts'

export const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')

function verifyPublication(file: string, anchored: string, previous: Stats) {
  const latest = lstatSync(anchored, { throwIfNoEntry: false })
  if (!latest?.isFile() || latest.nlink !== 1 || latest.dev !== previous.dev || latest.ino !== previous.ino
    || latest.ctimeMs !== previous.ctimeMs) throw new Error('发布文件已发生变化：' + file)
}

export function atomicWrite(root: string, file: string, body: string | Uint8Array, desiredMode?: number) {
  ensurePublicationParent(file, root)
  const previous = lstatSync(file, { throwIfNoEntry: false })
  if (previous && (!previous.isFile() || previous.nlink !== 1)) throw new Error('发布目标须为单链接普通文件：' + file)
  const mode = desiredMode ?? (previous ? previous.mode & 0o777 : 0o666 & ~process.umask())
  writeMigrationFile(root, file, body, mode, !previous,
    previous ? target => verifyPublication(file, target, previous) : undefined, previous)
}

export function dataPath(root: string, path: string): string {
  if (typeof path !== 'string' || !path || path.includes('\\') || path.startsWith('/') || path.split('/').some(part => !part || part === '.' || part === '..')) {
    throw new Error('路径必须是工作区内的 POSIX 相对路径')
  }
  let cursor = resolve(root)
  for (const part of path.split('/')) {
    cursor = join(cursor, part)
    if (lstatSync(cursor, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error('不允许符号链接路径')
  }
  return cursor
}

export function containedResearchPath(root: string, path: string) {
  const target = resolve(root, path)
  const rel = relative(root, target)
  if (!rel || rel.startsWith(`..${sep}`) || rel === '..') throw new AssetOperationError('path_rejected', '来源必须位于当前工作区指定目录内')
  let cursor = root
  for (const part of rel.split(sep)) {
    cursor = join(cursor, part)
    if (!existsSync(cursor)) throw new AssetOperationError('not_found', '当前工作区缺少指定资料')
    if (lstatSync(cursor).isSymbolicLink()) throw new AssetOperationError('path_rejected', '研究资料不得通过符号链接访问')
  }
  return target
}
