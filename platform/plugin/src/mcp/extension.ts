export type ThreatStage = 'collect' | 'infer' | 'writeback' | 'report'
export type ThreatPhaseStatus = 'completed' | 'failed' | 'unknown' | 'skipped'
export type ThreatModelRoute = { provider: string; model: string; reasoningEffort?: string }
export type ThreatBindings = { socConnectionId: string; reportConnectionId: string; model?: ThreatModelRoute }
export type ThreatArtifact = { id: string; name: string; content_type: string; bytes: number }
export type ThreatTrace = { stage: ThreatStage; status: ThreatPhaseStatus | 'running'; started_at: string; finished_at?: string; error_type?: string }
export type ThreatResult = Record<string, any> & {
  run_id: string; incident_id: string; status: string; phase_status: ThreatPhaseStatus
  artifacts: ThreatArtifact[]; trace: ThreatTrace[]
}
export interface ThreatServices {
  connectionFingerprint(connectionId: string): string | Promise<string>
  invoke(connectionId: string, toolName: string, args: Record<string, any>, signal: AbortSignal, expectedFingerprint?: string): Promise<any>
  inferFrozen(payload: Record<string, any>, route: ThreatModelRoute | undefined, signal: AbortSignal, execution?: CompositionExecutionContext): Promise<any>
  resolveModel?(route?: ThreatModelRoute): ThreatModelRoute | Promise<ThreatModelRoute>
}
export type ThreatRuntimeOptions = { stateRoot?: string; python?: string }
export interface ThreatRuntime {
  execute(stage: ThreatStage, bindings: ThreatBindings, input: Record<string, any>, signal: AbortSignal, execution?: CompositionExecutionContext): Promise<ThreatResult>
  inspect(runId: string): Promise<ThreatResult>
  artifact(runId: string, artifactId: string): Promise<{ filename: string; contentType: string; body: string }>
}

import type { Catalog, CompositionConfig, CompositionProviderReference } from './compositions.ts'
import { compositionWorkflow } from './definition.ts'
import type { Soc } from './action-api.ts'
import type { CompositionContract } from './composition-contract.ts'
import type { LfxBundle } from './lfx-assets.ts'
export type WorkflowContext = {
  runId: string; nodeId: string; signal: AbortSignal; shared: any
  sessionScoped?: true
  callerModel?: string
  inputArtifact?(compositionId: string, artifactId: string, sourceRunId?: string): { filename: string; contentType: string; body: string }
  once?(key: string, call: () => Promise<unknown>): Promise<{ runId?: string; state: 'running' | 'responded' | 'unknown'; result?: unknown }>
  composition?(selection: { compositionId: string; versionId: string }, input: Record<string, any>): Promise<any>
  progress(value: Record<string, any>): void
  call<T>(call: () => Promise<T>): Promise<T>
  map<T, R>(items: T[], call: (item: T, index: number) => Promise<R>): Promise<R[]>
}
type WorkflowArtifact = { id: string; filename: string; contentType: string; body: string; internal?: true }
type WorkflowArtifactContext = Pick<WorkflowContext, 'runId' | 'shared'> & { config: CompositionConfig }
export type CompositionWorkflow = {
  responseMode?: 'complete'
  native?: { digest(config: CompositionConfig): string; freeze?(config: CompositionConfig): string; bundle?: LfxBundle }
  inputSchema: Record<string, any>
  outputSchema?: Record<string, any>
  sourceDigest: string
  connections(config: CompositionConfig): string[]
  structure?(config: CompositionConfig): Promise<{ nodes: any[]; edges: any[] }>
  prepare?(input: Record<string, any>, config: CompositionConfig, signal: AbortSignal, context?: Pick<WorkflowContext, 'call'>): Promise<any>
  components?: Record<string, (input: Record<string, any>, config: CompositionConfig, context: WorkflowContext) => Promise<Record<string, any>> | Record<string, any>>
  execute?(input: Record<string, any>, config: CompositionConfig, context: WorkflowContext): Promise<Record<string, any>>
  aggregate?(steps: Record<string, any>, input: Record<string, any>, context: WorkflowContext): Promise<Record<string, any>>
  artifacts?(result: Record<string, any>, context?: WorkflowArtifactContext): WorkflowArtifact[] | Promise<WorkflowArtifact[]>
}
export type CompositionCall = { ok: boolean; status: number; json: any; receipt: any }
export type CompositionFlow = {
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
/** DSH 原生插件登记实际业务运行器；平台不从工作区自动执行源码。 */
export type CompositionExtension = {
  exchangeWorkflow?(input: unknown, authority: import('../business-control/contracts.ts').BusinessContext,
    signal: AbortSignal, start: (selection: { compositionId: string; toolName: string;
      input: Record<string, any>; execution: { execution_id: string } }, matches: (config: CompositionConfig) => boolean) => Promise<any>, inspect: (runId: string) => any): Promise<unknown>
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
  /** 平台为本次解析生成，调用进入队列后随运行保留。 */
  resolveComposition?: (config: CompositionConfig) => ResolvedCompositionBinding | undefined
}

/** 目录仍可编辑；工具发现只暴露当前已装载实现能够执行的发布项。 */
export function executableCatalog(catalog: Catalog, extension?: CompositionExtension): Catalog {
  const providers = extension?.providerSnapshot?.()
  const available = (config: CompositionConfig, path = new Set<string>()): boolean => {
    let runtime = extension
    try { runtime = providers?.select(config)?.runtime ?? extension }
    catch { return false }
    if (config.provider && !providers) return false
    const workflow = compositionWorkflow(config, runtime)
    if (config.engine === 'lfx' && config.flowDigest && (runtime?.lfxAdapter || runtime?.loadFrozenWorkflow)) return true
    if (config.workflow && !workflow) return false
    if (config.kind === 'workflow') return Boolean(workflow?.execute)
    if (config.kind === 'threat-stage') return Boolean(runtime?.threat)
    if (config.kind === 'composite') return (config.steps ?? []).every(step => {
      const key = `${step.compositionId}:${step.versionId}`
      if (path.has(key)) return false
      const child = catalog.compositions.find(entry => entry.id === step.compositionId)?.versions?.find(version => version.versionId === step.versionId)?.config
      return Boolean(child && available(child, new Set([...path, key])))
    })
    return !config.flow || Boolean(runtime?.flow)
  }
  return { ...catalog, compositions: catalog.compositions.filter(entry => entry.published && available(entry.published)) }
}
import type { ModelAttempt, ModelAttemptContext, AttemptRecorder } from '../evaluation/model-attempts.ts'
export { observeLlm } from '../evaluation/model-attempts.ts'
export type { ModelAttempt } from '../evaluation/model-attempts.ts'
export type CompositionExecutionContext = ModelAttemptContext & { recordAttempt?: AttemptRecorder; onRun?(runId: string): Promise<void>; workflowContext?: WorkflowContext }
export type GraphExecution = {
  execution_id: string; parent_run_id?: string; case_id?: string; session_id?: string; tool_call_id?: string
  source_digest?: string; build_digest?: string
  model_attempts: ModelAttempt[]; complete: boolean; unknown_reasons?: string[]
}
