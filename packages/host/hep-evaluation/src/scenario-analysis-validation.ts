import { join } from 'node:path'
import {
  CATEGORIES, SOURCE_DIAGNOSIS_SKIPPED, SOURCE_DIAGNOSIS_SKIPPED_BEFORE_INPUT, SOURCE_DIAGNOSIS_SKIPPED_FORMAT,
  VERDICTS, baseAnalysis, caseOutcome, effectReviewPassed, effectiveReviewMode, equal, evidenceRefs, exact,
  frozenDiagnosisMode, materialRef, missingToolReceipt, nonempty, object, rowsByCase, safeJson, stat, unique,
  type Fields, type RowsByCase,
} from './scenario-analysis-facts.ts'
import {
  effectSources, evidenceAccessScope, onlyEffectReviewFieldFailures, parseFindings, parseJsonOutput, parseReview, readableGroup,
  reviewBlockedBeforeInput, sourceBatchReceipts, sourceBatches, sourceResponse, validateEffectProjection, validateEvidenceAccess,
} from './scenario-analysis-evidence.ts'

type ScenarioSources = {
  lockedHarness(inputs: Fields): Fields[]
  reviewRoute(runDir: string, inputs: Fields): Fields
  targetRoute(runDir: string, cases: Fields[]): Fields
}

const evidenceExists = (runDir: string, ref: string) => materialRef(runDir, ref) &&
  ((stat(join(runDir, ref))?.size ?? 0) > 0 || ref.endsWith('/tools.jsonl'))

export function evidenceExcerpt(runDir: string, caseId: string) {
  if (!/^[A-Z0-9][A-Z0-9-]*$/.test(caseId)) return null
  const ref = `evidence/${caseId}/response.json`
  if (!materialRef(runDir, ref)) return null
  let output: any
  try { output = safeJson(join(runDir, ref)) } catch { return null }
  const values = Array.isArray(output?.assistant_texts) && output.assistant_texts.length
    ? output.assistant_texts : [output?.assistant_text]
  const texts = (values as unknown[]).filter(nonempty).map(text => [...text].slice(0, 4000).join(''))
  return texts.length ? { assistant_texts: texts, tool_events: [] } : null
}

const hypothesisFields = ['category', 'claim', 'support_case_ids', 'counterexample_case_ids', 'alternative', 'falsification']
export function validateHypotheses(value: unknown, affected: Set<string>, passed: Set<string>, groups: RowsByCase) {
  if (!exact(value, ['hypotheses']) || !Array.isArray(value.hypotheses) || value.hypotheses.length > 5) {
    throw new Error('analysis-output-invalid')
  }
  return value.hypotheses.map(item => {
    if (!exact(item, hypothesisFields) || !CATEGORIES.has(item.category) ||
      !['claim', 'alternative', 'falsification'].every(key => nonempty(item[key])) ||
      !Array.isArray(item.support_case_ids) || !item.support_case_ids.length || item.support_case_ids.some(id => !affected.has(id)) ||
      !Array.isArray(item.counterexample_case_ids) || item.counterexample_case_ids.some(id => !passed.has(id))) {
      throw new Error('analysis-output-invalid')
    }
    return { ...item, evidence_refs: unique(item.support_case_ids.flatMap(id => evidenceRefs(id, groups))) }
  })
}

function validateLegacy(value: Fields, runDir: string, rows: Fields[], inputs: Fields) {
  const baseline = baseAnalysis(rows, inputs, 'legacy', '')
  if (!exact(value, ['schema_version', 'run_id', 'scenes']) || value.run_id !== inputs.run_id ||
    !Array.isArray(value.scenes) || value.scenes.length !== baseline.scenes.length) {
    throw new Error('analysis.json 与本 Run 场景合同不一致')
  }
  const groups = rowsByCase(rows)
  for (const [index, scene] of value.scenes.entries()) {
    const expected = baseline.scenes[index]
    const fields = ['scene', 'case_ids', 'selected_case_ids', 'counts', 'status', 'reason', 'hypotheses']
    if (!exact(scene, object(scene) && Object.hasOwn(scene, 'analysis_session') ? [...fields, 'analysis_session'] : fields) ||
      scene.scene !== expected.scene || !equal(scene.case_ids, expected.case_ids) ||
      !equal(scene.selected_case_ids, expected.selected_case_ids) || !equal(scene.counts, expected.machine_counts)) {
      throw new Error('analysis.json 场景计数或字段无效')
    }
    if (!Array.isArray(scene.hypotheses)) throw new Error('analysis.json 假设字段无效')
    const selected: string[] = expected.selected_case_ids
    const affected = new Set(selected.filter(id => ['failed', 'inconclusive'].includes(caseOutcome(groups.get(id))) && evidenceExcerpt(runDir, id)))
    const passed = new Set(selected.filter(id => caseOutcome(groups.get(id)) === 'passed'))
    const raw = scene.hypotheses.filter(object).map(item => Object.fromEntries(hypothesisFields.map(key => [key, item[key]])))
    if (raw.length !== scene.hypotheses.length || !equal(validateHypotheses({ hypotheses: raw }, affected, passed, groups), scene.hypotheses)) {
      throw new Error('analysis.json 假设引用无效')
    }
  }
}

