import { randomBytes } from 'node:crypto'
import type { bindManagedSdkTarget } from './managed-sdk-target.mts'

type SdkTarget = Awaited<ReturnType<typeof bindManagedSdkTarget>>

export function managedSdkRegistration(root: string, name: string, target: SdkTarget, source: Record<string, any>) {
  return {
    schema_version: '2.8', asset_root: root, workspace_id: target.workspace, name,
    container_name: target.container, instance_id: target.manifest?.instance_id || randomBytes(16).toString('hex'),
    project: target.project, source_id: source.source_id, source_kind: source.source_kind, agent_id: source.agent_id,
    source_path: source.source_path, source_ref: source.source_ref, variant_id: source.variant_id,
    mode: 'verification', purpose: 'sdk', target_preset: source.preset_id, session_preset: source.preset_id,
    mounts: { workspace: source.workspace, presets: source.presets, managed: source.managed },
    mount_modes: { workspace: 'ro', presets: 'ro', managed: 'ro' },
    ...(source.optional_managed_plugins?.length ? { optional_managed_plugins: source.optional_managed_plugins } : {}),
  }
}
