import { managerHome } from '../../host/hep-context/contracts/manager-home.ts'
import { atomicWrite } from '../../host/hep-assets/contracts/asset-files.ts'
import { randomUUID } from 'node:crypto'
import { userHome, workspaceLocalPath, workspaceLocator } from '../../host/hep-context/contracts/paths.ts'
import { ensurePublicationParent, withPublicationScratch } from '../../host/hep-context/contracts/migration-file.ts'
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { spawnSync } from 'node:child_process'
import { copyTree, installationProgressStdio, installationStdio, run, safeRelative } from './fsutil.mts'
import { readManifest } from './manifest.mts'
import { rewriteKnownPaths, scanKnownOldPaths } from './paths.mts'
import { installedRuntimeEnvironment, installRuntime } from './runtime.mts'
import { dockerAvailable, installImageArchive } from './image.mts'
import { retainBundledPlatformArchive } from './runtime-image-archive.mts'
import { inspectDataRoot } from './data.mts'
import { inspectInstallationRepositories, inspectPersonalWorktrees, preserveInstallationDataOrigin,
  restoreInstallationRepository, restorePersonalWorktrees } from './installation-repositories.mts'
import { deploymentFirewallPath, prepareDeploymentFirewall } from './firewall.mts'
import { validatePlatformEntryUrl } from '../../host/hep-context/contracts/platform-entry.ts'
import { initializeBusinessAccess } from '../../host/hep-business-control/contracts/configuration.ts'
import { platformAddressFromEnvironment } from './platform-lifecycle.mts'
import { DEFAULT_BUSINESS_GATEWAY_PORT } from '../../host/hep-business-control/contracts/runtime-address.ts'
import { copyDataState, initializeDeploymentInstanceState, programStateSource } from './state.mts'
import { alignBusinessRepository, assertRealInstallationDirectory, copyManagerState, restrictManagerCredentialPermissions,
  verifyPackagedBusinessLayout, workspaceTargets } from './workspace.mts'
import { ensurePlatformEnvironment, loadEnvironment, platformEnvPath, readEnv, setEnvironment } from '../../host/hep-context/contracts/environment.ts'
import { readBusinessDefault } from '../../host/hep-context/contracts/business-default.ts'
import { bundlePaths, deployToolDirectory, legacyDeployToolDirectory, platformKnowledgeDirectory, programCliLayout, programDatabaseEntry, programDeployLayout } from './bundle-layout.mts'
import { initializeLocalAccount } from './bootstrap/workspace.ts'
import type { BootstrapRepositories } from './bootstrap/repository-draft.ts'
import { installBrowserTools } from './browser-image.mts'
import { inspectFrozenCompositions, restoreFrozenCompositions, retainFrozenCompositionSources } from './frozen-compositions.mts'
import { inspectManagedRuntimeLinks, restoreManagedRuntimeLinks } from '../../runtime/hep-business-runtime/adapter/runtime-bundle.mts'
import { inspectWorkspaceBusinessArtifacts, restoreWorkspaceBusinessArtifacts } from './workspace-artifacts.mts'
import { removeInstalledBusinessOutputCopies, restoreWorkspaceBusinessOutputs, verifyWorkspaceBusinessOutputs } from './business-build.mts'
import { readWorkspaceDescriptor } from '../../host/hep-context/contracts/workspace.ts'
import { assertPlatformInstallationGeneration } from '../../host/hep-context/contracts/installed-workspace-identity.ts'
import { assertDshNativePrebuilds } from '../../runtime/hep-business-runtime/adapter/dsh-native-prebuilds.mjs'
import { assertBundledManagerWorkspace, assertManagerWorkspaceHistory } from './manager-workspace-state.mts'
import type { FreshDatabaseReport } from './fresh-database.mts'
import { verifyPluginReleaseMedia } from '../../host/hep-context/contracts/plugin-release-media.ts'
import { assertPluginReleaseHistory, retainPluginReleaseMedia } from './plugin-release-media.mts'
import { installationRoots } from './installation-files.mts'
import { installationDiskBudget } from './installation-preflight.mts'
import { verifyDockerResourceFiles } from './docker-resources.mts'
import { runDockerProbe } from '../../host/hep-context/contracts/docker-probe.ts'

export interface InstallOptions {
  bundleRoot: string
  prefix: string
  dataRoot: string
  host?: string
  port?: number
  gatewayPort?: number
  publicUrl?: string
  skipImage: boolean
  skipPrepare: boolean
  start: boolean
  dryRun: boolean
  json: boolean
  deferLocator?: boolean
  deferTargetCleanup?: boolean
  freshWorkspaceId?: string
  initialRepositories?: BootstrapRepositories
  privateZipMedia?: string
  preserveFrom?: { prefix: string; dataRoot: string; managerHome?: string }
}

