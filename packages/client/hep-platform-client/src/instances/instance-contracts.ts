import type { AccessProtocol } from './access-protocol.tsx'
import type { ModelSelection } from '@deepseek-ai/dsh-api-session-controller'
import type { ModelCatalog } from '@deepseek-ai/dsh-api-settings-controller/types'
import { type PlatformNavigation, type PlatformPageProps, CHANNEL } from '@harness-engineering-platform/hep-context/platform-rpc'
import { withUiRequestTimeout } from '../ui-request.ts'

export const defaultCreationAccess = { mode: 'anonymous', protocol: 'http' } as const

export function instanceDetailTargetKey(name?: string, scope?: Pick<PlatformNavigation, 'agent_id' | 'runtime_generation' | 'feedback_id'>) {
  return JSON.stringify([name, scope?.agent_id, scope?.runtime_generation, scope?.feedback_id])
}

export type Operation = 'create' | 'start' | 'stop' | 'restart' | 'reload' | 'delete'

export interface InstanceRow {
  name: string
  profile?: 'web' | 'sdk'
  state?: string
  source_id?: string
  source_ref?: string
  image_tag?: string
  image_id?: string
  agent_id?: string
  port?: number
  business_gateway?: boolean
  access_mode?: 'authenticated' | 'anonymous'
  access_protocol?: AccessProtocol
  access_protocol_error?: string
  identity_mode?: 'development' | 'published'
  access_url?: string
  lan_access?: boolean
  home_volume?: string
  home_directory?: string
  home_preserved?: boolean | null
  container_name?: string
  observed_at?: string
  mounts?: Record<string, string>
  mount_modes?: Record<string, string>
  workspace_mode?: 'read-only' | 'workspace-write'
  workspace_path?: string
  project_workspace_path?: string | null
  project_workspace_persistent?: boolean
  project_workspace_host_sha256?: string
  ps?: string
  model_policy?: { default?: ModelSelection | null }
  asset_status?: {
    status: 'current' | 'pending_reload' | 'unknown'
    current_digest?: string | null
    generation_digest?: string | null
    reason?: string
    checked_at?: string
    changed_files?: { path: string; change: 'added' | 'modified' | 'removed' }[]
    loaded?: { digest: string; loaded_at: string; container_id: string; started_at: string; verification: string;
      unavailable_plugins?: { id: string; reason: string }[] } | null
    last_attempt?: { status: string; at: string; message?: string } | null
  }
}

export interface RuntimeImageRow {
  id: string
  tag?: string
  arch: 'amd64' | 'arm64'
  fingerprint?: string
  role?: 'managed' | 'standalone'
  source?: { kind?: string; commit?: string; tree?: string; repository?: string; version?: string; scope?: string; evidence_sha256?: string }
  local?: boolean
  exportable?: boolean
  compatibility?: { checkedAt: string }
  standard: boolean
  registrable?: boolean
  warnings: string[]
  tags?: string[]
}

export type ModelRef = Pick<ModelSelection, 'provider' | 'model'>

export type ModelList = { catalog: ModelCatalog; business_allowed: ModelRef[]; business_default: ModelSelection | null; migration_required?: boolean }

export interface ActionRequest {
  operation: Operation
  name: string
  source?: string
  expected_source_id?: string
  expected_instance_id?: string
  expected_source_digest?: string
  expected_provider_config_sha256?: string
  feedback_mode?: boolean
  expected_asset_digest?: string
  expected_generation_digest?: string
  expected_launch_digest?: string
  expected_state?: string
  port?: number
  business_control?: boolean
  access_mode?: 'authenticated' | 'anonymous'
  access_protocol?: AccessProtocol
  identity_mode?: 'development' | 'published'
  provider_bindings?: Partial<Record<ProviderKind, string | null>>
  model_selection?: ModelSelection
  expected_model_policy_hash?: string
}

export interface Detail {
  instance: InstanceRow
  runs: { id: string, path: string }[]
  session_scope: { home_volume?: unknown, preserved?: unknown, note: string }
}

