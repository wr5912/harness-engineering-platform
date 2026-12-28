import { constants } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import { join, relative, resolve, sep } from 'node:path'
import { readBusinessIdentity } from '@harness-engineering-platform/hep-assets/business-identity'
import { parseEvaluationDocument } from '@harness-engineering-platform/hep-assets/evaluation-document'
import { workspaceLocalPath } from '@harness-engineering-platform/hep-context/paths'
import { businessAgentsRoot } from '@harness-engineering-platform/hep-context/workspace'

type JsonMap = Record<string, any>

function assertPublicEvaluation(inputs: JsonMap) {
  if (inputs.independent_evaluation == null) return
  const sha = inputs.independent_evaluation.manifest_sha256
  if (typeof sha !== 'string') throw new Error('独立评测资产的冻结身份无效')
  const fixed = readBusinessIdentity(inputs.source_id)?.tag
  if (!/^[a-f0-9]{64}$/.test(sha) || !fixed || !/^[a-f0-9]{40}$/.test(fixed)) throw new Error('独立评测须指定资产清单 SHA-256 和固定业务提交')
  throw new Error('独立评测只允许使用专用私有工作区及独立本地 Run 存储')
}

function currentDocument(root: string, manifest: JsonMap, inputs: JsonMap) {
  const source = readBusinessIdentity(manifest.source_id)!
  const expected = 'agents/' + source.id + '/evaluation.md'
  const roots = [resolve(root), businessAgentsRoot(root)]
  const commit = /^git:([a-f0-9]{40})$/.exec(inputs.source_ref ?? '')
  if (commit) {
    const suffix = source.variantId ? join('_variants', source.id, source.variantId) : source.id
    roots.push(workspaceLocalPath(root, 'artifacts', 'business-sources', commit[1], suffix))
  }
  const name = inputs.evaluation_path === undefined ? manifest.evaluation_ref : inputs.evaluation_path
  if (typeof name !== 'string') throw new Error('缺少评测文件路径')
  const path = resolve(root, name)
  const base = roots.find(base => path === join(base, expected))
    ?? (manifest.evaluation_ref === 'evaluation.md' && path === resolve(root, 'evaluation.md') ? resolve(root) : undefined)
  if (!base) throw new Error('缺少实体评测文件：' + path)
  return { path, owner: base.startsWith(resolve(root) + sep) ? resolve(root) : base }
}

export async function comparisonCases(root: string, manifest: JsonMap, inputs: JsonMap, signal?: AbortSignal) {
  assertPublicEvaluation(inputs)
  const { owner, path } = currentDocument(root, manifest, inputs)
  const absent = () => new Error('缺少实体评测文件：' + path)
  let directory = owner
  try {
    if (!(await lstat(owner)).isDirectory()) throw absent()
    for (const part of relative(owner, path).split(sep).slice(0, -1)) {
      directory = join(directory, part)
      if (!(await lstat(directory)).isDirectory()) throw absent()
    }
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      if (!(await handle.stat()).isFile()) throw absent()
      const bytes = await handle.readFile({ signal })
      return (parseEvaluationDocument(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes), signal)).cases
    } finally { await handle.close() }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' || (error as NodeJS.ErrnoException).code === 'ELOOP') throw absent()
    throw error
  }
}
