import { randomBytes } from 'node:crypto'
import { chmodSync, chownSync, closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync, renameSync,
  rmSync, statSync, writeFileSync, type Stats } from 'node:fs'
import { createRequire } from 'node:module'
import { basename, join, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { defaultAssetRoot, platformServiceRoot } from '../../../host/hep-context/contracts/paths.ts'
import { allocatePublicationScratch } from '../../../host/hep-context/contracts/migration-file.ts'
import { redactText } from '../../../host/hep-context/contracts/redaction.ts'
import { InstancePortConflict, InstanceRegistry, instanceBelongsToWorkspace, instanceFileText, sitesConfig, workspaceId } from './evaluation-workspace.mts'
import { execute } from './instance-execution.mts'
import { managedWorkspaceReport } from './managed-instance-launch-report.mts'
import { managedContainerName, managedInstanceDirectory, managedProjectName, scopedManagedProject } from './managed-instance-target.mts'
import { renderMcpFixtureCompose } from './mcp-fixture.mts'
import { modelPolicyPatch, modelPolicySummary } from './run-record-policy.mts'

type Json = Record<string, any>
type Owner = { uid: number; gid: number }
export type PublishRequest = {
  repository: string; directory: string; name: string; mode: string; project: string; port: number;
  compose: string; source: Json; policy: Json; localRoutes?: Json[] | null;
  imageId: string | null; originalPatch?: string; runtimeHome?: string; analysis?: string;
  profiles: { original: string; runtime: string; web: string; seedDirectory: string }; moduleMount?: string;
  launch: { lanAccess: boolean; unsafeNoAuth: boolean; skipTestingNotice: boolean; trustedHost?: string | null };
  workspacePath: string; projectPath?: string; basePath: string;
  requiredEnvironment: string[]; runtimeEnvironmentNames: string[]; runtimeEnvironment?: Record<string, string>;
  business?: { patch: string; registration: Json; config: string };
  fixturePatch?: string; previous?: Json;
}
type PublicationFile = { name: string; body: string; mode?: number; owner?: Owner; initialize?: boolean }
type FileState = { body: Buffer; mode: number; uid: number; gid: number; dev: number; ino: number; ctime: number }
type StagedFile = { target: string; previous?: FileState; saved: string; pending: string }
type PublishedFile = StagedFile & { after: Stats }
const require = createRequire(new URL('../../../tooling/hep-deploy/platform-support/plugin/package.json', import.meta.url))
export const runtimeSecret = 'runtime-environment.secret.json'
const instanceOverride = 'hep-instance.env'
export const managedLaunchFiles = {
  model: 'model.patch.yml', fixture: 'mcp.fixture.patch.yml', environment: runtimeSecret, overrides: instanceOverride,
  business: 'business.patch.yml', compose: 'compose.yaml',
}
const compareFields = ['name', 'instance_id', 'asset_root', 'workspace_id', 'project', 'source_id', 'source_ref', 'agent_id', 'profile', 'plugin_release']

function versionIdentity(registration: Json) {
  return { ...Object.fromEntries(compareFields.map(field => [field, registration[field] ?? null])),
    generation: registration.business_control?.runtime_generation ?? null, plugin_generation: registration.published_plugin_profile?.generation ?? null }
}

function ownerOf(home?: string): Owner {
  const current = home ? lstatSync(home, { throwIfNoEntry: false }) : undefined
  if (current && !current.isDirectory()) throw new Error('实例 HOME 的受控目录不是普通目录，保留原路径')
  const uid = current?.uid ?? process.geteuid?.() ?? 1000, gid = current?.gid ?? process.getegid?.() ?? 1000
  return uid === 0 ? { uid: 1000, gid: 1000 } : { uid, gid }
}

function snapshotFile(path: string): FileState | undefined {
  const present = lstatSync(path, { throwIfNoEntry: false })
  if (!present) return
  if (!present.isFile() || present.nlink !== 1) throw new Error('实例生成文件必须为单链接普通文件：' + path)
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const before = fstatSync(fd)
    if (present.dev !== before.dev || present.ino !== before.ino || present.ctimeMs !== before.ctimeMs) {
      throw new Error('实例生成文件已改变，未提交本次启动：' + path)
    }
    const body = readFileSync(fd), after = fstatSync(fd)
    if (before.ctimeMs !== after.ctimeMs || after.size !== body.length) throw new Error('实例生成文件读取期间发生变化：' + path)
    return { body, mode: before.mode & 0o777, uid: before.uid, gid: before.gid, dev: before.dev, ino: before.ino, ctime: before.ctimeMs }
  } finally { closeSync(fd) }
}

