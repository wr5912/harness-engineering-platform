import { decisionExtractionModelContract, normalizeDecisionModelSubmission } from '@harness-engineering-platform/hep-evaluation/decision-contract'
import { COMPOSITION_SERVICE_ID } from '@harness-engineering-platform/hep-mcp/connections'
import { redactAssistant, wireValue } from './assistant-output.ts'
import { mcpCredentialEdit } from './mcp.ts'
import { assistantActions, assistantActionContract, type AssistantDomain } from './tool-contracts.ts'

import type { AssistantState } from './assistant-projection.ts'

type OperationData = Record<string, any>

export const agentPreviewActions = new Map([
  ['edit/apply', 'edit/preview'],
  ['decision/update', 'decision/preview'],
  ['compute-variants/create', 'compute-variants/preview'],
  ['compute-variants/build', 'compute-variants/build-preview'],
  ['compute-variants/freeze', 'compute-variants/freeze-preview'],
  ['assets/build', 'assets/build-preview'],
])

export const instanceStartActions = new Set(['create', 'start', 'restart', 'reload'])
const compositionWrites = new Set(['saveCompositionDraft', 'publishComposition', 'withdrawComposition', 'deleteComposition'])

export function assertCompositionWriteScope(state: AssistantState, action: string, input: OperationData) {
  const selected = state.task_context.composition_id
  if (typeof selected === 'string' && compositionWrites.has(action) && input.compositionId !== selected) {
    throw new Error('当前操作只能修改任务选中的编排')
  }
}

export function assertNoCredentials(domain: AssistantDomain, action: string, input: OperationData) {
  const secretPath = domain === 'mcp' && action === 'saveConfiguration'
    && (mcpCredentialEdit(input) || JSON.stringify(input) !== JSON.stringify(redactAssistant(input)))
  if (secretPath) throw new Error('凭据请通过 MCP 管理页面维护，助手操作仅使用已配置引用')
}

export function publishedCompositionAction(action: string, input: OperationData) {
  return action === 'callPublishedComposition' || action === 'callTool' && input.serverId === COMPOSITION_SERVICE_ID
}

const previewHashErrors = new Map([
  ['compute-variants/create', '算力变体预览缺少配置摘要，请重新读取'],
  ['compute-variants/build', '构建预览缺少真实源码与产物摘要'],
  ['compute-variants/freeze', '冻结预览缺少实际差异摘要，请重新读取'],
  ['assets/build', '构建预览缺少实际来源与产物摘要'],
])

export function bindAgentPreview(action: string, input: OperationData, preview: OperationData | undefined) {
  const message = previewHashErrors.get(action)
  if (!message) return input
  const hash = preview?.preview_sha256
  if (typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)) throw new Error(message)
  if (['compute-variants/build', 'assets/build'].includes(action)) {
    return { ...input, expected_candidate_sha256: preview?.candidate_sha256, expected_preview_sha256: hash }
  }
  if (action === 'compute-variants/freeze') return { ...input, ...preview?.freeze_input, expected_preview_sha256: hash }
  return { ...input, expected_preview_sha256: hash }
}

export function validateConfirmedOperation(proposal: OperationData) {
  const { domain, action, input } = proposal
  if (!Object.hasOwn(assistantActions, domain) || !assistantActions[domain as AssistantDomain].includes(action)) {
    throw new Error('该历史操作已停用，请通过当前平台工具继续办理')
  }
  assertNoCredentials(domain, action, input)
  if (domain === 'mcp' && publishedCompositionAction(action, input) && (!input.compositionId || !input.versionId)) {
    throw new Error('旧提案缺少固定组合版本，请重新生成预览')
  }
  if (domain === 'instances' && ['run', 'batch'].includes(action)) {
    const items = action === 'batch' ? input.items : [input]
    if (!Array.isArray(items) || items.some(item => instanceStartActions.has(item?.operation) && !item.expected_model_policy_hash)) {
      throw new Error('旧实例提案缺少模型设置核对结果，请重新生成提案')
    }
  }
}

export function confirmedOperationInput(proposal: OperationData) {
  const { domain, action, input } = proposal
  if (domain === 'agents' && action === 'compute-variants/identity-apply' || domain === 'mcp' && action === 'control/saveConfiguration') return input
  return { ...input, confirmed: true }
}

export function operationFailure(error: unknown, started: boolean, aborted: boolean) {
  if (started) return { state: 'unknown', error: '未收到完整操作回执，请核对实际状态后继续。' }
  if (aborted) return { state: 'cancelled', error: '操作已取消，尚未执行。' }
  return { state: 'failed', error: String(redactAssistant(error instanceof Error ? error.message : error)) }
}

export function describeToolAction(domain: AssistantDomain, action: unknown) {
  if (typeof action !== 'string' || !assistantActions[domain].includes(action)) throw new Error('未知的领域操作')
  return wireValue({ ok: true, value: assistantActionContract(domain, action) })
}

export function extractionReceipt(action: string, state: AssistantState, receipt: any) {
  if (action !== 'datasets/source' || state.task_context.skill !== 'decision-sample-extraction' || !receipt.ok
    || !receipt.value?.extraction_contract) return receipt
  return { ...receipt, value: { ...receipt.value, extraction_contract: decisionExtractionModelContract() } }
}

function bindFeatureTask(action: string, task: OperationData, input: OperationData) {
  if (['detail', 'edit/read', 'features/read-source', 'features/preview', 'features/proposal'].includes(action)
    && input.experiment_id === undefined) input.experiment_id = task.experiment_id
  if (['detail', 'runs/index'].includes(action) && input.agent_id === undefined && task.agent_id) input.agent_id = task.agent_id
}

function bindTaskBuilder(action: string, task: OperationData, input: OperationData) {
  if (action !== 'detail' || input.experiment_id || input.source || input.agent_id && input.agent_id !== task.agent_id) return
  if (task.experiment_id) input.experiment_id = task.experiment_id
  if (task.agent_id) input.agent_id = task.agent_id
}

export function scopedAgentToolInput(action: string, state: AssistantState, input: OperationData) {
  const scoped = action === 'datasets/preview' ? normalizeDecisionModelSubmission(input) : input
  const task = state.task_context
  if (task.skill === 'decision-sample-extraction' && action.startsWith('datasets/') && scoped.run_id === undefined) scoped.run_id = task.run_id
  if (task.skill === 'agent-maintenance' && task.workflow === 'features') bindFeatureTask(action, task, scoped)
  if (task.skill === 'task-builder') bindTaskBuilder(action, task, scoped)
  return scoped
}