export interface InstallReport {
  status: 'planned' | 'installed' | 'updated' | 'rolled-back'
  prefix: string
  dataRoot: string
  installationRoot?: string
  managerHome?: string
  businessRoot?: string
  arch: string
  runtime: Record<string, string>
  warnings: string[]
  rewritten: string[]
  oldReferences: Array<{ file: string; pattern: string }>
  image?: { tag?: string; id?: string; loaded: boolean; reused?: boolean; selected?: boolean }
  browserTools?: { tag: string; id: string; loaded: boolean }
  database?: { location: 'local' | 'external'; status: { state: string }; address?: string; authorities?: FreshDatabaseReport }
  prepare: 'skipped' | 'ok'
  autostart: 'skipped' | 'enabled'
  readiness?: { pid: number; birth: string; url: string; service: string; checkedAt: string }
  pendingInstances: string[]
  sensitive: boolean
  backups?: { prefix: string; dataRoot: string; managerHome?: string; workspace?: string; database?: string }
  transaction?: { id: string; stage: string; sourceLayoutVersion: number; targetLayoutVersion: number }
  repositories?: Array<{ path: string; declared?: string; actual: string }>
  pluginRelease?: string
  storage?: ReturnType<typeof installationDiskBudget>
}

export type InstallCheckpoint = { phase: 'prepared' | 'database'; report: InstallReport; postgresImage?: string }
export type InstallProgress = { completed?: InstallCheckpoint; save(checkpoint: InstallCheckpoint): void }

function instanceNames(dataRoot: string): string[] {
  const root = workspaceLocalPath(dataRoot, 'instances')
  if (!existsSync(root)) return []
  return readdirSync(root).sort()
}

