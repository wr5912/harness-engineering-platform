import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { z } from 'zod'
import { isManagerTaskId, managerTasksRoot, taskFiles, withManagerTaskLock } from '@harness-engineering-platform/hep-context/manager-task-files'
import { writeMigrationFile } from '@harness-engineering-platform/hep-context/migration-file'
import { redactText } from '@harness-engineering-platform/hep-context/redaction'
import { readScopedResearchRunPage, readScopedResearchRuns } from '@harness-engineering-platform/hep-evaluation/research-evidence'
import type { AssistantState } from './assistant-projection.ts'

const sha256 = z.string().regex(/^[a-f0-9]{64}$/u)
const feedbackId = z.string().min(1).max(128)
const maxSelectionItems = 128
const pageInput = z.strictObject({
  offset: z.number().int().min(0).max(maxSelectionItems - 1).default(0),
  limit: z.number().int().min(1).max(16).default(8),
  snapshot_sha256: sha256.optional(),
})
const selection = z.strictObject({
  runs: z.array(z.strictObject({ run_id: z.string().min(1), artifacts: z.array(z.strictObject({
    path: z.string().min(1).max(2048), source_sha256: sha256.optional(),
  })).min(1).max(maxSelectionItems) })).max(maxSelectionItems).default([]),
  feedback_id: feedbackId.optional(),
  feedback_ids: z.array(feedbackId).min(1).max(32).optional(),
  page: pageInput.optional(),
})

type Task = AssistantState['task_context']
type Selection = z.infer<typeof selection>
type FeedbackRead = (action: 'feedback/list' | 'feedback/selected-trace',
  input: Record<string, string>, signal: AbortSignal) => Promise<{ ok: boolean; value?: unknown }>
const hash = (text: string) => createHash('sha256').update(text).digest('hex')
const feedbackRecord = z.object({ id: feedbackId, agent_id: z.string(), source_id: z.string(), source_digest: z.string(),
  instance_id: z.string(), runtime_generation: z.string(), session_id: z.string(), message_id: z.string(),
  native_version: z.string(), selected_turn_ids: z.array(z.string()), applied_case_id: z.string().nullish() })

function scopeOf(task: Task) {
  return { agentId: typeof task.agent_id === 'string' ? task.agent_id : undefined,
    runId: typeof task.run_id === 'string' ? task.run_id : undefined,
    caseId: typeof task.case_id === 'string' ? task.case_id : undefined }
}

async function selectedFeedback(id: string, read: FeedbackRead, signal: AbortSignal) {
  const response = await read('feedback/selected-trace', { feedback_id: id }, signal)
  const receipt = z.object({ feedback_id: feedbackId, status: z.literal('archived') }).safeParse(response.value)
  if (!response.ok || !receipt.success || receipt.data.feedback_id !== id) {
    throw new Error(`反馈 ${id} 缺少已封存的所选轮次，证据导出未完成`)
  }
  const original = JSON.stringify(response.value)
  const exported = redactText(original)
  return { feedback_id: id, projection_sha256: hash(original), exported_sha256: hash(exported), content: JSON.parse(exported) }
}

function feedbackScope(task: Task, id: string) {
  if (typeof task.feedback_id === 'string') {
    if (task.feedback_id !== id) throw new Error('所选反馈超出当前任务的授权范围')
  } else if (typeof task.agent_id !== 'string' || task.run_id) {
    throw new Error('批量反馈需要按 Agent 创建任务，或使用当前任务已选的反馈')
  }
  return { feedback_id: id, ...(typeof task.agent_id === 'string' && { agent_id: task.agent_id }),
    ...(typeof task.case_id === 'string' && { case_id: task.case_id }) }
}

async function lookupFeedback(task: Task, id: string, read: FeedbackRead, signal: AbortSignal) {
  const filter = feedbackScope(task, id)
  const response = await read('feedback/list', filter, signal)
  const items = z.object({ items: z.array(feedbackRecord).length(1) }).safeParse(response.value)
  const record = items.success && items.data.items[0]
  if (!response.ok || !record || record.id !== id || filter.agent_id && record.agent_id !== filter.agent_id
    || filter.case_id && record.applied_case_id !== filter.case_id
    || typeof task.source_id === 'string' && record.source_id !== task.source_id
    || typeof task.source_digest === 'string' && record.source_digest !== task.source_digest) {
    throw new Error('缺少与当前任务匹配的反馈来源')
  }
  return record
}

