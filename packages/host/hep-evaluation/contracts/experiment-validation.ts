import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { load as loadYamlValue } from 'js-yaml'
import { VERSION_ID } from '@harness-engineering-platform/hep-assets/version-id'
import { casesDigest } from '../src/frozen-input.ts'
import { summarizeReview, summarizeSourceDiagnosis } from '../src/scenario-analysis.ts'
import { loadEvaluation } from './evaluation-file.ts'
import {
  EXECUTION_STATUSES, FINAL_STATUSES, GAP_CLASSIFICATIONS, RUN_ID, RUN_STATUSES, VERDICTS,
  digest, has, isFile, isObject, isOn, objectKeysAre, pathInfo, textValue, validateEvidenceRef, type JsonMap,
} from './run-evidence-files.ts'

const LEGACY_IDS = new Set([
  ...Array.from({ length: 13 }, (_, index) => 'EXP-security-operations-expert-' + String(index + 1).padStart(3, '0')),
  'EXP-security-operations-expert-020', 'EXP-test01-001', 'EXP-test01-002',
])
const RELEASE = /^[a-z0-9]+(?:-[a-z0-9]+)*-v[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/
const OUTCOMES = ['adopt', 'continue', 'reject', 'inconclusive']
const DIGEST = /^[a-f0-9]{64}$/
const NONMATERIAL = ['.gitkeep', '.keep', '.DS_Store']
const PLACEHOLDERS = ['todo', 'tbd', '待补充', '占位']
const RESULT_FIELDS = ['run_id', 'trial_id', 'input_id', 'execution_status', 'verdict', 'observation', 'evidence_ref']
const GAP_FIELDS = ['gap_id', 'run_id', 'classification', 'title', 'observed', 'next_step']

type Finding = { code: string; message: string; path: string }
type Validation = { schema_version: '1.0'; experiment_id?: string; valid: boolean; errors: Finding[]; warnings: Finding[] }
type ValidateAnalysis = (value: unknown, runDir: string, rows: JsonMap[], inputs: JsonMap) => unknown

function reporter(errors: Finding[]) {
  return (code: string, message: string, path: string) => errors.push({ code, message, path })
}

const message = (error: unknown) => error instanceof Error ? error.message : String(error)
const equal = (left: unknown, right: unknown) => isDeepStrictEqual(left, right)
const isDigest = (value: unknown): value is string => typeof value === 'string' && DIGEST.test(value)
const nonemptyString = (value: unknown): value is string => typeof value === 'string' && value.length > 0
const currentEvidence = (path: string) => digest(isFile(path) ? readFileSync(path) : Buffer.alloc(0))
const readJson = (path: string): unknown => JSON.parse(readFileSync(path, 'utf8'))

function loadYaml(path: string) {
  if (!isFile(path)) throw new Error(`缺少 YAML 文件：${path}`)
  const data = loadYamlValue(readFileSync(path, 'utf8'))
  if (!isObject(data)) throw new Error('必须是 YAML object')
  return data
}

function hasText(path: string) {
  if (!isFile(path)) return false
  let comment = false
  for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
    const item = line.trim()
    if (item.includes('<!--')) comment = true
    if (!comment && item && !item.startsWith('#') && !PLACEHOLDERS.includes(item.toLowerCase())) return true
    if (item.includes('-->')) comment = false
  }
  return false
}

function hasMaterialFiles(path: string) {
  return Boolean(pathInfo(path)?.isDirectory() && readdirSync(path, { recursive: true, withFileTypes: true })
    .some(entry => entry.isFile() && !NONMATERIAL.includes(entry.name) && (pathInfo(join(entry.parentPath, entry.name))?.size ?? 0) > 0))
}

function validBaseline(value: unknown) {
  return typeof value === 'string' && (value === 'none:first-experiment'
    || value.startsWith('git:') && /^[0-9a-f]{40}$/.test(value.slice(4))
    || value.startsWith('release:') && RELEASE.test(value.slice(8)))
}

function validIdList(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && value.every(textValue) && new Set(value).size === value.length
}

