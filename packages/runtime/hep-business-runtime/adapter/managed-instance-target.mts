import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { promisify } from 'node:util'
import { defaultAssetRoot, expandUserPath, instanceStateRoot, resolveWorkspaceLocation } from '../../../host/hep-context/contracts/paths.ts'
import { businessSourceIdentity, InstanceRegistry, instanceBelongsToWorkspace, workspaceDescriptor } from './evaluation-workspace.mts'
import { composeProcessEnvironment } from '../../../host/hep-context/contracts/docker-process-environment.ts'

const docker = promisify(execFile)
const ownershipFormat = '{"ConfigFiles":{{json (.Label "com.docker.compose.project.config_files")}},"WorkingDir":{{json (.Label "com.docker.compose.project.working_dir")}}}'
const reusableRegistrationFiles = new Set([
  'dsh-home', 'model.patch.yml', 'profile-compat', 'asset-load', 'runtime-image-switch.json', 'asset-file-cache.json',
  'runtime-presets', 'harness-runtime.json', 'project-workspace', 'project-workspace-source.json', 'project-workspace.pending',
  'sdk.lock', 'sdk-launch.json', 'sdk-runtime', 'runtime-environment.secret.json', 'hep-instance.env',
])
const dockerId = /^[a-f0-9]{12,64}$/

export function managedInstanceDataRoot(repo?: string) {
  return resolveWorkspaceLocation(repo === undefined ? defaultAssetRoot() : expandUserPath(repo))
}

export function scopedManagedProject(name: string, identity?: string) {
  if (!identity) return 'dsh-dev-' + name
  const scope = identity === identity.toLowerCase() ? identity : createHash('sha256').update(identity).digest('hex').slice(0, 24)
  return 'hep-' + scope + '-' + name
}

export function managedProjectName(name: string, recordedProject: unknown, identity?: string) {
  const legacy = 'dsh-dev-' + name
  return recordedProject == null || recordedProject === legacy ? legacy : scopedManagedProject(name, identity)
}

export function managedContainerName(name: string, project: string) {
  return project === 'dsh-dev-' + name ? name : project + '-dsh'
}

async function visibleDockerContainers(filter: string, signal?: AbortSignal, timeout = 300_000) {
  const { stdout } = await docker('docker', ['ps', '-a', '--filter', filter, '--format', '{{.ID}}'],
    { encoding: 'utf8', env: composeProcessEnvironment(), maxBuffer: 8 * 1024 * 1024, timeout, signal })
  const ids = stdout.trim().split('\n').filter(line => line.trim())
  if (ids.some(id => !dockerId.test(id))) throw new Error('Docker 查询返回了无效容器 ID')
  return ids
}

export async function verifyUnusedManagedDockerName(dataRoot: string, name: string, signal?: AbortSignal) {
  managedInstanceDirectory(dataRoot, name)
  const project = scopedManagedProject(name, workspaceDescriptor(dataRoot)?.id)
  const container = managedContainerName(name, project)
  let matching
  try {
    matching = await Promise.all([visibleDockerContainers('label=com.docker.compose.project=' + project, signal),
      visibleDockerContainers('name=^/' + container + '$', signal)])
  } catch {
    signal?.throwIfAborted()
    throw new Error('无法确认同名 Docker 项目或容器是否存在；未创建实例')
  }
  if (matching.some(ids => ids.length)) {
    throw new Error(`Docker 中已存在同名项目或容器 ${name}，但当前工作区没有对应登记；请使用新的实例名`)
  }
}

function admittedConfigurations(file: string, dataRoot: string, legacyRoots: string[]): Set<string> {
  const configuration = resolveWorkspaceLocation(file)
  const pathInWorkspace = relative(resolveWorkspaceLocation(dataRoot), configuration)
  if (isAbsolute(pathInWorkspace) || pathInWorkspace === '..' || pathInWorkspace.startsWith('..' + sep)) return new Set([configuration])
  return new Set([configuration, ...legacyRoots.map(root => join(resolveWorkspaceLocation(root), pathInWorkspace))])
}

