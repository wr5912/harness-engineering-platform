import { lstatSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'

export function harnessRelativePath(value: unknown): string {
  if (typeof value !== 'string' || !value || value.startsWith('/') || value.includes('\\')
    || value.split('/').some(part => !part || part === '.' || part === '..')) throw new Error('Harness 路径必须位于 Candidate 内')
  return value
}

export function assertCandidatePath(candidate: string, file: string, directory = false): string {
  const root = resolve(candidate), target = resolve(root, harnessRelativePath(file))
  if (lstatSync(root).isSymbolicLink() || !lstatSync(root).isDirectory()) throw new Error('Candidate 必须是普通目录')
  let cursor = root
  for (const part of relative(root, target).split('/')) {
    cursor = join(cursor, part)
    if (lstatSync(cursor).isSymbolicLink()) throw new Error(`Candidate 路径不能包含符号链接：${file}`)
  }
  const info = lstatSync(target)
  if (directory ? !info.isDirectory() : !info.isFile() || info.size > 2 * 1024 * 1024) throw new Error(`Candidate 资产不可读取：${file}`)
  return target
}
