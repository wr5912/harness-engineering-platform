import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { finishDatasetStage, invalidDatasetArguments, labelNames, runDatasetStage, saveJson, saveJsonl } from '../src/kev-data/dataset-stage.mts'
import { nativeJson, type JsonRecord } from '../src/kev-data/native-input.mts'
import { parseTrace, traceSummary, traceUsage } from '../src/kev-data/trace-audit.mts'
import { messageText, redactTraceArtifacts, traceAdapterVersion, traceInteger } from '../src/kev-data/trace-evidence.mts'
import { historicalChoice, inspectHistoricalPrefix, surfaceRef } from '../src/kev-data/trace-inspection-profile.mts'
import { routingProfile, routingSample } from '../src/kev-data/trace-routing-profile.mts'
import { makeTraceSample, type Projection, type SampleRefusal, type SampleResult, type TraceSample, type TraceSnapshot } from '../src/kev-data/trace-sample-record.mts'

const profiles = ['next-operation', 'inspection-v1', routingProfile]
const usage = '用法：node trace-samples.ts discover|extract TRACE [TRACE ...] --out NEW_DIR [--profile PROFILE] [--json]'
type Options = { stage: 'discover' | 'extract'; sources: string[]; profile: string; output: string; machine: boolean }
type Redact = ReturnType<typeof redactTraceArtifacts>

function nextOperation(snapshot: TraceSnapshot, draft: Projection, redact: Redact) {
  draft.state = { context: nativeJson(redact(snapshot.surface.map(node => node.message)), true) }
  draft.stateRefs = snapshot.surface.map(surfaceRef)
  draft.question.instructions = '根据当前可见上下文选择下一项操作；选择工具只表示工具类别，参数需另行构造。respond 表示输出面向用户的文本。'
  const tools: JsonRecord[] = snapshot.request_header?.tools ?? []
  draft.question.criteria = Object.fromEntries(tools.map(tool => [tool.name, Object.hasOwn(tool, 'description') ? tool.description : '']))
  if (Object.hasOwn(draft.question.criteria, 'respond')) return 'reserved_action_collision'
  draft.question.criteria.respond = '输出面向用户的文本（包括必要的澄清），不在本题生成正文。'
  draft.candidateRefs = [snapshot.request_header_ref]
}

export function buildTraceSample(snapshot: TraceSnapshot, profile = 'next-operation', redact = redactTraceArtifacts()): SampleResult {
  if (profile === routingProfile) return routingSample(snapshot)
  const decision_line = snapshot.decision_line
  if (snapshot.blocking_issues.length) return [null, { decision_line, reason: 'trace_integrity', issues: snapshot.blocking_issues }]
  const user = snapshot.surface.findLast(node => node.event_type === 'user/message' && node.message.source?.kind === 'user')
  if (!user) return [null, { reason: 'missing_actual_user_message', decision_line }]
  const request = messageText(user.message)
  const draft: Projection = { site: 'next-operation.v1', implementation: 'hybrid', state: { request },
    question: { type: 'choice', instructions: '', criteria: {} }, bindings: {}, stateRefs: [surfaceRef(user)], candidateRefs: [], suggestion: null, observed: null }
  const tools = new Set<string>((snapshot.request_header?.tools ?? []).map((tool: JsonRecord) => tool.name))
  let reason: string | undefined
  if (profile === 'next-operation') reason = nextOperation(snapshot, draft, redact)
  else if (profile === 'inspection-v1') reason = inspectHistoricalPrefix({ snapshot, request, tools, redact }, draft)
  else throw new Error('Unknown extraction profile: ' + profile)
  if (reason) return [null, { reason, decision_line }]
  draft.observed = historicalChoice(snapshot, profile, draft)
  return [makeTraceSample(snapshot, profile, draft), null]
}

export function extractSamples(snapshots: TraceSnapshot[], profile: string, redact = redactTraceArtifacts()) {
  const records: TraceSample[] = [], blocked: SampleRefusal[] = [], skipped: SampleRefusal[] = []
  for (const snapshot of snapshots) {
    const [sample, problem] = buildTraceSample(snapshot, profile, redact)
    if (sample) records.push(sample)
    if (problem) (problem.disposition === 'skip' ? skipped : blocked).push(problem)
  }
  return { records, blocked, skipped }
}