export interface Receipt {
  name: string
  operation: Operation
  ok: boolean
  port?: number
  status?: 'success' | 'failed' | 'unknown' | 'not_dispatched' | 'running' | 'queued'
  operation_id?: string
  requested_source_id?: string
  access_url?: string
  model_selection?: ModelSelection
  registration?: { status: 'checking' | 'verified' | 'unknown'; observed?: Pick<InstanceRow, 'source_id' | 'state' | 'business_gateway' | 'access_mode' | 'access_protocol' | 'identity_mode' | 'access_url' | 'asset_status'> | null; checked_at?: string }
  value?: unknown
  error?: { code?: string; message: string; details?: { stage?: string; path?: string; reason?: string; next_action?: string } }
}

export interface SourceOption {
  source_id: string
  source_ref?: string
  experiment_id: string
  agent_id: string
  variant_name?: string
  selectable: boolean
  reason: string
  model_binding?: ModelSelection
  profile?: 'web' | 'sdk'
}

export interface AgentOption { id: string; name?: string }

export interface SourceRun {
  run_id: string
  source_ref?: string
  evaluated_instance_asset_digest?: string
  status?: string
  created_at?: string
  finished_at?: string
  title?: string | null
  case_scope?: string | null
  case_counts?: { total: number; passed: number; failed: number; inconclusive: number; mixed: number; pending: number } | null
  effective_verdict?: string | null
}

type SourceRunIndex = {
  experiments?: { experiment_id: string; runs?: SourceRun[] }[]
  errors?: { agent_id?: string | null; error?: string }[]
}

export type InstanceRunMatch = { runId: string; source: string; basis: '装载摘要一致' | '固定提交一致' }

export async function readSourceRuns(rpc: PlatformPageProps['rpc'], agentId: string) {
  const result = await withUiRequestTimeout(rpc.call(CHANNEL, 'agents/runs/index', { agent_id: agentId }), '评测记录读取')
  if (!result.ok) throw new Error(result.error.message)
  const index = result.value as SourceRunIndex
  const errors = index.errors?.filter(item => !item.agent_id || item.agent_id === agentId) ?? []
  return { experiments: index.experiments ?? [], incomplete: errors.length > 0 }
}

export type ProviderKind = 'authentication' | 'identityTrust' | 'riskAssessment' | 'accessAuthorization'

export interface ProviderRegistrationOption { available?: boolean; providerPluginId?: string; providerMode?: 'local' | 'http'; version?: string; stages?: string[]; id: string; kind: ProviderKind; name?: string; description?: string; endpoint?: string; endpointHidden?: boolean }

export interface OperationPreview {
  name: string
  operation: Operation
  ok: boolean
  value?: { name: string; operation: Operation; plan?: Record<string, unknown>; source_id?: string; instance_id?: string; port?: number; retention?: Record<string, string>; model_selection?: ModelSelection; model_policy_hash?: string; observed_state?: string; observed_at?: string; access_mode?: 'authenticated' | 'anonymous'; access_protocol?: AccessProtocol; identity_mode?: 'development' | 'published'; provider_config_sha256?: string; workspace_capability?: Pick<InstanceRow, 'workspace_mode' | 'workspace_path' | 'project_workspace_path' | 'project_workspace_persistent' | 'project_workspace_host_sha256'> }
  error?: Receipt['error']
}

export const labels: Record<Operation, string> = {
  create: '创建',
  start: '启动',
  stop: '停止',
  restart: '重启',
  reload: '重载',
  delete: '删除',
}

export const detailTabs = [{ id: 'overview', label: '概览' }, { id: 'embed', label: '网站嵌入' }, { id: 'logs', label: '运行日志' }, { id: 'receipts', label: '操作回执' }] as const

export const stateLabels: Record<string, string> = { running: '运行中', stopped: '已停止', completed: '执行完成', absent: '无容器', failed: '异常', unknown: '状态未知' }

export const assetLabels = { current: '资产已生效', pending_reload: '资产已变化需重载', unknown: '未知 / 未核验' }

export const assetState = (item: InstanceRow) => item.asset_status?.status || 'unknown'