function matchesRegistration(row: unknown, admitted: Set<string>): boolean {
  const labels = row as { ConfigFiles?: string; WorkingDir?: string } | null
  const configuration = labels?.ConfigFiles
  const directory = labels?.WorkingDir
  if (typeof configuration !== 'string' || typeof directory !== 'string' || !isAbsolute(configuration) || !isAbsolute(directory)) return false
  const resolved = resolveWorkspaceLocation(configuration)
  return admitted.has(resolved) && resolveWorkspaceLocation(directory) === dirname(resolved)
}

export function ownedComposeRows(rows: unknown[], file: string, dataRoot: string, legacyRoots: string[]): boolean {
  const admitted = admittedConfigurations(file, dataRoot, legacyRoots)
  return rows.every(row => matchesRegistration(row, admitted))
}

async function requireDockerRegistration(name: string, project: string, file: string, dataRoot: string, legacyRoots: string[], signal: AbortSignal | undefined, timeout: number) {
  try {
    const { stdout } = await docker('docker', ['ps', '-a', '--filter', 'label=com.docker.compose.project=' + project, '--format', ownershipFormat],
      { encoding: 'utf8', env: composeProcessEnvironment(), maxBuffer: 8 * 1024 * 1024, timeout, signal })
    const rows: unknown[] = stdout.split('\n').filter(line => line.trim()).map(line => JSON.parse(line))
    if (ownedComposeRows(rows, file, dataRoot, legacyRoots)) return rows
  } catch {
    signal?.throwIfAborted()
  }
  throw new Error(`同名 Docker 项目 ${name} 不属于当前实例登记或无法确认归属；未读取或变更该容器`)
}

export function managedInstanceDirectory(dataRoot: string, name: string, stateRoot = instanceStateRoot(dataRoot)) {
  if (/^[a-z0-9]+(?:-[a-z0-9]+)*$/.exec(name)?.[0] !== name) throw new Error('实例名必须使用小写 kebab-case')
  return join(stateRoot, name)
}

export function requireRecoveredBinding(directory: string, name: string) {
  const path = join(directory, 'provider-rebind.json')
  const marker = lstatSync(path, { throwIfNoEntry: false })
  if (!marker) return
  if (!marker.isFile()) throw new Error('无法确认提供方绑定恢复回执归属')
  if (['switching', 'recovery_required'].includes(JSON.parse(readFileSync(path, 'utf8')).status)) {
    throw new Error(`实例 ${name} 有未完成的提供方绑定，请执行 provider-rebind --recover 恢复`)
  }
}

export function readManagedLaunchRegistration(registry: InstanceRegistry, directory: string, name: string) {
  const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false })
  if (stat(join(dirname(directory), `.deleting-${name}.json`))) throw new Error(`实例 ${name} 有未完成的删除，请重试删除`)
  const target = stat(directory)
  if (target && !target.isDirectory()) throw new Error(`实例 ${name} 状态目录必须是实体目录`)
  requireRecoveredBinding(directory, name)
  const file = registry.postgres ? undefined : stat(join(directory, 'instance.json'))
  if (file && !file.isFile()) throw new Error('实例登记必须为普通文件')
  try { return registry.read(directory) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    if (!registry.postgres && target && readdirSync(directory).some(path => !reusableRegistrationFiles.has(path))) {
      throw new Error(`实例目录已存在但缺少 instance.json：${directory}`)
    }
    return null
  }
}

export function readManagedStartupTarget(program: string, dataRoot: string, name: string, stateRoot?: string) {
  const directory = managedInstanceDirectory(dataRoot, name, stateRoot)
  const manifest = readManagedLaunchRegistration(new InstanceRegistry(program, dataRoot), directory, name)
  if (!manifest) return null
  managedInstanceTargetFromRegistration(dataRoot, name, manifest)
  return { directory, manifest }
}

export function readManagedInstanceTarget(program: string, dataRoot: string, name: string, signal?: AbortSignal) {
  const directory = managedInstanceDirectory(dataRoot, name)
  signal?.throwIfAborted()
  const registry = new InstanceRegistry(program, dataRoot)
  let manifest: Record<string, unknown>
  try {
    manifest = registry.read(directory)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error(`未找到实例 ${name} 的登记，请先使用 hep instance up 创建实例`)
    throw error
  }
  return managedInstanceTargetFromRegistration(dataRoot, name, manifest)
}

