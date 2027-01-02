import { lstatSync, readFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { atomicWrite } from '../../../host/hep-assets/contracts/asset-files.ts'
import { assertCandidatePath } from '../../../host/hep-assets/contracts/candidate-path.ts'
import { initInstanceWorkspace, type InstanceProjectOrigin } from '../../../host/hep-context/contracts/directory-layout.ts'
import { readStrictJson } from '../../../host/hep-context/contracts/strict-json.ts'
import { InstanceRegistry } from './evaluation-workspace.mts'
import { initializeManagedWorkspace, normalizeHomeOwner } from './instance-workspace.mts'
import { prepareManagedLaunchPresets } from './managed-launch-presets.mts'
import type { JsonMap } from './run-record-files.mts'

const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false })
const missingOwner = '业务工作副本缺少可确认的实例归属；原文件已保留'

function legacyProjectOwner(registry: InstanceRegistry, directory: string, origin: JsonMap) {
  try {
    if (!registry.postgres && !stat(join(directory, 'instance.json'))?.isFile()) throw new Error(missingOwner)
    const manifest = registry.read(directory)
    if ((manifest.candidate_source_root ?? null) !== (origin.candidate_source_root ?? null)
      || (manifest.harness_runtime?.project_workspace?.path ?? null) !== (origin.project_path ?? null)) throw new Error(missingOwner)
    return manifest.agent_id
  } catch { throw new Error(missingOwner) }
}

function readProjectOrigin(file: string) {
  const info = stat(file)
  if (!info) return null
  if (!info.isFile()) throw new Error('业务工作副本来源回执不是普通文件；原文件已保留')
  try { return readStrictJson(file) }
  catch { throw new Error('业务工作副本来源回执无法读取；原文件已保留') }
}

function retainedProjectOrigin(registry: InstanceRegistry, directory: string, origin: JsonMap, agent: string,
  path: string | null, business: boolean) {
  const recorded = origin.agent_id ?? legacyProjectOwner(registry, directory, origin)
  if (recorded !== agent || !business && (origin.project_path ?? null) !== path) {
    throw new Error('同名实例保留的业务工作副本属于其他来源，请使用新实例名；原文件已保留')
  }
  return { ...origin, agent_id: recorded }
}

export function usesManagedProjectWorkspace(contract: JsonMap) {
  if (contract.harness_schema_version === '3.0') return true
  if (contract.profile === 'web' || contract.business_control) return Boolean(contract.business_control)
  return contract.harness_runtime?.project_workspace?.path != null
}

export function managedProjectOrigin(registry: InstanceRegistry, directory: string, contract: JsonMap): InstanceProjectOrigin | null {
  const path = contract.harness_runtime?.project_workspace?.path ?? null
  const business = Boolean(contract.business_control), web = contract.profile === 'web' || business
  const writable = usesManagedProjectWorkspace(contract)
  const workspace = stat(join(directory, 'project-workspace'))
  if (!writable && !workspace) return null
  if (!writable && !web) throw new Error('同名实例保留着业务工作副本，请使用新实例名；原文件已保留')
  const agent = contract.agent_id
  if (typeof agent !== 'string' || /^[a-z0-9]+(?:-[a-z0-9]+)*$/.exec(agent)?.[0] !== agent) {
    throw new Error('业务工作副本缺少智能体身份；原文件已保留')
  }
  if (stat(directory)?.isSymbolicLink() || workspace && !workspace.isDirectory()) {
    throw new Error('业务持久工作副本必须是普通目录；原文件已保留')
  }
  const origin = readProjectOrigin(join(directory, 'project-workspace-source.json'))
  if (origin) {
    const retained = retainedProjectOrigin(registry, directory, origin, agent, path, business)
    if (writable && workspace) return retained
  } else if (workspace) throw new Error('保留的业务工作副本缺少来源回执，请先核对其归属；原文件已保留')
  return writable ? { agent_id: agent, candidate_source_root: contract.candidate_source_root ?? null, project_path: path } : null
}

export function initializeManagedProject(registry: InstanceRegistry, root: string, name: string, directory: string, contract: JsonMap) {
  const origin = managedProjectOrigin(registry, directory, contract)
  const candidate = origin?.candidate_source_root ?? ''
  let seed: string | undefined
  if (origin?.project_path) {
    if (!isAbsolute(candidate)) throw new Error('业务工作副本种子缺少有效的固定来源')
    seed = assertCandidatePath(candidate, origin.project_path, true)
  }
  const { created, projectWorkspace } = initInstanceWorkspace(root, name, { seed, projectOrigin: origin ?? undefined })
  if (created && process.geteuid?.() === 0) normalizeHomeOwner(projectWorkspace)
  return { origin, projectWorkspace }
}

export function prepareManagedProjectProjection(program: string, dataRoot: string, directory: string,
  contract: JsonMap, policy: JsonMap, copyWorkspace: boolean, initialOrigin?: JsonMap | null, presetDirectory = directory) {
  const origin = initialOrigin ?? managedProjectOrigin(new InstanceRegistry(program, dataRoot), directory, contract)
  const presets = prepareManagedLaunchPresets(program, dataRoot, contract, policy, presetDirectory, { persistRuntime: copyWorkspace })
  const paths: JsonMap = presets ? { runtime_presets_host: presets } : {}
  if (!origin) return paths
  const workspace = join(directory, 'project-workspace')
  const projection = { ...paths, project_workspace_host: workspace, project_workspace_origin: origin }
  if (!copyWorkspace) return projection
  const receipt = join(directory, 'project-workspace-source.json')
  if (!isDeepStrictEqual(readProjectOrigin(receipt), origin)) atomicWrite(dataRoot, receipt, JSON.stringify(origin), 0o600)
  if (!stat(workspace)) {
    initializeManagedWorkspace(workspace, origin.candidate_source_root ?? null, origin.project_path ?? null, dataRoot)
  }
  return projection
}

if (import.meta.main) {
  try {
    const { action, program, dataRoot, directory, contract, policy, copyWorkspace } = JSON.parse(readFileSync(0, 'utf8'))
    const result = action === 'prepare' ? prepareManagedProjectProjection(program, dataRoot, directory, contract, policy, copyWorkspace)
      : managedProjectOrigin(new InstanceRegistry(program, dataRoot), directory, contract)
    console.log(JSON.stringify(result))
  } catch (error) {
    console.error('DSH_PROJECT_PROJECTION_ERROR:' + (error instanceof Error ? error.message : String(error)))
    process.exitCode = 1
  }
}
