import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { pluginRecordOf } from '@deepseek-ai/dsh-session-store'
import { applyCompositionDevelopment, checkpointCompositionDevelopment, observeCompositionDevelopment, prepareCompositionDevelopment, resumeCompositionDevelopment,
  verifyCompositionDevelopment, type CompositionDevelopment, type CompositionDevelopmentCheckpoint } from '@harness-engineering-platform/hep-mcp/composition-development'
import { isManagerTaskId } from '@harness-engineering-platform/hep-context/manager-task-files'
import { recordType, type AssistantState } from './assistant-projection.ts'

export type CompositionDevelopmentUpdate = { value: unknown; record?: Record<string, unknown> }
export const compositionDevelopmentActions = new Set(['development/prepare', 'development/checkpoint', 'development/verify'])
type DevelopmentRecord = NonNullable<AssistantState['composition_development']>

export function compositionDevelopmentRecord(record: Record<string, unknown>) {
  const { checkpoint, checkpoint_id: _previous, ...summary } = record
  return checkpoint ? { ...summary, checkpoint, checkpoint_id: randomUUID() } : summary
}

export async function compositionDevelopmentState(state: AssistantState, readEvents: () => Promise<readonly unknown[]> | readonly unknown[],
  signal: AbortSignal): Promise<AssistantState> {
  const development = state.composition_development
  if (!development?.checkpoint_id || development.task_id !== state.task_context.context_id?.slice(4)) return state
  const events = await readEvents()
  signal.throwIfAborted()
  const saved = events.findLast(event => {
    const record = pluginRecordOf(event as Parameters<typeof pluginRecordOf>[0])
    if (record?.type !== recordType || record.seq < state.inherited_event_count) return false
    const data = record.data as DevelopmentRecord
    return data.kind === 'composition-development' && data.owner_session_id === state.session_id
      && data.task_id === development.task_id && data.checkpoint_id === development.checkpoint_id && !!data.checkpoint
  })
  if (!saved) throw new Error('未找到原会话的编排续作存档，请保留现有文件并核对会话记录')
  const record = pluginRecordOf(saved as Parameters<typeof pluginRecordOf>[0])!.data as DevelopmentRecord
  return { ...state, composition_development: { ...development, checkpoint: record.checkpoint } }
}

export async function developComposition(root: string, state: AssistantState, action: string,
  signal: AbortSignal, testFiles?: unknown): Promise<CompositionDevelopmentUpdate> {
  const task = state.task_context
  const taskId = typeof task.context_id === 'string' ? task.context_id.replace(/^ctx-/u, '') : ''
  if (!isManagerTaskId(taskId) || typeof task.composition_id !== 'string') {
    throw new Error('请从已选 MCP 编排发起源码任务')
  }
  const prior = state.composition_development?.task_id === taskId ? state.composition_development : undefined
  if (action === 'development/prepare') return prepareDevelopment(root, state, taskId, task.composition_id, prior, signal)
  if (!prior || prior.applied) throw new Error('请准备当前草稿后继续编辑')
  const receipt = prior.receipt as CompositionDevelopment
  const saved = prior.checkpoint as CompositionDevelopmentCheckpoint | undefined
  const chosenTests = testFiles === undefined && saved?.tests.length ? saved.tests.map(file => file.name) : testFiles
  if (action === 'development/checkpoint') return saveDevelopment(root, prior, receipt, saved, chosenTests, signal)
  const { checkpoint, ...candidate } = await verifyCompositionDevelopment(root, receipt, signal, chosenTests)
  return { value: candidate, record: { ...prior, candidate, checkpoint } }
}

function prepareDevelopment(root: string, state: AssistantState, taskId: string, compositionId: string, prior: DevelopmentRecord | undefined,
  signal: AbortSignal): CompositionDevelopmentUpdate {
  if (prior && !prior.applied) {
    const resumed = resumeCompositionDevelopment(root, prior.receipt, prior.checkpoint, signal)
    const value = { ...prior.workbench, ...resumed }
    return { value, ...(value.directory !== prior.workbench.directory && { record: { ...prior, workbench: value } }) }
  }
  const task = state.task_context
  const version = task.version === 'draft' || task.version === 'published' ? task.version : undefined
  const workbench = prepareCompositionDevelopment(root, taskId, { id: compositionId, version,
    versionId: version === 'published' && typeof task.version_id === 'string' ? task.version_id : undefined }, signal)
  const value = { directory: workbench.directory, writable: workbench.writable,
    dependencies: workbench.dependency_ids, baseline_sha256: workbench.receipt.baseline }
  return { value, record: { kind: 'composition-development', owner_session_id: state.session_id, task_id: taskId,
    receipt: workbench.receipt, workbench: value } }
}

function saveDevelopment(root: string, prior: DevelopmentRecord, receipt: CompositionDevelopment,
  saved: CompositionDevelopmentCheckpoint | undefined, tests: unknown, signal: AbortSignal): CompositionDevelopmentUpdate {
  const checkpoint = checkpointCompositionDevelopment(root, receipt, signal, tests)
  const record: Record<string, unknown> = { ...prior, checkpoint }
  if (!isDeepStrictEqual(saved, checkpoint)) delete record.candidate
  return { value: { state: 'checkpointed', changed: checkpoint.changed, tests: checkpoint.tests.map(({ name, sha256 }) => ({ name, sha256 })) }, record }
}

export function applyDevelopment(root: string, state: AssistantState, expected: unknown, signal: AbortSignal): CompositionDevelopmentUpdate {
  const prior = state.composition_development
  if (!prior || prior.task_id !== state.task_context.context_id?.slice(4)
    || typeof expected !== 'string' || expected !== prior.candidate?.candidate_sha256) {
    throw new Error('请确认当前任务中已校验的候选摘要')
  }
  if (prior.applied) return { value: prior.applied }
  const receipt = prior.receipt as CompositionDevelopment
  const { checkpoint, ...record } = prior
  const recovered = observeCompositionDevelopment(root, receipt, expected, signal)
  if (recovered) return { value: recovered, record: { ...record, applied: recovered } }
  if (checkpoint) resumeCompositionDevelopment(root, receipt, checkpoint as CompositionDevelopmentCheckpoint, signal)
  const applied = applyCompositionDevelopment(root, receipt, expected, signal)
  return { value: applied, record: { ...record, applied } }
}