function validDiagnostic(item: unknown, runDir: string, allowNullRef: boolean) {
  return exact(item, ['stage', 'reason', 'evidence_ref']) && nonempty(item.stage) && nonempty(item.reason) &&
    ((allowNullRef && item.evidence_ref === null) || evidenceExists(runDir, item.evidence_ref))
}

function validateDiagnosisScope(item: Fields) {
  return exact(item, ['bundle', 'path', 'total_lines', 'sha256', 'read_ranges', 'complete']) &&
    typeof item.complete === 'boolean' && Array.isArray(item.read_ranges) && item.read_ranges.every(pair =>
      Array.isArray(pair) && pair.length === 2 && pair.every(n => Number.isSafeInteger(n) && n >= 1) && pair[0] <= pair[1])
}

function readDiagnosisSession(value: Fields, runDir: string, sessions: Set<string>, route: Fields) {
  const session = value.analysis_session
  if (session === null) return null
  if (!exact(session, ['session_id', 'route', 'evidence_ref']) || !nonempty(session.session_id) ||
    sessions.has(session.session_id) || (value.status === 'completed' && !equal(session.route, route)) ||
    session.evidence_ref !== sourceResponse || !materialRef(runDir, session.evidence_ref)) {
    throw new Error('source-diagnosis-session-invalid')
  }
  const raw = safeJson(join(runDir, session.evidence_ref))
  if (raw?.schema_version !== '2.0' && (raw?.session_id !== session.session_id || !equal(raw?.route, session.route))) {
    throw new Error('source-diagnosis-session-invalid')
  }
  return raw
}

function observedDiagnosisScope(raw: Fields, required: Fields[], completed: boolean) {
  try { return evidenceAccessScope(raw, required) }
  catch (error) { if (completed) throw error }
}

function checkDiagnosisScope(value: Fields, runDir: string, raw: any, ids: string[], route: Fields, sessions: Set<string>) {
  if (!value.scope.length) return null
  const required = readableGroup(runDir, 'source-diagnosis', ['evidence/analysis/harness.json', ...effectSources(runDir, ids)])
  let expected: Fields[] = required.map(item => ({ ...item, read_ranges: [], complete: false }))
  let findings: Fields[] | null = null
  if (raw?.schema_version === '2.0') {
    const batches = sourceBatches(required)
    if (Object.keys(batches).length < 2) throw new Error('source-diagnosis-batch-coverage-invalid')
    const result = sourceBatchReceipts(raw, batches, ids, runDir, route, sessions)
    if (!equal(value.analysis_session, result.firstSession)) throw new Error('source-diagnosis-session-invalid')
    if (value.status === 'completed' && result.incomplete) throw new Error('source-diagnosis-incomplete')
    expected = result.scope
    findings = result.findings
  } else if (raw) expected = observedDiagnosisScope(raw, required, value.status === 'completed') ?? expected
  if (!equal(value.scope, expected)) throw new Error('source-diagnosis-scope-mismatch')
  return findings
}

function validateCompletedDiagnosis(value: Fields, runDir: string, inputs: Fields, raw: unknown, ids: string[],
  findings: Fields[] | null, lockedHarness: ScenarioSources['lockedHarness']) {
  if (!object(raw) || !value.scope.length || !value.scope.every((item: Fields) => item.complete) ||
    value.diagnostic !== null || Object.hasOwn(raw, 'error') || raw.evidence_partial === true) {
    throw new Error('source-diagnosis-incomplete')
  }
  if (!findings) {
    const output = parseJsonOutput(raw.text ?? '')
    if (!exact(output, ['findings'])) throw new Error('source-diagnosis-output-invalid')
    findings = parseFindings(output.findings, ids, runDir, true)
  }
  if (!equal(findings, value.findings) || value.conclusion !== (findings.length ? 'findings' : 'no_findings')) {
    throw new Error('source-diagnosis-output-invalid')
  }
  const harness = safeJson(join(runDir, 'evidence/analysis/harness.json'))
  if (harness.source_id !== inputs.source_id || !equal(harness.files, lockedHarness(inputs))) {
    throw new Error('source-diagnosis-harness-mismatch')
  }
}

