export interface RepositorySnapshot {
  id: string
  url: string | null
  ref: string | null
  commit: string | null
  workspace: string
  agent_path?: string
  dirty: boolean
  kind?: 'workspace' | 'repository'
  canonical_url?: string | null
  effective_transport_url?: string | null
  transport_candidates?: string[]
  warnings?: string[]
}
export type RepositoryChoice = Partial<RepositorySnapshot> & { id: string; available: boolean; error?: string }

export interface RepositorySyncPlan {
  repository_id: string
  branch: string | null
  commit: string | null
  target_commit: string | null
  paths: string[]
  conflicts: string[]
  action: 'would-pull' | 'already-current' | 'blocked' | 'pulled'
  message?: string
  confirmation?: string
}
