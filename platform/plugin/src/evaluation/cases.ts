import { runtimeSource } from '../agents/business-source.ts'
import { suggestCaseId, validateCaseIds } from './case-ids.ts'
import { VERSION_ID } from '../version-id.ts'
import { businessAgentPath, businessAgentsRoot, programRoot } from '../workspace.ts'
import { assertVersionIdentity } from '../agents/version-source.ts'
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { lstat, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { load as loadYaml } from 'js-yaml'
import type { ConnectionRpcHandler } from '@deepseek-ai/dsh-client-connection'

type JsonMap = Record<string, unknown>
const execute = promisify(execFile)
const EXPERIMENT_ID = VERSION_ID
const AGENT_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const CASE_ID = /^U-[A-Z0-9]+(?:-[A-Z0-9]+)*$/
const RUN_ID = /^run-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const FEEDBACK_ID = /^feedback-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const CONTRACT = 'runtime/research/evaluation_contract.py'

/** 编辑可见正文时保留用例来源和已声明的工具回执要求。 */
export function caseMetadata(block: string): string[] {
  const [header] = block.split(/^\*\*用户输入(?: [1-9][0-9]*)?\*\*[ \t]*\r?$/m, 1)
  return [...header!.matchAll(/^<!-- (?:source_run_id: run-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}; source_case_id: U-[A-Z0-9]+(?:-[A-Z0-9]+)*|source_feedback_id: feedback-[0-9a-f-]{36}|required_tool_result: [^\r\n]+) -->\r?$/gm)]
    .map(match => match[0].trim())
}

/** 边界由研究合同给出；行偏移兼容 CRLF 和 UTF-16 字符。 */
export function caseBlockRange(content: string, caseId: string, parsed: { ranges: Record<string, { start_line: number; end_line: number }> }) {
  const range = parsed.ranges[caseId]
  if (!range) throw new CaseError('not_found', '未找到测试用例正文')
  const offsets = [0]
  for (const match of content.matchAll(/\n/g)) offsets.push(match.index! + 1)
  return { start: offsets[range.start_line] ?? content.length, end: offsets[range.end_line] ?? content.length }
}

interface ParsedEvaluation {
  scene_ranges: { scene: string; end_line: number }[]
  ranges: Record<string, { start_line: number; end_line: number }>
  case_ids: string[]
  cases: Record<string, { case_id: string; title: string; inputs: string[]; expected_behavior: string }>
  catalog: { case_id: string; scene: string; fast: boolean }[]
}
export interface RunCaseSource {
  run_id?: string
  manifest: { agent_id?: string; experiment_id?: string; status?: string }
  cases: { case_id: string; frozen?: { title?: string; inputs?: string[] }; trials?: { verdict?: string; execution_status?: string }[]; review?: { reviewed_verdict?: string } | null }[]
}
export interface CaseManagementServices {
  /** 委托原有资产写入服务，保留 dry 校验和摘要乐观锁。 */
  applyEvaluation(experimentId: string, content: string, expectedSha256: string, signal?: AbortSignal): Promise<unknown>
  readRun(runId: string, signal?: AbortSignal): Promise<RunCaseSource>
  checkFeedbackSource?(id: string, agentId: string, sourceDigest: unknown): Promise<boolean>
  checkFeedbackInclusion?(id: string, agentId: string, caseId: string, beforeSha256: string, afterSha256: string): Promise<boolean>
}

class CaseError extends Error {
  constructor(readonly code: string, message: string) { super(message) }
}
const digest = (value: string) => createHash('sha256').update(value).digest('hex')
function field(body: JsonMap, name: string) {
  if (typeof body[name] !== 'string' || !body[name].trim()) throw new CaseError('invalid_request', `${name} 不能为空`)
  return (body[name] as string).trim()
}
function singleLine(value: string, name: string) {
  if (/[\r\n]/.test(value)) throw new CaseError('invalid_request', `${name} 必须是单行`)
  return value
}
function cancelled(signal?: AbortSignal) { if (signal?.aborted) throw new CaseError('aborted', '用例操作已取消') }
async function noLinks(root: string, path: string) {
  let cursor = root
  for (const part of path.slice(root.length + 1).split(sep)) {
    cursor = join(cursor, part)
    if ((await lstat(cursor)).isSymbolicLink()) throw new CaseError('path_rejected', '用例来源不得包含符号链接')
  }
}