function validateSourceDiagnosis(value: unknown, runDir: string, inputs: Fields, sessions: Set<string>, route: Fields,
  reviewMode: string, skipReason: string | null, lockedHarness: ScenarioSources['lockedHarness']) {
  if (!exact(value, ['status', 'conclusion', 'reason', 'scope', 'findings', 'analysis_session', 'diagnostic']) ||
    !['completed', 'incomplete', 'not_requested'].includes(value.status) ||
    !['findings', 'no_findings', 'inconclusive'].includes(value.conclusion) || !nonempty(value.reason) ||
    !Array.isArray(value.scope) || !Array.isArray(value.findings)) throw new Error('source-diagnosis-invalid')
  if (!value.scope.every(validateDiagnosisScope)) throw new Error('source-diagnosis-scope-invalid')
  const requested = reviewMode === 'ai' && skipReason === null
  if ((value.status !== 'not_requested') !== requested) throw new Error('source-diagnosis-mode-invalid')
  if (skipReason && (value.reason !== skipReason || ['source-diagnosis', 'harness.json', 'readable/source-diagnosis']
    .some(path => stat(join(runDir, 'evidence/analysis', path))))) throw new Error('source-diagnosis-skip-evidence-invalid')
  if (value.status !== 'completed' && (value.findings.length || value.conclusion !== 'inconclusive')) {
    throw new Error('source-diagnosis-unverified-conclusion')
  }
  const ids: string[] = inputs.evaluation_cases.map((item: Fields) => item.case_id)
  const raw = readDiagnosisSession(value, runDir, sessions, route)
  const findings = checkDiagnosisScope(value, runDir, raw, ids, route, sessions)
  if (value.status === 'completed') validateCompletedDiagnosis(value, runDir, inputs, raw, ids, findings, lockedHarness)
  if (value.diagnostic !== null && !validDiagnostic(value.diagnostic, runDir, false)) {
    throw new Error('source-diagnosis-diagnostic-invalid')
  }
  if (value.status === 'not_requested' && (value.scope.length || value.analysis_session !== null || value.diagnostic !== null)) {
    throw new Error('source-diagnosis-not-requested-invalid')
  }
}

function validateTop(value: unknown, inputs: Fields, separated: boolean): asserts value is Fields {
  const top = ['schema_version', 'run_id', 'review_status', 'review_reason', 'reviewed_case_count', 'scenes']
  if (separated) top.push('source_diagnosis')
  if (!exact(value, top) || value.schema_version !== (separated ? '3.0' : '2.0') || value.run_id !== inputs.run_id ||
    !['completed', 'failed', 'not_requested'].includes(value.review_status) || typeof value.review_reason !== 'string' ||
    !Number.isSafeInteger(value.reviewed_case_count) || !Array.isArray(value.scenes)) {
    throw new Error('analysis.json 与本 Run 复核合同不一致')
  }
}

const sceneFields = ['scene', 'case_ids', 'selected_case_ids', 'machine_counts', 'review_status', 'review_reason',
  'case_reviews', 'findings', 'analysis_session', 'diagnostic']

function validateSceneFacts(scene: unknown, expected: Fields): asserts scene is Fields {
  if (!exact(scene, sceneFields) ||
    !['scene', 'case_ids', 'selected_case_ids', 'machine_counts'].every(key => equal(scene[key], expected[key])) ||
    !['completed', 'failed', 'not_requested', 'not_evaluated'].includes(scene.review_status) ||
    typeof scene.review_reason !== 'string' || !Array.isArray(scene.case_reviews) || !Array.isArray(scene.findings)) {
    throw new Error('analysis.json 场景事实或字段无效')
  }
}