function writeStaged(path: string, value: string | Buffer, mode: number, owner?: Owner) {
  writeFileSync(path, value, { flag: 'wx', mode })
  chmodSync(path, mode)
  if (owner && process.geteuid?.() === 0) chownSync(path, owner.uid, owner.gid)
}

function stageFile(directory: string, staging: string, file: PublicationFile): StagedFile | undefined {
  const target = join(directory, file.name), previous = snapshotFile(target)
  if (file.initialize && previous) return
  const saved = join(staging, file.name + '.previous'), pending = join(staging, file.name)
  if (previous) writeStaged(saved, previous.body, previous.mode, previous)
  writeStaged(pending, file.body, file.mode ?? previous?.mode ?? (0o666 & ~process.umask()), file.owner ?? previous)
  return { target, previous, saved, pending }
}

function assertStableBeforePublish({ target, previous }: StagedFile) {
  const current = lstatSync(target, { throwIfNoEntry: false })
  if (!previous ? current !== undefined : !current || previous.dev !== current.dev || previous.ino !== current.ino || previous.ctime !== current.ctimeMs) {
    throw new Error('实例生成文件已改变，未提交本次启动：' + target)
  }
}

function restoreFiles(published: PublishedFile[]) {
  for (const file of published.slice().reverse()) {
    const current = lstatSync(file.target, { throwIfNoEntry: false })
    if (!current || current.ino !== file.after.ino || current.dev !== file.after.dev || current.ctimeMs !== file.after.ctimeMs) {
      throw new Error('实例生成文件已被替换，无法自动恢复：' + file.target)
    }
    if (file.previous) renameSync(file.saved, file.target)
    else rmSync(file.target)
  }
}

function recoveryRequired(cause: unknown, staging: string) {
  return new Error((cause instanceof Error ? cause.message : String(cause)) + '；已保留本批备用文件：' + staging, { cause })
}

function commitInstanceFiles(files: StagedFile[], staging: string, commit: () => void, canRestore: (error: unknown) => boolean) {
  const published: PublishedFile[] = []
  let committing = false
  try {
    for (const file of files) {
      assertStableBeforePublish(file)
      renameSync(file.pending, file.target)
      published.push({ ...file, after: lstatSync(file.target) })
    }
    committing = true
    commit()
  } catch (error) {
    if (committing && !canRestore(error)) throw recoveryRequired(error, staging)
    try { restoreFiles(published) }
    catch (cause) { throw recoveryRequired(cause, staging) }
    return { error }
  }
}

function applyInstanceFiles(repository: string, directory: string, files: PublicationFile[], prepare: () => void, commit: () => void,
  canRestore: (error: unknown) => boolean) {
  const scratch = allocatePublicationScratch(repository), staging = scratch.path
  try {
    if (statSync(staging).dev !== statSync(directory).dev) throw new Error('发布目录与 .tmp 必须位于同一文件系统')
    const prepared = files.map(file => stageFile(directory, staging, file)).filter(file => file !== undefined)
    prepare()
    // 第一份文件发布前保护备用文件，直至实例登记确认或所有文件恢复成功。
    scratch.setReferences(['managed-instance-publication:' + basename(directory)])
    const failure = commitInstanceFiles(prepared, staging, commit, canRestore)
    scratch.setReferences([])
    if (failure) throw failure.error
  } finally { scratch.close() }
}

function savedRegistration(registry: InstanceRegistry, directory: string) {
  if (!registry.postgres) {
    const known = snapshotFile(join(directory, 'instance.json'))
    return known ? JSON.parse(known.body.toString('utf8')) as Json : undefined
  }
  try { return registry.read(directory) }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
}