export function validSourceVerification(value: unknown, withImplementation = false, withMcpFixture = false) {
  if (!isObject(value) || !objectKeysAre(value, ['status', 'reason', 'checks'])) return false
  const components = new Set(['candidate', 'workspace', 'presets', 'managed'])
  if (withImplementation) components.add('evaluation_implementation')
  if (withMcpFixture) components.add('mcp_fixture')
  if (!Array.isArray(value.checks) || value.checks.length !== components.size) return false
  const statuses = new Set<string>()
  for (const item of value.checks) {
    if (!isObject(item) || typeof item.component !== 'string' || !components.delete(item.component)) return false
    const { expected_sha256: expected = null, actual_sha256: actual = null, status } = item
    if (expected !== null && !isDigest(expected)) return false
    const keys = ['component', 'status', 'expected_sha256', 'actual_sha256']
    if (status === 'matched' || status === 'changed') {
      if (!isDigest(expected) || !isDigest(actual) || (status === 'matched') !== (expected === actual) || !objectKeysAre(item, keys)) return false
    } else if (status === 'unavailable' && actual === null && typeof item.error_type === 'string') {
      if (!objectKeysAre(item, [...keys, 'error_type'])) return false
    } else return false
    statuses.add(status)
  }
  const status = statuses.has('changed') ? 'changed' : statuses.has('unavailable') ? 'unavailable' : 'matched'
  const reason = status === 'matched' ? null : `source-${status}`
  return value.status === status && value.reason === reason
}

function materialEvidence(directory: string, value: unknown) {
  try { validateEvidenceRef(directory, value); return true } catch { return false }
}

function jsonLines(path: string, invalid: (line: number, error: unknown) => void) {
  return readFileSync(path, 'utf8').split(/\r?\n/).flatMap((line, index) => {
    if (!line.trim()) return []
    try { return [{ line: index + 1, row: JSON.parse(line) as unknown }] }
    catch (error) { invalid(index + 1, error); return [] }
  })
}

function validateResult(path: string, runId: string, caseIds: Set<string>, err: ReturnType<typeof reporter>) {
  const seen = new Set<string>(), rows: JsonMap[] = []
  for (const { line, row } of jsonLines(path, (line, error) => err('RESULT_JSON', `第 ${line} 行不是合法 JSON：${message(error)}`, path))) {
    const add = (code: string, detail: string) => err(code, `第 ${line} 行${detail}`, path)
    if (!isObject(row)) { add('RESULT_OBJECT', '必须是 object'); continue }
    const missing = RESULT_FIELDS.filter(key => !Object.hasOwn(row, key))
    if (missing.length) { add('RESULT_FIELDS', '缺少：' + missing.join(', ')); continue }
    const { trial_id: trial, input_id: id, execution_status: execution, verdict } = row
    if (row.run_id !== runId) add('RESULT_RUN', ' run_id 与目录不一致')
    if (!textValue(trial)) add('RESULT_TRIAL', ' trial_id 必须是非空字符串')
    else if (seen.has(trial)) err('RESULT_TRIAL_DUPLICATE', `重复 trial_id：${trial}`, path)
    else seen.add(trial)
    if (!textValue(id)) add('RESULT_INPUT', ' input_id 必须是非空字符串')
    else if (!caseIds.has(id)) add('RESULT_INPUT_SELECTION', ' input_id 未被本 Experiment 选择')
    const executionValid = isOn(EXECUTION_STATUSES, execution), verdictValid = isOn(VERDICTS, verdict)
    if (!executionValid) add('RESULT_EXECUTION_STATUS', ' execution_status 不合法')
    if (!verdictValid) add('RESULT_VERDICT', ' verdict 不合法')
    if (executionValid && verdictValid && execution !== 'completed' && verdict !== 'inconclusive') {
      add('RESULT_DIMENSIONS', ' error/skipped 只能给出 inconclusive')
    }
    if (!textValue(row.observation)) add('RESULT_OBSERVATION', ' observation 必须非空')
    if (execution === 'error' && !textValue(row.failure_reason)) add('RESULT_FAILURE_REASON', '执行错误必须说明原因')
    if (!materialEvidence(dirname(path), row.evidence_ref)) add('RESULT_EVIDENCE', ' evidence_ref 未指向 Run 内的实质证据')
    rows.push(row)
  }
  return rows
}

