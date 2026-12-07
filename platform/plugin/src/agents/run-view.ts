import { createHash } from 'node:crypto'
import { readBusinessIdentity } from '../business-identity.ts'
import { compareFrozenRuns, type View } from '../../../../runtime/adapters/dsh-container/run-comparison-model.ts'
import { caseView, picked, readJson, readRows, type RunViewFiles } from './run-case-view.ts'
import { comparisonCases } from './run-evaluation.ts'
import { invalidRun, openRunRecord, recordObject, type RunFiles } from './run-record.ts'

type JsonMap = Record<string, any>
type RunRecord = Awaited<ReturnType<typeof openRunRecord>>
const final = new Set(['completed', 'failed', 'cancelled'])
const hash = (data: Buffer) => createHash('sha256').update(data).digest('hex')
const sourceFields = ['source_id', 'baseline_ref', 'git_version', 'evaluation_sha256', 'executor', 'model', 'created_at',
  'compare_to_run_id', 'candidate_sha256', 'review_mode', 'configured_capabilities', 'dependency_env', 'program_origin', 'asset_origin',
  'business_origin', 'evaluation_implementation', 'declared_guard', 'business_entry', 'source_ref', 'source_path', 'variant_id',
  'source_snapshot_root', 'evaluation_source', 'mcp_fixture']

function sourceProjection(inputs: JsonMap, files: RunFiles) {
  const source = picked(inputs, sourceFields)
  for (const key of ['review_contract', 'independent_evaluation', 'required_mcp_tools']) if (Object.hasOwn(inputs, key)) source[key] = inputs[key]
  return { ...source, source_diagnosis_mode: inputs.source_diagnosis_mode === undefined ? 'always' : inputs.source_diagnosis_mode,
    candidate_trees: Object.fromEntries(Object.entries(inputs.harness_trees ?? {}).map(([key, tree]) => [key, picked(tree as JsonMap, ['tree_sha256', 'file_count'])])),
    inputs_lock_path: files.path + '/inputs.lock.json' }
}

function frozenCases(inputs: JsonMap) {
  const cases = new Map<string, JsonMap | null>()
  if (Array.isArray(inputs.evaluation_cases)) {
    for (const row of inputs.evaluation_cases) {
      if (!recordObject(row) || typeof row.case_id !== 'string') invalidRun('冻结用例缺少有效 Case ID')
      cases.set(row.case_id, row)
    }
  } else {
    for (const id of inputs.evaluation_selection?.case_ids ?? []) {
      if (typeof id !== 'string') invalidRun('冻结选择缺少有效 Case ID')
      cases.set(id, null)
    }
  }
  return cases
}

async function reviewedCases(record: RunRecord, files: RunViewFiles, frozen: Map<string, JsonMap | null>, caseId: string | undefined,
  analysis: JsonMap | null, missing: string[], current?: JsonMap) {
  const rows = readRows(await files.read('results.jsonl'), 'results.jsonl')
  if (rows.some(row => typeof row.input_id !== 'string')) invalidRun('results.jsonl 缺少 input_id')
  const scenes: JsonMap[] = analysis?.scenes ?? []
  const reviews = new Map(scenes.flatMap(scene => (scene.case_reviews ?? []).map((row: JsonMap) => [row.case_id, row] as const)))
  const findings = record.inputs?.review_contract ? analysis?.source_diagnosis?.findings ?? [] : scenes.flatMap(scene => scene.findings ?? [])
  const cases = []
  for (const [id, contract] of frozen) {
    if (caseId && caseId !== id) continue
    cases.push(await caseView(files, id, contract, current, rows.filter(row => row.input_id === id), reviews.get(id) ?? null, findings, missing))
  }
  return cases
}

