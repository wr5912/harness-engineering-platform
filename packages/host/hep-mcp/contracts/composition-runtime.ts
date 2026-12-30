import type { AttemptRecorder, ModelAttempt, ModelAttemptContext } from '@harness-engineering-platform/hep-evaluation/model-attempt'
import type { CompositionConfig, CompositionProviderReference, ThreatBindings, ThreatStage } from './composition-config.ts'
import type { CompositionContract } from './composition-contract.ts'

export type Soc = ((connection: string, operation: string, args: Record<string, any>, signal: AbortSignal, expected?: string, timeoutMs?: number) => Promise<any>) & {
  fingerprint?: (connection: string) => string
  describe?: (connection: string, operation: string, signal: AbortSignal) => Promise<any>
  catalog?: (connection: string, operations: readonly string[], signal: AbortSignal, expected: string) => Promise<Record<string, unknown>[]>
  validateSchema?: (schema: unknown, args: unknown) => boolean
  propose?: (input: any, signal: AbortSignal) => Promise<any>
}

export type LfxBundle = {
  engine: 'lfx==1.13.1'; flow: any; modules: Record<string, string>; children: Record<string, LfxBundle>; typescript?: string
  schemaVersion?: 2; contract?: CompositionContract; resources?: Record<string, string>
}

type ThreatPhaseStatus = 'completed' | 'failed' | 'unknown' | 'skipped'
type ThreatArtifact = { id: string; name: string; content_type: string; bytes: number }
type ThreatTrace = { stage: ThreatStage; status: ThreatPhaseStatus | 'running'; started_at: string; finished_at?: string; error_type?: string }
type ThreatResult = Record<string, any> & {
  run_id: string; incident_id: string; status: string; phase_status: ThreatPhaseStatus
  artifacts: ThreatArtifact[]; trace: ThreatTrace[]
}
export interface ThreatRuntime {
  execute(stage: ThreatStage, bindings: ThreatBindings, input: Record<string, any>, signal: AbortSignal, execution?: CompositionExecutionContext): Promise<ThreatResult>
  inspect(runId: string): Promise<ThreatResult>
  artifact(runId: string, artifactId: string): Promise<{ filename: string; contentType: string; body: string }>
}