function validateGaps(path: string, runId: string, err: ReturnType<typeof reporter>) {
  const seen = new Set<string>()
  for (const { line, row } of jsonLines(path, (line, error) => err('RUN_GAP', `第 ${line} 行不是合法 JSON：${message(error)}`, path))) {
    if (!isObject(row) || !has(row, GAP_FIELDS) || Object.keys(row).some(key => !GAP_FIELDS.includes(key) && key !== 'evidence_ref')
      || typeof row.gap_id !== 'string' || !row.gap_id.startsWith('gap-') || seen.has(row.gap_id) || row.run_id !== runId
      || !isOn(GAP_CLASSIFICATIONS, row.classification) || ![row.title, row.observed, row.next_step].every(textValue)
      || Object.hasOwn(row, 'evidence_ref') && !materialEvidence(dirname(path), row.evidence_ref)) {
      err('RUN_GAP', `第 ${line} 行研究缺口无效`, path)
      continue
    }
    seen.add(row.gap_id)
  }
}

function validateComparison(runDir: string, agentId: string, inputs: JsonMap, path: string, err: ReturnType<typeof reporter>) {
  const source = inputs.compare_to_run_id
  if (source == null) return
  const collection = resolve(runDir, '../../..')
  const paths = typeof source === 'string' && RUN_ID.test(source) && source !== basename(runDir)
    ? readdirSync(collection, { withFileTypes: true }).filter(entry => entry.isDirectory())
      .map(entry => join(collection, entry.name, 'runs', source, 'run.yaml')).filter(isFile)
    : []
  if (paths.length !== 1) { err('RUN_COMPARISON_REF', '对照 Run 必须是唯一的已封存 Run', path); return }
  try {
    const reference = loadYaml(paths[0])
    if (reference.agent_id !== agentId || !isOn(FINAL_STATUSES, reference.status)) throw new Error('对照 Run 必须属于同一 Agent 且已封存')
  } catch (error) { err('RUN_COMPARISON_REF', message(error), path) }
}

function validateSelection(inputs: JsonMap, status: unknown, path: string, err: ReturnType<typeof reporter>) {
  const cases = inputs.evaluation_cases
  let validCases = Array.isArray(cases) && cases.length > 0 && cases.every(row => isObject(row)
    && nonemptyString(row.case_id) && nonemptyString(row.title) && Array.isArray(row.inputs) && row.inputs.length > 0
    && row.inputs.every(textValue) && textValue(row.expected_behavior))
  let caseIds: string[] = validCases ? cases.map((row: JsonMap) => row.case_id) : []
  if (validCases) validCases = new Set(caseIds).size === caseIds.length
  const hasCatalog = Object.hasOwn(inputs, 'case_catalog') || Object.hasOwn(inputs, 'selection_mode')
  const catalog = inputs.case_catalog, mode = inputs.selection_mode
  const reviewMode = Object.hasOwn(inputs, 'review_mode') ? inputs.review_mode : mode === 'full' ? 'ai' : 'none'
  if (!isOn(['ai', 'none'], reviewMode)) err('RUN_REVIEW_MODE', 'Run 证据复核模式无效', path)
  let validCatalog = Array.isArray(catalog) && catalog.length > 0 && catalog.every(row => isObject(row)
    && objectKeysAre(row, ['case_id', 'scene', 'fast']) && nonemptyString(row.case_id)
    && textValue(row.scene) && typeof row.fast === 'boolean')
  if (validCatalog) {
    const catalogIds = new Set(catalog.map((row: JsonMap) => row.case_id))
    validCatalog = catalogIds.size === catalog.length && caseIds.every(id => catalogIds.has(id))
  }
  if (hasCatalog) {
    if (!validCatalog || !isOn(['fast', 'full', 'explicit'], mode)) err('RUN_CASE_CATALOG', 'Run 场景目录或选择模式无效', path)
    else if (mode !== 'explicit' && !equal(caseIds, catalog.filter((row: JsonMap) => mode === 'full' || row.fast).map((row: JsonMap) => row.case_id))) {
      err('RUN_CASE_SELECTION', '所选 Case 与 fast/full 场景目录不一致', path)
    }
  }
  const unfinished = status === 'planned' || status === 'running'
  if (!validCases) {
    if (unfinished) err('RUN_EVALUATION_CASES', '未封存 Run 必须锁定完整 Case', path)
    else if (isObject(inputs.evaluation_selection) && validIdList(inputs.evaluation_selection.case_ids)) caseIds = inputs.evaluation_selection.case_ids
    else { err('RUN_EVALUATION_CASES', '封存 Run 缺少有效的历史 Case 选择', path); caseIds = [] }
  }
  if (validCases && (unfinished || Object.hasOwn(inputs, 'evaluation_sha256')) && inputs.evaluation_sha256 !== casesDigest(cases)) {
    err('RUN_EVALUATION_HASH', 'Run 锁定的 Case 摘要与冻结内容不一致', path)
  }
  return { ids: new Set(caseIds), hasCatalog, validCatalog, validCases, reviewMode }
}

