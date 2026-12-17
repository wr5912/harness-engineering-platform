export type ModelRole = 'target' | 'judge' | 'analysis' | 'generation'

export type ModelAttemptContext = {
  execution_id: string; role?: ModelRole; parent_run_id?: string; case_id?: string; session_id?: string; tool_call_id?: string
  model_invocation?: boolean
  model_role?: 'language' | 'decision'; kind?: 'typed_decision'
  checkpoint_sha256?: string; state_constructor_sha256?: string; calibration_sha256?: string
}

export type ModelAttempt = ModelAttemptContext & {
  attempt_id: string; status: 'preparing' | 'started' | 'completed' | 'failed' | 'cancelled' | 'local'
  provider?: string; model?: string; reasoning_effort?: string; time: number; usage?: Record<string, any>; error_type?: string
}

export type AttemptRecorder = (attempt: ModelAttempt) => void | Promise<void>