export type WorkflowContext = {
  runId: string; nodeId: string; signal: AbortSignal; shared: any
  sessionScoped?: true
  callerModel?: string
  inputArtifact?(compositionId: string, artifactId: string, sourceRunId?: string): { filename: string; contentType: string; body: string }
  once?(key: string, call: () => Promise<unknown>): Promise<{ runId?: string; state: 'running' | 'responded' | 'unknown'; result?: unknown }>
  composition?(selection: { compositionId: string; versionId: string }, input: Record<string, any>, signal?: AbortSignal): Promise<any>
  checkpoint?(values: unknown): void
  stageArtifact?(artifact: unknown): void
  progress(value: Record<string, any>): void
  call<T>(call: () => Promise<T>): Promise<T>
  map<T, R>(items: T[], call: (item: T, index: number) => Promise<R>): Promise<R[]>
}
export type WorkflowArtifact = { id: string; filename: string; contentType: string; body: string; internal?: true }
type WorkflowArtifactContext = Pick<WorkflowContext, 'runId' | 'shared'> & { config: CompositionConfig }
export type WorkflowPreparation = Pick<WorkflowContext, 'call' | 'sessionScoped' | 'callerModel'>
export type CompositionWorkflow = {
  responseMode?: 'complete'
  native?: { digest(config: CompositionConfig): string; freeze?(config: CompositionConfig): string; bundle?: LfxBundle; operations?: ReadonlyMap<string, ReadonlySet<string>> }
  inputSchema: Record<string, any>
  outputSchema?: Record<string, any>
  sourceDigest: string
  connections(config: CompositionConfig): string[]
  structure?(config: CompositionConfig): Promise<{ nodes: any[]; edges: any[] }>
  prepare?(input: Record<string, any>, config: CompositionConfig, signal: AbortSignal, context?: WorkflowPreparation): Promise<any>
  components?: Record<string, (input: Record<string, any>, config: CompositionConfig, context: WorkflowContext) => Promise<Record<string, any>> | Record<string, any>>
  execute?(input: Record<string, any>, config: CompositionConfig, context: WorkflowContext): Promise<Record<string, any>>
  aggregate?(steps: Record<string, any>, input: Record<string, any>, context: WorkflowContext): Promise<Record<string, any>>
  artifacts?(result: Record<string, any>, context?: WorkflowArtifactContext): WorkflowArtifact[] | Promise<WorkflowArtifact[]>
}
type CompositionCall = { ok: boolean; status: number; json: any; receipt: any }
type CompositionFlow = {
  contract?: {
    assetSchema: Record<string, any>
    outputProperties: Record<string, any>
    validateAsset(asset: string): void
  }
  steps(config: CompositionConfig): { step: string; title: string; connectionId?: string; operationId: string; input: Record<string, unknown>; output: string }[]
  assetArguments(input: Record<string, any>): Record<string, any>
  assetResult(reply: CompositionCall, input: Record<string, any>): { asset: any; assetId?: string | number; error?: { code: string; message: string } }
  alertsArguments(input: Record<string, any>, assetId: string | number): Record<string, any>
  alertsResult(reply: CompositionCall): { items: unknown; summary?: any; error?: { code: string; message: string } }
  succeeded(reply: CompositionCall): boolean
}
export type CompositionSequencePolicy = {
  conditions: Readonly<Record<string, (latest: unknown) => boolean>>
  validate?(selected: readonly CompositionConfig[]): void
}
export type CompositionStageContract = {
  input(config: Pick<CompositionConfig, 'kind' | 'stage'>, runIdPattern: string): { key: string; description: string; pattern: string }
  output: { properties: Record<string, unknown>; required: readonly string[] }
}
export type ResolvedCompositionBinding = {
  contract: CompositionContract
  contractDigest: string
  sourceDigest: string
  workflow?: CompositionWorkflow
  provider?: CompositionProviderReference
  runtime?: CompositionExtension
}
export type CompositionProviderSelection = { reference: CompositionProviderReference; runtime: CompositionExtension }
export type CompositionProviderRegistration = CompositionProviderReference & {
  contractVersion: number; ownerId: string; lfxWorkflows?: readonly string[]; runtime: CompositionExtension
}
export interface CompositionProviderRegistry {
  register(registration: CompositionProviderRegistration): () => void
  snapshot(): CompositionProviderSnapshot
}
type CompositionProviderSnapshot = {
  list(): (CompositionProviderReference & { scope: string; ownerId: string; ownerGeneration: number; registrationId: number; contractVersion: number; workflows: string[]; lfxWorkflows: string[] })[]
  select(config: CompositionConfig): CompositionProviderSelection | undefined
}
export type CompositionExtension = {
  id?: string
  sourceDigest?: string
  threat?: ThreatRuntime
  flow?: CompositionFlow
  sequencePolicy?: CompositionSequencePolicy
  stageContract?: CompositionStageContract
  workflows?: Record<string, CompositionWorkflow>
  lfxAdapter?: Soc
  frozenWorkflows?: ReadonlyMap<string, CompositionWorkflow>
  loadFrozenWorkflow?(config: CompositionConfig): Promise<CompositionWorkflow | undefined>
  providerSnapshot?: () => CompositionProviderSnapshot
  resolveComposition?: (config: CompositionConfig) => ResolvedCompositionBinding | undefined
}

export type CompositionExecutionContext = ModelAttemptContext & { recordAttempt?: AttemptRecorder; onRun?(runId: string): Promise<void>; workflowContext?: WorkflowContext }
export type GraphExecution = {
  execution_id: string; parent_run_id?: string; case_id?: string; session_id?: string; tool_call_id?: string
  source_digest?: string; build_digest?: string
  model_attempts: ModelAttempt[]; complete: boolean; unknown_reasons?: string[]
}
