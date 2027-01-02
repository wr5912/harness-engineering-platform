import { createHash } from 'node:crypto'
import { constants, lstatSync, readFileSync, readdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, relative } from 'node:path'
import { readBusinessIdentity } from '@harness-engineering-platform/hep-assets/business-identity'
import type { EvaluationDecisionPayload } from '@harness-engineering-platform/hep-persistence-postgres/evaluation-decisions'
import { absentEvaluationResultsDigest, evaluationPath, regularDigest, runIdPattern } from '@harness-engineering-platform/hep-persistence-postgres/evaluation-format'
import type { EvaluationCase, EvaluationJson, EvaluationRun, RunArtifact } from '@harness-engineering-platform/hep-persistence-postgres/evaluation-sealing'

const { load } = createRequire(import.meta.url)('js-yaml') as { load(value: string): unknown }
export { evaluationPath, regularDigest, runIdPattern, shaPattern } from '@harness-engineering-platform/hep-persistence-postgres/evaluation-format'
export type { EvaluationCase, EvaluationJson, EvaluationRun, RunArtifact } from '@harness-engineering-platform/hep-persistence-postgres/evaluation-sealing'
const decisionId = /^[a-zA-Z0-9_-]{1,128}$/
const finalStatuses = new Set(['completed', 'failed', 'cancelled'])
const verdicts = new Set(['passed', 'failed', 'inconclusive'])
const transient = new Set(['.initialization.json', '.lock', '.run.lock', '.postgres-sealed.json'])
const summaryFiles = { results: 'results.jsonl', summary: 'summary.json', analysis: 'analysis.json', report: 'report.md',
  artifacts: 'artifacts/index.json', gaps: 'gaps.jsonl' }

export type EvaluationDecision = EvaluationDecisionPayload & { sha256: string }

function object(value: unknown, name: string): EvaluationJson {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(name + ' 必须是对象')
  return value as EvaluationJson
}

function artifactTree(directory: string): RunArtifact[] {
  const files: RunArtifact[] = []
  const visit = (path: string) => {
    for (const name of readdirSync(path).sort()) {
      if (transient.has(name)) continue
      const absolute = join(path, name)
      if (lstatSync(absolute).isDirectory()) visit(absolute)
      else files.push({ path: evaluationPath(relative(directory, absolute)), absolute, ...regularDigest(absolute) })
    }
  }
  if (!lstatSync(directory).isDirectory()) throw new Error('Run 必须是普通目录')
  visit(directory)
  return files
}

function read(run: Map<string, RunArtifact>, name: string): string | undefined {
  const entry = run.get(name)
  if (!entry) return
  const bytes = readFileSync(entry.absolute, { flag: constants.O_RDONLY | constants.O_NOFOLLOW })
  if (createHash('sha256').update(bytes).digest('hex') !== entry.sha256) throw new Error(name + ' 在读取时变化')
  return bytes.toString('utf8')
}

function json(run: Map<string, RunArtifact>, name: string): EvaluationJson {
  const text = read(run, name)
  return text === undefined ? {} : object(JSON.parse(text), name)
}

function timestamp(value: unknown): string | null {
  if (value == null) return null
  const date = value instanceof Date ? value : new Date(String(value))
  if (!Number.isFinite(date.getTime())) throw new Error('Run 时间字段无效')
  return date.toISOString()
}

function parseCases(text: string, id: string, dataset: EvaluationJson, fileKeys: Map<string, RunArtifact>): EvaluationCase[] {
  const selected = new Set(Array.isArray(dataset.evaluation_cases) ? dataset.evaluation_cases.map(entry => entry.case_id) : [])
  const trials = new Set<string>()
  const attempts = new Map<string, number>()
  return text.split('\n').filter(line => line.trim()).map(line => {
    const payload = object(JSON.parse(line), 'Case 结果')
    const key = payload.input_id
    const verdict = payload.verdict
    const trial = payload.trial_id
    if (payload.run_id !== id || typeof key !== 'string' || !key || selected.size && !selected.has(key)
      || typeof trial !== 'string' || !trial || trials.has(trial) || typeof verdict !== 'string' || !verdicts.has(verdict)
      || !['completed', 'error', 'skipped'].includes(String(payload.execution_status))) throw new Error('Case 结果身份、状态或结论无效')
    const evidence = evaluationPath(String(payload.evidence_ref ?? ''))
    if (!fileKeys.has(evidence) && ![...fileKeys.keys()].some(name => name.startsWith(evidence + '/'))) throw new Error('Case 引用的证据不存在')
    const score = payload.score ?? null
    if (score !== null && (typeof score !== 'number' || !Number.isFinite(score))) throw new Error('Case 得分无效')
    const attempt = (attempts.get(key) ?? 0) + 1
    attempts.set(key, attempt)
    trials.add(trial)
    return { id: key, attempt, verdict, score, payload, evidence }
  })
}