function verifyCurrentRegistration(registry: InstanceRegistry, input: PublishRequest) {
  const current = savedRegistration(registry, input.directory)
  if (Boolean(current) !== Boolean(input.previous)
    || current && (!instanceBelongsToWorkspace(input.repository, current)
      || !isDeepStrictEqual(versionIdentity(current), versionIdentity(input.previous!)))) {
    throw new Error('实例登记已变化，请重新预览；本次未写入')
  }
  return current
}

function mountRegistration(input: PublishRequest) {
  const { source, analysis, moduleMount } = input
  const shared = { context_mounts: [], ...(source.native_mcp ? { native_mcp: true } : {}),
    ...(source.optional_managed_plugins?.length ? { optional_managed_plugins: source.optional_managed_plugins } : {}) }
  if (analysis) return { ...shared, mounts: { analysis_workspace: analysis }, mount_modes: { analysis_workspace: 'ro' } }
  const mounts = { workspace: source.workspace, presets: source.runtime_presets_host ?? source.presets,
    managed: source.managed, ...(moduleMount ? { plugin_node_modules: moduleMount } : {}) }
  const modes = { workspace: 'ro', presets: 'ro', managed: 'ro',
    ...(source.project_workspace_host ? { project_workspace: source.workspace_mode === 'read-only' ? 'ro' : 'rw' } : {}),
    ...(moduleMount ? { plugin_node_modules: 'ro' } : {}) }
  return { ...shared, mounts, mount_modes: modes,
    ...(source.native_home ? { native_home: source.native_home, harness_schema_version: source.harness_schema_version } : {}),
    ...(source.asset_dependencies && Object.keys(source.asset_dependencies).length ? { asset_dependencies: source.asset_dependencies } : {}),
    ...(source.harness_runtime ? { harness_runtime: source.harness_runtime, candidate_source_root: source.candidate_source_root } : {}),
    ...(source.project_workspace_host ? { project_workspace_host: source.project_workspace_host } : {}),
    ...(source.runtime_temporary_directory ? { runtime_temporary_directory: source.runtime_temporary_directory } : {}) }
}

function retainedAssetRegistration(previous?: Json) {
  if (!previous) return {}
  return Object.fromEntries(['asset_load', 'asset_reload_attempt'].filter(key => Object.hasOwn(previous, key)).map(key => [key, previous[key]]))
}

function sourceRegistration(source: Json) {
  return { source_id: source.source_id, source_kind: source.source_kind, agent_id: source.agent_id,
    ...(source.variant_id ? { variant_id: source.variant_id, source_path: source.source_path } : {}),
    ...(source.source_ref ? { source_ref: source.source_ref } : {}), ...(source.mcp_fixture ? { mcp_fixture: source.mcp_fixture } : {}) }
}

