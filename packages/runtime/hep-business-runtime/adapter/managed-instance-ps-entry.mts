import { lstatSync } from 'node:fs'
import { basename, join } from 'node:path'
import { sdkOperationSettled, sdkProviderBindingStatus, sdkRebindTerminalStates } from '../../../host/hep-instances/contracts/sdk-control-receipt.ts'
import type { observeInstances } from './instance-observation.mts'
import { registeredWorkspacePath } from './managed-instance-environment.mts'
import { managedProjectName, ownedComposeRows, scopedManagedProject } from './managed-instance-target.mts'

type Manifest = Record<string, any>
type Observation = Awaited<ReturnType<typeof observeInstances>>
type Container = { Service?: string; Name?: string; State?: string; Status?: string; ExitCode?: number | string }
const states = new Set(['created', 'running', 'exited', 'dead', 'restarting', 'paused', 'removing'])

function exitCode(row: Container) {
  const value = row.ExitCode
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value)
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) return Number(value)
  return Number(/Exited \((-?\d+)\)/.exec(row.Status ?? '')?.[1] ?? 0)
}

export function observedInstanceState(rows: Container[]) {
  const dsh = rows.filter(row => row.Service === 'dsh')
  if (!dsh.length) return 'absent'
  const actual = dsh.map(row => String(row.State ?? '').toLowerCase())
  if (actual.some(state => !states.has(state))) return 'unknown'
  if (actual.includes('running')) return 'running'
  if (actual.some(state => ['restarting', 'paused', 'removing'].includes(state))) return 'unknown'
  return actual.includes('dead') || dsh.some(row => exitCode(row) !== 0) ? 'failed' : 'stopped'
}

function ownershipObservation(target: string, root: string, project: string, observation: Observation, legacyRoots: string[]) {
  if (!observation.projects) return {
    state: 'unknown', ps_query: 'unknown', ps: 'Docker 容器批量观察失败', observed: undefined,
  }
  const rows = (observation.projects[project] ?? []) as Container[]
  if (!ownedComposeRows(rows, join(target, 'compose.yaml'), root, legacyRoots)) return {
    state: 'unknown', ps_query: 'unknown', ps: '同名 Docker 项目来自另一实例登记或无法确认归属；未认领该容器', observed: undefined,
  }
  return {
    state: observedInstanceState(rows), ps_query: 'reported', ps: JSON.stringify(rows),
    observed: rows.find(row => row.Service === 'dsh' && row.Name)?.Name,
  }
}

function homeObservation(directory: unknown, project: string, observation: Observation) {
  if (directory) {
    const info = lstatSync(directory as string, { throwIfNoEntry: false })
    return { home_volume: null, home_preserved: Boolean(info?.isDirectory()) }
  }
  const homes = observation.homes
  return { home_volume: homes ? homes[project] ?? project + '-home' : null, home_preserved: homes ? Object.hasOwn(homes, project) : null }
}

function identityFields(manifest: Manifest) {
  const fields: Record<string, unknown> = {}
  const project = (names: string[], source: Manifest) => {
    for (const key of names) if (Object.hasOwn(source, key)) fields[key] = source[key]
  }
  if (manifest.variant_id) project(['variant_id', 'source_path'], manifest)
  if (manifest.business_control) project(['access_mode', 'identity_mode'], manifest.business_control)
  if (typeof manifest.source_ref === 'string' && /^git:[0-9a-f]{40}$/.test(manifest.source_ref)) fields.source_ref = manifest.source_ref
  if (manifest.runtime_image_error) fields.error = manifest.runtime_image_error
  return fields
}

function workspaceFields(manifest: Manifest) {
  const mounts = manifest.mounts || {}
  const workspaceMode = manifest.project_workspace_host ? 'workspace-write' : 'read-only'
  const fallback = manifest.harness_runtime?.project_workspace?.path ?? null
  return {
    mounts, mount_modes: manifest.mount_modes || {},
    workspace_mode: Object.hasOwn(manifest, 'workspace_mode') ? manifest.workspace_mode : workspaceMode,
    permission_mode: Object.hasOwn(manifest, 'permission_mode') ? manifest.permission_mode : workspaceMode,
    workspace_path: registeredWorkspacePath(manifest, mounts),
    project_workspace_path: Object.hasOwn(manifest, 'project_workspace_path') ? manifest.project_workspace_path : fallback,
    project_workspace_persistent: Object.hasOwn(manifest, 'project_workspace_persistent') ? manifest.project_workspace_persistent : Boolean(manifest.project_workspace_host),
    project_workspace_host_sha256: manifest.project_workspace_host_sha256 ?? null,
  }
}

export function managedInstancePsEntry(target: string, root: string, manifest: Manifest, observation: Observation, descriptor: { id?: string; legacyRoots?: string[] } | null) {
  const name = String(manifest.name || basename(target))
  const project = manifest.project || managedProjectName(name, manifest.project, descriptor?.id)
  const { state, observed, ...status } = ownershipObservation(target, root, project, observation, descriptor?.legacyRoots ?? [])
  const port = manifest.port ?? null
  const path = Object.hasOwn(manifest, 'web_base_path') ? manifest.web_base_path : '/'
  const business = manifest.profile !== 'sdk' && Boolean(manifest.business_control)
  const sdkBinding = sdkProviderBindingStatus(root, manifest)
  return {
    name, project, container_name: observed || manifest.container_name || null,
    observed_at: new Date().toISOString(),
    source_id: manifest.source_id ?? null, source_kind: manifest.source_kind ?? null,
    mode: manifest.mode ?? null, purpose: Object.hasOwn(manifest, 'purpose') ? manifest.purpose : manifest.mode === 'verification' ? 'eval' : manifest.mode ?? null,
    agent_id: manifest.agent_id ?? null, model_policy: manifest.model_policy ?? null,
    target_preset: manifest.target_preset ?? null, session_preset: manifest.session_preset ?? null,
    profile: Object.hasOwn(manifest, 'profile') ? manifest.profile : 'web', business_gateway: business,
    ...(business ? { access_protocol: manifest.business_control.access_protocol ?? 'http' } : {}),
    ...(sdkBinding ? { sdk_provider_binding: sdkBinding,
      provider_rebind_available: sdkRebindTerminalStates.has(manifest.status) && ['absent', 'stopped', 'failed'].includes(state)
        && sdkOperationSettled(root, manifest) } : {}),
    ...identityFields(manifest),
    lan_access: Boolean(manifest.lan_access), unsafe_no_auth: Boolean(manifest.unsafe_no_auth), skip_testing_notice: Boolean(manifest.skip_testing_notice),
    trusted_host: manifest.trusted_host ?? null, listen_host: Object.hasOwn(manifest, 'listen_host') ? manifest.listen_host : '127.0.0.1',
    state_schema: manifest.schema_version ?? null, needs_migration: manifest.schema_version !== '2.8' || project !== scopedManagedProject(name, descriptor?.id),
    state: state === 'stopped' && manifest.profile === 'sdk' && manifest.status === 'completed' ? 'completed' : state,
    port, image_tag: manifest.image_tag ?? null, image_id: manifest.image_id ?? null, image_build_fingerprint: manifest.image_build_fingerprint ?? null,
    ...workspaceFields(manifest), ...homeObservation(manifest.home_directory, project, observation),
    home_directory: manifest.home_directory ?? null, state_dir: target,
    context_mounts: (manifest.context_mounts || []).map((item: Manifest) => item.container ?? null),
    web_base_path: path, ...(!business ? { base_url: Number.isInteger(port) ? `http://127.0.0.1:${port}${path}` : null } : {}),
    ...status,
  }
}
