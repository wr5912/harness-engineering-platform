import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { harnessWorkspacePath, projectWorkspacePath } from './instance-compose.mts'

type Json = Record<string, unknown>
type LaunchSource = Json & { native_home?: { mounts: { target: string }[] } }
type Workspace = { stateDir: string; workspacePath: string; projectPath?: string; business?: Json; workspaceMode?: 'read-only' | 'workspace-write' }
type LaunchPlan = Workspace & { name: string; project: string; containerName: string; mode: string; purpose: string;
  port: number; basePath: string; webAdapter: string; targetPreset: string; sessionPreset: string; source: LaunchSource;
  image: Json; launchDigest?: string; nativeMcpHome?: Json; lanAccess: boolean; publicAccess: boolean; skipNotice: boolean;
  trustedHost?: string; analysis: boolean; nativeMcp: boolean; harnessRuntime: boolean; writable: boolean; mountDependencies: boolean;
  environment: { required: string[]; optional: string[]; missing: string[]; sources: Json; changes: string[] }; modelPolicy: Json }

export function managedWorkspaceReport({ stateDir, workspacePath, projectPath, business, workspaceMode }: Workspace) {
  const persistent = workspacePath === projectWorkspacePath
  const mode = persistent && workspaceMode !== 'read-only' ? 'workspace-write' : 'read-only'
  const capability = { workspace_mode: mode, permission_mode: mode, workspace_path: workspacePath,
    project_workspace_path: persistent ? projectPath ?? null : null, project_workspace_persistent: persistent,
    ...(persistent ? { project_workspace_host_sha256: 'sha256:' + createHash('sha256').update(join(stateDir, 'project-workspace')).digest('hex') } : {}) }
  const hint = business
    ? `业务实例启动时自动登记固定工作区“${workspacePath}”；打开网关链接后无需选择工作区或预设。`
    : 'DSH Web 首次打开需要在界面注册工作区：点击“选择工作区”→ 目录对话框的“编辑路径”→ 粘贴 '
      + `“${workspacePath}” → “打开”，随后即可直接对话。该注册写入本实例 DSH_HOME 数据卷并跨重启保留；`
      + '换用新的实例名等于新的 HOME 卷，需要重新选择一次。'
  return { capability, hint, workspace_to_register: workspacePath }
}

function mount(container: string, mode = 'ro') { return { container, mode } }

function previewMounts(plan: LaunchPlan) {
  if (plan.analysis) return [mount(plan.workspacePath)]
  const native = plan.source.native_home
  const harness = native ? native.mounts.map(({ target }) => mount(target))
    : [mount(harnessWorkspacePath), mount('/opt/dsh-presets'), mount('/opt/dsh-managed')]
  return [...harness,
    ...(plan.nativeMcp ? [mount('/opt/harness-native-mcp')] : []),
    ...(plan.harnessRuntime ? [mount('/opt/harness-candidate')] : []),
    ...(plan.workspacePath === projectWorkspacePath ? [mount(projectWorkspacePath, plan.writable ? 'rw' : 'ro')] : []),
    ...(plan.mountDependencies ? [mount('/opt/node_modules')] : [])]
}

function previewNetwork(plan: LaunchPlan) {
  const hostNetwork = 'host 网络取消容器与宿主机的网络命名空间隔离'
  if (plan.business) return { network: 'private bridge (host port 127.0.0.1 only)',
    risk: '即时任务与原生 Schedule 经实例业务通道执行；尚未验证定时检测、防护闭环。当前能力边界见 docs/platform-design/20_业务访问与运行控制插件开发规范.md。' }
  const risk = plan.publicAccess
    ? '未认证的 Web 与 API 可直接操作整个 DSH 实例，Host/Origin 防护已关闭；仅限隔离的受信网络，不得暴露给不受信用户或公网'
    : plan.lanAccess
      ? `${hostNetwork}；实例以纯 HTTP 监听 0.0.0.0，Token 与 Cookie 不加密，防火墙范围由宿主管理`
      : `${hostNetwork}；实例只绑定 127.0.0.1`
  return { network: plan.lanAccess ? 'host (0.0.0.0, LAN exposed)' : 'host (127.0.0.1 only)', risk }
}

function businessFields(business?: Json) {
  if (!business) return {}
  return { business_control: { runtime_generation: business.runtime_generation, source_digest: business.source_digest,
    ...(business.access_mode ? { access_mode: business.access_mode } : {}),
    ...(business.access_protocol ? { access_protocol: business.access_protocol } : {}),
    ...(business.feedback_mode ? { feedback_mode: true } : {}),
    ...(business.provider_bindings != null ? { provider_bindings: business.provider_bindings } : {}), scheduling_supported: true } }
}

function sourceFields(source: Json) {
  const fields = ['agent_id', 'source_id', 'source_kind', 'source_ref', 'source_path', 'variant_id', 'source_switch_from']
  return Object.fromEntries(fields.filter(field => Object.hasOwn(source, field)).map(field => [field, source[field]]))
}

export function buildManagedLaunchPlan(plan: LaunchPlan) {
  const { capability, hint } = managedWorkspaceReport(plan)
  const { name, mode, purpose, port, containerName, project, business, source, image, environment } = plan
  return {
    schema_version: '2.1', name, container_name: containerName, project, mode, purpose, ...sourceFields(source),
    target_preset: plan.targetPreset, session_preset: plan.sessionPreset, profile: 'web', lan_access: plan.lanAccess,
    unsafe_no_auth: plan.publicAccess, skip_testing_notice: plan.skipNotice, trusted_host: plan.trustedHost ?? null,
    listen_host: plan.lanAccess ? '0.0.0.0' : '127.0.0.1', workspace_to_register: plan.workspacePath,
    grading_material_mounted: plan.analysis, web_base_path: plan.basePath, port,
    ...(!business ? { base_url: `http://127.0.0.1:${port}${plan.basePath}` } : {}),
    image_tag: image.local_image_tag, image_build_fingerprint: image.build_fingerprint ?? null,
    ...(image.image_id ? { image_id: image.image_id } : {}),
    ...(plan.launchDigest ? { launch_digest: plan.launchDigest } : {}), runtime_environment_sources: environment.sources,
    runtime_environment_changes: environment.changes, mounts: previewMounts(plan), ...capability,
    web_adapter_mount: { host: plan.webAdapter, container: '/opt/dsh-web', mode: 'ro' }, context_assets: [], web_cold_start: hint,
    ...previewNetwork(plan), required_env_names: environment.required, model_policy: plan.modelPolicy,
    optional_env_names: environment.optional, missing_env_names: environment.missing, state_dir: plan.stateDir,
    ...(plan.nativeMcpHome ? { native_mcp_home: plan.nativeMcpHome } : {}), ...businessFields(business),
  }
}

if (import.meta.main) {
  try {
    const request = JSON.parse(readFileSync(0, 'utf8')) as { plan: LaunchPlan } | { workspace: Workspace }
    console.log(JSON.stringify('plan' in request ? buildManagedLaunchPlan(request.plan) : managedWorkspaceReport(request.workspace)))
  } catch {
    console.error('无法生成实例的启动或工作区回执')
    process.exitCode = 1
  }
}