function counts(rows: JsonMap[], key: string, statuses: readonly string[]) {
  return Object.fromEntries([...statuses].sort().map(status => [status, rows.filter(row => row[key] === status).length]))
}

function validateSummary(path: string, runId: string, status: unknown, rows: JsonMap[], inputs: JsonMap, err: ReturnType<typeof reporter>) {
  let summary: unknown
  try { summary = readJson(path) } catch (error) { err('RUN_SUMMARY', `summary.json 无效：${message(error)}`, path); return }
  const execution = counts(rows, 'execution_status', EXECUTION_STATUSES), verdicts = counts(rows, 'verdict', VERDICTS)
  const overall = verdicts.failed ? 'failed' : verdicts.inconclusive || !rows.length ? 'inconclusive' : 'passed'
  const shared = { run_id: runId, trial_count: rows.length, execution_status_counts: execution }
  let expected: JsonMap = { schema_version: '2.0', ...shared, verdict_counts: verdicts, overall_verdict: overall }
  if (isObject(summary) && isOn(['3.0', '4.0'], summary.schema_version)) {
    let analysis: JsonMap = {}
    let review: { status: unknown; case_count: unknown; verdict_counts: unknown; overall_verdict: unknown }
    try {
      const value = readJson(join(dirname(path), 'analysis.json'))
      if (!isObject(value)) throw new Error('场景诊断不是对象')
      analysis = value
      review = summarizeReview(value)
    } catch { review = { status: null, case_count: null, verdict_counts: null, overall_verdict: null } }
    const current = Object.hasOwn(inputs, 'review_contract')
    const effective = status !== 'completed' ? 'inconclusive'
      : review.status === 'completed' ? review.overall_verdict : review.status === 'not_requested' ? overall : 'inconclusive'
    expected = {
      schema_version: current ? '4.0' : '3.0', ...shared, machine_trial_verdict_counts: verdicts, machine_overall_verdict: overall,
      review_status: review.status, reviewed_case_count: review.case_count, reviewed_case_verdict_counts: review.verdict_counts,
      reviewed_overall_verdict: review.overall_verdict, effective_verdict: effective,
    }
    if (current) {
      try { expected.source_diagnosis = summarizeSourceDiagnosis(analysis) }
      catch { expected.source_diagnosis = null; err('RUN_SUMMARY_CONTENT', '源码诊断摘要与本 Run 记录不一致', path) }
    }
    if (Object.hasOwn(summary, 'source_verification')) {
      const source = summary.source_verification
      if (!validSourceVerification(source, isObject(inputs.evaluation_implementation), isObject(inputs.mcp_fixture))
        || status === 'completed' && source.status !== 'matched') {
        err('RUN_SOURCE_VERIFICATION', '来源核对记录无效或未匹配来源却标记 completed', path)
      }
      expected.source_verification = source
    }
  }
  if (!equal(summary, expected)) err('RUN_SUMMARY_CONTENT', 'summary.json 与逐项结果不一致', path)
}

