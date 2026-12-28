import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import {
  ANALYSIS_ROOT, CASE_REVIEW_FIELDS_INVALID, CASE_REVIEW_OUTPUT, CATEGORIES, SOURCE_DIAGNOSIS_SKIPPED_BEFORE_INPUT,
  VERDICTS, analysisRelative, baseAnalysis, caseOutcome, decode, diagnostic, effectReviewPassed, emptySourceDiagnosis,
  equal, evidenceRefs, exact, materialRef, nonempty, object, readText, rowsByCase, safeJson, sha256, splitLines,
  stat, unique, writeJson, type Fields, type RowsByCase,
} from './scenario-analysis-facts.ts'

const analysisTools = ['glob', 'grep', 'read']
const evidenceNames = ['response.json', 'checks.json', 'tools.jsonl']
const digestPattern = /^[0-9a-f]{64}$/
const bundlePattern = /^[a-z0-9][a-z0-9-]*$/
export const sourceResponse = 'evidence/analysis/source-diagnosis/response.json'

export function canonicalJson(value: any): string {
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']'
  if (!object(value)) return JSON.stringify(value)
  const compare = (a: string, b: string) => {
    const x = [...a], y = [...b]
    for (let i = 0; i < Math.min(x.length, y.length); i++) {
      const difference = x[i].codePointAt(0)! - y[i].codePointAt(0)!
      if (difference) return difference
    }
    return x.length - y.length
  }
  return '{' + Object.keys(value).sort(compare).map(key => JSON.stringify(key) + ':' + canonicalJson(value[key])).join(',') + '}'
}

export function effectInputs(runDir: string, inputs: Fields) {
  const keys = ['schema_version', 'run_id', 'source_id', 'source_kind', 'source_ref', 'baseline_ref',
    'candidate_sha256', 'harness_trees', 'reference_tree', 'evaluation_sha256', 'evaluation_cases',
    'case_catalog', 'selection_mode', 'review_mode', 'review_contract', 'configured_capabilities',
    'declared_guard', 'evaluation_implementation', 'dependency_env', 'git_version', 'program_origin',
    'asset_origin', 'business_origin', 'model', 'executor', 'mcp_fixture', 'external_inputs']
  const projection = Object.fromEntries(keys.filter(key => Object.hasOwn(inputs, key)).map(key => [key, inputs[key]]))
  if (object(inputs.harness_review)) {
    projection.harness_review = { ...inputs.harness_review,
      sources: (inputs.harness_review.sources ?? []).map(({ content: _content, ...id }: Fields) => id) }
  }
  return { schema_version: 1, authoritative: false, scope: 'business-evidence',
    inputs_lock_sha256: sha256(readFileSync(join(runDir, 'inputs.lock.json'))),
    representation: '业务字段与全部资产身份投影；源码正文保留在原锁及独立源码诊断材料中。',
    inputs: projection }
}

export function effectSources(runDir: string, ids: string[]) {
  const common = ['evidence/analysis/effect-inputs.json', 'results.jsonl']
  if (stat(join(runDir, 'artifacts/index.json'))) common.push('evidence/analysis/business-artifacts.json')
  return [...common, ...ids.flatMap(id => [...evidenceNames, 'trace.jsonl'].map(name => `evidence/${id}/${name}`))]
}

export function businessArtifacts(runDir: string) {
  const index = join(runDir, 'artifacts/index.json')
  if (!stat(index)) return null
  const value = safeJson(index)
  if (!object(value) || !Array.isArray(value.artifacts)) throw new Error('business-artifacts-invalid')
  const files = value.artifacts.map((item: Fields) => {
    const path = analysisRelative(item.path)
    if (!path.startsWith('artifacts/')) throw new Error('business-artifact-path-invalid')
    if (!materialRef(runDir, path)) throw new Error('business-artifact-missing')
    const content = readFileSync(join(runDir, path))
    if (sha256(content) !== item.sha256 || content.length !== item.size) throw new Error('business-artifact-digest-mismatch')
    return { ...item, content: decode(content) }
  })
  return { index_sha256: sha256(readFileSync(index)), artifacts: files }
}