/** 原文和新增草稿均调用当前研究合同，不维护另一套 Case 解析规则。 */
export async function parseEvaluationDocument(root: string, content: string, signal?: AbortSignal): Promise<ParsedEvaluation> {
  cancelled(signal)
  const temp = await mkdtemp(join(tmpdir(), 'harness-case-contract-'))
  const file = join(temp, 'evaluation.md')
  try {
    await writeFile(file, content)
    const code = 'import json,sys\nfrom pathlib import Path\nsys.path.insert(0,sys.argv[1])\nfrom evaluation_contract import load_evaluation\nprint(json.dumps(load_evaluation(Path(sys.argv[2]), include_ranges=True),ensure_ascii=False))'
    const { stdout } = await execute(process.env.HEP_PYTHON || process.env.HARNESS_PYTHON || '/usr/bin/python3.10', ['-c', code, join(programRoot(), CONTRACT, '..'), file], { cwd: root, signal, timeout: 15000, maxBuffer: 10 * 1024 * 1024 })
    return JSON.parse(stdout)
  } catch (error) {
    cancelled(signal)
    const reason = (error as { stderr?: string }).stderr?.trim().split('\n').at(-1)
    // 诊断只取合同错误末行；不把输入正文和 Python 参数写入错误回执。
    throw new CaseError('invalid_request', reason?.startsWith('ValueError:') ? reason.slice('ValueError:'.length).trim() : 'evaluation.md 合同解析失败')
  } finally { await rm(temp, { recursive: true, force: true }) }
}

async function documentFor(root: string, body: JsonMap, signal?: AbortSignal) {
  cancelled(signal)
  const experimentId = field(body, 'experiment_id')
  const source = runtimeSource(root, experimentId)
  if (source.tag) throw new CaseError('read_only', 'Git tag 为只读快照；请编辑当前工作树')
  const agentId = source.agent_id as string
  const path = `agents/${agentId}/evaluation.md`
  const file = join(source.repository_root, path)
  await noLinks(source.repository_root, file)
  const content = await readFile(file, 'utf8')
  const parsed = await parseEvaluationDocument(root, content, signal)
  return { experimentId, agentId, path, content, parsed, sha256: digest(content) }
}

async function sourceCase(services: CaseManagementServices, agentId: string, runId: string, caseId: string, signal?: AbortSignal) {
  if (!RUN_ID.test(runId) || !CASE_ID.test(caseId)) throw new CaseError('invalid_request', '来源 Run 或 Case ID 格式无效')
  const run = await services.readRun(runId, signal)
  if (run.manifest.agent_id !== agentId || run.run_id && run.run_id !== runId) throw new CaseError('invalid_request', '来源 Run 不属于当前智能体')
  const selected = run.cases.find(item => item.case_id === caseId)
  if (!selected) throw new CaseError('not_found', '来源 Run 没有该 Case')
  if (!selected.frozen?.inputs?.length || selected.frozen.inputs.some(value => typeof value !== 'string' || !value.trim())) throw new CaseError('source_unavailable', '该历史 Run 未保存完整冻结输入，无法生成用例草稿')
  return selected
}

function context(document: Awaited<ReturnType<typeof documentFor>>) {
  const scenes = [...new Set(document.parsed.catalog.map(item => item.scene))]
  const scene = scenes[0] ?? '新增测试用例'
  return { agent_id: document.agentId, experiment_id: document.experimentId, path: document.path, sha256: document.sha256,
    scenes, case_id_suggestions: Object.fromEntries(scenes.map(scene => [scene, suggestCaseId(document.parsed.catalog, scene)])),
    draft: { case_id: suggestCaseId(document.parsed.catalog, scene), title: '', scene, inputs: [''], expected_behavior: '', fast: false } }
}