function evidenceSelection(input: unknown) {
  const request = selection.safeParse(input)
  if (!request.success) throw new Error('请核对 Run 制品、反馈 ID 和分页参数')
  const value = request.data
  const ids = value.feedback_ids ?? (value.feedback_id ? [value.feedback_id] : [])
  const total = value.runs.reduce((n, run) => n + run.artifacts.length, ids.length)
  if (!total || total > maxSelectionItems) throw new Error(`每份证据快照须选择 1 至 ${maxSelectionItems} 项制品或反馈`)
  if (value.feedback_id && value.feedback_ids || new Set(ids).size !== ids.length) throw new Error('反馈选择须唯一')
  if (!value.page && (value.feedback_ids || value.runs.length > 8 || value.runs.some(run => run.artifacts.length > 20))) {
    throw new Error('批量反馈或超出单次导出尺寸时，请使用 page 分页')
  }
  if (value.page && (value.page.offset >= total || value.page.offset && !value.page.snapshot_sha256)) {
    throw new Error('续页须使用快照摘要和有效的偏移量')
  }
  return { value, ids, total }
}

async function readFeedbackPage(ids: string[], task: Task, range: { start: number; end: number }, read: FeedbackRead, signal: AbortSignal) {
  const sources = [], items = []
  for (const [index, id] of ids.entries()) {
    signal.throwIfAborted()
    const binding = await lookupFeedback(task, id, read, signal)
    const { content, ...digests } = await selectedFeedback(id, read, signal)
    const source = { ...digests, binding }
    sources.push(source)
    if (index >= range.start && index < range.end) items.push({ ...source, content })
  }
  return { sources, items }
}

async function pagedEvidence(assetRoot: string, state: AssistantState, id: string, requested: ReturnType<typeof evidenceSelection>,
  page: NonNullable<Selection['page']>, read: FeedbackRead, signal: AbortSignal) {
  const task = state.task_context, scope = scopeOf(task)
  const { limit, offset, snapshot_sha256 } = page
  const end = Math.min(offset + limit, requested.total)
  for (const feedback of requested.ids) feedbackScope(task, feedback)
  const runs = await readScopedResearchRunPage(assetRoot, scope, requested.value.runs, { start: offset, end }, signal)
  const feedback = await readFeedbackPage(requested.ids, task, { start: offset - runs.total, end: end - runs.total }, read, signal)
  const digest = hash(JSON.stringify([2, state.actor_id, state.session_id, id, scope, limit, runs.sources, feedback.sources]))
  if (snapshot_sha256 && snapshot_sha256 !== digest) throw new Error('研究证据快照已变化，请从第一页重新导出')
  const done = end === requested.total
  const receipt = { snapshot_sha256: digest, offset, limit, item_count: end - offset, total: requested.total,
    next_offset: done ? null : end, complete: done }
  return { schema_version: 2, page: receipt, runs: runs.runs, feedback_items: feedback.items }
}

async function singleEvidence(assetRoot: string, task: Task, selection: Selection, read: FeedbackRead, signal: AbortSignal) {
  const { feedback_id, runs } = selection
  if (feedback_id && feedback_id !== task.feedback_id) throw new Error('所选反馈超出当前任务的授权范围')
  const feedback = feedback_id ? await selectedFeedback(feedback_id, read, signal) : undefined
  return { schema_version: 1, ...(feedback && { feedback }), runs: await readScopedResearchRuns(assetRoot, scopeOf(task), runs, signal) }
}

export async function exportTaskResearchEvidence(assetRoot: string, state: AssistantState, actor: string,
  input: unknown, read: FeedbackRead, signal: AbortSignal) {
  if (state.actor_id !== actor) throw new Error('证据导出需要当前任务的真实发起人')
  const task = state.task_context
  const id = typeof task.context_id === 'string' ? task.context_id.replace(/^ctx-/u, '') : ''
  if (!isManagerTaskId(id)) throw new Error('请先提交管理任务，再导出该任务的证据')
  const requested = evidenceSelection(input), value = requested.value
  signal.throwIfAborted()
  const payload = value.page ? await pagedEvidence(assetRoot, state, id, requested, value.page, read, signal)
    : await singleEvidence(assetRoot, task, value, read, signal)
  signal.throwIfAborted()
  const body = JSON.stringify({ task_id: id, session_id: state.session_id, exported_at: new Date().toISOString(), ...payload }, null, 2) + '\n'
  if (Buffer.byteLength(body) > 16 * 1024 * 1024) throw new Error('本批证据超过导出上限，请分批读取')
  const directory = taskFiles('open', { dataRoot: assetRoot, taskId: id })
  const path = join(directory.tmp, `evidence-${randomUUID()}.json`)
  const root = managerTasksRoot(assetRoot)!
  withManagerTaskLock(root, false, () => { throw new Error('任务暂存正在使用，请重试') }, verify => {
    signal.throwIfAborted()
    writeMigrationFile(assetRoot, path, body, 0o600, true, verify)
  })
  return { task_id: id, path, output_directory: directory.out, sha256: hash(body),
    run_count: payload.runs.length, feedback_id: value.feedback_id ?? null, ...('page' in payload && { page: payload.page }) }
}
