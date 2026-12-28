import { gzipSync, gunzipSync } from 'node:zlib'
import type { deployToolLayout } from './bundle-layout.mts'

export type File = { path: string; before: string | null; accepted?: (string | null)[]; content: string | null; mode: number }
export type Repository = { root: string; before: string; commit: string; bundle?: string; files: File[] }
export type Update = {
  repositories: Repository[]
  artifacts: File[]
  deployLayout?: typeof deployToolLayout | null
  blobs?: Record<string, string>
  sourceDataCommit?: string
  sourceManagerHomeCommit?: string
  dependencies?: { directory: string; archive: string; remove: string[]; bins: Record<string, string> }[]
}

/** 分条编码，避免完整数据仓库超过 V8 单字符串长度上限。 */
export function encodeUpdate(update: Update) {
  const header = { ...update, blobs: {}, repositories: update.repositories.map(repo => ({ ...repo, bundle: undefined })) }
  const parts = [gzipSync(JSON.stringify({ header }) + '\n')]
  for (const [index, repo] of update.repositories.entries()) {
    if (repo.bundle) parts.push(gzipSync(JSON.stringify({ bundle: [index, repo.bundle] }) + '\n'))
  }
  for (const entry of Object.entries(update.blobs ?? {})) parts.push(gzipSync(JSON.stringify({ blob: entry }) + '\n'))
  return Buffer.concat(parts)
}

export function decodeUpdate(compressed: Buffer): Update {
  const bytes = gunzipSync(compressed)
  let update: Update | undefined, offset = 0
  while (offset < bytes.length) {
    const end = bytes.indexOf(10, offset)
    if (end < 0) throw new Error('增量包记录不完整')
    const record = JSON.parse(bytes.subarray(offset, end).toString())
    offset = end + 1
    if (record.header) update = record.header
    else if (record.bundle && update) update.repositories[record.bundle[0]].bundle = record.bundle[1]
    else if (record.blob && update) update.blobs![record.blob[0]] = record.blob[1]
    else throw new Error('增量包记录无效')
  }
  if (!update) throw new Error('增量包为空')
  return update
}
