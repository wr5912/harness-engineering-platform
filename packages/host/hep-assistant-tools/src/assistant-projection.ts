import { pluginRecordOf } from '@deepseek-ai/dsh-session-store'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import { z } from 'zod'
import { noticeSubject } from './assistant-notices.ts'
import { assistantViewSchema } from '../contracts/assistant-view.ts'
import { normalizeManagementContext } from './business-assets.ts'
import { assistantActions, type AssistantDomain } from './tool-contracts.ts'
import { TOOL_INPUT_JSON_RETRY_POLICY, toolInputJsonRetrySchema } from './tool-input-recovery.ts'

type MapValue = Record<string, any>

export const recordType = 'plugin:harness-platform/assistant'
export const projectionKey = 'harnessPlatformAssistant'

const assistantStateSchema = z.object({
  session_id: z.string(), workspace_id: z.string().optional(), inherited_event_count: z.number().int().nonnegative(), active: z.boolean(),
  notice_subject: z.string().optional(),
  notices: z.array(z.record(z.string(), z.any())).optional(),
  actor_id: z.string().optional(),
  model: z.record(z.string(), z.any()).optional(),
  repository: z.record(z.string(), z.any()).optional(),
  context: z.record(z.string(), z.any()), task_context: z.record(z.string(), z.any()), task: z.string().optional(),
  proposals: z.array(z.record(z.string(), z.any())), running: z.boolean(), turn_reason: z.any().optional(),
  extraction_json_retry: toolInputJsonRetrySchema.optional(),
  automatic_save: z.record(z.string(), z.any()).optional(),
  composition_development: z.record(z.string(), z.any()).optional(),
  tool_contracts: z.record(z.string(), z.string()).default({}),
  submissions: z.record(z.string(), z.record(z.string(), z.any())).default({}),
})
export type AssistantState = z.infer<typeof assistantStateSchema>
function proposalState(proposal: MapValue): MapValue {
  if (['awaiting_confirmation', 'running'].includes(proposal.state)) return proposal
  const { input, preview, result, ...summary } = proposal
  return { ...summary, ...(typeof input?.preview_id === 'string' ? { input: { preview_id: input.preview_id } } : {}) }
}
declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionStateMap { harnessPlatformAssistant: AssistantState }
}
declare module '@deepseek-ai/dsh-session' {
  interface PluginRecordMap { 'plugin:harness-platform/assistant': MapValue }
}

function projectProposal(state: AssistantState, data: MapValue, sequence: number): AssistantState {
  if (!Object.hasOwn(assistantActions, data.domain) || !assistantActions[data.domain as AssistantDomain].includes(data.action)) return state
  if (data.owner_session_id ? data.owner_session_id !== state.session_id : sequence < state.inherited_event_count) return state
  const proposals = state.proposals.filter(item => item.id !== data.id)
  return { ...state, proposals: [...proposals, proposalState({ ...data, owner_session_id: state.session_id })] }
}

function applyLocalRecord(state: AssistantState, data: MapValue, sequence: number): AssistantState {
  if (data.owner_session_id !== state.session_id || sequence < state.inherited_event_count) return state
  switch (data.kind) {
    case 'notices': return data.subject && data.subject === state.notice_subject && data.context_id === state.task_context.context_id
      ? { ...state, notices: data.notices } : state
    case 'actor-binding':
      return typeof data.actor_id === 'string' && !state.actor_id ? { ...state, actor_id: data.actor_id } : state
    case 'submission':
      return { ...state, submissions: { ...state.submissions,
        [data.request_id]: { ...state.submissions[data.request_id], ...data } } }
    case 'automatic-save':
      return { ...state, automatic_save: data }
    case 'composition-development': {
      const { checkpoint: _checkpoint, ...summary } = data
      return { ...state, composition_development: summary }
    }
    default:
      return state
  }
}

function settleProposal(state: AssistantState, data: MapValue, sequence: number): AssistantState {
  const proposal = state.proposals.find(item => item.id === data.id)
  if (!proposal) return state
  const next = { ...state, proposals: state.proposals.map(item => item === proposal ? proposalState({ ...item, ...data }) : item) }
  if (sequence < state.inherited_event_count || data.owner_session_id !== state.session_id
    || proposal.context_id !== state.task_context.context_id || noticeSubject(state.task_context)) return next
  if (proposal.domain === 'mcp' && proposal.action === 'publishComposition' && ['completed', 'failed'].includes(data.state)
    && typeof data.input?.compositionId === 'string') {
    const subject = 'composition:' + data.input.compositionId
    if (state.notice_subject !== subject) delete next.notices
    next.notice_subject = subject
  }
  return next
}