export function prepareInstalledFirewall(prefix: string, dataRoot: string): string[] {
  const platform = platformAddressFromEnvironment(dataRoot, loadEnvironment({ root: prefix }))
  const warnings = [prepareDeploymentFirewall(platform.host, [platform.port], dataRoot)]
  const path = join(dataRoot, 'config/business-access.json')
  if (!existsSync(path)) return warnings
  try {
    const access = JSON.parse(readFileSync(path, 'utf8'))
    if (access.enabled !== true) return warnings
    const { host = platform.host, port = DEFAULT_BUSINESS_GATEWAY_PORT } = access.gateway ?? {}
    if (typeof host !== 'string' || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error('业务网关监听配置无效')
    warnings.push(prepareDeploymentFirewall(host, [port], dataRoot))
  } catch { warnings.push('业务网关端口放行未完成，请核对网关配置和防火墙') }
  return warnings
}

function bundledDeployDirectory(bundleRoot: string, manifest: Manifest) {
  const deployLayout = programDeployLayout(join(bundleRoot, bundlePaths.program), true)
  if (manifest.package.deployLayout !== deployLayout
    || deployLayout && manifest.files.some(file => file.path.startsWith(`${bundlePaths.program}/${legacyDeployToolDirectory}/`))) {
    throw new Error('安装清单的部署工具布局与程序文件不一致')
  }
  if (manifest.package.cliLayout !== programCliLayout(join(bundleRoot, bundlePaths.program))) {
    throw new Error('安装清单的 CLI 布局与程序文件不一致')
  }
  return deployLayout ? deployToolDirectory : legacyDeployToolDirectory
}

function checkInstallTarget(bundleRoot: string, prefix: string, dataRoot: string, options: InstallOptions, manifest: Manifest, updating: boolean) {
  if (options.publicUrl && !options.host) throw new Error('--public-url 需要同时指定 --host')
  if (options.publicUrl) {
    if (new URL(options.publicUrl).hash) throw new Error('--public-url 不能包含片段')
    validatePlatformEntryUrl(manifest.data ? join(bundleRoot, bundlePaths.data) : dataRoot, options.publicUrl)
  }
  if (!updating && existsSync(prefix) && readdirSync(prefix).length > 0) throw new Error(`目标程序目录已存在且非空：${prefix}`)
  if (!updating && existsSync(dataRoot) && readdirSync(dataRoot).length > 0) throw new Error(`目标数据根已存在且非空：${dataRoot}`)
  if (prefix === dataRoot || prefix.startsWith(dataRoot + sep) || dataRoot.startsWith(prefix + sep)) throw new Error('程序目录和数据根必须相互独立')
  if ([prefix, dataRoot].some(root => bundleRoot === root || bundleRoot.startsWith(root + sep))) throw new Error('安装包解包目录必须位于程序和数据根之外')
}

export function inspectBundle(options: InstallOptions, updating = false) {
  const bundleRoot = resolve(options.bundleRoot)
  const prefix = resolve(options.prefix)
  const dataRoot = resolve(options.dataRoot)
  const manifest = readManifest(join(bundleRoot, bundlePaths.manifest))
  if (manifest.workspace) assertPlatformInstallationGeneration(manifest.installationGeneration)
  const hostArch = process.arch === 'arm64' ? 'arm64' : 'amd64'
  const nativeArch = !manifest.workspace && !['amd64', 'arm64'].includes(manifest.package.arch) ? hostArch : manifest.package.arch
  assertDshNativePrebuilds(join(bundleRoot, bundlePaths.offline, 'dsh'), nativeArch)
  verifyPluginReleaseMedia(join(bundleRoot, bundlePaths.offline), manifest.pluginMedia)
  const deployDirectory = bundledDeployDirectory(bundleRoot, manifest)
  const workspace = workspaceTargets(manifest, prefix, dataRoot)
  const repositories = inspectInstallationRepositories(bundleRoot, manifest, { prefix, dataRoot, workspaceRoot: workspace?.root })
  if (workspace) {
    assertRealInstallationDirectory(workspace.root, !updating)
    if (bundleRoot === workspace.root || bundleRoot.startsWith(workspace.root + sep)) throw new Error('安装包解包目录须在平台安装目录之外')
    assertBundledManagerWorkspace(bundleRoot)
    verifyPackagedBusinessLayout(join(bundleRoot, bundlePaths.business))
  }
  checkInstallTarget(bundleRoot, prefix, dataRoot, options, manifest, updating)
  const warnings: string[] = []
  if (manifest.package.arch !== hostArch) warnings.push(`安装清单架构为 ${manifest.package.arch}，当前主机为 ${process.arch}；使用包内实际运行时执行`)
  const report: InstallReport = {
    status: options.dryRun ? 'planned' : 'installed',
    prefix,
    dataRoot,
    ...(workspace && { installationRoot: workspace.root, managerHome: workspace.managerHome, businessRoot: workspace.business }),
    arch: manifest.package.arch,
    runtime: {},
    warnings,
    rewritten: [],
    oldReferences: [],
    image: manifest.image ? { tag: manifest.image.tag, id: manifest.image.id, loaded: false } : undefined,
    prepare: 'skipped',
    autostart: 'skipped',
    pendingInstances: [],
    sensitive: Boolean(manifest.data?.sensitive || manifest.sensitivePaths?.length),
  }
  if (manifest.data) {
    const sourceData = join(bundleRoot, bundlePaths.data)
    if (!existsSync(sourceData)) throw new Error(`安装包声明包含数据根，但缺少 ${bundlePaths.data}/ 目录`)
  }
  const managedRuntimeBundles = inspectManagedRuntimeLinks(join(bundleRoot, bundlePaths.data), manifest.managedRuntimeBundles)
  const businessArtifacts = inspectWorkspaceBusinessArtifacts(bundleRoot, manifest)
  return { manifest, report, nativeArch, deployDirectory, managedRuntimeBundles, repositories, frozenCompositions: inspectFrozenCompositions(bundleRoot, manifest),
    businessArtifacts, businessOutputs: verifyWorkspaceBusinessOutputs(bundleRoot, manifest, businessArtifacts) }
}

export function writeDeploymentLocator(dataRoot: string, managerDshHome: string) {
  const locator = workspaceLocator()
  atomicWrite(dirname(locator), locator, JSON.stringify({ assetRoot: dataRoot, managerDshHome }, null, 2) + '\n', 0o600)
}

function ensureInstallDocker(bundleRoot: string, deployPath: string) {
  let composeAvailable = false
  const bootstrap = join(deployPath, 'bootstrap-docker.sh')
  try {
    run('bash', [bootstrap, '--check-compose'])
    composeAvailable = true
  } catch { /* 由随包宿主资源补齐。 */ }
  const resources = join(bundleRoot, bundlePaths.hostResources)
  if ((!dockerAvailable() || !composeAvailable) && existsSync(resources)) {
    console.error('install: 正在使用随包资源准备 Docker 与 Compose')
    const result = spawnSync('bash', [bootstrap, resources], { stdio: installationStdio(installationProgressStdio()) })
    if (result.status !== 0) throw Error(`Docker 离线准备失败（退出码 ${result.status}），请核对包内 host-resources 和目标系统`)
  }
  if (!dockerAvailable()) throw Error('Docker 不可用。请启动 Docker 后重试，或显式使用 --skip-image')
}

type BundleInspection = ReturnType<typeof inspectBundle>
type InstallWorkspace = ReturnType<typeof workspaceTargets>
type PathMapping = { from: string; to: string }
type InstallContext = BundleInspection & {
  options: InstallOptions
  bundleRoot: string
  workspace: InstallWorkspace
  previousMappings: PathMapping[]
}

function retainInstalledDockerResources({ bundleRoot, manifest, report }: InstallContext) {
  const source = join(bundleRoot, bundlePaths.hostResources)
  const { arch } = manifest.package
  const { prefix, warnings } = report
  if (!lstatSync(source, { throwIfNoEntry: false })?.isDirectory()) return
  try { verifyDockerResourceFiles(source, arch) }
  catch (error) {
    warnings.push(`随包 Docker 资源未留存：${(error as Error).message}`)
    return
  }
  const target = workspaceLocalPath(prefix, 'docker-resources', arch)
  ensurePublicationParent(target, prefix)
  withPublicationScratch(prefix, scratch => {
    const staged = join(scratch, 'docker-resources')
    copyTree(source, staged)
    verifyDockerResourceFiles(staged, arch)
    rmSync(target, { recursive: true, force: true })
    renameSync(staged, target)
  })
}

function installBundledRuntime({ bundleRoot, manifest, options, report, deployDirectory }: InstallContext,
  runtime: ReturnType<typeof installRuntime>, entry: NonNullable<BundleInspection['manifest']['image']>, selectDefault: boolean) {
  const { prefix, dataRoot, warnings } = report
  console.error('install: 正在导入或复用随包标准 Runtime 镜像')
  ensureInstallDocker(bundleRoot, join(prefix, deployDirectory))
  const archive = join(bundleRoot, safeRelative(entry.archive))
  const { info, existing } = installImageArchive(archive, entry, manifest.workspace ? installImageProbe(dataRoot, runtime.env) : undefined)
  retainBundledPlatformArchive(dataRoot, archive, entry, manifest.files, options.privateZipMedia)
  const tag = info.repoTags?.find(tag => tag === entry.tag) ?? info.repoTags?.[0] ?? info.id
  if (entry.tag && tag !== entry.tag) warnings.push(`清单镜像标签 ${entry.tag} 与实际所选 ${tag} 不同；使用实际镜像 ${info.id}`)
  report.image = { tag, id: info.id, loaded: !existing, ...(existing ? { reused: true } : {}) }
  if (existing) warnings.push('复用主机上现有的所选 Runtime 镜像；未重复导入归档')
  if (selectDefault) {
    console.error('install: 正在将随包实际镜像设为新部署的默认 Runtime')
    const selection = JSON.parse(run(runtime.node, [join(prefix, deployDirectory, 'cli.mts'), 'runtime-image-select',
      '--program-root', prefix, '--data-root', dataRoot, '--image', info.id,
      ...(['amd64', 'arm64'].includes(info.arch ?? '') ? ['--arch', info.arch!] : []), '--json'], { env: runtime.env }))
    warnings.push(...(selection.warnings ?? []))
    report.image.selected = true
  }
}

function installImageProbe(dataRoot: string, env: NodeJS.ProcessEnv) {
  return (id: string) => runDockerProbe(dataRoot, ['--pull', 'never', '--network', 'none', '--read-only',
    '--entrypoint', '/bin/true', id], args => run('docker', args, { env, timeout: 30_000 }), env)
}

function installBundleImages(context: InstallContext, runtime: ReturnType<typeof installRuntime>) {
  const { bundleRoot, manifest, report, options } = context
  const { prefix, dataRoot, warnings } = report
  const skipImage = options.skipImage
  let postgresImage: string | undefined
  if (manifest.image && !skipImage) {
    installBundledRuntime(context, runtime, manifest.image, !options.preserveFrom)
  } else if (manifest.image && skipImage) {
    warnings.push('按要求跳过镜像导入')
  }
  if (manifest.browserTools && !skipImage) {
    report.browserTools = installBrowserTools(bundleRoot, prefix, manifest.package.arch, manifest.browserTools)
  }
  if (manifest.postgres && !skipImage) {
    const entry = manifest.postgres
    if (!entry.id || entry.arch !== manifest.package.arch || !/^sha256:[a-f0-9]{64}$/.test(entry.id)) {
      throw new Error('PostgreSQL 镜像清单缺少与安装包架构一致的身份')
    }
    const archive = join(bundleRoot, safeRelative(entry.archive))
    const { info: image } = installImageArchive(archive, entry, manifest.workspace ? installImageProbe(dataRoot, runtime.env) : undefined)
    if (image.id !== entry.id || image.arch !== entry.arch) throw new Error('PostgreSQL 离线镜像身份与清单不符')
    postgresImage = image.id
  }
  return postgresImage
}

function copyDeploymentSources({ workspace, bundleRoot, manifest, report, options }: InstallContext) {
  const { prefix, dataRoot } = report
  console.error('install: 正在安装程序、工作区和配置')
  if (workspace) {
    const sourceData = join(bundleRoot, bundlePaths.data)
    const split = dataRoot !== join(workspace.root, bundlePaths.data)
    const personal = options.preserveFrom && inspectPersonalWorktrees(options.preserveFrom.dataRoot)
    const packagedBusiness = join(bundleRoot, bundlePaths.business)
    copyTree(bundleRoot, workspace.root, source => source !== join(bundleRoot, bundlePaths.install)
      && !(split && source === sourceData) && !(personal && source.startsWith(packagedBusiness + sep)))
    if (split) copyTree(sourceData, dataRoot)
    for (const path of [prefix, dataRoot, workspace.managerHome, workspace.business]) {
      if (!lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`完整工作区缺少真实仓目录：${path}`)
      assertRealInstallationDirectory(path)
    }
  } else {
    copyTree(join(bundleRoot, bundlePaths.program), prefix)
    if (manifest.data) copyTree(join(bundleRoot, bundlePaths.data), dataRoot)
  }
}

function rewriteBundledPaths({ manifest, report, workspace }: InstallContext) {
  const { prefix, dataRoot, warnings } = report
  const source = manifest.source
  if (source.programRoot === prefix && source.dataRoot === dataRoot && source.home === userHome() && !source.managerDshHome) return
  const mappings = [{ from: source.home, to: userHome() }]
  if (source.programRoot) mappings.push({ from: source.programRoot, to: prefix })
  if (source.dataRoot) mappings.push({ from: source.dataRoot, to: dataRoot })
  if (source.managerDshHome) mappings.push({ from: source.managerDshHome, to: workspace?.managerHome ?? managerHome(dataRoot) })
  if (workspace && manifest.workspace) mappings.push({ from: manifest.workspace.sourceRoot, to: workspace.root })
  const changedMappings = mappings.filter(mapping => mapping.from !== mapping.to)
  const rewritten = rewriteKnownPaths(dataRoot, mappings)
  report.rewritten = rewritten.changed
  report.oldReferences = rewritten.oldReferences
  const remaining = scanKnownOldPaths(dataRoot, changedMappings.map(mapping => mapping.from), mappings.map(mapping => mapping.to))
  if (remaining.length) warnings.push(`数据根保留 ${remaining.length} 处旧来源路径；使用当前配置继续安装`)
  report.oldReferences.push(...remaining)
}

function prepareBundledData({ options, manifest, report, managedRuntimeBundles, frozenCompositions }: InstallContext) {
  const { prefix, dataRoot, warnings } = report
  let dataCheck: ReturnType<typeof inspectDataRoot> | undefined
  if (manifest.data) {
    restoreManagedRuntimeLinks(dataRoot, managedRuntimeBundles)
    restoreFrozenCompositions(dataRoot, frozenCompositions)
    initializeDeploymentInstanceState(dataRoot)
    dataCheck = inspectDataRoot(dataRoot)
    if (dataCheck.workspaceId && !options.preserveFrom) {
      const workspacePath = join(dataRoot, 'workspace.json')
      const descriptor = JSON.parse(readFileSync(workspacePath, 'utf8'))
      descriptor.id = dataCheck.workspaceId = options.freshWorkspaceId ?? `workspace-${randomUUID()}`
      descriptor.legacyRoots = []
      const mode = statSync(workspacePath).mode & 0o777
      atomicWrite(dataRoot, workspacePath, JSON.stringify(descriptor, null, 2) + '\n', mode)
    }
    if (dataCheck.missing.length) warnings.push(`数据根元信息缺失：${dataCheck.missing.join('、')}；继续采用当前内容`)
  }
  return dataCheck
}

function restorePreservedState({ options, manifest, report, bundleRoot, previousMappings }: InstallContext) {
  const { prefix, dataRoot } = report
  const source = options.preserveFrom
  if (!source) return
  // 现场运行数据随目标安装恢复，业务资产采用包内快照。
  const previousState = programStateSource(source.prefix)
  if (previousState) {
    const targetState = join(prefix, previousState.path)
    rmSync(targetState, { recursive: true, force: true })
    copyTree(previousState.source, targetState, previousState.filter)
  }
  copyDataState(source.dataRoot, dataRoot)
  if (manifest.runtime.knowledge?.path === `${bundlePaths.data}/${platformKnowledgeDirectory}/index.json`) {
    const destination = join(dataRoot, platformKnowledgeDirectory)
    rmSync(destination, { recursive: true, force: true })
    copyTree(join(bundleRoot, bundlePaths.data, platformKnowledgeDirectory), destination)
  }
  report.rewritten.push(...rewriteKnownPaths(dataRoot, previousMappings).changed)
  const workspacePath = join(dataRoot, 'workspace.json')
  const workspaceIdentity = JSON.parse(readFileSync(workspacePath, 'utf8'))
  const previous = JSON.parse(readFileSync(join(source.dataRoot, 'workspace.json'), 'utf8'))
  workspaceIdentity.id = previous.id
  workspaceIdentity.legacyRoots = [...new Set([...(workspaceIdentity.legacyRoots ?? []),
    ...(previous.legacyRoots ?? [])])].filter(path => path !== dataRoot)
  writeFileSync(workspacePath, JSON.stringify(workspaceIdentity, null, 2) + '\n')
}

function initializeInstallData({ bundleRoot, manifest, frozenCompositions, report, options }: InstallContext) {
  const { dataRoot } = report
  retainFrozenCompositionSources(dataRoot, frozenCompositions)
  const pluginRelease = retainPluginReleaseMedia(bundleRoot, dataRoot, manifest.pluginMedia)
  if (pluginRelease) report.pluginRelease = pluginRelease
  for (const extension of manifest.extensions ?? []) {
    const output = safeRelative(extension.output)
    if (!['.hep/state/build-cache/', '.hep/state/mcp/build-cache/'].some(root => output.startsWith(root))) throw new Error(`扩展 ${extension.id} 的制品不属于数据根构建缓存`)
    // 现场状态恢复会排除旧缓存，随后放回本包携带的扩展制品。
    copyTree(join(bundleRoot, bundlePaths.data, output), join(dataRoot, output))
  }
  if ((manifest.data || options.gatewayPort !== undefined) && initializeBusinessAccess(dataRoot, options.gatewayPort)) {
    report.rewritten.push(join(dataRoot, 'config', 'business-access.json'))
  }
  // 包内不含打包机的本地凭据；在现场状态恢复后补齐首次登录账号。
  initializeLocalAccount(dataRoot)
  report.pendingInstances = instanceNames(dataRoot)
}

function installRuntimeTools({ bundleRoot, manifest, nativeArch, report, workspace }: InstallContext) {
  const { prefix, dataRoot, warnings } = report
  console.error('install: 正在安装随包 Node、Python、Git 和 DSH')
  const runtime = installRuntime(bundleRoot, prefix, dataRoot, nativeArch)
  mkdirSync(workspaceLocalPath(prefix), { recursive: true })
  const data = manifest.data && { ...manifest.data, workspaceId: readWorkspaceDescriptor(dataRoot)?.id }
  atomicWrite(prefix, workspaceLocalPath(prefix, 'installation.json'), JSON.stringify({ ...manifest, data }) + '\n', 0o600)
  report.runtime = runtime.versions
  warnings.push(...runtime.warnings)

  const { env } = runtime
  if (workspace) env.HARNESS_BUSINESS_AGENTS_ROOT = workspace.business
  return runtime
}

function restorePlatformEnvironment({ options, report }: InstallContext) {
  const { prefix, dataRoot } = report
  const source = options.preserveFrom
  if (!source) return
  const previousEnvironment = platformEnvPath(source.prefix)
  if (existsSync(previousEnvironment)) copyTree(previousEnvironment, platformEnvPath(prefix))
  const state = readEnv(platformEnvPath(prefix), 'platform')
  const sourceRoot = source.dataRoot
  const entries = Object.entries(state).flatMap(([key, value]) => {
    if (typeof value !== 'string') return []
    const mapped = sourceRoot !== dataRoot && (value === sourceRoot || value.startsWith(sourceRoot + sep))
    return mapped ? [`${key}=${dataRoot + value.slice(sourceRoot.length)}`] : []
  })
  if (entries.length) setEnvironment({ root: prefix, entries })
}

function configurePlatformEnvironment(context: InstallContext) {
  const { options, report } = context
  const { prefix, dataRoot } = report
  restorePlatformEnvironment(context)
  const initialModel = existsSync(platformEnvPath(prefix)) ? undefined : readBusinessDefault(dataRoot, prefix).default
  ensurePlatformEnvironment(prefix, {
    ...(initialModel ? { HEP_LLM_PROVIDER: initialModel.provider, HEP_LLM_MODEL: initialModel.model,
      ...(initialModel.reasoningEffort ? { HEP_LLM_REASONING_EFFORT: initialModel.reasoningEffort } : {}) } : {}),
  })
  const addressSettings = [
    ...(options.host ? [`HEP_PLATFORM_HOST=${options.host}`] : []),
    ...(options.port !== undefined ? [`HEP_PLATFORM_PORT=${options.port}`] : []),
    ...(options.publicUrl ? [`HEP_PLATFORM_PUBLIC_URL=${options.publicUrl}`] : []),
  ]
  if (addressSettings.length) setEnvironment({ root: prefix, entries: addressSettings })
}

function restoreInstallationRepositories({ options, bundleRoot, manifest, report, workspace, previousMappings, businessArtifacts,
  businessOutputs, repositories }: InstallContext) {
  const { prefix, dataRoot, warnings } = report
  // HOME 状态枚举和整包恢复都使用已安装、已核验的随包 Git。
  if (workspace && options.preserveFrom?.managerHome) {
    copyManagerState(options.preserveFrom.managerHome, workspace.managerHome)
    report.rewritten.push(...rewriteKnownPaths(dataRoot, previousMappings, file => file.startsWith(workspace.managerHome + sep)).changed)
  }
  const personal = options.preserveFrom && inspectPersonalWorktrees(options.preserveFrom.dataRoot)
  report.repositories = repositories.inputs.filter(repo => !personal || repo.name !== 'business').map(repo => {
    const restored = restoreInstallationRepository(bundleRoot, repo, repositories.frozen, warnings)
    if (repo.name === 'control') assertManagerWorkspaceHistory(repo.path)
    return restored
  })
  if (workspace && options.preserveFrom) preserveInstallationDataOrigin(options.preserveFrom, dataRoot)
  if (personal && options.preserveFrom) {
    report.repositories.push(...(restorePersonalWorktrees(options.preserveFrom.dataRoot, dataRoot) ?? []))
    return
  }
  const business = workspace && report.repositories.find(repository => repository.path === workspace.business)
  const actual = business ? { ...manifest, workspace: { ...manifest.workspace!,
    repositories: manifest.workspace!.repositories.map(repository => repository.name === 'business' ? { ...repository, commit: business.actual } : repository),
  } } : manifest
  alignBusinessRepository(actual, prefix, dataRoot, options.initialRepositories)
  if (workspace) restoreWorkspaceBusinessArtifacts(workspace.business, dataRoot, businessArtifacts)
  if (business) {
    restoreWorkspaceBusinessOutputs(dataRoot, business.actual, businessOutputs, workspace!.business)
    removeInstalledBusinessOutputCopies(workspace!.business, businessOutputs)
  }
}

function prepareInstalledPlatform({ options, report, workspace }: InstallContext, env: NodeJS.ProcessEnv) {
  const { prefix, dataRoot, warnings } = report
  restrictManagerCredentialPermissions(workspace?.managerHome ?? managerHome(dataRoot))
  if (options.skipPrepare) {
    warnings.push('按要求跳过 prepare；平台 Profile 与运行链接尚未配置，不能直接启动')
  } else {
    console.error('install: 正在使用随包制品离线配置平台')
    const prepared = spawnSync(join(prefix, 'packages/tooling/hep-deploy/platform-support', 'dsh-platform'), ['prepare', '--offline', '--use-prebuilt'], {
      cwd: prefix,
      env,
      stdio: installationStdio(installationProgressStdio()),
    })
    if (prepared.status !== 0) throw new Error(`离线 prepare 失败（退出码 ${prepared.status}）`)
    report.prepare = 'ok'
  }
}

function initializeInstallDatabase({ options, deployDirectory, report, manifest }: InstallContext, env: NodeJS.ProcessEnv, postgresImage: string) {
  const { prefix, dataRoot, warnings } = report
  console.error('install: 正在启动并初始化工作区 PostgreSQL')
  try {
    const node = env.HEP_NODE ?? env.HARNESS_NODE ?? process.execPath
    const database: NonNullable<InstallReport['database']> = JSON.parse(run(node,
      [programDatabaseEntry(prefix), 'init', '--root', prefix, '--data-root', dataRoot,
        '--postgres-image', postgresImage, '--json'], { env }))
    report.database = database
    if (database.status.state !== 'ready') warnings.push('外部 PostgreSQL 尚未就绪；主平台可独立启动')
    if (manifest.data && !options.preserveFrom && database.location === 'local' && database.status.state === 'ready') {
      console.error('install: 正在核对并启用新工作区的实例、业务控制和评测数据库')
      const authorities: FreshDatabaseReport = JSON.parse(run(node,
        [join(prefix, deployDirectory, 'fresh-database.mts'), prefix, dataRoot, postgresImage], { env }))
      database.authorities = authorities
      if (authorities.status === 'requires-migration') {
        throw new Error('工作区不满足新装 PostgreSQL 启用条件，请核对数据根与数据库归属')
      }
    }
  } catch (error) {
    throw new Error('数据库初始化失败，已保留安装和数据库资源供重试：' + (error instanceof Error ? error.message : String(error)))
  }
}

export function recordInstalledResources(options: InstallOptions, report: InstallReport) {
  const { prefix, dataRoot } = report
  const installed = inspectDataRoot(dataRoot)
  if (!installed.workspaceId) return
  atomicWrite(prefix, workspaceLocalPath(prefix, 'installation-resources.json'), JSON.stringify({
    schemaVersion: 1, observedAt: new Date().toISOString(), workspaceId: installed.workspaceId,
    installation: [prefix, dataRoot], dockerLabel: `io.hep.workspace=${installed.workspaceId}`,
    autostart: report.autostart, locator: options.deferLocator ? undefined : workspaceLocator(),
    firewallLedger: deploymentFirewallPath(dataRoot), imageId: report.image?.id,
  }, null, 2) + '\n', 0o600)
}

function previousInstallationPaths(options: InstallOptions, { prefix, dataRoot }: InstallReport, workspace: InstallWorkspace): PathMapping[] {
  if (!options.preserveFrom) return []
  return [
    { from: options.preserveFrom.prefix, to: prefix },
    { from: options.preserveFrom.dataRoot, to: dataRoot },
    { from: options.preserveFrom.managerHome ?? managerHome(options.preserveFrom.dataRoot), to: workspace?.managerHome ?? managerHome(dataRoot) },
  ]
}

function withInstalledTools<T>(env: NodeJS.ProcessEnv, use: () => T) {
  const previousPath = process.env.PATH
  process.env.PATH = env.PATH
  try { return use() } finally { process.env.PATH = previousPath }
}

function prepareInstallation(context: InstallContext, runtime: ReturnType<typeof installRuntime>, workspaceId?: string) {
  const { env } = runtime
  configurePlatformEnvironment(context)
  restoreInstallationRepositories(context)
  const postgresImage = installBundleImages(context, runtime)
  retainInstalledDockerResources(context)
  prepareInstalledPlatform(context, env)
  if (workspaceId && !context.options.deferLocator) {
    const home = context.workspace?.managerHome ?? env.HARNESS_MANAGER_DSH_HOME!
    mkdirSync(home, { recursive: true, mode: 0o700 })
    writeDeploymentLocator(context.report.dataRoot, home)
  }
  return postgresImage
}

function prepareInstallationFiles(context: InstallContext, storage: InstallReport['storage']) {
  const { options, workspace, report } = context
  const { prefix, dataRoot } = report
  report.storage = storage
  const targets = (workspace ? [workspace.root] : [prefix, dataRoot]).map(path => ({ path, existed: existsSync(path) }))
  try {
    copyDeploymentSources(context)
    const data = prepareBundledData(context)
    rewriteBundledPaths(context)
    restorePreservedState(context)
    initializeInstallData(context)
    const runtime = installRuntimeTools(context)
    const postgresImage = withInstalledTools(runtime.env, () => prepareInstallation(context, runtime, data?.workspaceId))
    return { env: runtime.env, postgresImage }
  } catch (error) {
    if (options.deferTargetCleanup) throw error
    for (const target of targets) {
      rmSync(target.path, { recursive: true, force: true })
      if (target.existed) mkdirSync(target.path, { recursive: true })
    }
    throw error
  }
}

export function install(options: InstallOptions, progress?: InstallProgress): InstallReport {
  console.error('install: 正在核对安装包文件与目标架构')
  const completed = progress?.completed
  const inspection = inspectBundle(options, Boolean(completed))
  const { manifest, report } = inspection
  const { prefix, dataRoot } = report
  assertPluginReleaseHistory(options.preserveFrom?.dataRoot ?? dataRoot, manifest.pluginMedia)
  const bundleRoot = resolve(options.bundleRoot)
  const workspace = workspaceTargets(manifest, prefix, dataRoot)
  if (!completed) {
    report.storage = installationDiskBudget(installationRoots(prefix, dataRoot, workspace?.root), { ...options, bundleRoot }, manifest,
      { preserveFrom: options.preserveFrom })
  } else {
    Object.assign(report, structuredClone(completed.report))
    if (options.dryRun) report.status = 'planned'
  }
  if (options.dryRun) return report
  const previousMappings = previousInstallationPaths(options, report, workspace)
  const context = { ...inspection, options, bundleRoot, workspace, previousMappings }
  const { env, postgresImage } = completed ? {
    env: installedRuntimeEnvironment(prefix, dataRoot),
    postgresImage: completed.postgresImage,
  } : prepareInstallationFiles(context, report.storage)
  if (workspace) env.HARNESS_BUSINESS_AGENTS_ROOT = workspace.business
  if (!completed) progress?.save({ phase: 'prepared', report, postgresImage })
  if (completed?.phase !== 'database') {
    if (postgresImage) withInstalledTools(env, () => initializeInstallDatabase(context, env, postgresImage))
    progress?.save({ phase: 'database', report, postgresImage })
  }
  if (manifest.data && !options.start) recordInstalledResources(options, report)
  return report
}
