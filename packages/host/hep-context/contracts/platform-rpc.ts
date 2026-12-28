import type { ClientConnectionRpc } from '@deepseek-ai/dsh-client-connection/client'

export const CHANNEL = '/harness-platform'
export const BUSINESS_REPOSITORY_RPC = 'business-repository/'
export const PLATFORM_UPDATE_RPC = 'platform-update/'
export const PLATFORM_UPDATE_UPLOAD = '/api/harness-platform/platform-updates/upload'

export interface PlatformUpdateOptions {
  offline: boolean
  online: boolean
  uploadPath: string
  releases?: { version: string; arch: string; to: string }[]
}

export interface PlatformUpdateStatus {
  id: string
  status: string
  arch: string
  from: string
  to: string
  digest: string
  programChanges: number
  managerChanges: number
  managerLocalOverrides: number
  conflicts: string[]
  busy: number
  canApply: boolean
  canRecheck: boolean
  message?: string
}
export const DATABASE_BROWSER_NAMESPACE = 'hep-database-browser'
export const feedbackEvidenceActions = ['feedback/candidate-preview', 'feedback/selected-trace'] as const
export const feedbackReadActions = ['feedback/list', ...feedbackEvidenceActions] as const

export const PLATFORM_DOMAINS = ['catalog', 'agents', 'instances', 'mcp', 'assistant'] as const
export type PlatformDomain = typeof PLATFORM_DOMAINS[number]

export const DOMAIN_PREFIXES = ['agents/', 'instances/', 'mcp/', 'models/', 'assistant/', 'database/'] as const
export function isEvaluationAction(action: string): boolean {
  return /^(?:cases|datasets|eval|runs|feedback)\//.test(action)
}

export function agentManagementRoute(action: string): 'agents' | 'engineering' | 'computeVariants' {
  if (action.startsWith('engineering/') || ['assets/build', 'assets/build-preview', 'assets/dependencies/prepare', 'legacy/inspect'].includes(action)) return 'engineering'
  if (action.startsWith('training-servers/') || ['compute-variants/list', 'compute-variants/resolve', 'compute-variants/register', 'compute-variants/rename'].includes(action)) return 'computeVariants'
  return 'agents'
}

export type PageId = 'home' | 'conversations' | 'agents' | 'evaluation' | 'instances' | 'gateway' | 'mcp' | 'modules' | 'database'
export interface PlatformNavigation {
  page: PageId
  replace?: boolean
  agent_id?: string
  experiment_id?: string
  run_id?: string
  run_tab?: 'report' | 'results' | 'trace' | 'files' | 'datasets'
  case_id?: string
  feedback_id?: string
  job_id?: string
  instance_name?: string
  runtime_generation?: string
  source_id?: string
  server_id?: string
  group_id?: string
  composition_id?: string
  version?: 'draft' | 'published'
  version_id?: string
  intent?: 'start_eval'
  list_view?: 'agents' | 'variants'
  tab?: string
  asset_path?: string
}
export interface PlatformPageProps {
  rpc: ClientConnectionRpc
}

export interface DatabaseBrowserSettings {
  databaseBrowserEnabled: boolean
}

export interface DatabaseRelationRef {
  schema: string
  name: string
}

export interface DatabaseRelation extends DatabaseRelationRef {
  kind: 'table' | 'view'
}

export interface DatabaseCatalog {
  relations: DatabaseRelation[]
  writable: boolean
}

export interface DatabaseColumn {
  name: string
  type: string
  nullable: boolean
  primaryKey: boolean
}

export interface DatabaseRowsRequest extends DatabaseRelationRef {
  offset?: number
  limit?: number
  sort?: { column: string; direction: 'asc' | 'desc' }
  filter?: { column: string; value: string }
}

export interface DatabaseRowsResult {
  fields: string[]
  rows: (string | null)[][]
  hasMore: boolean
}

export interface DatabaseQueryResult {
  fields: string[]
  rows: (string | null)[][]
  truncated: boolean
}

export interface DatabaseExecuteResult {
  command: string
  affectedRows: number | null
}

export interface Asset {
  id: string
  path: string
}

export interface RunAsset extends Asset {
  experiment_id: string
}

export interface HomeExample {
  agent_id: string
  case_id: string
  plugin_id: string
  source_kind: string
  label: string
  title: string
  description: string
  version_label: string
  unavailable_message: string
  missing_case_message: string
  run_prompt: string
  build_prompt: string
}

export interface Inventory {
  schema_version: '1.0'
  root: string
  workspace?: { id: string; root: string; legacyRoots: string[]; managementRoots?: string[] }
  observed_at: string
  agents: Asset[]
  experiments: Asset[]
  runs: RunAsset[]
  home_example?: HomeExample
}