export function caseEvidence(runDir: string, item: Fields, groups: RowsByCase) {
  const id = item.case_id
  if (!/^[A-Z0-9][A-Z0-9-]*$/.test(id)) throw new Error('invalid-evidence-case')
  const root = join(runDir, 'evidence', id)
  if (!materialRef(runDir, `evidence/${id}/tools.jsonl`)) throw new Error('missing-evidence-tools')
  for (const line of splitLines(readText(join(root, 'tools.jsonl')))) {
    if (!line.trim()) continue
    const value = JSON.parse(line)
    if (!object(value) || !object(value.event)) throw new Error('invalid-evidence-tools')
  }
  safeJson(join(root, 'response.json'))
  safeJson(join(root, 'checks.json'))
  return { case_id: id, inputs: item.inputs, expected_behavior: item.expected_behavior,
    machine_verdict: caseOutcome(groups.get(id)), evidence_dir: `evidence/${id}` }
}

const beforeInput: Record<string, string | null> = {
  'target-session-create': null, 'target-session-verify': 'target-session-created', 'target-tools-readiness': 'target-session-verified',
}
function blockedBeforeInput(runDir: string, item: Fields, rows: Fields[] = []) {
  const id = item.case_id
  if (!/^U-[A-Z0-9-]+$/.test(id) || rows.length !== 1) return false
  const ref = `evidence/${id}`
  const root = join(runDir, ref)
  try {
    if (!materialRef(runDir, ref + '/checks.json')) return false
    const checks = safeJson(join(root, 'checks.json'))
    if (!object(checks)) return false
    const { failure_stage: stage, failure_reason: reason } = checks
    if (typeof stage !== 'string' || !Object.hasOwn(beforeInput, stage) ||
      ![`api-${stage}-failed`, 'identity-drift', 'case-hard-timeout'].includes(reason) ||
      checks.last_successful_step !== beforeInput[stage] || checks.request_id !== null || checks.input_index !== null ||
      checks.schema_version !== '1.0' || checks.case_id !== id || checks.transport !== 'api' ||
      checks.completed !== false || checks.trace_available !== false || !nonempty(checks.error_code)) return false
    if (!['case-result.json', 'response.json'].every(name => materialRef(runDir, ref + '/' + name))) return false
    const receipt = safeJson(join(root, 'case-result.json'))
    const response = safeJson(join(root, 'response.json'))
    const expected = { execution_status: 'error', verdict: 'inconclusive', evidence_ref: ref, failure_reason: reason }
    return object(receipt) && receipt.case_id === id &&
      Object.entries(expected).every(([key, value]) => rows[0][key] === value && receipt[key] === value) &&
      equal(response, { inputs: item.inputs, assistant_texts: [], turns: [], session_id: checks.session_id ?? null }) &&
      ['trace.jsonl', 'tools.jsonl'].every(name => {
        const file = stat(join(root, name))
        return file?.isFile() && file.size === 0
      })
  } catch { return false }
}

export function reviewBlockedBeforeInput(runDir: string, rows: Fields[], inputs: Fields) {
  const cases: Fields[] = inputs.evaluation_cases
  const groups = rowsByCase(rows)
  if (!cases.length || cases.length !== rows.length || !cases.every(item => blockedBeforeInput(runDir, item, groups.get(item.case_id)))) return null
  const reason = SOURCE_DIAGNOSIS_SKIPPED_BEFORE_INPUT
  const analysis = baseAnalysis(rows, inputs, 'failed', reason)
  diagnostic(analysis, 'target-before-input', reason)
  analysis.source_diagnosis = emptySourceDiagnosis('not_requested', reason)
  return analysis
}

const readable = 'evidence/analysis/readable'
const representation = '场景内 JSON/JSONL 语义无损视图：S 绑定原文件摘要，J 是可连续重组的 JSON，' +
  'B 表示 JSONL 空白行，C 定义工具结果中的 $analysis_content_ref；原文件仍是事实源。'

function addRecord(records: string[], kind: string, prefix: string, payload: string) {
  const chars = [...payload]
  const count = Math.max(1, Math.ceil(chars.length / 1500))
  for (let position = 0; position < count; position++) {
    records.push(kind + '\t' + prefix + '\t' + (position + 1) + '/' + count + '\t' +
      chars.slice(position * 1500, position * 1500 + 1500).join('') + '\n')
  }
}