function feedbackReference(body: JsonMap): string | undefined {
  if (body.source_feedback_id === undefined) return undefined
  const id = field(body, 'source_feedback_id')
  if (!FEEDBACK_ID.test(id)) throw new CaseError('invalid_request', '反馈来源标识无效')
  return `<!-- source_feedback_id: ${id} -->`
}

function feedbackCase(document: Awaited<ReturnType<typeof documentFor>>, reference: string) {
  const row = document.parsed.catalog.find(({ case_id: id }) => {
    const { start, end } = caseBlockRange(document.content, id, document.parsed)
    return caseMetadata(document.content.slice(start, end)).includes(reference)
  })
  const item = row && document.parsed.cases[row.case_id]
  if (item && row) return { id: item.case_id, title: item.title, inputs: item.inputs, expected_behavior: item.expected_behavior,
    scene: row.scene, fast: row.fast, tier: row.fast ? 'fast' : 'full' }
}

async function prepare(root: string, body: JsonMap, services: CaseManagementServices, signal?: AbortSignal) {
  const document = await documentFor(root, body, signal)
  const reference = feedbackReference(body)
  if (reference) {
    if (!await services.checkFeedbackSource?.(field(body, 'source_feedback_id'), document.agentId, body.source_feedback_digest)) throw new CaseError('conflict', '评测反馈与智能体或来源摘要不一致')
    if (feedbackCase(document, reference)) throw new CaseError('conflict', '该反馈已有用例，请打开原用例')
  }
  const expected = field(body, 'expected_sha256')
  if (expected !== document.sha256) throw new CaseError('conflict', '评测用例已被其他任务修改；当前草稿保留，请重新读取后核对')
  const caseId = field(body, 'case_id')
  if (!CASE_ID.test(caseId)) throw new CaseError('invalid_request', 'Case ID 必须为 U- 开头的大写字母、数字和连字符')
  if (document.parsed.case_ids.includes(caseId)) throw new CaseError('conflict', 'Case ID 已存在，新增不会覆盖已有用例')
  const title = singleLine(field(body, 'title'), '用例名称')
  const scene = singleLine(field(body, 'scene'), '场景')
  try { validateCaseIds(document.parsed.catalog, [...document.parsed.catalog, { case_id: caseId, scene }]) }
  catch (error) { throw new CaseError('invalid_request', (error as Error).message) }
  if (!Array.isArray(body.inputs) || !body.inputs.length || body.inputs.some(value => typeof value !== 'string' || !value.trim())) throw new CaseError('invalid_request', '至少需要一条非空用户输入')
  const inputs = (body.inputs as string[]).map(value => value.replace(/\r\n?/g, '\n').trim())
  const expectedBehavior = field(body, 'expected_behavior').replace(/\r\n?/g, '\n')
  if (typeof body.fast !== 'boolean') throw new CaseError('invalid_request', 'fast 必须为布尔值')
  const sourceRun = body.source_run_id === undefined ? undefined : field(body, 'source_run_id')
  const sourceCaseId = body.source_case_id === undefined ? undefined : field(body, 'source_case_id')
  if (Boolean(sourceRun) !== Boolean(sourceCaseId)) throw new CaseError('invalid_request', '来源 Run 与来源 Case 必须一起提供')
  if (sourceRun && sourceCaseId) await sourceCase(services, document.agentId, sourceRun, sourceCaseId, signal)
  const newline = document.content.includes('\r\n') ? '\r\n' : '\n'
  const block = [`#### ${caseId} ${title}`, '', ...(body.fast ? ['**评估档位：** `fast`', ''] : []),
    ...(sourceRun ? [`<!-- source_run_id: ${sourceRun}; source_case_id: ${sourceCaseId} -->`, ''] : []),
    ...(reference ? [reference, ''] : []),
    ...inputs.flatMap((value, index) => [`**用户输入${inputs.length > 1 ? ` ${index + 1}` : ''}**`, '', ...value.split('\n').map(line => `> ${line}`), '']),
    '**预期**', '', ...expectedBehavior.split('\n'), '', ''].join(newline)
  const section = document.parsed.scene_ranges.find(item => item.scene === scene)
  const offsets = [0, ...[...document.content.matchAll(/\n/g)].map(match => match.index! + 1)]
  const position = section ? offsets[section.end_line] ?? document.content.length : document.content.length
  const addition = `${section ? '' : `## ${scene}${newline}${newline}`}${block}`
  const prefix = document.content.slice(0, position)
  const content = prefix + (prefix.endsWith(`${newline}${newline}`) ? '' : prefix.endsWith(newline) ? newline : `${newline}${newline}`) + addition + document.content.slice(position)
  const parsed = await parseEvaluationDocument(root, content, signal)
  const created = parsed.cases[caseId]
  const row = parsed.catalog.find(item => item.case_id === caseId)
  if (created?.title !== title || JSON.stringify(created.inputs) !== JSON.stringify(inputs) || created.expected_behavior !== expectedBehavior || row?.scene !== scene || row.fast !== body.fast || parsed.case_ids.length !== document.parsed.case_ids.length + 1) throw new CaseError('invalid_request', '新增内容无法按评测合同完整保存，请检查 Markdown 标题和字段')
  for (const id of document.parsed.case_ids) {
    if (JSON.stringify(document.parsed.cases[id]) !== JSON.stringify(parsed.cases[id]) || JSON.stringify(document.parsed.catalog.find(item => item.case_id === id)) !== JSON.stringify(parsed.catalog.find(item => item.case_id === id))) throw new CaseError('invalid_request', '新增内容改变了其他用例，已拒绝写入')
  }
  return { document, content, parsed, created, row, diff: [`--- ${document.path}`, `+++ ${document.path}`, '@@ 新增测试用例 @@', ...addition.trimEnd().split(/\r?\n/).map(line => `+${line}`)].join('\n') }
}

