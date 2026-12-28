import type { BusinessAccessProtocol, InstanceProviderBindings } from '@harness-engineering-platform/hep-business-control/contract'
import type { InstanceActionReceipt, InstanceOperation } from '@harness-engineering-platform/hep-persistence-postgres/instance-operations'

export type { InstanceActionReceipt, InstanceOperation }

export interface ModelSelection {
  provider: string
  model: string
  reasoningEffort?: string
}

export interface InstanceActionRequest {
  operation: InstanceOperation
  name: string
  source?: string
  expected_source_id?: string
  expected_instance_id?: string
  expected_source_digest?: string
  expected_asset_digest?: string
  expected_generation_digest?: string
  expected_launch_digest?: string
  plugin_release?: string
  expected_plugin_profile?: string
  apply_source_mcp?: boolean
  expected_state?: string
  mode?: 'eval'
  workspace_mode?: 'read-only' | 'workspace-write'
  business_control?: boolean
  access_mode?: 'authenticated' | 'anonymous'
  access_protocol?: BusinessAccessProtocol
  identity_mode?: 'development' | 'published'
  provider_bindings?: InstanceProviderBindings
  expected_provider_config_sha256?: string
  feedback_mode?: boolean
  port?: number
  allow_missing_env?: boolean
  model_selection?: ModelSelection
  expected_model_policy_hash?: string
}

export interface BatchActionRequest {
  operation: InstanceOperation
  items: InstanceActionRequest[]
}