function readableSource(runDir: string, relative: string, index: number, records: string[], contents: Map<string, string>) {
  if (!materialRef(runDir, relative)) throw new Error('missing-readable-source')
  const bytes = readFileSync(join(runDir, relative))
  let content: string
  try { content = decode(bytes) } catch { throw new Error('non-utf8-readable-source') }
  const format = relative.endsWith('.jsonl') ? 'jsonl' : 'json'
  const lines = format === 'jsonl' ? splitLines(content) : [content]
  const digest = sha256(bytes)
  records.push(`S\t${index}\t${JSON.stringify(relative)}\t${bytes.length}\t${digest}\t${format}\t${lines.length}\n`)
  lines.forEach((line, idx) => {
    const key = `${index}\t${idx + 1}`
    const blank = format === 'jsonl' && !line.trim()
    let value: any
    try { value = blank ? null : JSON.parse(line) } catch { throw new Error('invalid-readable-json') }
    if (value === null) { records.push('B\t' + key + '\n'); return }
    const blocks = value?.event?.data?.message?.content
    if (basename(relative) === 'tools.jsonl' && Array.isArray(blocks)) {
      for (const block of blocks) {
        if (!object(block) || !Object.hasOwn(block, 'content')) continue
        const canonical = canonicalJson(block.content)
        const hash = sha256(canonical)
        if (contents.has(hash) && contents.get(hash) !== canonical) throw new Error('readable-content-digest-collision')
        contents.set(hash, canonical)
        block.content = { $analysis_content_ref: hash }
      }
    }
    addRecord(records, 'J', key, canonicalJson(value))
  })
  return { source: relative, format, records: lines.length, bytes: bytes.length, sha256: digest }
}

function writeParts(runDir: string, bundle: string, records: string[]) {
  const target = join(runDir, readable, bundle)
  mkdirSync(target)
  const descriptors: Fields[] = []
  let part: string[] = [], partBytes = 0
  function flush() {
    if (!part.length) return
    const path = `${readable}/${bundle}/part-${String(descriptors.length + 1).padStart(3, '0')}.txt`
    const payload = part.join('')
    writeFileSync(join(runDir, path), payload, { flag: 'wx' })
    descriptors.push({ bundle, path, total_lines: part.length, sha256: sha256(payload) })
    part = []
    partBytes = 0
  }
  for (const encoded of records) {
    const bytes = Buffer.byteLength(encoded)
    if (bytes >= 35 * 1024) throw new Error('readable-record-too-large')
    if (part.length >= 2000 || partBytes + bytes > 35 * 1024) flush()
    part.push(encoded)
    partBytes += bytes
  }
  flush()
  return descriptors
}

export function writeReadableViews(runDir: string, groups: Record<string, string[]>) {
  const root = join(runDir, readable)
  mkdirSync(root, { recursive: true })
  if (!stat(root)?.isDirectory()) throw new Error('invalid-readable-manifest')
  const path = join(root, 'manifest.json')
  let manifest: Fields[] = []
  if (stat(path)) {
    const prior = safeJson(path)
    if (!object(prior) || prior.schema_version !== '2.0' || !Array.isArray(prior.groups) ||
      prior.groups.some((item: Fields) => !object(item) || Object.hasOwn(groups, item.bundle))) {
      throw new Error('invalid-readable-manifest')
    }
    manifest = prior.groups
  }
  const result: Record<string, Fields[]> = {}
  for (const [bundle, sources] of Object.entries(groups)) {
    if (!bundlePattern.test(bundle)) throw new Error('invalid-readable-bundle')
    const records: string[] = []
    const contents = new Map<string, string>()
    const manifestSources = unique(sources).map((source, index) => readableSource(runDir, analysisRelative(source), index + 1, records, contents))
    for (const [digest, canonical] of contents) addRecord(records, 'C', digest, canonical)
    const descriptors = writeParts(runDir, bundle, records)
    result[bundle] = descriptors
    manifest.push({ bundle, sources: manifestSources, content_refs: contents.size, parts: descriptors })
  }
  writeJson(path, { schema_version: '2.0', authoritative: false, representation, groups: manifest })
  return result
}