function inventoryItem(record: TraceSample) {
  const provenance = record.provenance
  return { sample_id: record.sample_id, decision_site_id: record.decision_site_id, line: provenance.decision_line, seq: provenance.decision_seq,
    turn: provenance.turn, step: provenance.step, implementation_recommendation: record.implementation,
    candidate_count: Object.keys(record.question.criteria).length, observed_candidate: record.observed_candidate,
    label_status: record.label.status, question: record.question.instructions, next_evidence_needed: ['Confirm runtime trigger and business contract',
      'Pin target Skill version and decision-time loaded context; compare normative branches with observed coverage',
      'Verify target independently of observed action', 'Measure actual avoidable full-path cost'], rule_suggestion_for_review: record.review.rule_suggestion }
}

type Extraction = ReturnType<typeof extractSamples>
type StageInput = { out: string; options: Options; extraction: Extraction; redact: Redact; errors: string[]; notices: string[]; usageNote: string }
const auditNext = '先按 trace-audit.json 的行号修正轨迹问题，再重新执行当前阶段；已保存的中间文件仅供排查。'
const auditArtifacts: [string, string][] = [['轨迹检查明细', 'trace-audit.json'], ['已记录用量', 'usage.json']]

function discover({ out, options, extraction, redact, errors, notices, usageNote }: StageInput) {
  const { records, blocked, skipped } = extraction, candidates = records.map(inventoryItem)
  const inventory = { profile: options.profile, candidates, blocked, status: 'proposals_not_validated_runtime_contracts',
    ...(skipped.length ? { skipped } : {}) }
  saveJson(join(out, 'decision-inventory.json'), redact(inventory))
  const result = { decision_candidates: candidates.length, blocked: blocked.length, status: 'requires_contract_review',
    ...(skipped.length ? { skipped: skipped.length } : {}) }
  let summary = `发现 ${candidates.length} 个决策候选，另有 ${blocked.length} 个决策时点未满足抽取条件。轨迹检查发现 ${errors.length} 个结构错误、${notices.length} 项提示。`
  if (skipped.length) summary += `按当前抽取范围跳过 ${skipped.length} 个后续处理时点。`
  const reasons = ['decision_contract_review_required', ...blocked.map(item => item.reason)]
  if (!candidates.length) reasons.push('no_decision_candidates')
  return finishDatasetStage(out, options.stage, options.machine, errors.length ? 'blocked' : 'requires_review', result, {
    summary: [summary], reasons: errors.length ? ['trace_audit_errors', ...errors] : reasons, next: errors.length ? null : 'contract-review',
    nextStep: errors.length ? auditNext : '逐项确认触发条件、当时可见的输入和候选范围，并为目标标签寻找独立依据。',
    artifacts: [...auditArtifacts, ['决策候选与未抽取原因', 'decision-inventory.json']], notices,
    limitations: ['候选尚未验证实际运行时合同，也未测量可避免的完整路径成本。', usageNote],
  })
}

function tallies(labels: string[]) {
  const counts = new Map<string, number>()
  for (const label of labels) counts.set(label, (counts.get(label) ?? 0) + 1)
  return Object.fromEntries(counts)
}

function saveExtraction({ out, options, extraction, redact }: StageInput) {
  const { records, blocked, skipped } = extraction
  if (new Set(records.map(record => record.sample_id)).size !== records.length) {
    throw new Error('Duplicate decision sample IDs across inputs; deduplicate source exports first')
  }
  saveJsonl(join(out, 'samples.jsonl'), records.map(redact))
  saveJsonl(join(out, 'annotations.todo.jsonl'), records.map(({ sample_id, label }) => ({ sample_id, label })))
  const result = { profile: options.profile, samples: records.length, blocked,
    source_groups: new Set(records.map(record => record.provenance.source_group_id)).size,
    implementation_counts: tallies(records.map(record => record.implementation)), label_counts: tallies(records.map(record => record.label.status)),
    token_budget: 'not_checked', ready_for_training: false,
    note: 'Observed actions and rule suggestions are evidence, not automatically verified labels.', ...(skipped.length ? { skipped } : {}) }
  saveJson(join(out, 'extraction-report.json'), redact(result))
  return result
}

