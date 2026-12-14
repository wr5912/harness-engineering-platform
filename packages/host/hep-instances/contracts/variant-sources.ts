import type { ModelSelection } from './actions.ts'

export type InstanceVariantSource = {
  source_id: string
  agent_id: string
  source_ref: `git:${string}`
  variant_name: string
  compute_tier: 'low' | 'medium'
} & ({ profile: 'web' | 'sdk'; model_binding?: ModelSelection } | { error: string })

export interface InstanceVariantSourceDirectory {
  dataRoot: string
  list(signal?: AbortSignal): InstanceVariantSource[]
}

declare module '@deepseek-ai/cordis' {
  interface Context { platformInstanceVariantSources: InstanceVariantSourceDirectory }
}
