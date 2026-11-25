import type { ClientConnectionRpc } from '@deepseek-ai/dsh-client-connection/client'

export const CHANNEL = '/harness-platform'

// 服务端模块处理去掉前缀后的 endpoint，页面使用同一个原生认证 RPC。
export const DOMAIN_PREFIXES = ['agents/', 'instances/', 'mcp/', 'models/', 'assistant/'] as const
export function isEvaluationAction(action: string): boolean {
  return /^(?:cases|datasets|eval|runs|feedback)\//.test(action)
}

export type PageId = 'home' | 'conversations' | 'agents' | 'evaluation' | 'instances' | 'gateway' | 'mcp' | 'modules'
export interface PlatformNavigation {
  page: PageId
  replace?: boolean
  agent_id?: string
  experiment_id?: string
  run_id?: string
  run_tab?: 'report' | 'results' | 'trace' | 'files' | 'datasets'
  case_id?: string
  feedback_id?: string
  /** 只解析既有评测深链；新导航只写入 run_id。 */
  job_id?: string
  instance_name?: string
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
