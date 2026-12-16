export type FeedbackResolution = 'resolved' | 'unresolved' | 'unverified'

export interface FeedbackTurn {
  id: string
  inputs: FeedbackMessage[]
  replies: FeedbackMessage[]
  tools: { id: string; name: string; input_sha256: string; result_sha256?: string; failed?: boolean }[]
}
export interface FeedbackMessage { id: string; text: string; sha256: string; excerpt?: true; other_blocks?: string[] }

export type FeedbackTraceEvent = { seq: number; type: string; id?: string; name?: string; text?: string; other_blocks?: string[]; failed?: boolean }
export interface FeedbackTraceSnapshot {
  schema_version: 1
  selection_sha256: string
  turns: Array<{ id: string; events: FeedbackTraceEvent[] }>
}

export interface FeedbackSelectionRequest {
  session_id: string
  message_id: string
  turn_count: number
  native_version?: string
  expected_selection_sha256?: string
  user_resolution?: FeedbackResolution
}

export interface FeedbackSelection {
  turns: FeedbackTurn[]
  selection_sha256: string
  tool_evidence_digest: string
  selected_trace?: FeedbackTraceSnapshot
}

export interface NativeFeedbackItem {
  messageId: string
  rating: 'positive' | 'negative'
  version: string
  category?: string
  note?: string
  createdAt: number
  updatedAt: number
}

export const maxFeedbackTraceBytes = 96 * 1024
const identifier = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,511}$/
const hexDigest = /^sha256:[a-f0-9]{64}$/
const allowedFields = new Set(['session_id', 'message_id', 'turn_count', 'native_version', 'expected_selection_sha256', 'user_resolution'])

export class FeedbackCaptureError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

export function feedbackSelectionRequest(value: unknown): FeedbackSelectionRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new FeedbackCaptureError(400, '反馈选择参数无效')
  const { session_id, message_id, turn_count = 1, native_version, expected_selection_sha256, user_resolution } = value as Partial<FeedbackSelectionRequest>
  if (Object.keys(value).some(key => !allowedFields.has(key)) || typeof session_id !== 'string' || !identifier.test(session_id)
    || typeof message_id !== 'string' || !identifier.test(message_id) || !Number.isSafeInteger(turn_count) || turn_count < 1 || turn_count > 20
    || native_version !== undefined && (typeof native_version !== 'string' || !identifier.test(native_version)
      || typeof expected_selection_sha256 !== 'string' || !hexDigest.test(expected_selection_sha256))
    || native_version === undefined && (expected_selection_sha256 !== undefined || user_resolution !== undefined)
    || user_resolution !== undefined && !['resolved', 'unresolved', 'unverified'].includes(user_resolution)) throw new FeedbackCaptureError(400, '反馈选择参数无效')
  return { session_id, message_id, turn_count, native_version, expected_selection_sha256, user_resolution }
}