function verifyReviewEvidence(runDir: string, inputs: Fields, scene: Fields, index: number, groups: RowsByCase,
  toolGaps: Record<string, string>, session: Fields, route: Fields) {
  if (scene.findings.length) throw new Error('effect-review-source-findings-forbidden')
  const required = readableGroup(runDir, `scene-${String(index + 1).padStart(2, '0')}`, effectSources(runDir, scene.selected_case_ids))
  const raw = safeJson(join(runDir, session.evidence_ref))
  if (raw.session_id !== session.session_id || !equal(raw.route, route)) throw new Error('effect-review-session-invalid')
  validateEvidenceAccess(raw, required)
  const { reviews } = parseReview(parseJsonOutput(raw.text ?? ''), scene, groups, runDir, { effectOnly: true, toolGaps })
  if (!equal(reviews, scene.case_reviews)) throw new Error('effect-review-output-mismatch')
  validateEffectProjection(runDir, inputs)
}

function verifyCaseReviews(scene: Fields, groups: RowsByCase, toolGaps: Record<string, string>) {
  if (!equal(scene.case_reviews.map((item: Fields) => item?.case_id), scene.selected_case_ids)) {
    throw new Error('analysis.json Case 复核覆盖无效')
  }
  for (const review of scene.case_reviews) {
    const id = review.case_id
    if (!exact(review, ['case_id', 'machine_verdict', 'reviewed_verdict', 'reason', 'evidence_refs']) ||
      review.machine_verdict !== caseOutcome(groups.get(id)) || !VERDICTS.includes(review.reviewed_verdict) ||
      (review.reviewed_verdict === 'passed' && Object.hasOwn(toolGaps, id)) || !nonempty(review.reason) ||
      !equal(review.evidence_refs, evidenceRefs(id, groups))) throw new Error('analysis.json Case 复核内容无效')
  }
}

function verifyReviewedScene(scene: Fields, route: Fields | null, sessions: Set<string>, runDir: string) {
  const session = scene.analysis_session
  if (scene.diagnostic !== null || !object(session)) throw new Error('analysis.json 已复核场景缺少 Session')
  if (!exact(session, ['session_id', 'route', 'evidence_ref']) || !nonempty(session.session_id) ||
    sessions.has(session.session_id) || !equal(session.route, route) || !evidenceExists(runDir, session.evidence_ref)) {
    throw new Error('analysis.json Session 来源无效')
  }
  sessions.add(session.session_id)
  return session
}

function validateAggregate(analysis: Fields, inputs: Fields, reviewMode: string, reviewed: number) {
  if (reviewed !== analysis.reviewed_case_count) throw new Error('analysis.json 已复核 Case 数不一致')
  const summary = analysis.review_status
  if (reviewMode === 'none' && (summary !== 'not_requested' || reviewed)) throw new Error('未请求证据复核的 Run 不应执行复核')
  if (reviewMode === 'ai' && summary === 'not_requested') throw new Error('已请求证据复核的 Run 不得跳过复核')
  if (summary === 'completed' && reviewed !== inputs.evaluation_cases.length) throw new Error('证据复核未覆盖全部已选 Case')
  if (['completed', 'not_requested'].includes(summary) && analysis.scenes.some((scene: Fields) =>
    scene.selected_case_ids.length && scene.review_status !== summary)) {
    throw new Error(summary === 'completed' ? 'analysis.json 全局复核状态与场景不一致' : 'analysis.json 轻量场景状态无效')
  }
}

function collectReviewSessions(value: Fields, runDir: string, sessions: Set<string>) {
  for (const index of value.scenes.keys()) {
    for (const name of ['response.json', 'attempt-01-response.json', 'attempt-02-response.json']) {
      const ref = `evidence/analysis/scene-${String(index + 1).padStart(2, '0')}/${name}`
      if (!materialRef(runDir, ref)) continue
      const raw = safeJson(join(runDir, ref))
      if (nonempty(raw?.session_id)) sessions.add(raw.session_id)
    }
  }
}

function validateScenes(value: Fields, baseline: Fields, runDir: string, inputs: Fields, groups: RowsByCase,
  toolGaps: Record<string, string>, route: Fields | null, sessions: Set<string>, separated: boolean) {
  let reviewed = 0
  for (const [index, scene] of value.scenes.entries()) {
    validateSceneFacts(scene, baseline.scenes[index])
    if (!validateSceneState(scene, runDir)) continue
    if (scene.review_status === 'completed') {
      const session = verifyReviewedScene(scene, route, sessions, runDir)
      if (separated) verifyReviewEvidence(runDir, inputs, scene, index, groups, toolGaps, session, route!)
      verifyCaseReviews(scene, groups, toolGaps)
      reviewed += scene.case_reviews.length
    }
    try { parseFindings(scene.findings, scene.selected_case_ids, runDir) }
    catch (error) { throw new Error('analysis.json 缺口归因引用无效', { cause: error }) }
  }
  return reviewed
}

