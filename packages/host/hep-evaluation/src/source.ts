import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { dataPath } from '@harness-engineering-platform/hep-assets/asset-files'
import { RpcError, repoRelative, type JsonMap } from '@harness-engineering-platform/hep-assets/asset-rpc'
import { parseEvaluationDocument } from '@harness-engineering-platform/hep-assets/evaluation-document'
import { businessSource } from '@harness-engineering-platform/hep-assets/source'

export function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex')
}

function readText(file: string, fallback = ''): string {
  try {
    return readFileSync(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return fallback
    throw error
  }
}

function assertNoSymlinkPath(root: string, target: string) {
  const rel = relative(root, target)
  let cursor = root
  for (const part of rel.split(sep)) {
    cursor = join(cursor, part)
    if (!existsSync(cursor)) break
    if (lstatSync(cursor).isSymbolicLink()) throw new RpcError('path_rejected', '拒绝访问符号链接路径', { path: repoRelative(root, cursor) })
  }
}

function casesFromEvaluation(parsed: unknown) {
  const raw = parsed as { catalog?: JsonMap[]; cases?: Record<string, JsonMap>; case_ids?: string[] }
  const caseMap = raw.cases ?? {}
  return (raw.catalog ?? []).map(item => {
    const id = typeof item.case_id === 'string' ? item.case_id : ''
    const value = caseMap[id] ?? {}
    const inputs = Array.isArray(value.inputs) ? value.inputs.filter(input => typeof input === 'string') as string[] : []
    return {
      id,
      title: typeof value.title === 'string' ? value.title : '',
      scene: typeof item.scene === 'string' ? item.scene : '未分组',
      tier: item.fast === true ? 'fast' : 'full',
      has_input: inputs.length > 0,
      input_preview: inputs.join('\n').slice(0, 180),
    }
  })
}

export async function loadEvaluation(root: string, agentId: string, signal?: AbortSignal, selector = `business:${agentId}`) {
  const source = businessSource(root, selector)
  const path = dataPath(source.repository_root, `${source.asset_root ?? `agents/${agentId}`}/evaluation.md`)
  assertNoSymlinkPath(source.repository_root, path)
  const content = readText(path)
  const parsed = parseEvaluationDocument(content, signal)
  return { path: `${source.source_path ?? `agents/${agentId}`}/evaluation.md`, content, sha256: sha256(content), parsed, cases: casesFromEvaluation(parsed) }
}
