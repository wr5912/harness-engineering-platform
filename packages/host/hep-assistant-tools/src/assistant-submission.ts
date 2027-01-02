import { createHash } from 'node:crypto'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { AssistantState } from './assistant-projection.ts'
import { nativePromptWasAccepted } from './assistant-authority.ts'
import { redactAssistant } from './assistant-output.ts'

type Fields = Record<string, any>

export function submittedRequest(state: AssistantState, requestId: string) {
  const submissions = state.submissions
  if (submissions && Object.hasOwn(submissions, requestId)) return submissions[requestId]
}

export function submissionRecord(id: string, requestId: string, repositoryId: string, body: Fields, frozenContext: Fields, previous?: Fields) {
  const fingerprint = createHash('sha256').update(JSON.stringify({ task: body.task ?? null, context: frozenContext })).digest('hex')
  const intent = createHash('sha256').update(JSON.stringify({ task: body.task ?? null, context: body.context, repository: repositoryId })).digest('hex')
  if (previous && (previous.fingerprint !== fingerprint || previous.intent && previous.intent !== intent)) {
    throw new Error('同一任务提交标识的内容已改变，未重复投递')
  }
  return { kind: 'submission', owner_session_id: id, request_id: requestId, operation_id: previous?.operation_id ?? requestId,
    context_id: previous?.context_id ?? frozenContext.context_id, frozen_context: redactAssistant(frozenContext), fingerprint, intent }
}

export function submissionStatus(state: AssistantState, requestId: unknown, events: () => readonly SessionEvent[]) {
  if (typeof requestId !== 'string' || !requestId) return
  const submission = submittedRequest(state, requestId)
  if (!submission) return { request_id: requestId, state: 'not_received' }
  if (submission.state === 'accepted') return submission
  if (nativePromptWasAccepted(events(), submission.native_request_id ?? requestId)) return { ...submission, state: 'accepted' }
  return submission.state === 'pending' ? { ...submission, state: 'unknown' } : submission
}
