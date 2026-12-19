import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { z } from 'zod'
import { isManagerTaskId, managerTasksRoot, taskFiles, withManagerTaskLock } from '@harness-engineering-platform/hep-context/manager-task-files'
import { writeMigrationFile } from '@harness-engineering-platform/hep-context/migration-file'
import { redactText } from '@harness-engineering-platform/hep-context/redaction'
import { readScopedResearchRuns } from '@harness-engineering-platform/hep-evaluation/research-evidence'
import type { AssistantState } from './assistant-projection.ts'

const selection = z.strictObject({
  runs: z.array(z.strictObject({ run_id: z.string().min(1), artifacts: z.array(z.strictObject({
    path: z.string().min(1).max(2048), source_sha256: z.string().regex(/^[a-f0-9]{64}$/u).optional(),
  })).min(1).max(20) })).max(8).default([]),
  feedback_id: z.string().min(1).max(128).optional(),
}).refine(input => input.runs.length > 0 || input.feedback_id, '请选择本任务内的 Run 制品或反馈')

type FeedbackTrace = (id: string, signal: AbortSignal) => Promise<{ ok: boolean; value?: unknown }>

function scopeOf(task: AssistantState['task_context']) {
  return { agentId: typeof task.agent_id === 'string' ? task.agent_id : undefined,
    runId: typeof task.run_id === 'string' ? task.run_id : undefined,
    caseId: typeof task.case_id === 'string' ? task.case_id : undefined }
}

async function selectedFeedback(id: string | undefined, task: AssistantState['task_context'], read: FeedbackTrace, signal: AbortSignal) {
  if (!id) return undefined
  if (id !== task.feedback_id) throw new Error('所选反馈超出当前任务的授权范围')
  const response = await read(id, signal)
  if (!response.ok || !response.value) throw new Error('无法读取该条反馈的已选证据')
  const original = JSON.stringify(response.value)
  const content = JSON.parse(redactText(original))
  return { feedback_id: id, projection_sha256: createHash('sha256').update(original).digest('hex'), content }
}

export async function exportTaskResearchEvidence(assetRoot: string, state: AssistantState, actor: string,
  input: unknown, readFeedback: FeedbackTrace, signal: AbortSignal) {
  if (state.actor_id !== actor) throw new Error('证据导出需要当前任务的真实发起人')
  const task = state.task_context
  const id = typeof task.context_id === 'string' ? task.context_id.replace(/^ctx-/u, '') : ''
  if (!isManagerTaskId(id)) throw new Error('请先提交管理任务，再导出该任务的证据')
  const request = selection.safeParse(input)
  if (!request.success) throw new Error('证据选择须包含 Run 制品路径或已固定的反馈 ID')
  const value = request.data
  signal.throwIfAborted()
  const feedback = await selectedFeedback(value.feedback_id, task, readFeedback, signal)
  const runs = await readScopedResearchRuns(assetRoot, scopeOf(task), value.runs, signal)
  signal.throwIfAborted()
  const body = JSON.stringify({ schema_version: 1, task_id: id, session_id: state.session_id,
    exported_at: new Date().toISOString(), ...(feedback && { feedback }), runs }, null, 2) + '\n'
  if (Buffer.byteLength(body) > 16 * 1024 * 1024) throw new Error('本批证据超过导出上限，请分批读取')
  const directory = taskFiles('open', { dataRoot: assetRoot, taskId: id })
  const path = join(directory.tmp, `evidence-${randomUUID()}.json`)
  const root = managerTasksRoot(assetRoot)!
  withManagerTaskLock(root, false, () => { throw new Error('任务暂存正在使用，请重试') }, verify => {
    signal.throwIfAborted()
    writeMigrationFile(assetRoot, path, body, 0o600, true, verify)
  })
  return { task_id: id, path, output_directory: directory.out, sha256: createHash('sha256').update(body).digest('hex'),
    run_count: runs.length, feedback_id: value.feedback_id ?? null }
}