function verifyReadablePart(runDir: string, bundle: string, item: Fields) {
  const prefix = `${readable}/${bundle}/`
  if (!exact(item, ['bundle', 'path', 'total_lines', 'sha256']) || item.bundle !== bundle ||
    typeof item.path !== 'string' || !item.path.startsWith(prefix) || !/^part-[0-9]{3}\.txt$/.test(item.path.slice(prefix.length))) {
    throw new Error('analysis-readable-part-invalid')
  }
  if (!materialRef(runDir, item.path)) throw new Error('analysis-readable-part-mismatch')
  const bytes = readFileSync(join(runDir, item.path))
  if (sha256(bytes) !== item.sha256 || splitLines(decode(bytes)).length !== item.total_lines) {
    throw new Error('analysis-readable-part-mismatch')
  }
}

export function readableGroup(runDir: string, bundle: string, sources: string[]) {
  const path = `${readable}/manifest.json`
  if (!materialRef(runDir, path)) throw new Error('analysis-readable-group-invalid')
  const manifest = safeJson(join(runDir, path))
  const groups = Array.isArray(manifest?.groups) ? manifest.groups.filter((item: unknown) => object(item) && item.bundle === bundle) : []
  if (groups.length !== 1 || !Array.isArray(groups[0].parts)) {
    throw new Error('analysis-readable-group-invalid')
  }
  const group = groups[0]
  if (!Array.isArray(group.sources) || !equal(group.sources.map((item: Fields) => item?.source), unique(sources))) {
    throw new Error('analysis-readable-source-coverage-invalid')
  }
  for (const source of group.sources) {
    if (!materialRef(runDir, source.source)) throw new Error('analysis-readable-source-missing')
    const content = readFileSync(join(runDir, source.source))
    if (content.byteLength !== source.bytes || sha256(content) !== source.sha256) {
      throw new Error('analysis-readable-source-mismatch')
    }
  }
  for (const item of group.parts) verifyReadablePart(runDir, bundle, item)
  if (!group.parts.length) throw new Error('analysis-readable-group-empty')
  return group.parts as Fields[]
}

function requiredParts(items: Fields[]) {
  const required = new Map<string, number>()
  for (const item of items) {
    if (!exact(item, ['bundle', 'path', 'total_lines', 'sha256']) || !bundlePattern.test(item.bundle) ||
      !Number.isSafeInteger(item.total_lines) || item.total_lines < 1 || !digestPattern.test(item.sha256)) {
      throw new Error('analysis-required-evidence-invalid')
    }
    const path = analysisRelative(item.path)
    const prefix = `${readable}/${item.bundle}/`
    if (required.has(path) || !path.startsWith(prefix) || !/^part-[0-9]{3}\.txt$/.test(path.slice(prefix.length))) {
      throw new Error('analysis-required-evidence-invalid')
    }
    required.set(path, item.total_lines)
  }
  return required
}

function checkRetry(access: Fields, index: number, accesses: Fields[]) {
  const result = access.result
  const idx = result.recovered_by
  if (access.name !== 'read' || !exact(result, ['is_error', 'error_code', 'recovered_by']) ||
    result.error_code !== 'INVALID_ARGS' || !Number.isSafeInteger(idx) || idx <= index || idx >= accesses.length) {
    throw new Error('analysis-tools-invalid')
  }
  const retry = accesses[idx]
  if (!object(retry) || retry.name !== 'read' || !object(retry.arguments) || retry.result?.is_error !== false ||
    analysisRelative(access.arguments.file_path) !== analysisRelative(retry.arguments.file_path)) throw new Error('analysis-tools-invalid')
}