async function verifiedFiles({ manifest, inputs, files }: RunRecord) {
  if (!final.has(manifest.status)) invalidRun('对照 Run 必须已封存')
  const verified = new Map<string, Buffer | undefined>()
  for (const [field, path] of [['results_sha256', 'results.jsonl'], ['summary_sha256', 'summary.json'], ['analysis_sha256', 'analysis.json'], ['report_sha256', 'report.md']]) {
    if (!/^[0-9a-f]{64}$/.test(manifest[field] ?? '')) invalidRun('对照 Run 缺少有效 ' + field)
    const bytes = await files.read(path)
    if (!bytes && path !== 'results.jsonl') invalidRun('对照 Run 缺少有效 ' + path)
    if (hash(bytes ?? Buffer.alloc(0)) !== manifest[field]) invalidRun('对照 Run ' + path + ' 摘要不匹配')
    verified.set(path, bytes)
  }
  if (!inputs) invalidRun('对照 Run 缺少有效 inputs.lock.json')
  if (inputs.mcp_fixture) {
    const receipt = await files.read('evidence/mcp-fixture.json')
    if (!receipt || !recordObject(inputs.mcp_fixture) || hash(receipt) !== inputs.mcp_fixture.sha256) invalidRun('对照 Run MCP fixture 原始字节缺失或摘要不匹配')
  }
  return { ...files, read: async (name: string) => verified.has(name) ? verified.get(name) : files.read(name) }
}

async function readAnalysis(files: RunFiles, inputs: JsonMap, manifest: JsonMap) {
  const bytes = await files.read('analysis.json'), analysis = readJson(bytes, 'analysis.json')
  const diagnosis = analysis?.source_diagnosis ?? null
  if (inputs.source_diagnosis_mode === 'on-failure' && diagnosis?.status === 'not_requested' && final.has(manifest.status) && (!bytes || hash(bytes) !== manifest.analysis_sha256)) {
    invalidRun('按失败诊断 Run 的封存 analysis.json 摘要不匹配')
  }
  return analysis
}

async function buildView(root: string, record: RunRecord, caseId: string | undefined, signal: AbortSignal | undefined, compare: boolean) {
  const { manifest } = record, inputs: JsonMap = record.inputs ?? {}
  if (!record.inputs && readBusinessIdentity(manifest.source_id)?.variantId) invalidRun('变体 Run 缺少匹配的冻结来源记录')
  const reader = compare ? await verifiedFiles(record) : record.files
  const files = { ...reader, inventory: await reader.sizes() }
  const missing: string[] = []
  if (!record.inputs) missing.push('inputs.lock.json 无法读取，冻结来源与用例未知')
  if (manifest.recovery_note) missing.push(manifest.recovery_note)
  const frozen = frozenCases(inputs)
  if (caseId && !frozen.has(caseId)) invalidRun('Run 未选择 Case：' + caseId)
  let current: JsonMap | undefined
  try { current = await comparisonCases(root, manifest, inputs, signal) }
  catch (error) {
    if (signal?.aborted) throw error
    missing.push('当前评测无法解析，合同比较未知：' + (error as Error).message)
  }
  const analysis = await readAnalysis(files, inputs, manifest), diagnosis = analysis?.source_diagnosis ?? null
  const summary = readJson(await files.read('summary.json'), 'summary.json'), image = readJson(await files.read('evidence/dsh-image.json'), 'evidence/dsh-image.json')
  if (!Array.isArray(inputs.evaluation_cases)) missing.push('inputs.lock.json 未冻结 Case 定义，无法判断合同是否变化')
  if (!summary) missing.push('summary.json')
  if (!image) missing.push('evidence/dsh-image.json')
  return { run_id: files.id, run_path: files.path, manifest, source: sourceProjection(inputs, files),
    candidate_path: inputs.candidate_path === undefined ? 'business-agents/agents/' + manifest.agent_id : inputs.candidate_path,
    image, summary, ...(Object.hasOwn(inputs, 'review_contract') ? { source_diagnosis: diagnosis } : {}),
    uncovered_case_ids: (inputs.case_catalog ?? []).map((row: JsonMap) => row.case_id).filter((id: string) => !frozen.has(id)),
    cases: await reviewedCases(record, files, frozen, caseId, analysis, missing, current), missing }
}

export async function readRunView(root: string, runId: string, caseId?: string, signal?: AbortSignal) {
  return buildView(root, await openRunRecord(root, runId, signal), caseId, signal, false)
}

export async function compareRunViews(root: string, left: string, right: string, caseId?: string, signal?: AbortSignal) {
  const before = await openRunRecord(root, left, signal)
  const oldView = await buildView(root, before, caseId, signal, true)
  const after = await openRunRecord(root, right, signal)
  if (after.manifest.agent_id !== before.manifest.agent_id) invalidRun('只能比较同一 Agent 的 Run')
  const newView = await buildView(root, after, caseId, signal, true)
  return compareFrozenRuns(oldView as unknown as View, newView as unknown as View)
}
