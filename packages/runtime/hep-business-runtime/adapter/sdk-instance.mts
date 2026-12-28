/** 为一次 SDK 应用执行生成无业务监听端口的标准容器。 */
import type { ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { chownSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { runtimeComposeService, sdkComposeArgs, sdkLaunch, taskTemporaryEnvironment } from './instance-compose.mts'
import { atomicWrite } from '../../../host/hep-assets/contracts/asset-files.ts'
import { assertTemporaryFile } from '../../../host/hep-context/contracts/directory-layout.ts'
import { InstanceRegistry } from './evaluation-workspace.mts'
import { spawnCompose } from './instance-execution.mts'
import { managedWorkspaceReport } from './managed-instance-launch-report.mts'
import { projectSdkControl } from './sdk-control-profile.mts'
import { observeSdkContainer, sdkExecutionStatus } from './sdk-instance-state.mts'
import { projectProfileBundles } from './profile-compat.mts'
import { isSdkDirectoryRead, issueSdkDirectoryTask, sdkTaskIdentity, type SdkInput } from './sdk-task.mts'
import { readManagedSdkTextRelease, verifySdkControlProjection } from './sdk-managed-control.mts'

type JsonRecord = Record<string, any>
const object = (value: unknown): value is JsonRecord => value !== null && typeof value === 'object' && !Array.isArray(value)
const absolutePath = (value: unknown): value is string => typeof value === 'string' && isAbsolute(value)

function readLaunch(path: string | undefined) {
  if (!path || !lstatSync(path, { throwIfNoEntry: false })?.isFile()) throw new Error('SDK 启动计划必须为普通文件')
  const plan: unknown = JSON.parse(readFileSync(path, 'utf8'))
  if (!object(plan) || !object(plan.manifest) || !object(plan.contract) || !object(plan.identity)) {
    throw new Error('SDK 启动计划缺少实例、来源或镜像声明')
  }
  const { target, name, project, manifest } = plan
  if (!absolutePath(target) || typeof name !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)
    || basename(target) !== name || typeof project !== 'string' || !/^[a-z0-9][a-z0-9_-]*$/.test(project)) {
    throw new Error('SDK 启动计划中的实例名、目录或 Compose 项目无效')
  }
  if (!absolutePath(manifest.asset_root) || (manifest.name !== undefined && manifest.name !== name)
    || (manifest.project !== undefined && manifest.project !== project)) {
    throw new Error('SDK 启动计划与实例登记身份不一致')
  }
  if (manifest.business_control != null && !plan.sdkControl) throw new Error('此启动计划已声明业务控制，受控 SDK 尚未接入 R02 控制通道')
  if (manifest.business_control == null && plan.sdkControl) throw new Error('SDK 启动计划的 R02 投影缺少业务控制登记')
  return plan
}

function validateRuntimePlan(plan: JsonRecord) {
  if (!Array.isArray(plan.environmentNames) || !plan.environmentNames.every(name => typeof name === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(name))) {
    throw new Error('SDK 启动计划环境声明无效')
  }
  const { contract, identity } = plan
  const paths = [contract.profile_manifest, contract.workspace, contract.runtime_presets_host ?? contract.presets,
    contract.managed, contract.candidate_source_root ?? contract.candidate_root, plan.modelRuntime]
  if (!paths.every(absolutePath) || typeof identity.image_id !== 'string' || !identity.image_id || typeof plan.modelPatch !== 'string') {
    throw new Error('SDK 启动计划缺少运行材料或镜像')
  }
  if (contract.harness_schema_version === '3.0' && !absolutePath(contract.native_home?.profile_seed)) {
    throw new Error('v4.4 SDK 启动计划缺少原生 Profile 模板')
  }
}

const adapter = dirname(fileURLToPath(import.meta.url))
const launch = readLaunch(process.argv[2])
const { target, name, project, contract, identity, manifest } = launch
const native = contract.native_home
const containerName = manifest.container_name ?? name
const labels = manifest.workspace_id && project !== `dsh-dev-${name}`
  ? { 'io.hep.workspace': manifest.workspace_id, 'io.hep.instance': name,
    ...(contract.retention === 'ephemeral' ? { 'io.hep.retention': 'ephemeral' } : {}) }
  : undefined
const operationId = manifest.sdk_operation_id ?? randomUUID()
let result: any, stopping = false, child: ChildProcess | undefined, generationWritten = false
const programRoot = resolve(adapter, '../../../..')
const projectedRegistryEnvironment: NodeJS.ProcessEnv = {
  HARNESS_PLATFORM_SERVICE_ROOT: process.env.HARNESS_PLATFORM_SERVICE_ROOT,
  HEP_TEST_INSTANCE_REGISTRY: process.env.HEP_TEST_INSTANCE_REGISTRY,
  HARNESS_SDK_CONTROL_FILE: undefined,
}
process.env.HARNESS_PLATFORM_SERVICE_ROOT = programRoot
delete process.env.HEP_TEST_INSTANCE_REGISTRY
const registry = new InstanceRegistry(programRoot, manifest.asset_root)
const stopRequested = () => stopping || Boolean(process.env.HARNESS_SDK_STOP_FILE && existsSync(process.env.HARNESS_SDK_STOP_FILE))
const ownsGeneration = () => {
  if (!generationWritten) return false
  try {
    return registry.read(target)?.sdk_operation_id === operationId
  }
  catch { return false }
}
const stop = () => {
  stopping = true
  if (child && ownsGeneration()) child.kill('SIGTERM')
}
process.once('SIGTERM', stop); process.once('SIGINT', stop)
const cancelBeforeRuntime = () => {
  if (!stopRequested()) return
  const report = { type: 'result', name, profile: 'sdk', status: 'stopped', runtime_started: false,
    sdk_operation_id: operationId, event_count: 0, message: 'SDK 准备已停止，尚未启动 Runtime' }
  if (generationWritten) reportGeneration({ ...instance, status: 'stopped' }, report)
  process.stdout.write(JSON.stringify(report) + '\n')
  process.exit(1)
}
cancelBeforeRuntime()
const nativeWorkspace = contract.harness_schema_version === '3.0'
const runtime = nativeWorkspace ? launch.privateDirectory : join(target, 'sdk-runtime')
const home = launch.homeDirectory ?? join(target, 'dsh-home')
const cwd = contract.workspace_path ?? '/work/harness/workspace'
const input = launch.input as SdkInput
if (!object(input)) throw new Error('SDK 启动计划缺少已核验的输入')
const control = launch.sdkControl && await verifySdkControlProjection(launch.sdkControl, manifest.asset_root, name, operationId,
  manifest.business_control.sdk_control_bundle)
const selectedWorkspace = nativeWorkspace ? '/work/project' : '/work/harness/workspace'
if (nativeWorkspace && cwd !== selectedWorkspace) throw new Error('v4.4 SDK 必须从 /work/project 执行')
if (control && manifest.business_control.provider_bindings.accessAuthorization && cwd !== selectedWorkspace) {
  throw new Error('受控 SDK 文本仅支持固定只读工作区')
}
if (control && isSdkDirectoryRead(input)) throw new Error('受控 SDK 尚未装配目录操作授权')
const task = isSdkDirectoryRead(input) ? directoryTask() : undefined
const taskIdentity = task && sdkTaskIdentity(task)
const readOnlyWorkspace = nativeWorkspace && Boolean(task || (control && manifest.business_control.provider_bindings.accessAuthorization))
function directoryTask() {
  const accessPath = join(manifest.asset_root, 'config', 'business-access.json')
  if (existsSync(accessPath)) {
    const access = JSON.parse(readFileSync(accessPath, 'utf8'))
    if (access?.schemaVersion !== 1 || access.enabled !== false) throw new Error('启用业务控制的工作区尚不支持 SDK 本机只读 Task')
  }
  return issueSdkDirectoryTask({ workspaceId: manifest.workspace_id, agentId: manifest.agent_id, instanceId: manifest.instance_id,
    operationId, sourceRef: contract.source_ref }, cwd)
}
validateRuntimePlan(launch)
let temporaryGuest: string | undefined
if (nativeWorkspace) {
  const workspace = join(target, 'project-workspace')
  const root = dirname(programRoot)
  const file = process.argv[2]
  const task = launch.taskTemporaryDirectory
  if (!absolutePath(runtime) || dirname(file) !== runtime || !absolutePath(task)
    || dirname(runtime) !== join(manifest.asset_root, '.tmp/work')
    || dirname(task) !== join(workspace, '.tmp') || contract.project_workspace_host !== workspace
    || assertTemporaryFile(root, relative(root, file)) !== file) throw new Error('SDK 启动计划的暂存目录不符合目录合同')
  const { inspectTemporaryRegistration } = await import('../../../tooling/hep-deploy/layout/temporary-gc.mts')
  for (const [directory, kind] of [[runtime, 'private'], [task, 'agent']]) {
    const registration = inspectTemporaryRegistration(root, relative(root, directory))
    if (registration?.kind !== kind || registration.state !== 'active' || !registration.command?.running
      || registration.command.pid !== process.ppid) throw new Error('SDK 暂存缺少本次启动器的活动登记')
  }
  temporaryGuest = '/work/project/.tmp/' + basename(task)
}
if (home !== join(target, 'dsh-home')) throw new Error('SDK 启动计划中的 HOME 与登记目录不一致')
if (launch.reuseHome && (!existsSync(home) || !lstatSync(home).isDirectory()
  || lstatSync(home).isSymbolicLink() || realpathSync(home) !== resolve(home))) {
  throw new Error('既有 SDK HOME 缺失或与登记路径不一致；拒绝创建空 HOME 替代')
}
const owned = (path: string) => { if (process.getuid?.() === 0) chownSync(path, 1000, 1000) }
const write = (path: string, value: unknown, mode?: number) => {
  const body = JSON.stringify(value, null, 2) + '\n'
  if (mode === undefined) writeFileSync(path, body, { mode: 0o644 })
  else atomicWrite(registry.data, path, body, mode)
  owned(path)
}
const writeRegistration = (value: JsonRecord, expected?: string) => {
  if (registry.postgres) registry.write(target, value, expected)
  else write(join(target, 'instance.json'), value)
}

function reportGeneration(value: JsonRecord, report: JsonRecord, releaseTask?: () => void) {
  if (!ownsGeneration()) return false
  const postgres = registry.postgres
  if (postgres) {
    writeRegistration(value, operationId)
    if (!ownsGeneration()) return false
  }
  releaseTask?.()
  const path = join(target, 'sdk-result.json')
  const previous = lstatSync(path, { throwIfNoEntry: false })
  if (previous && !previous.isFile()) throw new Error('SDK 结果文件不是普通文件，未发布成功回执')
  atomicWrite(registry.data, path, JSON.stringify(report, null, 2) + '\n', previous ? previous.mode & 0o777 : 0o644)
  owned(path)
  if (!postgres) writeRegistration(value, operationId)
  return true
}
for (const directory of [target, runtime, home, join(home, 'profiles'), join(home, 'profiles/sdk')]) {
  mkdirSync(directory, { recursive: true })
  if (native && realpathSync(directory) !== directory) throw new Error('SDK 运行目录必须是普通目录')
  owned(directory)
}
// Profile 是可复现来源，用户的持久设置不随每次调用覆盖。
const profileManifest = join(home, 'profiles/sdk/package.json')
const existingManifest = lstatSync(profileManifest, { throwIfNoEntry: false })
if (existingManifest && !existingManifest.isFile()) throw new Error('SDK Profile 清单必须是普通文件')
copyFileSync(contract.profile_manifest, profileManifest); owned(profileManifest)
if (nativeWorkspace) {
  const settings = join(home, 'profiles/sdk/cordis.patch.yml')
  const existing = lstatSync(settings, { throwIfNoEntry: false })
  if (!existing) {
    copyFileSync(native.profile_seed, settings, constants.COPYFILE_EXCL)
    owned(settings)
  } else if (!existing.isFile()) throw new Error('SDK Profile 的现场 Patch 必须是普通文件')
}
write(join(runtime, 'input.json'), input, 0o600)
write(join(runtime, 'preset.patch.json'), [
  ...(nativeWorkspace ? [{ id: 'agent-preset-registry', config: { default: contract.preset_id } }] : []),
  { insert: [
    { id: 'legacy-prompt-variables', name: 'file:///opt/dsh-adapter/runtime-compat/index.ts' },
    { id: 'harness-sdk-preset', name: 'file:///opt/dsh-adapter/sdk-preset.mts', config: { presetId: contract.preset_id } },
  ] },
])
const controlProjection = control && projectSdkControl(control, runtime, {
  ...(manifest.business_control.native_mcp_group_ids?.length ? { nativeTools: true } : {}),
  ...(cwd === selectedWorkspace ? { workspace: cwd } : {}),
})
const controlOptions = controlProjection?.control
if (controlProjection) write(controlProjection.patchSource, controlProjection.patch, 0o600)
const options = {
  profile: 'sdk', dshBin: '/opt/dsh/apps/cli/lib/bin.js', dshHome: '/var/lib/dsh',
  cwd,
  patches: ['/opt/dsh-adapter/sdk-profile.patch.yml', contract.runtime_managed_patch ? '/opt/harness-sdk/managed.patch.yml' : contract.patch,
    '/opt/harness-sdk/model.patch.json', '/opt/harness-sdk/preset.patch.json', ...(controlProjection ? [controlProjection.patchFile] : [])],
  ...launch.selection,
  moduleLinksPath: '/opt/node_modules',
  ...(task ? { task } : {}),
  ...(controlOptions ? { control: controlOptions } : {}),
}
write(join(runtime, 'options.json'), options, 0o600)
writeFileSync(join(runtime, 'model.patch.json'), launch.modelPatch, { mode: 0o644 }); owned(join(runtime, 'model.patch.json'))
const mount = (source: string, target: string, read_only = true) => ({ type: 'bind', source: resolve(source), target, read_only, bind: { create_host_path: false } })
const inputs = ['options.json', 'input.json', 'model.patch.json', 'preset.patch.json']
const volumes = [mount(adapter, '/opt/dsh-adapter'),
  ...inputs.map(file => mount(join(runtime, file), '/opt/harness-sdk/' + file)),
  mount(home, '/var/lib/dsh', false),
  mount(launch.modelRuntime, '/opt/harness-model-runtime/model-runtime.mjs'),
  mount(contract.candidate_source_root ?? dirname(contract.candidate_root), '/opt/harness-candidate'),
]
if (!nativeWorkspace) volumes.push(mount(contract.workspace, '/work/harness/workspace'),
  mount(contract.runtime_presets_host ?? contract.presets, '/opt/dsh-presets'), mount(contract.managed, '/opt/dsh-managed'))
if (native) {
  for (const { source, target } of native.mounts) volumes.push(mount(source, target))
  const modules = nativeWorkspace
    ? projectProfileBundles(contract.profile_manifest, join(runtime, 'profile-compat', 'modules'), native.bundle).directory
    : contract.sdk_profile_modules
  if (!absolutePath(modules)) throw new Error('原生 SDK 缺少 Profile 依赖投影')
  volumes.push(mount(modules, '/var/lib/dsh/profiles/sdk/node_modules'))
  if (nativeWorkspace) {
    if (contract.runtime_presets_host) volumes.push(mount(contract.runtime_presets_host, native.bundle + '/presets'))
    if (contract.managed_source) volumes.push(mount(contract.managed, native.bundle + '/plugins'))
  } else volumes.push(mount(contract.profile_manifest, '/var/lib/dsh/profiles/sdk/package.json'))
  if (!nativeWorkspace && contract.native_task) volumes.push(mount(contract.native_task, '/work/task'))
}
if (contract.harness_runtime) volumes.push(mount(launch.modelBinding, '/opt/harness-model-runtime/model-binding-runtime.mjs'))
if (contract.runtime_managed_patch) volumes.push(mount(contract.runtime_managed_patch, '/opt/harness-sdk/managed.patch.yml'))
if (controlProjection) volumes.push(...controlProjection.mounts.map(({ source, target }) => mount(source, target)))
if (contract.project_workspace_host) volumes.push(mount(contract.project_workspace_host, '/work/project', readOnlyWorkspace))
if (temporaryGuest) volumes.push(mount(launch.taskTemporaryDirectory, temporaryGuest, false), mount(launch.taskTemporaryDirectory, '/tmp', false))
for (const dependency of launch.dependencyMounts ?? contract.asset_dependencies?.mounts ?? []) volumes.push(mount(dependency.source, dependency.target))
const environmentNames: string[] = launch.environmentNames
const environmentSecret = 'hep_runtime_environment'
const environmentFile = join(runtime, 'runtime-environment.secret.json')
const runtimeEnvironment = Object.fromEntries(environmentNames.flatMap(name => {
  const value = Object.hasOwn(projectedRegistryEnvironment, name) ? projectedRegistryEnvironment[name] : process.env[name]
  return value === undefined ? [] : [[name, value]]
}))
write(environmentFile, runtimeEnvironment, 0o600)
const service = runtimeComposeService({
  image: identity.image_id, container_name: containerName, labels,
  user: '1000:1000', working_dir: options.cwd, read_only: true,
  ...sdkLaunch('/opt/dsh-adapter', '/opt/harness-sdk/options.json', '/opt/harness-sdk/input.json'),
  environment: { DSH_TELEMETRY_DISABLED: '1', HARNESS_SDK_OPTIONS: '/opt/harness-sdk/options.json', HOME: '/var/lib/dsh', DSH_HOME: '/var/lib/dsh',
    ...(readOnlyWorkspace ? { DSH_PERMISSION_MODE: 'read-only' } : {}),
    ...(temporaryGuest ? taskTemporaryEnvironment(temporaryGuest) : {}) },
  secrets: [environmentSecret], volumes,
  tmpfs: [
    ...(temporaryGuest ? [] : ['/tmp:rw,exec,nosuid,nodev,size=64m,mode=1777']),
    '/opt/node_modules:rw,noexec,nosuid,nodev,size=16m,mode=0700,uid=1000,gid=1000',
  ],
})
const compose = {
  ...(labels ? { networks: { default: { labels } } } : {}),
  secrets: { [environmentSecret]: { file: environmentFile } },
  services: { dsh: service },
}
write(join(target, 'compose.yaml'), compose)
const workspaceMode = readOnlyWorkspace ? 'read-only' : 'workspace-write'
const workspaceCapability = nativeWorkspace ? managedWorkspaceReport({ stateDir: target, workspacePath: cwd,
  projectPath: contract.harness_runtime?.project_workspace?.path, workspaceMode }).capability : {}
const instance = { ...manifest, profile: 'sdk', port: null, base_url: null, web_base_path: null,
  ...workspaceCapability,
  ...(nativeWorkspace ? { project_workspace_host: contract.project_workspace_host,
    mount_modes: { ...manifest.mount_modes, project_workspace: readOnlyWorkspace ? 'ro' : 'rw' } } : {}),
  sdk_operation_id: operationId,
  ...(taskIdentity ? { sdk_task: taskIdentity } : {}),
  status: 'starting', home_directory: home, sdk_options: join(runtime, 'options.json'), sdk_input: join(runtime, 'input.json') }
cancelBeforeRuntime()
writeRegistration(instance)
generationWritten = true
const composeTarget = { directory: target, project, file: join(target, 'compose.yaml') }
cancelBeforeRuntime()
if (!ownsGeneration()) throw new Error('无法确认本次 SDK 实例的登记代次，未启动 Runtime')
process.stdout.write(JSON.stringify({ type: 'launching', name, sdk_operation_id: operationId }) + '\n')
cancelBeforeRuntime()
child = spawnCompose(composeTarget, sdkComposeArgs(), { cwd: target, stdio: ['ignore', 'pipe', 'pipe'] })
if (stopRequested()) stop()
let controlAck: string | undefined
createInterface({ input: child.stdout! }).on('line', line => {
  try {
    const event = JSON.parse(line)
    if (controlOptions) {
      if (!controlAck && event?.type === 'sdk-control-ack' && event.sdk_operation_id === operationId
        && event.runtime_generation === operationId && typeof event.binding_digest === 'string' && /^sha256:[a-f0-9]{64}$/.test(event.binding_digest)) {
        controlAck = event.binding_digest
        process.stdout.write(JSON.stringify({ type: 'sdk-control-ack', name, sdk_operation_id: operationId,
          runtime_generation: operationId, binding_digest: event.binding_digest }) + '\n')
      }
      return
    }
    if (event.type === 'result' || event.type === 'error') result = event
    else process.stdout.write(JSON.stringify({ ...event, name }) + '\n')
  } catch { if (!controlOptions) process.stderr.write(line + '\n') }
})
if (controlOptions) child.stderr!.resume()
else child.stderr!.pipe(process.stderr)
let code = 1
try {
  code = await new Promise<number>((done, reject) => { child!.once('error', reject); child!.once('close', value => done(value ?? 1)) })
} catch (error) {
  result = { message: error instanceof Error ? error.message : String(error) }
} finally {
  child = undefined
}
const container = await observeSdkContainer(containerName, project, target, ownsGeneration)
if (controlOptions) {
  let approved
  if (code === 0 && controlAck && container.stopped === true && !stopRequested()
    && manifest.business_control.sdk_provider_binding_revision) {
    const { releaseSdkText } = await import('./sdk-control-client.mts')
    if (!stopRequested()) {
      const release = { operationId, socketPath: control.socketPath, capabilityFile: join(dirname(control.capabilityFile), 'release') }
      const released = await releaseSdkText(release, controlAck).then(() => true, () => false)
      if (released && !stopRequested()) approved = readManagedSdkTextRelease(manifest, control, controlAck)
    }
  }
  result = container.stopped === true ? approved ?? { status: 'failed',
    message: controlAck ? '受控 SDK 已完成握手，本次输入或输出未获得授权' : '受控 SDK 未收到控制握手回执' } : undefined
}
if (taskIdentity && result?.status === 'completed' && (!isDeepStrictEqual(result.task, taskIdentity)
  || result.session_id !== taskIdentity.sessionId || result.working_directory !== taskIdentity.cwd)) {
  result = { message: '未收到与当前 Task 和 Session 一致的原生 SDK 只读回执' }
}
const cancelled = stopRequested() || result?.status === 'stopped'
const status = sdkExecutionStatus(cancelled, code, result, container)
if (controlOptions && (cancelled || status !== 'completed' && result?.status === 'completed')) result = undefined
const report = { type: 'result', name, profile: 'sdk', status, port: null, base_url: null,
  ...workspaceCapability,
  sdk_operation_id: operationId, runtime_started: true,
  container_state: container.state, container_stopped: container.stopped,
  session_id: result?.session_id ?? null, final_response: cancelled ? '' : result?.final_response ?? '',
  ...(taskIdentity ? { task: taskIdentity, ...(status === 'completed' ? { working_directory: result.working_directory } : {}) } : {}),
  event_count: result?.event_count ?? (Array.isArray(result?.events) ? result.events.length : 0),
  trace: { kind: 'dsh-session', home_directory: home, session_id: result?.session_id ?? null },
  ...(result?.message ? { message: result.message } : {}) }
const published = reportGeneration({ ...instance, status, last_session_id: report.session_id }, report,
  task ? () => write(join(runtime, 'options.json'), { ...options, task: undefined }, 0o600) : undefined)
if (!published && report.status === 'completed') {
  report.status = 'unknown'
  report.message = '无法确认本次 SDK 实例的登记代次，未发布成功回执'
  if (controlOptions) { report.final_response = ''; report.session_id = null; report.trace.session_id = null }
}
process.stdout.write(JSON.stringify(report) + '\n')
process.removeListener('SIGTERM', stop)
process.removeListener('SIGINT', stop)
process.exitCode = report.status === 'completed' ? 0 : 1