function validateArtifacts(path: string, runDir: string, err: ReturnType<typeof reporter>) {
  try {
    const index = readJson(path)
    if (!isObject(index) || !Array.isArray(index.artifacts)) throw new Error('无产物索引')
    for (const artifact of index.artifacts) {
      if (!isObject(artifact) || !textValue(artifact.path)) throw new Error('无产物路径')
      const parts = artifact.path.split('/').filter(part => part && part !== '.')
      const output = join(runDir, artifact.path)
      if (isAbsolute(artifact.path) || parts.includes('..') || parts[0] !== 'artifacts'
        || !isFile(output) || realpathSync(output) !== resolve(output) || currentEvidence(output) !== artifact.sha256) {
        throw new Error('产物文件与导出索引不一致')
      }
    }
  } catch { err('RUN_ARTIFACT', '产物文件与导出索引不一致', path) }
}

function validateRun(runDir: string, experimentId: string, agentId: string, evaluationRef: string, err: ReturnType<typeof reporter>, validateAnalysis: ValidateAnalysis) {
  const runId = basename(runDir), manifestPath = join(runDir, 'run.yaml')
  if (!RUN_ID.test(runId)) { err('RUN_NAME', 'Run 目录必须使用 run-<UUIDv4>', runDir); return }
  if (!isFile(manifestPath)) { err('RUN_MANIFEST', 'Run 缺少 run.yaml', runDir); return }
  let manifest: JsonMap
  try { manifest = loadYaml(manifestPath) } catch (error) { err('RUN_MANIFEST', message(error), manifestPath); return }
  for (const [key, value] of Object.entries({ run_id: runId, experiment_id: experimentId, agent_id: agentId })) {
    if (manifest[key] !== value) err('RUN_IDENTITY', `${key} 必须是 ${value}`, manifestPath)
  }
  const status = manifest.status, sealed = isOn(FINAL_STATUSES, status)
  if (manifest.schema_version !== '2.0') err('RUN_SCHEMA', 'Run schema_version 必须是 2.0', manifestPath)
  if (!isOn(['research', 'technical'], manifest.kind)) err('RUN_KIND', 'kind 必须是 research 或 technical', manifestPath)
  if (!isOn(RUN_STATUSES, status)) err('RUN_STATUS', 'Run status 不合法', manifestPath)
  const ref = manifest.evaluation_ref
  if (ref !== evaluationRef && !(sealed && typeof ref === 'string' && ref.split('#', 1)[0] === evaluationRef)) {
    err('RUN_EVALUATION_REF', `evaluation_ref 必须是 ${evaluationRef}`, manifestPath)
  }
  if (Object.hasOwn(manifest, 'plan_ref')) err('RUN_PLAN_REF', 'Run 不再允许引用 Experiment 本地 plan', manifestPath)
  const inputsPath = join(runDir, 'inputs.lock.json')
  let inputs: JsonMap = {}
  if (!isFile(inputsPath) || !pathInfo(inputsPath)?.size) err('RUN_INPUTS', 'Run 缺少 inputs.lock.json', runDir)
  else {
    try {
      const value = readJson(inputsPath)
      if (!isObject(value)) throw new Error('必须是 JSON object')
      inputs = value
    } catch (error) { err('RUN_INPUTS', `inputs.lock.json 无效：${message(error)}`, inputsPath) }
  }
  if (Object.hasOwn(inputs, 'plan_sha256')) err('RUN_PLAN_REF', 'Run 输入锁不再允许保存本地 plan 摘要', inputsPath)
  if (inputs.schema_version !== '2.0' || inputs.run_id !== runId) err('RUN_INPUTS_SCHEMA', '输入锁必须是当前 Run 的 2.0 合同', inputsPath)
  validateComparison(runDir, agentId, inputs, inputsPath, err)
  const selection = validateSelection(inputs, status, inputsPath, err)
  const results = join(runDir, 'results.jsonl'), summary = join(runDir, 'summary.json')
  const rows = isFile(results) ? validateResult(results, runId, selection.ids, err) : []
  if (status === 'completed' && !equal(new Set(rows.map(row => row.input_id)), selection.ids)) {
    err('RUN_RESULT_COVERAGE', 'completed Run 必须记录每个锁定 Case', results)
  }
  if (sealed && !isFile(summary)) err('RUN_SUMMARY', '已封存 Run 缺少 summary.json', runDir)
  if (isFile(summary)) validateSummary(summary, runId, status, rows, inputs, err)
  if (!sealed) return
  const validateHash = (field: string, path: string) => {
    if (manifest[field] !== currentEvidence(path)) err('RUN_HASH', `${field} 与文件不一致`, manifestPath)
  }
  validateHash('results_sha256', results)
  validateHash('summary_sha256', summary)
  const report = join(runDir, 'report.md'), gaps = join(runDir, 'gaps.jsonl'), artifacts = join(runDir, 'artifacts/index.json')
  if (isFile(report) || manifest.report_sha256) validateHash('report_sha256', report)
  if (isFile(artifacts) || manifest.artifacts_sha256) { validateHash('artifacts_sha256', artifacts); validateArtifacts(artifacts, runDir, err) }
  if (isFile(gaps) || manifest.gaps_sha256) { validateHash('gaps_sha256', gaps); if (isFile(gaps)) validateGaps(gaps, runId, err) }
  if (selection.hasCatalog) {
    const path = join(runDir, 'analysis.json')
    if (!isFile(path)) { err('RUN_ANALYSIS', '新 Run 缺少场景诊断记录', runDir); return }
    validateHash('analysis_sha256', path)
    if (selection.validCatalog && selection.validCases) {
      try {
        const analysis = readJson(path)
        validateAnalysis(analysis, runDir, rows, inputs)
        if (isObject(analysis) && isOn(['2.0', '3.0'], analysis.schema_version)
          && status === 'completed' && selection.reviewMode === 'ai' && analysis.review_status !== 'completed') {
          throw new Error('已请求 AI 复核的 completed Run 必须完成全部证据复核')
        }
      } catch (error) { err('RUN_ANALYSIS', `场景诊断与 Run 事实不一致：${message(error)}`, path) }
    }
  }
}