function markRead(access: Fields, required: Map<string, number>, covered: Map<string, Set<number>>) {
  if (!exact(access.result, ['is_error', 'read'])) throw new Error('analysis-tools-invalid')
  const result = access.result.read
  const path = analysisRelative(access.arguments.file_path)
  if (!exact(result, ['path', 'offset', 'line_numbers', 'total_lines']) ||
    !Number.isSafeInteger(result.offset) || result.offset < 1 || !Number.isSafeInteger(result.total_lines) || result.total_lines < 0 ||
    !Array.isArray(result.line_numbers) || (result.total_lines === 0 && (result.offset !== 1 || result.line_numbers.length)) ||
    analysisRelative(result.path) !== path ||
    result.line_numbers.some((n: unknown, i: number) => !Number.isSafeInteger(n) || n !== result.offset + i)) {
    throw new Error('analysis-tools-invalid')
  }
  const total = required.get(path)
  if (total === undefined) return
  if (result.total_lines !== total || result.line_numbers.some((n: number) => n > total)) {
    throw new Error('analysis-required-evidence-invalid')
  }
  const lines = covered.get(path) ?? new Set<number>()
  for (const value of result.line_numbers) lines.add(value)
  covered.set(path, lines)
}

export function evidenceAccessScope(raw: Fields, items: Fields[], bounded = false) {
  const accesses = raw.tool_accesses
  const names: unknown = raw.tool_names
  if (!Array.isArray(names) || !equal([...names].sort(), analysisTools) || !Array.isArray(accesses) || !accesses.length) {
    throw new Error('analysis-tools-invalid')
  }
  const required = requiredParts(items)
  const covered = new Map<string, Set<number>>()
  for (const [index, access] of accesses.entries()) {
    observeEvidenceAccess(access, index, accesses, required, covered, bounded)
  }
  return items.map(item => {
    const seen = covered.get(analysisRelative(item.path)) ?? new Set<number>()
    const ranges: [number, number][] = []
    for (const line of [...seen].sort((a, b) => a - b)) {
      const last = ranges.at(-1)
      if (last && last[1] + 1 === line) last[1] = line
      else ranges.push([line, line])
    }
    return { ...item, read_ranges: ranges, complete: seen.size === item.total_lines }
  })
}

function observeEvidenceAccess(access: unknown, index: number, accesses: Fields[], required: Map<string, number>,
  covered: Map<string, Set<number>>, bounded: boolean) {
  if (!exact(access, ['name', 'arguments', 'result']) || !analysisTools.includes(access.name) ||
    !object(access.arguments) || !object(access.result)) throw new Error('analysis-tools-invalid')
  if (bounded && (access.name !== 'read' || !required.has(analysisRelative(access.arguments.file_path)))) {
    throw new Error('source-diagnosis-batch-read-out-of-scope')
  }
  if (access.result.is_error === true) return checkRetry(access, index, accesses)
  if (access.result.is_error !== false) throw new Error('analysis-tools-invalid')
  if (access.name === 'read') return markRead(access, required, covered)
  if (Object.hasOwn(access.arguments, 'path')) analysisRelative(access.arguments.path)
  if (!exact(access.result, ['is_error'])) throw new Error('analysis-tools-invalid')
}

export function validateEvidenceAccess(raw: Fields, required: Fields[]) {
  if (evidenceAccessScope(raw, required).some(item => !item.complete)) throw new Error('analysis-required-evidence-not-read')
}

export function parseJsonOutput(text: string): any {
  try { return JSON.parse(text) }
  catch (error) {
    const match = /^\s*```(?:json)?[ \t]*\r?\n(.*?)\r?\n```[ \t]*\s*$/is.exec(text)
    if (!match) throw error
    return JSON.parse(match[1])
  }
}

const findingFields = ['category', 'observed_gap', 'root_cause_hypothesis', 'support_case_ids',
  'counterexample_case_ids', 'evidence_refs', 'alternative', 'falsification']

function listWithin(items: unknown, allowed: string[], required = false): items is string[] {
  return Array.isArray(items) && (!required || !!items.length) && new Set(items).size === items.length &&
    items.every(item => allowed.includes(item))
}

export function parseFindings(value: unknown, selected: string[], runDir: string, source = false) {
  if (!Array.isArray(value)) throw new Error('analysis-output-invalid')
  for (const item of value) {
    if (!exact(item, findingFields) || !CATEGORIES.has(item.category) ||
      !['observed_gap', 'root_cause_hypothesis', 'alternative', 'falsification'].every(key => nonempty(item[key])) ||
      !listWithin(item.support_case_ids, selected, true) || !listWithin(item.counterexample_case_ids, selected)) {
      throw new Error('analysis-output-invalid')
    }
    const refs = [...item.support_case_ids, ...item.counterexample_case_ids].flatMap(id =>
      evidenceNames.map(name => `evidence/${id}/${name}`))
    if (source) refs.push('evidence/analysis/harness.json')
    if (!listWithin(item.evidence_refs, refs, true) || !item.evidence_refs.every((ref: string) =>
      materialRef(runDir, ref) && (ref.endsWith('/tools.jsonl') || (stat(join(runDir, ref))?.size ?? 0) > 0))) {
      throw new Error('analysis-output-invalid')
    }
  }
  return value as Fields[]
}