function webRegistration(input: PublishRequest, postgres: boolean, previous?: Json) {
  const { source, name, mode, project, port, repository, directory, runtimeHome, profiles, imageId, analysis, launch, business } = input
  if (!source.preset_id || mode !== 'verification') throw new Error('实例登记缺少可解析的 preset ID 或模式')
  const adapter = import.meta.dirname, workspace = workspaceId(repository)
  const { capability } = managedWorkspaceReport({ stateDir: directory, workspacePath: input.workspacePath,
    projectPath: input.projectPath, workspaceMode: source.workspace_mode })
  return {
    schema_version: '2.8', instance_id: previous?.instance_id || randomBytes(16).toString('hex'),
    asset_root: repository, workspace_id: workspace, ...(runtimeHome ? { home_directory: runtimeHome } : {}),
    name, container_name: managedContainerName(name, project), project, ...sourceRegistration(source),
    mode, purpose: 'eval', target_preset: source.preset_id, session_preset: analysis ? 'scenario-analysis' : source.preset_id,
    profile: 'web', ...(postgres ? { status: 'creating', route_ready: false } : {}),
    lan_access: launch.lanAccess, unsafe_no_auth: launch.unsafeNoAuth, skip_testing_notice: launch.skipTestingNotice,
    trusted_host: launch.trustedHost ?? null, listen_host: launch.lanAccess ? '0.0.0.0' : '127.0.0.1', port,
    image_tag: source.image.local_image_tag, image_id: imageId, image_build_fingerprint: source.image.build_fingerprint ?? null,
    image_platform: source.image.platform ?? null, adapter_root: adapter, web_adapter_root: resolve(adapter, '../../../../apps/web/dsh-adapter'),
    web_base_path: input.basePath, sites_config_file: sitesConfig(repository),
    ...(input.runtimeEnvironment !== undefined ? { runtime_environment_secret: runtimeSecret } : {}),
    ...(source.runtime_environment_sources !== undefined ? { runtime_environment_sources: source.runtime_environment_sources } : {}),
    web_profile_manifest: profiles.runtime, web_profile_runtime_manifest: profiles.web, web_profile_seed_directory: profiles.seedDirectory,
    ...(Object.hasOwn(source, 'plugin_release') ? { plugin_release: source.plugin_release } : {}),
    ...(source.published_plugin_profile ? { published_plugin_profile: source.published_plugin_profile } : {}),
    evaluation_patch: source.evaluation_patch, managed_patch: analysis ? null : source.runtime_managed_patch ? '/opt/dsh-profile-compat/managed.patch.yml' : source.patch,
    ...(source.runtime_managed_patch ? { runtime_managed_patch_host: source.runtime_managed_patch, original_managed_patch: input.originalPatch } : {}),
    ...mountRegistration(input), ...capability, required_env_names: input.requiredEnvironment, model_policy: modelPolicySummary(input.policy),
    optional_env_names: input.runtimeEnvironmentNames.filter(name => !input.requiredEnvironment.includes(name)),
    ...(business ? { business_control: { ...business.registration, launch_config_file: business.config } } : {}),
    ...retainedAssetRegistration(previous),
  }
}

function labelledCompose(compose: string, input: PublishRequest, workspace: string | null) {
  if (input.project === 'dsh-dev-' + input.name) return
  const yaml = require('js-yaml')
  const document = yaml.load(compose)
  if (document?.name !== input.project || document.services?.dsh?.container_name !== managedContainerName(input.name, input.project)) {
    throw new Error('C-DATA-04 Compose 项目名或主容器名缺少工作区归属')
  }
  for (const section of ['services', 'volumes', 'networks']) {
    const rows = Object.entries(document[section] ?? {}) as [string, { external?: boolean; labels?: Json } | null][]
    for (const [name, definition] of rows) {
      if (definition?.external) continue
      if (definition?.labels?.['io.hep.workspace'] !== workspace || definition?.labels?.['io.hep.instance'] !== input.name) {
        throw new Error(`C-DATA-04 ${section}/${name} 缺少当前工作区和实例标签`)
      }
    }
  }
}

function launchFiles(input: PublishRequest): PublicationFile[] {
  const { directory, runtimeHome, business, fixturePatch, runtimeEnvironment, source } = input
  const owner = ownerOf(runtimeHome)
  const fixture = join(directory, managedLaunchFiles.fixture)
  const compose = source.mcp_fixture ? renderMcpFixtureCompose(input.compose, fixture) : input.compose
  labelledCompose(compose, input, workspaceId(input.repository))
  if (source.mcp_fixture && typeof fixturePatch !== 'string') throw new Error('本次 MCP Mock 缺少受控配置，未启动实例')
  return [
    { name: managedLaunchFiles.model, body: modelPolicyPatch(input.policy, input.localRoutes, { business: Boolean(business) }), mode: 0o644 },
    ...(fixturePatch !== undefined ? [{ name: managedLaunchFiles.fixture, body: fixturePatch, mode: 0o644 }] : []),
    ...(runtimeEnvironment !== undefined ? [
      secretFile(runtimeEnvironment, owner),
      { name: instanceOverride, body: '# 此文件用于保存实例覆盖项\n', initialize: true },
    ] : []),
    ...(business ? [{ name: managedLaunchFiles.business, body: business.patch, mode: 0o600, owner }] : []),
    { name: managedLaunchFiles.compose, body: compose },
  ]
}