export function createCaseManagementHandler(assetRoot: string, services: CaseManagementServices): ConnectionRpcHandler {
  const root = resolve(assetRoot)
  return async (endpoint, payload, signal) => {
    try {
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new CaseError('invalid_request', '用例请求必须为对象')
      const body = payload as JsonMap
      if (endpoint === 'cases/reorder-preview' || endpoint === 'cases/reorder') {
        const document = await documentFor(root, body, signal)
        if (field(body, 'expected_sha256') !== document.sha256) throw new CaseError('conflict', '用例集已被修改，请重新读取后核对排序')
        const scene = field(body, 'scene')
        const before = document.parsed.catalog.filter(row => row.scene === scene).map(row => row.case_id)
        if (!before.length) throw new CaseError('not_found', '场景不存在或没有用例')
        const order = body.case_ids
        if (!Array.isArray(order) || order.length !== before.length || new Set(order).size !== before.length || order.some(id => typeof id !== 'string' || !before.includes(id)))
          throw new CaseError('invalid_request', 'case_ids 必须是该场景全部用例 ID 的完整排列，不能重复、遗漏或跨场景')
        const ranges = before.map(id => {
          const range = caseBlockRange(document.content, id, document.parsed)
          // 分隔换行留在原位置，末尾无换行的用例也能移动而不粘连标题。
          const text = document.content.slice(range.start, range.end).replace(/(?:\r?\n)+$/, '')
          return { ...range, end: range.start + text.length, text }
        })
        const blocks = new Map(before.map((id, index) => [id, ranges[index].text]))
        let content = '', cursor = 0
        for (const [index, range] of ranges.entries()) {
          content += document.content.slice(cursor, range.start) + blocks.get(order[index])!
          cursor = range.end
        }
        content += document.content.slice(cursor)
        const changed = content !== document.content
        if (changed) {
          const parsed = await parseEvaluationDocument(root, content, signal)
          if (JSON.stringify(parsed.catalog.filter(row => row.scene === scene).map(row => row.case_id)) !== JSON.stringify(order)
            || parsed.case_ids.length !== document.parsed.case_ids.length || document.parsed.case_ids.some(id =>
              JSON.stringify(parsed.cases[id]) !== JSON.stringify(document.parsed.cases[id])
              || JSON.stringify(parsed.catalog.find(row => row.case_id === id)) !== JSON.stringify(document.parsed.catalog.find(row => row.case_id === id))))
            throw new CaseError('invalid_request', '排序会改变用例内容或场景，已拒绝写入')
        }
        cancelled(signal)
        const written = endpoint === 'cases/reorder' && changed
        if (written) await services.applyEvaluation(document.experimentId, content, document.sha256, signal)
        return { ok: true, value: { path: document.path, scene, before_order: before, after_order: order,
          before_sha256: document.sha256, sha256: digest(content), written } }
      }
      if (endpoint === 'cases/renumber-preview' || endpoint === 'cases/renumber') {
        const document = await documentFor(root, body, signal)
        if (field(body, 'expected_sha256') !== document.sha256) throw new CaseError('conflict', '用例集已被修改，请重新读取后核对改号映射')
        if (!Array.isArray(body.renames) || !body.renames.length) throw new CaseError('invalid_request', 'renames 必须是非空改号映射数组')
        const mapping = new Map<string, string>(), targets = new Set<string>()
        for (const item of body.renames) {
          if (!item || typeof item !== 'object' || Array.isArray(item)) throw new CaseError('invalid_request', '改号映射必须包含 from 和 to')
          const from = field(item, 'from'), to = field(item, 'to')
          if (!CASE_ID.test(from) || !CASE_ID.test(to) || from === to) throw new CaseError('invalid_request', '原编号和新编号必须有效且不同')
          if (!document.parsed.case_ids.includes(from)) throw new CaseError('not_found', `原用例 ${from} 不存在`)
          if (mapping.has(from) || targets.has(to) || document.parsed.case_ids.includes(to)) throw new CaseError('conflict', '改号映射重复或目标编号已被占用')
          mapping.set(from, to); targets.add(to)
        }
        // 只改用例标题，历史运行出处中的原编号保持冻结。
        let content = document.content
        for (const [from, to] of [...mapping].sort((a, b) => document.parsed.ranges[b[0]].start_line - document.parsed.ranges[a[0]].start_line)) {
          const { start } = caseBlockRange(document.content, from, document.parsed)
          content = content.slice(0, start) + content.slice(start).replace(`#### ${from}`, `#### ${to}`)
        }
        const parsed = await parseEvaluationDocument(root, content, signal)
        try { validateCaseIds(document.parsed.catalog, parsed.catalog) }
        catch (error) { throw new CaseError('invalid_request', (error as Error).message) }
        const result = { path: document.path, before_sha256: document.sha256, sha256: digest(content),
          renames: [...mapping].map(([from, to]) => ({ from, to, scene: document.parsed.catalog.find(row => row.case_id === from)!.scene })),
          note: '仅替换当前用例标题编号；正文及历史 Run、历史出处不变。当前正文内的直接引用需另行核对。' }
        if (endpoint === 'cases/renumber-preview') return { ok: true, value: { ...result, written: false } }
        cancelled(signal)
        await services.applyEvaluation(document.experimentId, content, document.sha256, signal)
        return { ok: true, value: { ...result, written: true } }
      }
      if (endpoint === 'cases/delete') {
        const document = await documentFor(root, body, signal)
        const caseId = field(body, 'case_id')
        if (!document.parsed.cases[caseId]) throw new CaseError('not_found', '测试用例已不存在，请刷新列表')
        if (field(body, 'expected_sha256') !== document.sha256) throw new CaseError('conflict', '用例集已被修改，请重新读取后再删除')
        if (document.parsed.case_ids.length === 1) throw new CaseError('last_case', '评测合同要求至少保留一个测试用例')
        const { start, end } = caseBlockRange(document.content, caseId, document.parsed)
        const content = document.content.slice(0, start) + document.content.slice(end)
        const parsed = await parseEvaluationDocument(root, content, signal)
        const remaining = document.parsed.case_ids.filter(id => id !== caseId)
        if (JSON.stringify(parsed.case_ids) !== JSON.stringify(remaining) || remaining.some(id =>
          JSON.stringify(parsed.cases[id]) !== JSON.stringify(document.parsed.cases[id]) ||
          JSON.stringify(parsed.catalog.find(item => item.case_id === id)) !== JSON.stringify(document.parsed.catalog.find(item => item.case_id === id))))
          throw new CaseError('invalid_request', '删除会改变其他用例，已拒绝写入')
        cancelled(signal)
        await services.applyEvaluation(document.experimentId, content, document.sha256, signal)
        return { ok: true, value: { case_id: caseId, path: document.path, sha256: digest(content) } }
      }
      if (endpoint === 'cases/create-context' || endpoint === 'cases/from-run') {
        const document = await documentFor(root, body, signal)
        const reference = feedbackReference(body)
        const linkedCase = reference && feedbackCase(document, reference)
        const result = { ...context(document), ...(linkedCase ? { linked_case: linkedCase } : {}) }
        if (endpoint === 'cases/from-run') {
          const runId = field(body, 'run_id'), caseId = field(body, 'case_id')
          const source = await sourceCase(services, document.agentId, runId, caseId, signal)
          const scene = document.parsed.catalog.find(row => row.case_id === caseId)?.scene ?? result.draft.scene
          return { ok: true, value: { ...result, source_run_id: runId, source_case_id: caseId,
            note: '草稿仅复制运行时的冻结输入。请人工重写输入并填写预期行为；实际回答和失败结果不会作为参考答案。',
            draft: { ...result.draft, scene, case_id: suggestCaseId(document.parsed.catalog, scene), title: `复现：${source.frozen?.title ?? caseId}`, inputs: [...source.frozen!.inputs!], expected_behavior: '' } } }
        }
        return { ok: true, value: result }
      }
      if (endpoint !== 'cases/create-preview' && endpoint !== 'cases/create') throw new CaseError('not_found', '未知用例操作')
      const value = await prepare(root, body, services, signal)
      const result = { case: { id: value.created.case_id, title: value.created.title, inputs: value.created.inputs, expected_behavior: value.created.expected_behavior, scene: value.row!.scene, fast: value.row!.fast, tier: value.row!.fast ? 'fast' : 'full' }, path: value.document.path, sha256: digest(value.content), diff: value.diff,
        note: '新增用例在保存后立即供后续评测选择；已启动和历史 Run 保留冻结口径。' }
      if (endpoint === 'cases/create-preview') return { ok: true, value: { ...result, before_sha256: value.document.sha256, written: false } }
      if (body.source_feedback_id !== undefined) {
        if (field(body, 'expected_preview_sha256') !== result.sha256) throw new CaseError('conflict', '反馈用例草稿或文件已变化，请重新预览差异')
        if (!await services.checkFeedbackInclusion?.(field(body, 'source_feedback_id'), value.document.agentId,
          result.case.id, value.document.sha256, result.sha256)) throw new CaseError('conflict', '请从原反馈确认纳入用例')
      }
      cancelled(signal)
      await services.applyEvaluation(value.document.experimentId, value.content, value.document.sha256, signal)
      return { ok: true, value: { ...result, written: true } }
    } catch (error) {
      if (!(error instanceof CaseError)) throw error
      return { ok: false, error: { code: error.code, message: error.message, details: {} } }
    }
  }
}