export function parseReview(value: unknown, scene: Fields, groups: RowsByCase, runDir: string,
  options: { effectOnly?: boolean, toolGaps?: Record<string, string> } = {}) {
  if (!exact(value, ['case_reviews', 'findings']) || !Array.isArray(value.case_reviews) || !Array.isArray(value.findings)) {
    throw new Error('analysis-output-invalid')
  }
  if (options.effectOnly && value.findings.length) throw new Error('effect-review-source-findings-forbidden')
  const selected: string[] = scene.selected_case_ids
  const seen = new Set<string>()
  const reviews = value.case_reviews.map(item => {
    if (!exact(item, Object.keys(CASE_REVIEW_OUTPUT))) throw new Error(CASE_REVIEW_FIELDS_INVALID)
    const id = item.case_id
    if (!selected.includes(id) || seen.has(id) || !VERDICTS.includes(item.reviewed_verdict) || !nonempty(item.reason)) {
      throw new Error('analysis-output-invalid')
    }
    seen.add(id)
    const gap = item.reviewed_verdict === 'passed' ? options.toolGaps?.[id] : undefined
    return { case_id: id, machine_verdict: caseOutcome(groups.get(id)),
      reviewed_verdict: gap ? 'inconclusive' : item.reviewed_verdict,
      reason: gap || item.reason.trim(), evidence_refs: evidenceRefs(id, groups) }
  })
  if (!equal(reviews.map(item => item.case_id), selected)) throw new Error('analysis-case-coverage-invalid')
  return { reviews, findings: parseFindings(value.findings, selected, runDir) }
}

export function validateEffectProjection(runDir: string, inputs: Fields) {
  const path = 'evidence/analysis/effect-inputs.json'
  if (!materialRef(runDir, path) || !equal(safeJson(join(runDir, path)), effectInputs(runDir, inputs))) {
    throw new Error('effect-input-projection-mismatch')
  }
  const artifacts = businessArtifacts(runDir)
  if (artifacts && !equal(safeJson(join(runDir, 'evidence/analysis/business-artifacts.json')), artifacts)) {
    throw new Error('effect-artifact-projection-mismatch')
  }
}

function extraMachineFieldOnly(value: any, scene: Fields, groups: RowsByCase, runDir: string) {
  try { parseReview(value, scene, groups, runDir, { effectOnly: true }); return false }
  catch (error) { if ((error as Error).message !== CASE_REVIEW_FIELDS_INVALID) return false }
  if (!value.case_reviews.every(object)) return false
  const projected = { ...value, case_reviews: value.case_reviews.map(({ machine_verdict: _verdict, ...item }: Fields) => item) }
  const { reviews } = parseReview(projected, scene, groups, runDir, { effectOnly: true })
  return reviews.every(item => item.reviewed_verdict === 'passed' && item.evidence_refs.length > 0)
}

function fieldFailureSession(runDir: string, index: number, scene: Fields, groups: RowsByCase, route: Fields): unknown {
  if (scene.review_status !== 'failed' || scene.diagnostic?.stage !== 'parse' ||
    scene.diagnostic?.reason !== CASE_REVIEW_FIELDS_INVALID) return undefined
  const bundle = `scene-${String(index + 1).padStart(2, '0')}`
  const directory = join(runDir, 'evidence/analysis', bundle)
  const first = safeJson(join(directory, 'attempt-01-response.json'))
  const second = safeJson(join(directory, 'attempt-02-response.json'))
  if (!object(first) || !object(second) || !equal(second, safeJson(join(directory, 'response.json')))) return undefined
  const required = readableGroup(runDir, bundle, effectSources(runDir, scene.selected_case_ids))
  for (const attempt of [first, second]) {
    if (attempt.session_id !== first.session_id || !equal(attempt.route, route) ||
      Object.hasOwn(attempt, 'error') || attempt.scene_id !== bundle) return undefined
    validateEvidenceAccess(attempt, required)
    if (!extraMachineFieldOnly(parseJsonOutput(attempt.text), scene, groups, runDir)) return undefined
  }
  return first.session_id
}

