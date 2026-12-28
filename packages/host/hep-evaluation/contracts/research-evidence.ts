import { createHash } from 'node:crypto'
import { redactJsonLines } from '@harness-engineering-platform/hep-context/redaction'
import { openRunRecord } from '../src/run-record.ts'
import { readRunEvidenceFile, redactRunText } from '../src/run-files.ts'

export type ResearchRunScope = { agentId?: string; runId?: string; caseId?: string }
export type ResearchRunSelection = { run_id: string; artifacts: { path: string; source_sha256?: string }[] }
type Artifact = { path: string; source_sha256: string; exported_sha256: string; content: string }
type ArtifactSource = Omit<Artifact, 'content'>
type ItemRange = { start: number; end: number }

const sealedStatuses = new Set(['completed', 'failed', 'cancelled'])
const maxFileBytes = 512 * 1024
const maxExportBytes = 8 * 1024 * 1024

function digest(bytes: string | Uint8Array) {
  return createHash('sha256').update(bytes).digest('hex')
}

function requireRunScope(scope: ResearchRunScope, runId: string) {
  if (!scope.agentId && !scope.runId || scope.runId && scope.runId !== runId) {
    throw new Error('所选 Run 超出当前任务的授权范围')
  }
}

function artifactPath(scope: ResearchRunScope, runId: string, path: string) {
  const prefix = `evolution/runs/${runId}/`
  const local = path.startsWith(prefix) ? path.slice(prefix.length) : path
  const parts = local.split('/')
  if (parts.some(part => !/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(part)) || /(?:^|[/._-])(?:credentials?|secrets?|api[_-]?keys?)(?:[/._-]|$)/iu.test(local)) {
    throw new Error('证据路径需要指向所选 Run 的公开文本制品')
  }
  if (scope.caseId && (parts[0] !== 'cases' || parts[1] !== scope.caseId || parts.length < 3)) {
    throw new Error('制品超出当前任务授权的用例范围')
  }
  return local
}

function redactArtifact(path: string, data: Buffer) {
  if (data.includes(0)) throw new Error('二进制证据需要专门的原件授权')
  const text = new TextDecoder('utf-8', { fatal: true }).decode(data)
  return /\.(?:jsonl|ndjson)$/iu.test(path) ? redactJsonLines(text) : redactRunText(text)
}

async function readArtifact(root: string, runId: string, scope: ResearchRunScope,
  selection: ResearchRunSelection['artifacts'][number], signal: AbortSignal): Promise<Artifact> {
  const local = artifactPath(scope, runId, selection.path)
  const source = await readRunEvidenceFile(root, runId, local, signal, maxFileBytes)
  if (selection.source_sha256 && selection.source_sha256 !== source.source_sha256) throw new Error('证据摘要已变化，请重新选择')
  const content = redactArtifact(local, source.data)
  return { path: local, source_sha256: source.source_sha256, exported_sha256: digest(content), content }
}

async function verifySnapshot(root: string, runId: string, manifestSha: string, artifacts: ArtifactSource[], signal: AbortSignal) {
  const manifest = await readRunEvidenceFile(root, runId, 'run.yaml', signal, maxFileBytes)
  if (manifest.source_sha256 !== manifestSha) throw new Error('Run 快照已变化，请重新选择')
  for (const artifact of artifacts) {
    const file = await readRunEvidenceFile(root, runId, artifact.path, signal, maxFileBytes)
    if (file.source_sha256 !== artifact.source_sha256) throw new Error('证据在导出期间变化，请重新选择')
  }
}

async function readResearchRun(root: string, scope: ResearchRunScope, selected: ResearchRunSelection,
  signal: AbortSignal, include: (index: number) => boolean) {
  requireRunScope(scope, selected.run_id)
  const { manifest, files, manifestSha256 } = await openRunRecord(root, selected.run_id, signal)
  if (scope.agentId && manifest.agent_id !== scope.agentId) throw new Error('所选 Run 超出当前任务的授权范围')
  if (files.pending || !sealedStatuses.has(manifest.status)) throw new Error('请在 Run 封存后导出证据')
  const identity = { run_id: files.id, agent_id: manifest.agent_id, source_id: manifest.source_id,
    status: manifest.status, source_sha256: manifestSha256 }
  const artifacts: Artifact[] = [], sources: ArtifactSource[] = []
  const paths = new Set<string>()
  for (const [index, requested] of selected.artifacts.entries()) {
    const { content, ...source } = await readArtifact(root, selected.run_id, scope, requested, signal)
    if (paths.has(source.path)) throw new Error('同一 Run 制品在证据选择中重复')
    paths.add(source.path)
    sources.push(source)
    if (include(index)) artifacts.push({ ...source, content })
  }
  await verifySnapshot(root, selected.run_id, manifestSha256, sources, signal)
  return { source: { ...identity, artifacts: sources }, run: { ...identity, artifacts } }
}

/** 校验整批来源，正文只保留当前页。页间摘要据此捕捉尚未读取的制品变化。 */
export async function readScopedResearchRunPage(root: string, scope: ResearchRunScope, selection: ResearchRunSelection[],
  range: ItemRange, signal: AbortSignal) {
  const runs = []
  const sources = []
  let total = 0, bytes = 0
  if (new Set(selection.map(item => item.run_id)).size !== selection.length) throw new Error('证据选择中的 Run 重复')
  for (const selected of selection) {
    const begin = total
    const { source, run } = await readResearchRun(root, scope, selected, signal,
      index => begin + index >= range.start && begin + index < range.end)
    total += source.artifacts.length
    bytes += run.artifacts.reduce((sum, file) => sum + Buffer.byteLength(file.content), 0)
    if (bytes > maxExportBytes) throw new Error('本页证据超过导出上限，请减小每页条数后重新导出')
    sources.push(source)
    if (run.artifacts.length) runs.push(run)
  }
  return { runs, sources, total }
}

export async function readScopedResearchRuns(root: string, scope: ResearchRunScope, selection: ResearchRunSelection[], signal: AbortSignal) {
  return (await readScopedResearchRunPage(root, scope, selection, { start: 0, end: Infinity }, signal)).runs
}
