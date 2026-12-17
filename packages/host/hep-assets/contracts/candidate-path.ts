import { lstatSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'

export function harnessRelativePath(value: unknown): string {
  if (typeof value !== 'string' || !value || value.startsWith('/') || value.includes('\\')
    || value.split('/').some(part => !part || part === '.' || part === '..')) throw new Error('Harness 路径必须位于 Candidate 内')
  return value
}

function candidateAsset(candidate: string, file: string) {
  const root = resolve(candidate), target = resolve(root, harnessRelativePath(file))
  let info = lstatSync(root)
  if (!info.isDirectory()) throw new Error('Candidate 必须是普通目录')
  let cursor = root
  for (const part of relative(root, target).split('/')) {
    cursor = join(cursor, part)
    info = lstatSync(cursor)
    if (info.isSymbolicLink()) throw new Error(`Candidate 路径不能包含符号链接：${file}`)
  }
  return { target, info }
}

/** 用于逐块计算摘要或搬移归档登记的实体文件。 */
export function assertCandidateFile(candidate: string, file: string): string {
  const { target, info } = candidateAsset(candidate, file)
  if (!info.isFile()) throw new Error(`Candidate 资产不可读取：${file}`)
  return target
}

export function assertCandidatePath(candidate: string, file: string, directory = false): string {
  const { target, info } = candidateAsset(candidate, file)
  if (directory ? !info.isDirectory() : !info.isFile() || info.size > 2 * 1024 * 1024) throw new Error(`Candidate 资产不可读取：${file}`)
  return target
}