function validateSceneState(scene: Fields, runDir: string) {
  const results = scene.case_reviews.length || scene.findings.length || scene.analysis_session !== null
  if (!scene.selected_case_ids.length) {
    if (scene.review_status !== 'not_evaluated' || results || scene.diagnostic !== null) {
      throw new Error('analysis.json 未选场景状态无效')
    }
    return false
  }
  if (scene.review_status !== 'completed' && results) throw new Error('analysis.json 未完成场景不得包含复核结论')
  if (scene.review_status === 'failed' && !validDiagnostic(scene.diagnostic, runDir, true)) {
    throw new Error('analysis.json 失败诊断无效')
  }
  return true
}

function validatedDiagnosisSkip(mode: string, value: Fields, runDir: string, inputs: Fields, groups: RowsByCase,
  toolGaps: Record<string, string>, route: Fields) {
  if (mode !== 'on-failure') return null
  const ids = new Set<string>(inputs.evaluation_cases.map((item: Fields) => item.case_id))
  if (value.review_status === 'completed' && effectReviewPassed(value.scenes, ids, groups)) return SOURCE_DIAGNOSIS_SKIPPED
  if (value.review_status !== 'failed' || value.source_diagnosis?.reason !== SOURCE_DIAGNOSIS_SKIPPED_FORMAT) return null
  if (!onlyEffectReviewFieldFailures(runDir, inputs, value.scenes, ids, groups, toolGaps, route)) {
    throw new Error('source-diagnosis-skip-evidence-invalid')
  }
  return SOURCE_DIAGNOSIS_SKIPPED_FORMAT
}

export function validateAnalysis(value: unknown, runDir: string, rows: Fields[], inputs: Fields,
  { lockedHarness, reviewRoute, targetRoute }: ScenarioSources) {
  const separated = Object.hasOwn(inputs, 'review_contract')
  const reviewMode = effectiveReviewMode(inputs)
  const mode = frozenDiagnosisMode(inputs, reviewMode)
  if (!separated && object(value) && value.schema_version === '1.0') {
    validateLegacy(value, runDir, rows, inputs)
    return
  }
  validateTop(value, inputs, separated)
  const baseline = baseAnalysis(rows, inputs, value.review_status, value.review_reason)
  if (value.scenes.length !== baseline.scenes.length) throw new Error('analysis.json 场景数量无效')
  const groups = rowsByCase(rows)
  const toolGaps = Object.fromEntries((inputs.evaluation_cases as Fields[]).flatMap(item => {
    const gap = missingToolReceipt(runDir, item)
    return gap ? [[item.case_id, gap]] : []
  }))
  const scanned = value.scenes.some((scene: Fields) => scene?.review_status === 'completed')
  const route = separated ? reviewRoute(runDir, inputs) : scanned ? targetRoute(runDir, inputs.evaluation_cases) : null
  const diagnosis = value.source_diagnosis
  const sessions = new Set<string>()
  if (separated && diagnosis?.reason === SOURCE_DIAGNOSIS_SKIPPED_BEFORE_INPUT) {
    const expected = mode === 'on-failure' ? reviewBlockedBeforeInput(runDir, rows, inputs) : null
    const forbidden = ['effect-inputs.json', 'readable', ...value.scenes.map((_: Fields, index: number) =>
      `scene-${String(index + 1).padStart(2, '0')}`)]
    if (!equal(expected, value) || forbidden.some(path => stat(join(runDir, 'evidence/analysis', path)))) {
      throw new Error('source-diagnosis-skip-evidence-invalid')
    }
    validateSourceDiagnosis(diagnosis, runDir, inputs, sessions, route!, reviewMode, SOURCE_DIAGNOSIS_SKIPPED_BEFORE_INPUT, lockedHarness)
    return
  }
  const reviewed = validateScenes(value, baseline, runDir, inputs, groups, toolGaps, route, sessions, separated)
  validateAggregate(value, inputs, reviewMode, reviewed)
  if (!separated) return
  collectReviewSessions(value, runDir, sessions)
  const skipReason = validatedDiagnosisSkip(mode, value, runDir, inputs, groups, toolGaps, route!)
  validateSourceDiagnosis(diagnosis, runDir, inputs, sessions, route!, reviewMode, skipReason, lockedHarness)
}