function secretFile(values: Record<string, string>, owner: Owner): PublicationFile {
  if (!values || typeof values !== 'object' || Array.isArray(values) || Object.values(values).some(value => typeof value !== 'string')) {
    throw new Error('运行环境必须是环境变量名到字符串的映射')
  }
  return { name: runtimeSecret, body: JSON.stringify(values) + '\n', mode: 0o600, owner }
}

function verifyDirectory(directory: string) {
  if (!lstatSync(directory).isDirectory() || realpathSync(directory) !== directory) throw new Error('实例目录必须为当前登记的实体目录')
}

export function writeRuntimeEnvironment(repository: string, directory: string, values: Record<string, string>, owner: Owner) {
  verifyDirectory(directory)
  applyInstanceFiles(repository, directory, [secretFile(values, owner)], () => {}, () => {}, () => true)
  return { written: true }
}

function prepareBusinessHome(input: PublishRequest, previous?: Json) {
  if (!input.business || !input.runtimeHome || previous) return
  const owner = ownerOf(input.runtimeHome)
  const payload = { ...owner, assetRoot: input.repository, settings: join(input.runtimeHome, 'profiles/web/cordis.patch.yml'), profileManifest: input.profiles.original }
  execute(process.execPath, [join(import.meta.dirname, 'business.ts'), '--initialize-web-profile'],
    { stage: '准备业务实例 Web Profile', input: JSON.stringify(payload), timeout: 30_000 })
}

export function publishManagedInstance(program: string, input: PublishRequest) {
  const { directory, repository, name, project } = input
  if (directory !== managedInstanceDirectory(repository, name)) throw new Error('实例目录必须为当前登记的实体目录')
  verifyDirectory(directory)
  const registry = new InstanceRegistry(program, repository)
  const previous = verifyCurrentRegistration(registry, input)
  const workspace = workspaceId(repository) ?? undefined
  const registeredProject = previous ? managedProjectName(name, previous.project, workspace) : scopedManagedProject(name, workspace)
  if (project !== registeredProject) throw new Error('实例 Compose 项目归属已改变，请重新预览')
  const manifest = webRegistration(input, registry.postgres, previous)
  const files = launchFiles(input)
  if (!registry.postgres) files.push({ name: 'instance.json', body: instanceFileText(manifest) })
  applyInstanceFiles(repository, directory, files, () => prepareBusinessHome(input, previous), () => { if (registry.postgres) registry.write(directory, manifest) }, error => {
    if (error instanceof InstancePortConflict) return true
    try {
      const current = savedRegistration(registry, directory)
      return isDeepStrictEqual(current, previous) && !isDeepStrictEqual(current, manifest)
    } catch { return false }
  })
  return { registered: true }
}

function readRequest() {
  try { return JSON.parse(readFileSync(0, 'utf8')) }
  catch { throw new Error('无法读取实例登记请求') }
}

function publishRuntimeEnvironment(program: string, request: { repository?: string; directory: string;
  values: Record<string, string>; owner: Owner }) {
  const repository = resolve(request.repository ?? defaultAssetRoot())
  if (!workspaceId(repository) || request.directory !== managedInstanceDirectory(repository, basename(request.directory))) {
    throw new Error('运行环境只能写入当前数据仓登记的实例目录')
  }
  verifyDirectory(request.directory)
  const registration = savedRegistration(new InstanceRegistry(program, repository), request.directory)
  if (!registration || !instanceBelongsToWorkspace(repository, registration)) throw new Error('运行环境的实例登记缺失或不属于当前数据仓')
  return writeRuntimeEnvironment(repository, request.directory, request.values, request.owner)
}

if (import.meta.main) {
  try {
    const request = readRequest()
    const program = platformServiceRoot(resolve(import.meta.dirname, '../../../..'))
    const result = process.argv[2] === 'secret' ? publishRuntimeEnvironment(program, request) : publishManagedInstance(program, request)
    console.log(JSON.stringify(result))
  } catch (error) {
    console.error('DSH_INSTANCE_PUBLISH_ERROR:' + redactText((error as Error).message))
    process.exitCode = error instanceof InstancePortConflict ? 73 : 1
  }
}
