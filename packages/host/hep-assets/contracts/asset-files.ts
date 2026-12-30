import { createHash } from 'node:crypto'
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readFileSync, unlinkSync, type Stats } from 'node:fs'
import { ensurePublicationParent, withPublishedFile, writeMigrationFile } from '@harness-engineering-platform/hep-context/migration-file'
import { join, relative, resolve, sep } from 'node:path'
import { AssetOperationError } from './asset-error.ts'

export const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')

function verifyPublication(file: string, anchored: string, previous: Stats) {
  const latest = lstatSync(anchored, { throwIfNoEntry: false })
  if (!latest?.isFile() || latest.nlink !== 1 || latest.dev !== previous.dev || latest.ino !== previous.ino
    || latest.ctimeMs !== previous.ctimeMs) throw new Error('发布文件已发生变化：' + file)
}

function assetWriteConflict(file: string) {
  return new AssetOperationError('conflict', '资产已变化，请重新读取后保存', { path: file })
}

function verifyAssetBytes(file: string, target: string, previous: Stats, expected: Buffer) {
  const fd = openSync(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const opened = fstatSync(fd)
    if (!opened.isFile() || opened.nlink !== 1 || opened.dev !== previous.dev || opened.ino !== previous.ino
      || opened.size !== expected.length || !readFileSync(fd).equals(expected)) throw assetWriteConflict(file)
  } finally { closeSync(fd) }
  verifyPublication(file, target, previous)
}

export function atomicWrite(root: string, file: string, body: string | Uint8Array, desiredMode?: number, expected?: Buffer | null) {
  ensurePublicationParent(file, root)
  const previous = lstatSync(file, { throwIfNoEntry: false })
  if (previous && (!previous.isFile() || previous.nlink !== 1)) throw new Error('发布目标须为单链接普通文件：' + file)
  if (expected === null && previous || expected && !previous) throw assetWriteConflict(file)
  const mode = desiredMode ?? (previous ? previous.mode & 0o777 : 0o666 & ~process.umask())
  const verify = previous && ((target: string) => {
    if (expected) verifyAssetBytes(file, target, previous, expected)
    else verifyPublication(file, target, previous)
  })
  try { writeMigrationFile(root, file, body, mode, !previous, verify || undefined, previous) }
  catch (error) {
    if (expected === null && (error as NodeJS.ErrnoException).code === 'EEXIST') throw assetWriteConflict(file)
    throw error
  }
}

export function removeAssetFile(file: string, expected: Buffer) {
  withPublishedFile(file, target => {
    const previous = lstatSync(target, { throwIfNoEntry: false })
    if (!previous?.isFile()) throw assetWriteConflict(file)
    verifyAssetBytes(file, target, previous, expected)
    unlinkSync(target)
  })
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
