import { createHash, randomBytes } from 'node:crypto'
import { chmodSync, existsSync, lstatSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { AssetOperationError } from './asset-error.ts'

export const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')

export function atomicWrite(file: string, body: string | Buffer, desiredMode?: number) {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${Date.now()}.${randomBytes(3).toString('hex')}.tmp`
  const mode = desiredMode ?? (existsSync(file) ? lstatSync(file).mode & 0o777 : undefined)
  try {
    writeFileSync(tmp, body, { flag: 'wx', mode })
    if (mode !== undefined) chmodSync(tmp, mode)
    renameSync(tmp, file)
  } finally { rmSync(tmp, { force: true }) }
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