function validateChange(change: JsonMap, experimentId: string, agentId: string, path: string, err: ReturnType<typeof reporter>, warn: ReturnType<typeof reporter>) {
  for (const [key, expected] of Object.entries({ schema_version: '1.0', experiment_id: experimentId, agent_id: agentId })) {
    if (change[key] !== expected) err('CHANGE_IDENTITY', `${key} 必须是 ${expected}`, path)
  }
  if (experimentId.startsWith('VAR-') && !isObject(change.compute_variant)) err('COMPUTE_VARIANT', 'VAR 变体必须声明 compute_variant', path)
  if (!validBaseline(change.baseline_ref)) err('BASELINE_REF', 'baseline_ref 必须是 git:<commit>、release:<id> 或 none:first-experiment', path)
  if (!isOn(['active', 'completed'], change.status)) err('EXPERIMENT_STATUS', 'status 必须是 active 或 completed', path)
  if (change.status === 'completed' && !isOn(OUTCOMES, change.outcome)) err('EXPERIMENT_OUTCOME', '完成的 Experiment 必须声明 outcome', path)
  if (change.status === 'active' && change.outcome != null && change.outcome !== '') warn('ACTIVE_OUTCOME', 'active Experiment 通常不应提前固定 outcome', path)
  const features = Object.hasOwn(change, 'features') ? change.features : []
  if (!Array.isArray(features)) err('FEATURES', 'features 必须是数组', path)
  else {
    const ids = new Set<string>()
    for (const feature of features) {
      if (!isObject(feature) || ![feature.id, feature.title, feature.description].every(textValue)) {
        err('FEATURES', '特性必须有 id、title 和 description', path)
        continue
      }
      if (ids.has(feature.id)) err('FEATURES', '特性 id 不得重复', path)
      ids.add(feature.id)
      for (const key of ['source_refs', 'evidence_refs']) {
        const refs = Object.hasOwn(feature, key) ? feature[key] : []
        if (!Array.isArray(refs) || !refs.every(textValue)) err('FEATURES', `${key} 必须是字符串数组`, path)
      }
    }
  }
  const sources = Object.hasOwn(change, 'fusion_sources') ? change.fusion_sources : []
  if (!Array.isArray(sources)) err('FUSION_SOURCES', 'fusion_sources 必须是数组', path)
  else {
    for (const source of sources) {
      const id = isObject(source) ? source.experiment_id : source
      if (typeof id !== 'string' || !VERSION_ID.test(id)) err('FUSION_SOURCES', '融合来源需要有效 Experiment ID', path)
      if (isObject(source) && (typeof source.ref !== 'string' || !/^git:[0-9a-fA-F]{40}$/.test(source.ref))) {
        err('FUSION_SOURCES', '结构化融合来源必须固定 Git 提交', path)
      }
    }
  }
  const creation = change.creation
  if (creation != null && (!isObject(creation) || !isOn(['integrating', 'completed'], creation.status)
    || !isObject(creation.plan) || !Array.isArray(creation.receipts))) {
    err('VERSION_CREATION', '版本创建需要有效状态、确认方案及验证回执', path)
  }
}

