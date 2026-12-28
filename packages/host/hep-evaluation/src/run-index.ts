import { listRunIndexFiles, RunFileError } from './run-files.ts'
import { BUSINESS_AGENT_ID } from '@harness-engineering-platform/hep-assets/business-identity'
import { awaitingArchive, invalidRun, readRecordInputs, readRecordManifest, openRunRecord, parseOptionalObject, recordObject, selectedCaseIds, type RunFiles } from './run-record.ts'

type JsonMap = Record<string, unknown>
type CaseRow = { case_id: string; title?: string; verdict: string | null }
const verdictNames = ['passed', 'failed', 'inconclusive'] as const
type Verdict = typeof verdictNames[number]

function verdict(value: unknown): Verdict | undefined {
  return verdictNames.find(name => name === value)
}

function caseRows(value: unknown): JsonMap[] {
  return Array.isArray(value) ? value.filter(recordObject) : []
}

function pick(value: JsonMap, keys: string[]): JsonMap {
  return Object.fromEntries(keys.map(key => [key, value[key] ?? null]))
}

function summarizeCases(ids: string[], selected: JsonMap[], catalog: JsonMap[]) {
  const sceneById = new Map(catalog.filter(row => typeof row.scene === 'string').map(row => [row.case_id, row.scene as string]))
  const scenes = new Set(ids.map(id => sceneById.get(id)))
  const scene = scenes.size === 1 ? scenes.values().next().value?.trim() : undefined
  const first = selected[0]?.title
  const title = typeof first === 'string' ? first.trim() : ''
  if (ids.length === 1 && title) return title
  if (scene && !['未分组', '未分类', '无分组'].includes(scene)) return /评测$|验证$/.test(scene) ? scene : scene + '评测'
  return title ? title + '等 ' + ids.length + ' 项用例' : ids.length + ' 项用例评测'
}

function pageOfCases(ids: string[], selected: JsonMap[], cursor: number): CaseRow[] {
  const titles = new Map(selected.map(row => [row.case_id, row.title]))
  return ids.slice(cursor, cursor + 20).map(case_id => {
    const title = titles.get(case_id)
    return { case_id, verdict: null, ...(typeof title === 'string' ? { title: [...title].slice(0, 60).join('') } : {}) }
  })
}

function caseCounts(ids: string[], trials: JsonMap[], scenes: JsonMap[], page: CaseRow[]) {
  const votes = new Map<string, unknown[]>(ids.map(id => [id, []]))
  for (const row of trials) if (typeof row.input_id === 'string') votes.get(row.input_id)?.push(row.verdict)
  const reviews = new Map(scenes.flatMap(scene => caseRows(scene.case_reviews).map(row => [row.case_id, row.reviewed_verdict] as const)))
  const pageById = new Map(page.map(row => [row.case_id, row]))
  const counts = { total: ids.length, passed: 0, failed: 0, inconclusive: 0, pending: 0, mixed: 0 }
  for (const [id, attempts] of votes) {
    const observed = verdict(reviews.get(id)) ?? trialVerdict(attempts)
    counts[observed]++
    const item = pageById.get(id)
    if (item) item.verdict = observed
  }
  return counts
}

function trialVerdict(votes: unknown[]): Verdict | 'pending' | 'mixed' {
  if (!votes.length || votes.some(v => !verdict(v))) return 'pending'
  return votes.every(v => v === votes[0]) ? votes[0] as Verdict : 'mixed'
}

async function observedCases(files: RunFiles, ids: string[], page: CaseRow[]) {
  const [results, analysisBytes] = await Promise.all([files.read('results.jsonl'), files.read('analysis.json')])
  const analysis = analysisBytes ? parseOptionalObject(analysisBytes) : {}
  if (!analysis || (Object.hasOwn(analysis, 'scenes') && !Array.isArray(analysis.scenes))) return null
  try {
    const trials = (results?.toString('utf8') ?? '').split(/\r?\n/).filter(line => line.trim()).map(line => JSON.parse(line))
    if (!trials.every(recordObject)) return null
    return caseCounts(ids, trials, caseRows(analysis.scenes), page)
  } catch { return null }
}

function reviewFacts(manifest: JsonMap, inputs?: JsonMap, summary?: JsonMap) {
  let effective = manifest.status === 'completed' && (summary?.run_id === undefined || summary.run_id === manifest.run_id)
    ? verdict(summary?.effective_verdict ?? summary?.machine_overall_verdict ?? summary?.overall_verdict) ?? null : null
  if (!inputs || !Object.hasOwn(inputs, 'review_contract')) return { effective_verdict: effective }
  const valid = summary?.schema_version === '4.0' && summary.run_id === manifest.run_id
  if (!valid || !verdict(summary.effective_verdict)) effective = null
  return { effective_verdict: effective, review_contract: inputs.review_contract,
    review_status: valid ? summary.review_status ?? null : null, source_diagnosis: valid ? summary.source_diagnosis ?? null : null }
}