export function readEvaluationRun(directory: string, id: string): EvaluationRun {
  if (!runIdPattern.test(id)) throw new Error('Run ID 无效')
  return readEvaluationRunFiles(artifactTree(directory), id)
}

function verifyEvaluationDigests(paths: Map<string, RunArtifact>, manifest: EvaluationJson, status: string) {
  for (const [field, name] of Object.entries(summaryFiles)) {
    const expected = manifest[field + '_sha256']
    if (expected === undefined) continue
    const actual = paths.get(name)?.sha256 ?? (field === 'results' ? absentEvaluationResultsDigest(status) : undefined)
    if (expected !== actual) throw new Error(name + ' 与清单 SHA256 不符')
  }
}

export function readEvaluationRunFiles(files: RunArtifact[], id: string): EvaluationRun {
  if (!runIdPattern.test(id)) throw new Error('Run ID 无效')
  const paths = new Map(files.map(file => [file.path, file]))
  const yaml = read(paths, 'run.yaml')
  const manifest = yaml === undefined ? json(paths, 'run.json') : object(load(yaml), 'Run 清单')
  const { agent_id: agent, status } = manifest
  if (manifest.run_id !== id || typeof agent !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(agent) || typeof status !== 'string') {
    throw new Error('Run 清单的身份或状态无效')
  }
  const identity = readBusinessIdentity(manifest.source_id)
  if (!identity || identity.id !== agent
    || manifest.experiment_id !== undefined && manifest.experiment_id !== manifest.source_id) throw new Error('Run 业务来源身份无效')
  if (!finalStatuses.has(status)) throw new Error('Run 尚未封存')
  verifyEvaluationDigests(paths, manifest, status)
  const summary = json(paths, 'summary.json')
  const dataset = json(paths, 'inputs.lock.json')
  if (summary.run_id !== id || dataset.run_id !== id || dataset.source_id !== manifest.source_id) throw new Error('Run 摘要或冻结输入身份不一致')
  const cases = parseCases(read(paths, 'results.jsonl') ?? '', id, dataset, paths)
  if (summary.trial_count !== cases.length) throw new Error('Run 摘要的结果行数不一致')
  const origin = dataset.business_origin as EvaluationJson | undefined
  const refs = [dataset.source_ref, manifest.source_ref, origin?.commit].filter(ref => ref !== undefined && ref !== null)
  if (identity.variantId && refs.some(ref => typeof ref !== 'string' || ref.replace(/^git:/, '') !== identity.tag)) {
    throw new Error('Run 固定提交与算力变体来源不一致')
  }
  const source = String(identity.variantId ? identity.tag : refs[0] ?? '').replace(/^git:/, '')
  return { id, agent, status, commit: /^[a-f0-9]{40}$/.test(source) ? source : null,
    started: timestamp(manifest.started_at ?? manifest.created_at), finished: timestamp(manifest.finished_at),
    pinned: manifest.pinned === true, manifest, dataset, summary, cases, files }
}

export function parseEvaluationDecision(input: unknown, expectedId?: string): Omit<EvaluationDecision, 'sha256'> {
  const value = object(input, 'Decision')
  const id = value.decision_id
  const runs = value.run_ids
  if (typeof id !== 'string' || !decisionId.test(id) || expectedId !== undefined && expectedId !== id
    || !Array.isArray(runs) || !runs.length || new Set(runs).size !== runs.length
    || runs.some(run => typeof run !== 'string' || !runIdPattern.test(run)) || value.conclusion === undefined) throw new Error('Decision 身份、结论或 Run 引用无效')
  const exported = value.exported_commit ?? null
  if (exported !== null && (typeof exported !== 'string' || !/^[a-f0-9]{40}$/.test(exported))) throw new Error('Decision 导出提交无效')
  return { id, value, runs, exported }
}

export function readEvaluationDecisionSource(path: string, expectedId?: string): EvaluationDecision {
  const { sha256 } = regularDigest(path)
  const content = readFileSync(path, { flag: constants.O_RDONLY | constants.O_NOFOLLOW })
  if (createHash('sha256').update(content).digest('hex') !== sha256) throw new Error('Decision 在读取时变化')
  return { ...parseEvaluationDecision(JSON.parse(content.toString('utf8')), expectedId), sha256 }
}
