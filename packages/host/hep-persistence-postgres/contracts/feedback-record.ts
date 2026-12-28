import type { FeedbackResolution, FeedbackTurn } from '@harness-engineering-platform/hep-business-feedback/evidence'

export type FeedbackState = 'received' | 'pending-review' | 'accepted' | 'rejected' | 'retryable'
export type FeedbackRating = 'positive' | 'negative'
export type FeedbackCaseLink = 'evidence' | 'amended'

export interface FeedbackRecordInput {
  idempotency_key: string
  agent_id: string
  source_id: string
  source_digest: string
  instance_id: string
  runtime_generation: string
  session_id: string
  message_id: string
  selected_turn_ids: string[]
  rating: FeedbackRating
  category?: string
  note?: string
  native_version: string
  native_created_at?: number
  native_updated_at?: number
  turn_evidence?: FeedbackTurn[]
  tool_evidence_digest?: string
  user_resolution?: FeedbackResolution
}

export interface FeedbackRecord extends FeedbackRecordInput {
  id: string
  state: FeedbackState
  created_at: string
  updated_at: string
  applied_case_id?: string
  case_link_kind?: FeedbackCaseLink
}

export interface FeedbackCaseDraft {
  title: string
  conditions: string
  inputs: string[]
  expected_behavior: string
  basis: string
}

export interface FeedbackListFilter {
  agent_id?: string
  feedback_id?: string
  case_id?: string
  case_association?: 'linked' | 'unlinked'
  instance_id?: string
  rating?: FeedbackRating
  state?: FeedbackState | 'missing'
  after?: string
  limit?: number
}

export type FeedbackReceiveResult = { status: 'received' | 'duplicate'; feedback: FeedbackRecord }
export type FeedbackTraceArchive = { body: string; sha256: string }

export interface FeedbackCaseInclusion {
  caseId: string
  kind: FeedbackCaseLink | 'created'
  baseSha256: string | null
  previewSha256: string
  inputSha256: string
}

export interface FeedbackStore {
  receive(input: FeedbackRecordInput, trace?: FeedbackTraceArchive): Promise<FeedbackReceiveResult>
  get(id: string): Promise<FeedbackRecord | undefined>
  trace(id: string): Promise<FeedbackTraceArchive | undefined>
  list(filter?: FeedbackListFilter): Promise<FeedbackRecord[]>
  instances(agentId: string): Promise<string[]>
  caseDraft(id: string): Promise<FeedbackCaseDraft | undefined>
  saveCaseDraft(id: string, sourceDigest: string, draft: FeedbackCaseDraft): Promise<boolean>
  markPendingReview(id: string): Promise<FeedbackRecord | undefined>
  reject(id: string): Promise<FeedbackRecord | undefined>
  remove(id: string, checkCase: (record: FeedbackRecord) => Promise<void>): Promise<'deleted' | 'linked' | 'in-flight' | 'missing'>
  caseInclusion(id: string, agentId: string): Promise<FeedbackCaseInclusion | undefined>
  applyCase<T extends { ok: boolean }>(id: string, intent: FeedbackCaseInclusion,
    apply: (record: FeedbackRecord, persist: () => Promise<boolean>) => Promise<T>): Promise<T | undefined>
}