export function managedInstanceTargetFromRegistration(dataRoot: string, name: string, manifest: Record<string, unknown>) {
  const directory = managedInstanceDirectory(dataRoot, name)
  const descriptor = workspaceDescriptor(dataRoot)
  if (!instanceBelongsToWorkspace(dataRoot, manifest) || manifest.name && manifest.name !== name) {
    throw new Error(`实例 ${name} 不属于当前工作区或缺少可确认的迁移来源；未执行实例操作`)
  }
  const project = managedProjectName(name, manifest.project, descriptor?.id)
  return { name, directory, file: join(directory, 'compose.yaml'), project, manifest, dataRoot, legacyRoots: (descriptor?.legacyRoots ?? []) as string[] }
}

export function managedInstanceRegistrationIdentity(manifest: Record<string, unknown>) {
  const { name, asset_root, workspace_id, project, source_id, source_ref, instance_id, business_control, plugin_release, published_plugin_profile } = manifest
  const fields: Record<string, unknown> = { name, asset_root, workspace_id, project, source_id, source_ref, instance_id, plugin_release,
    plugin_generation: (published_plugin_profile as { generation?: unknown } | undefined)?.generation }
  return { fields, generation: (business_control as { runtime_generation?: unknown } | undefined)?.runtime_generation }
}

function businessIdentity(value: unknown) {
  if (typeof value !== 'string') return null
  try { return businessSourceIdentity(value) }
  catch { return null }
}

function sameManagedSource(manifest: Record<string, unknown>, contract: Record<string, unknown>) {
  const current = businessIdentity(manifest.source_id), selected = businessIdentity(contract.source_id)
  if (contract.source_switch_from) {
    if (!current || !selected || contract.source_switch_from !== manifest.source_id) return false
    const fixed = (value: unknown) => typeof value === 'string' && value.length === 40 && /^[a-f0-9]{40}$/.test(value)
    const priorRef = typeof manifest.source_ref === 'string' && manifest.source_ref.startsWith('git:') && fixed(manifest.source_ref.slice(4))
    const [agent, variant] = selected
    return current[0] === agent && manifest.agent_id === agent && contract.agent_id === agent && current[1] !== variant
      && (priorRef || fixed(current[2])) && fixed(selected[2])
  }
  if (manifest.source_id === contract.source_id) return true
  if (!current || !selected || current[0] !== selected[0] || current[1] !== selected[1]) return false
  const priorAgent = Object.hasOwn(manifest, 'agent_id') ? manifest.agent_id : current[0]
  const nextAgent = Object.hasOwn(contract, 'agent_id') ? contract.agent_id : selected[0]
  return priorAgent === nextAgent
}

export function assertManagedReplacementIdentity(dataRoot: string, name: string, manifest: Record<string, unknown>,
  contract: Record<string, unknown>, mode: string, analysis?: string | null) {
  managedInstanceTargetFromRegistration(dataRoot, name, manifest)
  const mounts = manifest.mounts as { analysis_workspace?: string | null } | null | undefined
  if (!sameManagedSource(manifest, contract) || manifest.mode !== mode || (mounts?.analysis_workspace ?? null) !== (analysis ?? null)) {
    throw new Error(`实例 ${name} 已存在且来源/模式不同或归因 Run 不同；拒绝替换并保持原实例运行，请改用新的实例名`)
  }
}

export function verifyManagedDockerRegistration(target: ReturnType<typeof readManagedInstanceTarget>, signal?: AbortSignal, timeout = 300_000) {
  return requireDockerRegistration(target.name, target.project, target.file, target.dataRoot, target.legacyRoots, signal, timeout)
}

export async function managedInstanceTarget(program: string, dataRoot: string, name: string, signal?: AbortSignal) {
  const target = readManagedInstanceTarget(program, dataRoot, name, signal)
  await verifyManagedDockerRegistration(target, signal)
  return target
}

if (import.meta.main) {
  try {
    const { action, dataRoot, name, manifest, contract, mode, analysis, program, stateRoot } = JSON.parse(readFileSync(0, 'utf8'))
    if (action === 'existing') console.log(JSON.stringify(readManagedStartupTarget(program, dataRoot, name, stateRoot)))
    else assertManagedReplacementIdentity(dataRoot, name, manifest, contract, mode, analysis)
  } catch (error) {
    console.error('DSH_REPLACEMENT_IDENTITY_ERROR:' + (error instanceof Error ? error.message : String(error)))
    process.exitCode = 1
  }
}