type RecordView = Pick<Awaited<ReturnType<typeof openRunRecord>>, 'files' | 'manifest' | 'inputs'>
async function runIndexFacts({ files, manifest, inputs }: RecordView, cursor?: number) {
  const summary = parseOptionalObject(await files.read('summary.json'))
  const facts: JsonMap = { title: null, case_scope: null, case_counts: null, ...reviewFacts(manifest, inputs, summary) }
  if (cursor !== undefined) Object.assign(facts, { cases: [], next_case_cursor: null, frozen_case_contracts: null, uncovered_case_count: null })
  if (!inputs) return facts
  if (typeof inputs.source_ref === 'string' && /^git:[a-f0-9]{40}$/.test(inputs.source_ref)) facts.source_ref = inputs.source_ref
  const instance = inputs.evaluation_instance
  if (recordObject(instance) && typeof instance.asset_digest === 'string' && /^sha256:[a-f0-9]{64}$/.test(instance.asset_digest)) {
    facts.evaluated_instance_asset_digest = instance.asset_digest
  }
  if (cursor !== undefined) facts.evaluation_sha256 = inputs.evaluation_sha256 ?? null
  const selection = selectedCaseIds(inputs)
  if (!selection) return facts
  const ids = [...new Set(selection)]
  const selected = caseRows(inputs.evaluation_cases).filter(row => typeof row.case_id === 'string')
  const catalog = caseRows(inputs.case_catalog)
  const page = cursor === undefined ? [] : pageOfCases(ids, selected, cursor)
  if (cursor !== undefined) {
    const uncovered = new Set(catalog.map(row => row.case_id).filter(id => typeof id === 'string' && !ids.includes(id)))
    Object.assign(facts, { cases: page, next_case_cursor: cursor + 20 < ids.length ? cursor + 20 : null,
      frozen_case_contracts: Array.isArray(inputs.evaluation_cases), uncovered_case_count: Array.isArray(inputs.case_catalog) ? uncovered.size : null })
  }
  if (ids.length) Object.assign(facts, { title: summarizeCases(ids, selected, catalog), case_scope: ids.length + ' 项已选用例',
    case_counts: await observedCases(files, ids, page) })
  return facts
}

export async function readRunSummary(root: string, runId: string, cursor: number, signal?: AbortSignal) {
  const record = await openRunRecord(root, runId, signal)
  const facts = await runIndexFacts(record, cursor)
  return { ...pick(record.manifest, ['run_id', 'status', 'source_id', 'agent_id', 'created_at', 'finished_at']),
    ...pick(facts, ['source_ref', 'evaluation_sha256', 'case_counts', 'effective_verdict', 'review_status', 'cases',
      'next_case_cursor', 'frozen_case_contracts', 'uncovered_case_count']), run_path: record.files.path,
    model_projection: '空判定、计数或覆盖信息表示未知。按 run_id 和 case_id 读取冻结口径及原证据。' }
}

export async function readRunIndex(root: string, agent?: string, signal?: AbortSignal) {
  if (agent !== undefined && !BUSINESS_AGENT_ID.test(agent)) invalidRun('agent 必须是小写 kebab-case')
  const groups = new Map<string, Map<string, JsonMap[]>>()
  const errors: JsonMap[] = []
  for (const files of await listRunIndexFiles(root, signal)) {
    let manifest: Record<string, string> | undefined
    try {
      manifest = await readRecordManifest(files)
      if (awaitingArchive(files, manifest)) continue
      const inputs = await readRecordInputs(files, manifest)
      const row = { ...pick(manifest, ['run_id', 'status', 'created_at', 'finished_at', 'source_id']),
        ...await runIndexFacts({ files, manifest, inputs }) }
      const bySource = groups.get(manifest.agent_id) ?? new Map<string, JsonMap[]>()
      groups.set(manifest.agent_id, bySource)
      const runs = bySource.get(manifest.source_id) ?? []
      bySource.set(manifest.source_id, runs)
      runs.push(row)
    } catch (error) {
      if (signal?.aborted || !(error instanceof RunFileError)) throw error
      errors.push({ agent_id: manifest?.agent_id ?? null, source_id: null, run_id: files.id, path: files.path + '/run.yaml',
        error: '运行记录暂不可读（ValueError）' })
    }
  }
  const forAgent = (id: string) => {
    const bySource = groups.get(id)
    return { agent_id: id, evaluation_path: 'agents/' + id + '/evaluation.md',
      experiments: [...(bySource?.keys() ?? [])].sort().map(source => ({ source_id: source, experiment_id: source, runs: bySource!.get(source)! })) }
  }
  return agent === undefined ? { agents: [...groups.keys()].sort().map(forAgent), errors } : { ...forAgent(agent), errors }
}