export function onlyEffectReviewFieldFailures(runDir: string, inputs: Fields, scenes: Fields[], selected: Set<string>,
  groups: RowsByCase, toolGaps: Record<string, string>, route: Fields) {
  if (!selected.size || [...selected].some(id => Object.hasOwn(toolGaps, id) || caseOutcome(groups.get(id)) !== 'passed')) return false
  let sawFieldsError = false
  const checked = new Set<string>(), sessions = new Set<string>()
  try {
    for (const [index, scene] of scenes.entries()) {
      const ids = new Set<string>(scene.selected_case_ids)
      if (!ids.size) continue
      if ([...ids].some(id => checked.has(id))) return false
      const passed = effectReviewPassed([scene], ids, groups)
      const sessionId = passed ? scene.analysis_session.session_id : fieldFailureSession(runDir, index, scene, groups, route)
      if (!nonempty(sessionId) || sessions.has(sessionId)) return false
      sawFieldsError ||= !passed
      sessions.add(sessionId)
      for (const id of ids) checked.add(id)
    }
    if (sawFieldsError) validateEffectProjection(runDir, inputs)
  } catch { return false }
  return sawFieldsError && equal(checked, selected)
}

export function sourceBatches(required: Fields[]) {
  const batches: Record<string, Fields[]> = {}
  for (let offset = 0; offset < required.length; offset += 10) {
    const id = `scene-${String(offset / 10 + 1).padStart(2, '0')}`
    batches[id] = required.slice(offset, offset + 10)
  }
  return batches
}

export function sourceBatchReceipts(bundle: any, batches: Record<string, Fields[]>, selected: string[],
  runDir: string, route: Fields, used: Set<string>) {
  if (!exact(bundle, ['schema_version', 'results']) || bundle.schema_version !== '2.0' ||
    !Array.isArray(bundle.results) || !bundle.results.every(object) ||
    !equal(bundle.results.map((item: Fields) => item.scene_id), Object.keys(batches))) {
    throw new Error('source-diagnosis-batch-coverage-invalid')
  }
  const sessions = new Set(used), scope: Fields[] = [], findings: Fields[] = []
  let firstSession: Fields | null = null, incomplete: string | null = null
  for (const [index, parts] of Object.values(batches).entries()) {
    const raw = bundle.results[index]
    let batchScope: Fields[] = parts.map(item => ({ ...item, read_ranges: [], complete: false }))
    try {
      const id = raw.session_id
      if (!nonempty(id) || sessions.has(id)) throw new Error('source-diagnosis-session-invalid')
      sessions.add(id)
      firstSession ??= { session_id: id, route: raw.route ?? null, evidence_ref: sourceResponse }
      batchScope = evidenceAccessScope(raw, parts, true)
      appendBatchFindings(raw, route, batchScope, selected, runDir, findings)
    } catch (error) { incomplete ??= (error as Error).message || 'source-diagnosis-incomplete' }
    scope.push(...batchScope)
  }
  return { firstSession, scope, findings, incomplete }
}

function appendBatchFindings(raw: Fields, route: Fields, scope: Fields[], selected: string[], runDir: string, findings: Fields[]) {
  if (Object.hasOwn(raw, 'error')) throw new Error(typeof raw.error === 'string' && bundlePattern.test(raw.error)
    ? raw.error : 'source-diagnosis-session-error')
  if (!equal(raw.route, route) || raw.evidence_partial === true || scope.some(item => !item.complete)) {
    throw new Error('source-diagnosis-incomplete')
  }
  const output = parseJsonOutput(raw.text ?? '')
  if (!exact(output, ['findings'])) throw new Error('source-diagnosis-output-invalid')
  for (const finding of parseFindings(output.findings, selected, runDir, true)) {
    if (!findings.some(item => equal(item, finding))) findings.push(finding)
  }
}