export function validateExperiment(experiment: string, validateAnalysis: ValidateAnalysis): { payload: Validation; code: number } {
  const errors: Finding[] = [], warnings: Finding[] = []
  const err = reporter(errors), warn = reporter(warnings), id = basename(experiment)
  const identity = VERSION_ID.exec(id)
  if (!pathInfo(experiment)?.isDirectory() || !identity) {
    err('EXPERIMENT_PATH', '输入必须是 EXP/VAR-<agent-id>-NNN-r<12位十六进制> 或旧编号实体目录', experiment)
    return { payload: { schema_version: '1.0', valid: false, errors, warnings }, code: 2 }
  }
  if (!/-r[0-9a-f]{12}$/.test(id) && !LEGACY_IDS.has(id)) {
    err('EXPERIMENT_NAME', '新业务版本使用 EXP-、变体使用 VAR-，均须包含 -r<12位小写十六进制>；无后缀名称仅兼容固定历史身份', experiment)
  }
  const agentId = identity[1], repository = resolve(experiment, '../../..')
  const evaluationRef = `agents/${agentId}/evaluation.md`, evaluation = join(repository, evaluationRef)
  let evaluationValid = true
  try { loadEvaluation(evaluation) }
  catch (error) { err('EVALUATION_CONTRACT', message(error), evaluation); evaluationValid = false }
  const changePath = join(experiment, 'change.yaml')
  let change: JsonMap = {}
  try { change = loadYaml(changePath) }
  catch (error) { err('CHANGE', message(error), changePath) }
  validateChange(change, id, agentId, changePath, err, warn)
  const hypothesis = join(experiment, 'hypothesis.md'), candidate = join(experiment, 'candidate')
  const plan = join(experiment, 'evaluation/plan.yaml'), decision = join(experiment, 'decision.md')
  if (!hasText(hypothesis)) err('HYPOTHESIS', 'hypothesis.md 缺少实质内容', hypothesis)
  if (!hasMaterialFiles(candidate)) err('CANDIDATE', 'candidate/ 缺少真实资产', candidate)
  if (existsSync(plan)) err('EVALUATION_PLAN', '评测口径只能维护在 Agent 的 evaluation.md', plan)
  if (change.status === 'completed' && !hasText(decision)) err('DECISION', '完成的 Experiment 缺少实质 decision.md', decision)
  const runs = join(experiment, 'runs')
  if (existsSync(runs)) {
    if (!pathInfo(runs)?.isDirectory()) err('RUNS', 'runs 必须是实体目录', runs)
    else for (const name of readdirSync(runs).filter(name => name !== '.DS_Store').sort()) {
      const directory = join(runs, name)
      if (!pathInfo(directory)?.isDirectory()) err('RUN_ENTRY', 'runs/ 只能包含 Run 目录', directory)
      else if (evaluationValid) validateRun(directory, id, agentId, evaluationRef, err, validateAnalysis)
    }
  }
  return {
    payload: { schema_version: '1.0', experiment_id: id, valid: errors.length === 0, errors, warnings },
    code: errors.length === 0 ? 0 : 1,
  }
}
