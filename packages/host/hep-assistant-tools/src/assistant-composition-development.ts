import { applyCompositionDevelopment, prepareCompositionDevelopment, verifyCompositionDevelopment,
  type CompositionDevelopment } from '@harness-engineering-platform/hep-mcp/composition-development'
import { isManagerTaskId } from '@harness-engineering-platform/hep-context/manager-task-files'
import type { AssistantState } from './assistant-projection.ts'

export type CompositionDevelopmentUpdate = { value: unknown; record?: Record<string, unknown> }

export async function developComposition(root: string, state: AssistantState, action: string,
  signal: AbortSignal, testFiles?: unknown): Promise<CompositionDevelopmentUpdate> {
  const task = state.task_context
  const taskId = typeof task.context_id === 'string' ? task.context_id.replace(/^ctx-/u, '') : ''
  if (!isManagerTaskId(taskId) || typeof task.composition_id !== 'string') {
    throw new Error('请从已选 MCP 编排发起源码任务')
  }
  const prior = state.composition_development
  if (prior?.task_id === taskId) {
    if (action !== 'development/verify') return { value: prior.workbench }
    const candidate = await verifyCompositionDevelopment(root, prior.receipt as CompositionDevelopment, signal, testFiles)
    return { value: candidate, record: { ...prior, candidate } }
  }
  if (action !== 'development/prepare') throw new Error('请先准备当前任务的编排源码')
  const version = task.version === 'draft' || task.version === 'published' ? task.version : undefined
  const workbench = prepareCompositionDevelopment(root, taskId, { id: task.composition_id, version,
    versionId: version === 'published' && typeof task.version_id === 'string' ? task.version_id : undefined }, signal)
  const value = { directory: workbench.directory, writable: workbench.writable,
    dependencies: workbench.dependency_ids, baseline_sha256: workbench.receipt.baseline }
  return { value, record: { kind: 'composition-development', owner_session_id: state.session_id, task_id: taskId,
    receipt: workbench.receipt, workbench: value } }
}

export function applyDevelopment(root: string, state: AssistantState, expected: unknown, signal: AbortSignal): CompositionDevelopmentUpdate {
  const prior = state.composition_development
  if (!prior || prior.task_id !== state.task_context.context_id?.slice(4)
    || typeof expected !== 'string' || expected !== prior.candidate?.candidate_sha256) {
    throw new Error('请确认当前任务中已校验的候选摘要')
  }
  const applied = applyCompositionDevelopment(root, prior.receipt as CompositionDevelopment, expected, signal)
  return { value: applied, record: { ...prior, applied } }
}
