import { createHash } from 'node:crypto'
import { lstatSync, readFileSync } from 'node:fs'
import { managerHome } from '@harness-engineering-platform/hep-context/manager-home'
import { redactText } from '@harness-engineering-platform/hep-context/redaction'
import { containedResearchPath } from '@harness-engineering-platform/hep-assets/asset-files'
import { AssetOperationError } from '@harness-engineering-platform/hep-assets/asset-error'

const TOPICS = new Set(['controlled-improvement', 'evaluation-and-evidence', 'inheritance-and-fusion', 'compute-variants', 'decision-samples'])

export function readResearchReference(root: string, topic: unknown) {
  if (typeof topic !== 'string' || !TOPICS.has(topic)) throw new AssetOperationError('invalid_request', '请选择已有的研究主题')
  const path = `docs/harness-research/${topic}.md`
  const target = containedResearchPath(managerHome(root), path)
  if (!lstatSync(target).isFile() || lstatSync(target).size > 128 * 1024) throw new AssetOperationError('path_rejected', '研究资料必须是最多 128 KiB 的文本文件')
  const bytes = readFileSync(target)
  let content: string
  try { content = new TextDecoder('utf-8', { fatal: true }).decode(bytes) }
  catch { throw new AssetOperationError('path_rejected', '研究资料必须是 UTF-8 文本') }
  return { topic, path, content: redactText(content), sha256: createHash('sha256').update(bytes).digest('hex') }
}