function extractionGate({ extraction, errors }: StageInput) {
  if (errors.length) return { reasons: ['trace_audit_errors', ...errors], next: null, nextStep: auditNext }
  const { blocked, records } = extraction
  if (records.length && !blocked.length) return { reasons: ['label_review_required', 'runtime_contract_review_required'], next: 'annotate',
    nextStep: '在 annotations.todo.jsonl 中补充标签、来源和独立证据，复核后再通过 Node 的 dataset-compile.ts annotate 更新样本。' }
  const reasons = blocked.map(item => item.reason)
  if (blocked.length) reasons.push('blocked_decision_prefixes')
  if (!records.length) reasons.push('no_usable_samples')
  return { reasons, next: null, nextStep: '按 extraction-report.json 的未抽取原因补齐决策前证据或修正抽取规则，再重新抽取。' }
}

function extract(input: StageInput) {
  const { out, options, extraction: { blocked, skipped }, redact, notices, usageNote } = input
  const result = saveExtraction(input), gate = extractionGate(input)
  const labels = Object.entries(result.label_counts).map(([key, count]) => `${labelNames[key]} ${count} 条`).join('、')
  const summary = [`已保存 ${result.samples} 条候选样本，来自 ${result.source_groups} 个来源组；${blocked.length} 个决策时点未能抽取。`,
    '标签状态：' + (labels || '没有样本') + '。']
  if (skipped.length) summary.push(`另按当前抽取范围跳过 ${skipped.length} 个后续处理时点，具体原因已保留。`)
  return finishDatasetStage(out, options.stage, options.machine, gate.next ? 'requires_review' : 'blocked', redact(result) as JsonRecord, {
    ...gate, summary, notices, artifacts: [...auditArtifacts, ['候选样本', 'samples.jsonl'], ['待复核标注', 'annotations.todo.jsonl'],
      ['抽取明细', 'extraction-report.json']], limitations: ['来源组数量不等于独立任务数量，后续仍需核对来源关联。',
      '历史动作和规则建议不能自动当作正确标签；目标分词器长度、训练效果和业务收益尚未检查。', usageNote],
  })
}

function sampleStage(out: string, options: Options) {
  const audits = options.sources.map(parseTrace), snapshots = audits.flatMap(audit => audit.snapshots), redact = redactTraceArtifacts()
  const issues = audits.flatMap(audit => audit.issues), errors = issues.filter(issue => issue.severity === 'error').map(issue => issue.code)
  const notices = issues.filter(issue => issue.severity !== 'error').map(issue => issue.code)
  saveJson(join(out, 'trace-audit.json'), redact({ adapter_version: traceAdapterVersion, traces: audits.map(traceSummary) }))
  saveJson(join(out, 'usage.json'), redact(traceUsage(audits)))
  const missing = snapshots.filter(snapshot => traceInteger(snapshot.usage, 'totalTokens') === undefined).length
  const usageNote = `用量仅汇总轨迹已有字段；${snapshots.length} 个模型回复中有 ${missing} 个未记录总 token 数。供应商字段含义未校准，不能据此认定账单或节省。`
  const input: StageInput = { out, options, extraction: extractSamples(snapshots, options.profile, redact), redact, errors, notices, usageNote }
  return options.stage === 'discover' ? discover(input) : extract(input)
}

function argumentsForSamples(args: string[]): Options | null {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
    help: { type: 'boolean', short: 'h' }, json: { type: 'boolean' }, out: { type: 'string' }, profile: { type: 'string' },
  } })
  if (values.help) return null
  const [stage, ...sources] = positionals, profile = values.profile ?? profiles[0]
  if (stage !== 'discover' && stage !== 'extract') throw new Error('必填阶段 discover 或 extract')
  if (!sources.length || values.out === undefined) throw new Error('缺少轨迹文件或 --out')
  if (!profiles.includes(profile)) throw new Error('Unknown extraction profile: ' + profile)
  return { stage, sources, profile, output: values.out, machine: values.json === true }
}

function main(args: string[]) {
  let options: Options | null
  try { options = argumentsForSamples(args) }
  catch (error) { return invalidDatasetArguments(args, usage, error) }
  if (!options) { console.log(usage); return 0 }
  return runDatasetStage(options.stage, options.output, options.sources, options.machine, out => sampleStage(out, options))
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2))