function applyAssistantRecord(state: AssistantState, data: MapValue, sequence: number): AssistantState {
  // 原生 fork 继承消息历史，工作区任务需要由子会话重新发起。
  if (sequence < state.inherited_event_count && ['task', 'context', 'repository'].includes(data.kind)) return state
  if (typeof data.workspace_id === 'string' && !state.workspace_id) state = { ...state, workspace_id: data.workspace_id }
  switch (data.kind) {
    case 'notices':
    case 'actor-binding':
    case 'submission':
    case 'automatic-save':
    case 'composition-development':
      return applyLocalRecord(state, data, sequence)
    case 'task': {
      const next = { ...state, active: true, task_context: normalizeManagementContext(data.context ?? {}) }
      const subject = noticeSubject(next.task_context)
      if (state.notice_subject !== subject || state.task_context.context_id !== next.task_context.context_id) delete next.notices
      if (subject) next.notice_subject = subject
      else delete next.notice_subject
      if (data.task === undefined) delete next.task
      else next.task = data.task
      return next
    }
    case 'context':
      return { ...state, active: true, context: normalizeManagementContext(data.context ?? {}) }
    case 'workspace':
      return { ...state, active: true }
    case 'repository':
      return state.repository ? state : { ...state, repository: data.repository }
    case 'tool-contract':
      return { ...state, tool_contracts: { ...state.tool_contracts, [data.domain]: data.action } }
    case 'proposal':
      return projectProposal(state, data, sequence)
    case 'settlement':
      return settleProposal(state, data, sequence)
    default:
      return state
  }
}

function toolInputRetry(event: { type: string; data: unknown }) {
  if (event.type !== 'llm/retry' || !event.data || typeof event.data !== 'object'
    || !('policyKey' in event.data) || event.data.policyKey !== TOOL_INPUT_JSON_RETRY_POLICY) return
  const parsed = toolInputJsonRetrySchema.safeParse(event.data)
  return parsed.success ? parsed.data : undefined
}

export const assistantProjection = {
  key: projectionKey, stateVersion: 16, stateSchema: assistantStateSchema,
  wire: { viewSchema: assistantViewSchema, view: state => ({ session_id: state.session_id,
    ...(state.workspace_id ? { workspace_id: state.workspace_id } : {}),
    ...(state.notices?.length && { notice_count: state.notices.length }),
    ...(state.notice_subject && { notice_subject: state.notice_subject }),
    ...(state.notice_subject && state.task_context.context_id && { notice_context_id: state.task_context.context_id }),
    ...(state.notice_subject && state.actor_id && { notice_owner: state.actor_id }),
    pending_proposals: state.proposals.filter(item => item.state === 'awaiting_confirmation').length,
    unknown_proposals: state.proposals.filter(item => item.state === 'unknown').length,
    running_proposals: state.proposals.filter(item => item.state === 'running').length,
    pending_submissions: Object.values(state.submissions).filter(item => ['pending', 'unknown'].includes(item.state)).length }) },
  init: (header, inheritedEventCount) => ({ session_id: header.id, inherited_event_count: inheritedEventCount, active: false, context: {}, task_context: {}, proposals: [], running: false, tool_contracts: {}, submissions: {} }),
  apply(state, event) {
    if (event.type === 'request/header') {
      const config = (event.data as any)?.header?.config
      if (config) return { ...state, model: { provider: config.provider ?? null, model: config.model ?? null, reasoningEffort: config.reasoningEffort ?? null } }
    }
    if (event.type === 'turn/start') return { ...state, running: true }
    if (event.type === 'turn/end' || event.type === 'step/start') {
      const next = { ...state }
      delete next.extraction_json_retry
      if (event.type === 'turn/end') { next.running = false; next.turn_reason = event.data.reason }
      return next
    }
    const retry = toolInputRetry(event)
    if (retry) return { ...state, extraction_json_retry: retry }
    const pluginRecord = pluginRecordOf(event)
    if (pluginRecord?.type !== recordType) return state
    const data = pluginRecord.data as MapValue
    return data && typeof data === 'object' ? applyAssistantRecord(state, data, pluginRecord.seq) : state
  },
} satisfies ProjectionDefinition<typeof projectionKey, AssistantState>
