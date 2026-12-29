import { assertDurableRuntimePaths } from '../../../host/hep-context/contracts/paths.ts'
import { allocatePublicationScratch } from '../../../host/hep-context/contracts/migration-file.ts'
import { ensureDirectory, initInstanceWorkspace, requirePlatformLayout } from '../../../host/hep-context/contracts/directory-layout.ts'
import { allocateTaskTemporaryDirectory } from '../../../tooling/hep-deploy/layout/temporary-gc.mts'
import { assertCandidatePath } from '../../../host/hep-assets/contracts/candidate-path.ts'
import { lchownSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { redactInstanceText } from '../../../host/hep-context/contracts/redaction.ts'
import { nativeMcpArtifactDirectory, nativeMcpArtifactFiles } from '../../../host/hep-mcp/contracts/native-manager-artifact.ts'
import { InstancePortConflict, InstanceRegistry, workspaceId } from './evaluation-workspace.mts'
import { readStrictJson } from '../../../host/hep-context/contracts/strict-json.ts'
import { businessSourcePaths } from './business.ts'
import { managedRuntimeFileRoot } from './instance-assets.ts'
import { legacyComposeFallbackOrigin } from './instance-compose.mts'
import { execute } from './instance-execution.mts'
import { renderManagedCompose } from './managed-compose.mts'
import { preflightManagedLaunchCompose } from './managed-instance-environment.mts'
import { publishManagedInstance, runtimeSecret } from './managed-instance-publish.mts'
import { assertManagedReplacementIdentity, managedInstanceDirectory, readManagedStartupTarget, scopedManagedProject } from './managed-instance-target.mts'
import { selectManagedHome } from './managed-launch-workspace.mts'
import { planManagedPublishedProfile, preflightManagedPublishedProfile, stageManagedPublishedProfile, type ManagedPluginActivation } from './managed-published-profile.mts'
import { disableUnavailablePlugins } from './managed-plugins.mts'
import { managedProjectOrigin, prepareManagedProjectProjection } from './managed-project-projection.mts'
import { publishNativeProfileSeed } from './native-mcp-home.mts'
import { projectManagedPatch, projectProfile, projectProfileBundles } from './profile-compat.mts'
import { analysisModelPolicy, assertModelPolicyCurrent, modelPolicy, modelPolicyPatch } from './run-record-policy.mts'
import type { JsonMap } from './run-record-files.mts'

type ProfileRequest = { repository: string; directory: string; contract: JsonMap; program?: string; imageId?: string | null;
  home?: string | null; analysis?: string | null; preflight?: boolean }
type ProfilePaths = { runtime_profile_manifest: string; business_web_profile_manifest?: string; runtime_profile_seed_directory?: string;
  runtime_managed_patch?: string; published_plugin_profile?: ManagedPluginActivation }
const fallbackProfile = join(import.meta.dirname, 'verification-home-controls/web-profile.package.json')
const compatPatch = '/opt/dsh-managed'
const sourceProgram = resolve(import.meta.dirname, '../../../..')
const require = createRequire(new URL('../../../tooling/hep-deploy/platform-support/plugin/package.json', import.meta.url))

function regular(path: string) {
  return statSync(path, { throwIfNoEntry: false })?.isFile() === true
}

function assertGeneratedDirectory(path: string) {
  const entry = lstatSync(path, { throwIfNoEntry: false })
  if (entry && (!entry.isDirectory() || realpathSync(path) !== path)) throw new Error('运行 Profile 投影目录必须为实体目录')
}

export function managedPatchSource(contract: JsonMap) {
  if (contract.native_home) return contract.native_home.patch_host as string
  const path = relative(compatPatch, contract.patch)
  if (!path || isAbsolute(path) || path === '..' || path.startsWith('..' + sep)) throw new Error('管理 Patch 不在已选业务来源目录')
  return join(contract.managed, path)
}

function optionalManagedPatch(contract: JsonMap, directory: string, repository: string) {
  const unavailable = (contract.optional_managed_plugins ?? []).filter((item: JsonMap) => item.reason).map((item: JsonMap) => item.path)
  if (!unavailable.length) return
  return disableUnavailablePlugins(contract.runtime_managed_patch ?? managedPatchSource(contract), contract.patch,
    join(directory, 'profile-compat/managed-availability.patch.yml'), unavailable, repository)
}

export function normalizeHomeOwner(path: string) {
  const file = lstatSync(path)
  if (file.isSymbolicLink()) return
  lchownSync(path, 1000, 1000)
  if (file.isDirectory()) for (const entry of readdirSync(path)) normalizeHomeOwner(join(path, entry))
}

function prepareHome(home: string) {
  let path = home
  try {
    for (const relative of ['', 'profiles', 'profiles/web']) {
      path = join(home, relative)
      const info = lstatSync(path, { throwIfNoEntry: false })
      if (info && !info.isDirectory()) throw new Error('实例 HOME 的受控目录不是普通目录，保留原路径：' + path)
      if (!info) mkdirSync(path)
    }
    if (process.geteuid?.() === 0) normalizeHomeOwner(home)
  } catch (error) {
    if (!(error as NodeJS.ErrnoException).code) throw error
    const failure = error as NodeJS.ErrnoException & { path?: string }
    throw new Error('实例 HOME 准备失败：' + (failure.path ?? path) + '：' + failure.message + '；请保留原数据并修复目录属主或写权限后重试。')
  }
}

function homeOwner(home?: string | null) {
  const state = home ? statSync(home, { throwIfNoEntry: false }) : undefined
  const uid = (state?.isDirectory() ? state.uid : process.geteuid?.()) || 1000
  const gid = state?.isDirectory() ? state.gid : process.getegid?.()
  return { uid, gid: process.geteuid?.() === 0 && !home ? 1000 : gid ?? 1000 }
}

function projectCompatibility(contract: JsonMap, original: string, runtime: string, directory: string, repository: string) {
  const compat = join(directory, 'profile-compat')
  let managed: string | undefined
  if (runtime !== original && !contract.native_home) {
    const old = managedPatchSource(contract)
    const projected = projectManagedPatch(old, join(compat, 'managed.patch.yml'))
    if (projected !== old) managed = projected
  }
  return optionalManagedPatch({ ...contract, ...(managed ? { runtime_managed_patch: managed } : {}) }, directory, repository) ?? managed
}

function selectPublishedProfile(request: ProfileRequest, web: string, native: ReturnType<typeof projectProfileBundles>) {
  const { contract, repository, program, imageId } = request
  const selection = contract.published_plugin_selection
  if (!selection?.media.packages.length) return
  if (!program || !imageId || !native.directory || !native.names) throw new Error('托管发布插件需要标准镜像与原生 Web Profile 来源')
  const links = Object.fromEntries(native.names.map(name => [name, readlinkSync(join(native.directory!, name))]))
  const plan = planManagedPublishedProfile(selection, readStrictJson(web), imageId, links)!
  const staged = stageManagedPublishedProfile(program, repository, plan, selection.archives)
  if (request.preflight) {
    const bundle = contract.native_home?.mounts.find((mount: Mount) => mount.target === contract.native_home.bundle)
    if (!bundle) throw new Error('托管发布插件缺少原生 Harness Bundle 的挂载声明')
    preflightManagedPublishedProfile(program, staged.manifest, staged.modules, imageId, bundle, plan.observation)
  }
  return { ...staged, activated: { release: selection.release, generation: plan.generation, observation: plan.observation, packages: plan.packages } }
}

export function prepareManagedWebProfile(request: ProfileRequest) {
  const { repository, directory, contract, home, analysis, preflight } = request
  const generated = managedRuntimeFileRoot(directory, contract.harness_schema_version)
  const compat = join(generated, 'profile-compat')
  assertGeneratedDirectory(directory)
  assertGeneratedDirectory(generated)
  assertGeneratedDirectory(compat)
  const original = analysis ? fallbackProfile : contract.profile_manifest ?? fallbackProfile
  const runtime = !analysis && regular(original) ? projectProfile(original, join(compat, 'web-profile.package.json')) : original
  const business = !analysis && contract.source_kind === 'business'
  const web = business ? projectProfile(runtime, join(compat, 'business-web.package.json'), true) : runtime
  const managed = analysis ? undefined : projectCompatibility(contract, original, runtime, generated, repository)
  const paths: ProfilePaths = {
    runtime_profile_manifest: runtime,
    ...(business ? { business_web_profile_manifest: web } : {}),
    ...(managed ? { runtime_managed_patch: managed } : {}),
  }
  if (!preflight && home) prepareHome(home)
  const seedDirectory = !analysis && !contract.business_control && !preflight
    ? publishNativeProfileSeed({ profile: original, sourceProfileSeed: contract.native_home?.profile_seed,
      target: generated, repository, ...homeOwner(home) }) : dirname(original)
  if (!preflight) paths.runtime_profile_seed_directory = seedDirectory
  const bundleTarget = join(compat, 'modules')
  assertGeneratedDirectory(bundleTarget)
  const native = analysis || !regular(web) ? {} : projectProfileBundles(web, bundleTarget, contract.native_home?.bundle)
  const published = selectPublishedProfile(request, web, native)
  if (published) Object.assign(paths, { business_web_profile_manifest: published.manifest, published_plugin_profile: published.activated })
  return { profiles: { original, runtime, web: published?.manifest ?? web, seedDirectory }, paths,
    modules: published?.modules ?? native.directory, scheduleCompatible: runtime !== original }
}

export function requireStandardRuntimeMounts(contract: JsonMap) {
  const dependencies = contract.asset_dependencies
  const supplied = (value: unknown) => value && typeof value === 'object' ? Object.keys(value).length > 0 : Boolean(value)
  if (supplied(dependencies?.mounts) || supplied(dependencies?.environment)) {
    throw new Error('业务依赖必须由标准 Runtime 镜像提供，不支持宿主依赖挂载或环境覆盖')
  }
}

type Mount = { source: string; target: string; read_only?: boolean }

export function nativeMcpRuntimeMount(): Mount {
  const source = join(import.meta.dirname, '../../../tooling/hep-deploy/platform-support/plugin', nativeMcpArtifactDirectory)
  const missing = !lstatSync(source, { throwIfNoEntry: false })?.isDirectory() ? source
    : nativeMcpArtifactFiles.map(file => join(source, file)).find(file => !lstatSync(file, { throwIfNoEntry: false })?.isFile())
  if (missing) throw new Error(`原生 MCP 入口尚未构建，缺少 ${missing}。请先运行 packages/tooling/hep-deploy/platform-support/hep platform prepare`)
  return { source, target: '/opt/harness-native-mcp' }
}

export function managedLaunchMounts({ repository, contract, analysis, privateDirectory }: {
  repository: string; contract: JsonMap; analysis?: string | null; privateDirectory?: string
}): Mount[] {
  requireStandardRuntimeMounts(contract)
  const mounts: Mount[] = []
  if (contract.native_mcp) mounts.push(nativeMcpRuntimeMount())
  if (analysis || !contract.experiment_id || contract.business_control && privateDirectory && lstatSync(privateDirectory, { throwIfNoEntry: false })) {
    return mounts
  }
  const output = execute(process.execPath, [join(import.meta.dirname, 'harness-runtime.mts'), '--private-files', repository, contract.experiment_id],
    { timeout: 300_000, stage: '核对实例私有运行文件' }).stdout
  return [...mounts, ...JSON.parse(output)]
}

type RenderRequest = {
  repository: string; directory: string; name: string; project: string; mode: string; port: number; contract: JsonMap;
  runtimeEnvNames: string[]; home?: string | null; analysis?: string | null; basePath: string;
  imageId?: string | null; current?: { image_id?: string }; profile: Pick<ReturnType<typeof prepareManagedWebProfile>, 'scheduleCompatible' | 'modules'>;
  preflight?: boolean; preflightDirectory?: string; lanAccess?: boolean; unsafeNoAuth?: boolean; skipTestingNotice?: boolean; trustedHost?: string; moduleMount?: string;
}

function loadLegacyFallback(directory: string, project: string, current: NonNullable<RenderRequest['current']>) {
  const file = join(directory, 'compose.yaml'), status = lstatSync(file, { throwIfNoEntry: false })
  if (!status) return
  if (!status.isFile()) throw new Error('Compose 必须为已登记的实体文件')
  const { load } = require('js-yaml')
  return legacyComposeFallbackOrigin(load(readFileSync(file, 'utf8')), project, current.image_id)
}

export function renderManagedLaunch(request: RenderRequest) {
  const { name, project, repository, directory, mode, port, contract, home, analysis, imageId, current, profile, preflight } = request
  if (mode !== 'verification') throw new Error('mode 只能是 eval')
  const workspace = workspaceId(repository) ?? undefined
  if (project !== 'dsh-dev-' + name && project !== scopedManagedProject(name, workspace)) throw new Error('实例名与 Compose 项目名不匹配')
  const mounts = managedLaunchMounts({ repository, contract, analysis, privateDirectory: join(directory, 'dsh-home/private') })
  const managedPatch = contract.runtime_managed_patch
  const preflightFiles = preflight && request.preflightDirectory && managedRuntimeFileRoot(request.preflightDirectory, contract.harness_schema_version)
  const stagedPatch = preflightFiles && ['managed.patch.yml', 'managed-availability.patch.yml'].some(file =>
    managedPatch === join(preflightFiles, 'profile-compat', file)
    && regular(managedPatch))
  assertDurableRuntimePaths([repository], [preflight ? undefined : directory, home, analysis, request.moduleMount, contract.workspace,
    contract.presets, contract.managed, stagedPatch ? undefined : managedPatch, contract.project_workspace_host,
    ...(preflight ? [] : [contract.runtime_profile_manifest, contract.business_web_profile_manifest, profile.modules]),
    contract.profile_manifest, ...mounts.map(mount => mount.source)])
  return renderManagedCompose({
    template: readFileSync(join(import.meta.dirname, 'verification.compose.yaml'), 'utf8'), name, project, workspaceId: workspace, port,
    runtimeEnvNames: request.runtimeEnvNames, lanAccess: request.lanAccess,
    analysisWorkspace: analysis != null, trustedHost: request.trustedHost, unsafeNoAuth: request.unsafeNoAuth, skipTestingNotice: request.skipTestingNotice,
    pluginNodeModules: request.moduleMount != null, bindHome: home != null, imageId: imageId ?? undefined,
    imageFingerprint: contract.image?.build_fingerprint, fallbackOrigin: !preflight && imageId && current ? loadLegacyFallback(directory, project, current) : undefined,
    scheduleCompat: profile.scheduleCompatible, managedPatchCompat: Boolean(contract.runtime_managed_patch),
    harnessRuntime: !analysis && Boolean(contract.harness_runtime), projectWorkspace: !analysis && Boolean(contract.project_workspace_host),
    projectWorkspaceReadOnly: contract.workspace_mode === 'read-only',
    nativeHome: analysis ? undefined : contract.native_home,
    nativeTask: analysis ? undefined : contract.project_workspace_host ?? contract.workspace,
    taskTemporary: preflight || analysis ? undefined : contract.runtime_temporary_directory,
    dependencyMounts: mounts, assetLoadDirectory: !preflight && !analysis ? join(managedRuntimeFileRoot(directory, contract.harness_schema_version), 'asset-load') : undefined,
    workspaceEnv: !analysis && regular(join(contract.workspace, '.env')), evaluationWait: contract.evaluation_patch === '/opt/dsh-adapter/evaluation-registry.patch.yml',
    healthPath: request.basePath, runtimeSecret: Object.hasOwn(contract, 'runtime_environment_values'), profileModules: profile.modules,
  })
}

export type ManagedLaunchAssemblyInput = Pick<RenderRequest, 'repository' | 'directory' | 'name' | 'project' | 'mode' | 'port'
  | 'contract' | 'imageId' | 'analysis' | 'basePath' | 'lanAccess' | 'unsafeNoAuth' | 'skipTestingNotice' | 'trustedHost'>
  & { current?: JsonMap | null; requiredEnvironment: string[]; runtimeEnvironmentNames: string[];
    workspacePath: string; migrateHome?: boolean; pluginNodeModules?: string }

export function assertPreparedManagedWeb(program = sourceProgram) {
  const directory = join(program, 'apps/web/dsh-adapter/lib'), guidance = '请先运行 packages/tooling/hep-deploy/platform-support/hep platform prepare'
  let manifest: JsonMap
  try { manifest = readStrictJson(join(directory, 'build.outputs.json')) }
  catch { throw new Error('无法读取 Web 基址适配器构建清单。' + guidance) }
  const files = manifest?.files
  if (manifest?.schemaVersion !== 1 || !Array.isArray(files) || new Set(files).size !== files.length
    || !files.every(name => typeof name === 'string' && /^[A-Za-z0-9_-]+\.mjs$/.test(name))
    || !['container-webserver.mjs', 'container-web-app.mjs'].every(name => files.includes(name))) {
    throw new Error('Web 基址适配器构建清单无效或缺少容器入口。' + guidance)
  }
  for (const file of files) {
    if (!regular(join(directory, file))) throw new Error('Web 基址适配器缺少构建产物 ' + file + '。' + guidance)
  }
  if (!lstatSync(join(program, 'packages/tooling/hep-deploy/platform-support/plugin/lib/model-runtime.js'), { throwIfNoEntry: false })?.isFile()) {
    throw new Error('模型授权插件尚未构建；请先运行 packages/tooling/hep-deploy/platform-support/plugin 的 pnpm run build')
  }
}

function businessCommand(args: string[], input?: JsonMap) {
  const result = execute(process.execPath, [join(import.meta.dirname, 'business.ts'), ...args],
    { timeout: 30_000, unchecked: true, input: input ? JSON.stringify(input) : undefined })
  if (result.code !== 0) {
    const prefix = 'BUSINESS_STARTUP_ERROR:'
    const message = result.stderr.split('\n').reverse().find(line => line.startsWith(prefix))
    throw new Error(message?.slice(prefix.length) ?? '业务启动接缝校验失败；请核对网关配置、业务插件和来源文件')
  }
  return JSON.parse(result.stdout)
}

export function renderManagedBusinessLaunch(input: Pick<ManagedLaunchAssemblyInput,
  'repository' | 'directory' | 'name' | 'port' | 'basePath' | 'workspacePath' | 'contract'>, compose: string, materialize = false) {
  const { repository, directory, name, port, basePath, workspacePath, contract } = input
  const business = contract.business_control
  const fields = { identity_mode: 'identityMode', access_mode: 'accessMode', access_protocol: 'accessProtocol', provider_bindings: 'providerBindings',
    expected_provider_config_sha256: 'expectedProviderConfigSha256', feedback_mode: 'feedbackMode',
    runtime_bundle: 'runtimeBundle', expected_runtime_bundle: 'expectedRuntimeBundle' }
  const options = Object.fromEntries(Object.entries(fields).filter(([key]) => business[key] != null && business[key] !== false && business[key] !== '')
    .map(([field, output]) => [output, business[field]]))
  return businessCommand([resolve(business.config_file)], {
    ...options, ...(materialize ? { materializeRuntimeBundle: true } : {}),
    name, agentId: contract.agent_id, workspaceId: workspaceId(repository), harnessSchemaVersion: contract.harness_schema_version, sourceDigest: business.source_digest,
    runtimeGeneration: business.runtime_generation, managedPatch: managedPatchSource(contract), port, compose,
    profileManifest: contract.profile_manifest ?? fallbackProfile, profileSeed: contract.native_home?.profile_seed, presetId: contract.preset_id, workspacePath,
    runtimeSettings: join(directory, 'dsh-home/profiles/web/cordis.patch.yml'), basePath,
    sourcePaths: businessSourcePaths(contract),
  })
}

function currentLaunchInput(program: string, input: ManagedLaunchAssemblyInput) {
  const { repository, directory, name } = input
  if (directory !== managedInstanceDirectory(repository, name)) throw new Error('实例目录必须为当前登记的实体目录')
  const saved = readManagedStartupTarget(program, repository, name)?.manifest ?? null
  const current = input.current ?? null
  const match = (field: string) => (saved?.[field] ?? null) === (current?.[field] ?? null)
  if (Boolean(saved) !== Boolean(current) || !['instance_id', 'source_id', 'source_ref', 'project', 'home_directory'].every(match)) {
    throw new Error('实例登记已变化，请重新预览；本次未写入')
  }
  if (saved) assertManagedReplacementIdentity(repository, name, saved, input.contract, input.mode, input.analysis)
  return selectManagedHome({ directory: join(directory, 'dsh-home'), recorded: current?.home_directory,
    existing: Boolean(current), migrate: Boolean(input.migrateHome) })
}

function launchPolicy(input: ManagedLaunchAssemblyInput) {
  const { contract, repository, analysis } = input
  const policy = contract.model_policy
  if (policy) { assertModelPolicyCurrent(policy, repository, contract); return policy }
  return analysis ? analysisModelPolicy(contract.agent_id)
    : modelPolicy({ agent_id: contract.agent_id, allowed: [], default: null }, contract.agent_id, 'business-config', null)
}

function buildLaunchArtifacts(program: string, input: ManagedLaunchAssemblyInput, directory: string, home: string | null, preflight: boolean,
  initialOrigin?: JsonMap | null) {
  const contract = { ...input.contract }
  if (preflight && contract.harness_schema_version === '3.0') {
    mkdirSync(managedRuntimeFileRoot(directory, contract.harness_schema_version), { recursive: true, mode: 0o700 })
  }
  if (!input.analysis) Object.assign(contract, prepareManagedProjectProjection(program, input.repository, input.directory, contract,
    contract.model_policy ?? {}, !preflight, initialOrigin, directory))
  if (contract.native_home) {
    const { bundle, mounts } = contract.native_home
    const overlays = [
      ...(contract.managed_source ? [{ source: contract.managed, target: bundle + '/plugins' }] : []),
      ...(contract.runtime_presets_host ? [{ source: contract.runtime_presets_host, target: bundle + '/presets' }] : []),
    ]
    contract.native_home = { ...contract.native_home, mounts: [...mounts, ...overlays] }
  }
  const profile = prepareManagedWebProfile({ ...input, program, directory, contract, home, preflight })
  Object.assign(contract, profile.paths)
  const base = renderManagedLaunch({ ...input, contract, home, profile, runtimeEnvNames: input.runtimeEnvironmentNames, moduleMount: input.pluginNodeModules,
    current: input.current ?? undefined, preflight, preflightDirectory: preflight ? directory : undefined })
  const business = contract.business_control ? renderManagedBusinessLaunch({ ...input, contract }, base, !preflight) : undefined
  const localRoutes = business ? business.localModelRoutes
    : input.analysis ? undefined : businessCommand(['--capabilities', contract.managed]).localModelRoutes
  return { contract, profile, business, localRoutes, compose: business?.compose ?? base }
}

export async function preflightManagedInstance(program: string, input: ManagedLaunchAssemblyInput, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted()
  assertPreparedManagedWeb(program)
  const home = currentLaunchInput(program, input)
  const scratch = allocatePublicationScratch(input.repository)
  const temporary = scratch.path
  try {
    const { contract, business, localRoutes, compose } = buildLaunchArtifacts(program, input, temporary, home, true)
    if (business) writeFileSync(join(temporary, 'business.patch.yml'), business.patch, { mode: 0o600 })
    writeFileSync(join(temporary, 'model.patch.yml'), modelPolicyPatch(contract.model_policy, localRoutes, { business: Boolean(business) }))
    writeFileSync(join(temporary, 'compose.yaml'), compose)
    const resolvedEnvironment = Object.hasOwn(contract, 'runtime_environment_values')
    if (resolvedEnvironment) {
      writeFileSync(join(temporary, runtimeSecret), '{}\n', { mode: 0o600, flag: 'wx' })
    }
    await preflightManagedLaunchCompose({ ...input, program, imageId: input.imageId ?? undefined, analysis: input.analysis ?? undefined,
      contract: { ...contract, image: contract.image ?? {} }, patchDirectory: temporary, pluginModules: input.pluginNodeModules, resolvedEnvironment }, signal)
  } finally { scratch.close() }
}

function prepareManagedNativeTask(program: string, { directory, repository, name, contract }: ManagedLaunchAssemblyInput) {
  const origin = managedProjectOrigin(new InstanceRegistry(program, repository), directory, contract)
  const seed = origin?.project_path ? assertCandidatePath(origin.candidate_source_root, origin.project_path, true) : undefined
  const workspace = requirePlatformLayout(program, repository)
  if (directory !== join(repository, '.hep/state/instances', name)) throw new Error('原生托管实例必须使用目录合同中的实例根')
  const initialized = initInstanceWorkspace(workspace, name, { seed })
  ensureDirectory(workspace, relative(workspace, managedRuntimeFileRoot(directory, contract.harness_schema_version)))
  if (initialized.created && process.geteuid?.() === 0) normalizeHomeOwner(initialized.projectWorkspace)
  const temporary = allocateTaskTemporaryDirectory(workspace, relative(workspace, join(initialized.projectWorkspace, '.tmp')),
    'workspace', undefined, { uid: 1000, gid: 1000 })
  return { origin, temporary }
}

export function materializeManagedInstance(program: string, input: ManagedLaunchAssemblyInput) {
  if (input.lanAccess && input.analysis) throw new Error('归因实例只允许监听 127.0.0.1，不能启用 --lan-access')
  const { directory, analysis, contract } = input
  if (contract.harness_schema_version !== '3.0') throw new Error('托管实例要求使用 dsh-home 的 Harness v3')
  const home = currentLaunchInput(program, input)
  if (analysis) {
    mkdirSync(directory, { recursive: true })
    return publishLaunch(program, input, home)
  }
  if (!home) throw new Error('请先迁移该托管实例的原生 HOME')
  const { origin, temporary } = prepareManagedNativeTask(program, input)
  try {
    const launchInput = { ...input, contract: { ...contract, runtime_temporary_directory: temporary.path } }
    return publishLaunch(program, launchInput, home, origin)
  } catch (error) {
    temporary.close()
    throw error
  }
}

function publishLaunch(program: string, input: ManagedLaunchAssemblyInput, home: string | null, origin?: JsonMap | null) {
  const { directory, repository, name, project, mode, port, imageId, analysis, pluginNodeModules, current } = input
  const policy = launchPolicy(input)
  const { contract, profile, business, localRoutes, compose } = buildLaunchArtifacts(program, input, directory, home, false, origin)
  publishManagedInstance(program, {
    repository, directory, name, project, mode, port, imageId: imageId ?? null, compose, source: contract, policy, localRoutes,
    originalPatch: contract.patch, runtimeHome: home ?? undefined, analysis: analysis ?? undefined, profiles: profile.profiles,
    moduleMount: pluginNodeModules, basePath: input.basePath, workspacePath: input.workspacePath, projectPath: contract.project_workspace_origin?.project_path,
    launch: { lanAccess: Boolean(input.lanAccess), unsafeNoAuth: Boolean(input.unsafeNoAuth),
      skipTestingNotice: Boolean(input.skipTestingNotice), trustedHost: input.trustedHost },
    requiredEnvironment: input.requiredEnvironment, runtimeEnvironmentNames: input.runtimeEnvironmentNames,
    runtimeEnvironment: contract.runtime_environment_values, fixturePatch: contract.mcp_fixture ? contract.mcp_fixture_patch : undefined,
    ...(business ? { business: { patch: business.patch, registration: business.registration, config: contract.business_control.config_file } } : {}),
    previous: current ?? undefined,
  })
  return { directory, contract }
}

async function assemblyOperation(action: string | undefined, input: any) {
  if (action === 'availability') return { runtime_managed_patch: optionalManagedPatch(input.contract,
    managedRuntimeFileRoot(input.directory, input.contract.harness_schema_version), input.repository ?? input.contract.asset_root) }
  if (action === 'render') return renderManagedLaunch(input)
  if (action === 'mounts') return managedLaunchMounts(input)
  if (action === 'business') return renderManagedBusinessLaunch(input.request, input.compose, input.materialize)
  if (action === 'preflight') { await preflightManagedInstance(input.program, input.request); return { verified: true } }
  return prepareManagedWebProfile(input)
}

if (import.meta.main) {
  try {
    const input = JSON.parse(readFileSync(0, 'utf8'))
    console.log(JSON.stringify(await assemblyOperation(process.argv[2], input)))
  } catch (error) {
    console.error('DSH_MANAGED_ASSEMBLY_ERROR:' + redactInstanceText((error as Error).message))
    process.exitCode = error instanceof InstancePortConflict ? 73 : 1
  }
}
