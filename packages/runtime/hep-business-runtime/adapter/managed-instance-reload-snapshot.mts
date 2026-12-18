import { createHash } from 'node:crypto'
import { lstatSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { isRecord } from '../../../host/hep-mcp/contracts/configuration-shape.ts'
import { redactInstanceText } from '../../../host/hep-context/contracts/redaction.ts'
import { inspectAssets } from './instance-assets.mts'
import { harnessWorkspacePath, projectWorkspacePath } from './instance-compose.mts'
import { execute } from './instance-execution.mts'
import { readManagedInstanceTarget, verifyManagedDockerRegistration } from './managed-instance-target.mts'
import { switchedSource } from './managed-instance-switch-input.mts'
import { observeSwitchedContainer, type SwitchTarget } from './managed-instance-switch-runtime.mts'

type Json = Record<string, any>
const hasBusinessControl = (value: unknown) => isRecord(value) ? Object.keys(value).length > 0 : Boolean(value)

export async function reloadSnapshot(program: string, dataRoot: string, name: string, signal: AbortSignal) {
  const target: SwitchTarget = readManagedInstanceTarget(program, dataRoot, name, signal)
  await verifyManagedDockerRegistration(target, signal)
  const observed = await observeSwitchedContainer(target, signal, true)
  if (!observed) throw new Error('无法确认目标实例的运行代次；未执行重载')
  if (!observed.running) throw new Error('已停止的实例不能重载；请按需使用启动操作')
  const generation = { id: observed.id, started_at: observed.startedAt, running: observed.running }
  const contract = switchedSource(dataRoot, target.manifest)
  try {
    const status = inspectAssets({ contract: { ...contract }, manifest: target.manifest, directory: target.directory,
      generation, state: 'running', cache: false }, 'status') as Json
    return { target, generation, contract, status }
  } catch (error) {
    throw new Error('无法核对实例装载闭包；请检查来源和只读挂载，未认定资产已生效（status：' +
      redactInstanceText((error as Error).message).slice(0, 400) + '）')
  }
}

function validateReloadProjectOrigin(target: SwitchTarget, contract: Json, writable: boolean) {
  const workspace = join(target.directory, 'project-workspace')
  const originFile = join(target.directory, 'project-workspace-source.json')
  const existing = lstatSync(workspace, { throwIfNoEntry: false })
  if (!writable && !existing) return null
  const seed = contract.harness_runtime?.project_workspace?.path ?? null
  const origin = { agent_id: contract.agent_id, candidate_source_root: contract.candidate_source_root, project_path: seed }
  if (typeof origin.agent_id !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(origin.agent_id)) {
    throw new Error('业务工作副本缺少智能体身份；原文件已保留')
  }
  if (lstatSync(target.directory).isSymbolicLink() || existing && !existing.isDirectory()) throw new Error('业务持久工作副本必须是普通目录；原文件已保留')
  const previous = lstatSync(originFile, { throwIfNoEntry: false })
  if (!previous) {
    if (existing) throw new Error('保留的业务工作副本缺少来源回执，请先核对其归属；原文件已保留')
    return writable ? origin : null
  }
  if (!previous.isFile()) throw new Error('业务工作副本来源回执不是普通文件；原文件已保留')
  return existingProjectOrigin(target, origin, readProjectOrigin(originFile), Boolean(existing && writable))
}

function readProjectOrigin(path: string) {
  try {
    const result: unknown = JSON.parse(readFileSync(path, 'utf8'))
    if (isRecord(result)) return result
  } catch { /* 回执不能解析或读取。 */ }
  throw new Error('业务工作副本来源回执无法读取；原文件已保留')
}

function projectOwner(target: SwitchTarget, saved: Record<string, unknown>) {
  if (saved.agent_id != null) return saved.agent_id
  const { manifest } = target
  if (manifest.candidate_source_root !== saved.candidate_source_root || (manifest.harness_runtime?.project_workspace?.path ?? null) !== (saved.project_path ?? null)) {
    throw new Error('业务工作副本缺少可确认的实例归属；原文件已保留')
  }
  return manifest.agent_id
}

function existingProjectOrigin(target: SwitchTarget, origin: Json, recorded: Record<string, unknown>, retain: boolean) {
  if (projectOwner(target, recorded) !== origin.agent_id || !hasBusinessControl(target.manifest.business_control) && (recorded.project_path ?? null) !== origin.project_path) {
    throw new Error('同名实例保留的业务工作副本属于其他来源，请使用新实例名；原文件已保留')
  }
  if (retain) return { project_path: recorded.project_path ?? null }
  return hasBusinessControl(target.manifest.business_control) ? origin : null
}

function reloadWorkspace(target: SwitchTarget, contract: Json) {
  const { manifest } = target, analysis = manifest.mounts?.analysis_workspace
  if (!['eval', 'verification'].includes(manifest.mode)) throw new Error('mode 只能是 eval')
  const persistent = !analysis && (contract.harness_schema_version === '3.0' || hasBusinessControl(manifest.business_control))
  const origin = analysis ? null : validateReloadProjectOrigin(target, contract, persistent)
  const permission = persistent && manifest.workspace_mode !== 'read-only' ? 'workspace-write' : 'read-only'
  const workspace = analysis ? '/work/evaluation-run' : persistent ? projectWorkspacePath : harnessWorkspacePath
  return { workspace_mode: permission, permission_mode: permission, workspace_path: workspace,
    project_workspace_path: persistent ? origin?.project_path ?? null : null, project_workspace_persistent: persistent,
    ...(persistent ? { project_workspace_host_sha256: 'sha256:' + createHash('sha256').update(join(target.directory, 'project-workspace')).digest('hex') } : {}) }
}

function mcpConnectionPreview(target: SwitchTarget, contract: Json) {
  const { manifest, directory } = target
  if (!hasBusinessControl(manifest.business_control)) throw new Error('同步来源 MCP 连接仅适用于业务实例')
  const home = manifest.home_directory || join(directory, 'dsh-home')
  const input = { assetRoot: contract.asset_root, settings: join(home, 'profiles/web/cordis.patch.yml'), seed: join(contract.managed, 'web-profile.seed.patch.yml'), apply: false }
  const result = execute(process.execPath, [join(import.meta.dirname, 'business.ts'), '--sync-source-mcp'],
    { input: JSON.stringify(input), unchecked: true, timeout: 30_000 })
  if (result.code) {
    const prefix = 'BUSINESS_STARTUP_ERROR:'
    const reason = result.stderr.split('\n').reverse().find(line => line.startsWith(prefix))
    throw new Error(reason?.slice(prefix.length) || '业务启动接缝校验失败；请核对网关配置、业务插件和来源文件')
  }
  return JSON.parse(result.stdout)
}

export function reloadReadOnlyPlan({ target, contract, status }: Awaited<ReturnType<typeof reloadSnapshot>>, syncMcp: boolean) {
  return { name: target.name, source_id: target.manifest.source_id, desired_source_id: contract.source_id ?? target.manifest.source_id,
    port: target.manifest.port ?? null, current_asset_digest: status.current_digest, generation_digest: status.generation_digest,
    asset_status: status, model_policy: target.manifest.model_policy ?? null, ...reloadWorkspace(target, contract),
    retention: { home: '保留', sessions: '保留', port: '保留', model: '保留', gateway_identity: '保留' },
    ...(syncMcp ? { mcp_connection_sync: mcpConnectionPreview(target, contract) } : {}) }
}

if (import.meta.main) {
  try {
    const [dataRoot, name] = process.argv.slice(2)
    if (!dataRoot || !name || process.argv.length !== 4) throw new Error('重载观察参数无效')
    const { target, status } = await reloadSnapshot(resolve(import.meta.dirname, '../../../..'), resolve(dataRoot), name, AbortSignal.timeout(330_000))
    const { current_digest, generation_digest } = status
    process.stdout.write(JSON.stringify({ manifest: target.manifest, status: { current_digest, generation_digest } }))
  } catch (error) {
    console.error('重载观察失败：' + redactInstanceText((error as Error).message))
    process.exitCode = 1
  }
}
