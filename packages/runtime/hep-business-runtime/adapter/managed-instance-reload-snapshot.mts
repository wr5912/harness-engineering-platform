import { createHash } from 'node:crypto'
import { join, resolve } from 'node:path'
import { isRecord } from '../../../host/hep-mcp/contracts/configuration-shape.ts'
import { redactInstanceText } from '../../../host/hep-context/contracts/redaction.ts'
import { syncSourceMcp } from './business.ts'
import { inspectAssets } from './instance-assets.mts'
import { digest } from './instance-assets.ts'
import { InstanceRegistry } from './evaluation-workspace.mts'
import { harnessWorkspacePath, projectWorkspacePath } from './instance-compose.mts'
import { readManagedInstanceTarget, verifyManagedDockerRegistration } from './managed-instance-target.mts'
import { managedProjectOrigin } from './managed-project-projection.mts'
import { switchedSource } from './managed-instance-switch-input.mts'
import { observeSwitchedContainer, type SwitchTarget } from './managed-instance-switch-runtime.mts'

type Json = Record<string, any>
const hasBusinessControl = (value: unknown) => isRecord(value) ? Object.keys(value).length > 0 : Boolean(value)

export async function reloadSnapshot(program: string, dataRoot: string, name: string, signal: AbortSignal, syncMcp = false) {
  const target: SwitchTarget = readManagedInstanceTarget(program, dataRoot, name, signal)
  await verifyManagedDockerRegistration(target, signal)
  const observed = await observeSwitchedContainer(target, signal, true)
  if (!observed) throw new Error('无法确认目标实例的运行代次；未执行重载')
  if (!observed.running) throw new Error('已停止的实例不能重载；请按需使用启动操作')
  const generation = { id: observed.id, started_at: observed.startedAt, running: observed.running }
  const contract = switchedSource(dataRoot, target.manifest)
  let status: Json
  try {
    status = inspectAssets({ contract: { ...contract }, manifest: target.manifest, directory: target.directory,
      generation, state: 'running', cache: false }, 'status') as Json
  } catch (error) {
    throw new Error('无法核对实例装载闭包；请检查来源和只读挂载，未认定资产已生效（status：' +
      redactInstanceText((error as Error).message).slice(0, 400) + '）')
  }
  const mcp = syncMcp ? syncRegisteredSourceMcp(target.manifest, target.directory, contract) : undefined
  if (mcp) status.generation_digest = digest([status.generation_digest, mcp.before_digest, mcp.after_digest])
  return { target, generation, contract, status, mcp }
}

function reloadWorkspace(program: string, target: SwitchTarget, contract: Json) {
  const { manifest } = target, analysis = manifest.mounts?.analysis_workspace
  if (!['eval', 'verification'].includes(manifest.mode)) throw new Error('mode 只能是 eval')
  const persistent = !analysis && (contract.harness_schema_version === '3.0' || hasBusinessControl(manifest.business_control))
  const origin = analysis ? null : managedProjectOrigin(new InstanceRegistry(program, target.dataRoot), target.directory,
    { ...contract, profile: manifest.profile, business_control: hasBusinessControl(manifest.business_control) })
  const permission = persistent && manifest.workspace_mode !== 'read-only' ? 'workspace-write' : 'read-only'
  const workspace = analysis ? '/work/evaluation-run' : persistent ? projectWorkspacePath : harnessWorkspacePath
  return { workspace_mode: permission, permission_mode: permission, workspace_path: workspace,
    project_workspace_path: persistent ? origin?.project_path ?? null : null, project_workspace_persistent: persistent,
    ...(persistent ? { project_workspace_host_sha256: 'sha256:' + createHash('sha256').update(join(target.directory, 'project-workspace')).digest('hex') } : {}) }
}

export function syncRegisteredSourceMcp(manifest: Json, directory: string, contract: Json, expected?: Parameters<typeof syncSourceMcp>[2]) {
  if (!hasBusinessControl(manifest.business_control)) throw new Error('同步来源 MCP 连接仅适用于业务实例')
  const home = manifest.home_directory || join(directory, 'dsh-home')
  return syncSourceMcp(contract, join(home, 'profiles/web/cordis.patch.yml'), expected)
}

export function reloadReadOnlyPlan(program: string, { target, contract, status, mcp }: Awaited<ReturnType<typeof reloadSnapshot>>) {
  return { name: target.name, source_id: target.manifest.source_id, desired_source_id: contract.source_id ?? target.manifest.source_id,
    port: target.manifest.port ?? null, current_asset_digest: status.current_digest, generation_digest: status.generation_digest,
    asset_status: status, model_policy: target.manifest.model_policy ?? null, ...reloadWorkspace(program, target, contract),
    retention: { home: '保留', sessions: '保留', port: '保留', model: '保留', gateway_identity: '保留' },
    ...(mcp ? { mcp_connection_sync: mcp } : {}) }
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
