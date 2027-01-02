import { platformBuildVersion, platformInstallationGeneration } from '../../host/hep-context/contracts/installed-workspace-identity.ts'
import { retiredAgentRegistryPath, userHome, workspaceLocalPath } from '../../host/hep-context/contracts/paths.ts'
import { requireLayout, requirePlatformLayout } from '../../host/hep-context/contracts/directory-layout.ts'
import { assertPackagedNativePnpm } from './build/build-env.mts'
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { archiveOutputScratch, bundledGlibcWarnings, copyTree, isGlibcLibrary, publishArchive, removeTree, run, safeRelative, zipCreate, writeZipInstaller, tarList } from './fsutil.mts'
import { collectEntries, sha256File, writeManifest, type Arch, type Manifest, type RuntimeEntry } from './manifest.mts'
import { assertGitBundle, collectSystemGit } from './git.mts'
import { verifyDockerResourceFiles } from './docker-resources.mts'
import { expectedImage, inspectImage, inspectImageArchive, saveImage, verifyImageInfo } from './image.mts'
import { inspectDataRoot } from './data.mts'
import { snapshotRepository, repositorySnapshotPolicy } from './repository.mts'
import { collectPlatformKnowledge } from './knowledge/platform.mts'
import { copyDataState, deploymentInstanceStatePaths, initializeDeploymentInstanceState, platformHostStatePaths, retiredDataStatePaths } from './state.mts'
import { managerHome } from '../../host/hep-context/contracts/manager-home.ts'
import { legacyManagementHostBundle, managementHostBundle, managementHostBundleInputs, managementHostLink } from './profile/management-host-bundle.mts'
import { packWorkspace } from './workspace.mts'
import { businessArtifactStoreDirectory } from './agent/artifact-groups.mts'
import { managedProjectionDirectory } from '../../runtime/hep-business-runtime/adapter/managed-artifacts.mts'
import { stageManagedRuntimeLinks } from '../../runtime/hep-business-runtime/adapter/runtime-bundle.mts'
import { installedBusinessBuildDirectory } from './business-build.mts'
import { compileProgramArtifacts } from './compiled-artifacts.mts'
import { assertStandardRuntimeDependencies, type PackagedDependencySources } from './agent/dependencies.mts'
import { assertStandardRuntimeImage } from './standard-runtime.mts'
import { assertDshNativePrebuilds } from '../../runtime/hep-business-runtime/adapter/dsh-native-prebuilds.mjs'
import { runtimeArchiveName } from './runtime-bundle.mts'
import { bundlePaths, deployToolDirectoryForManifest, programCliLayout, programDeployLayout } from './bundle-layout.mts'
import { copyPostgresImage } from './postgres-image.mts'
import { copyBrowserTools } from './browser-image.mts'
import { assertOfflineManagerProfileDependencies, assertOfflineProgramDependencies, managerProfileAssets, managerProfileProject,
  managerSkillProject, offlineManagerSkillModules, programDependencyProjects } from './program-dependencies.mts'
import { frozenCompositionSourceDirectory } from '../../host/hep-mcp/contracts/lfx-source-lock.ts'
import { lfxHistoricalRuntimePath, lfxRuntimeDirectory, lfxRuntimeResourcePath } from '../../host/hep-mcp/contracts/lfx-runtime-layout.ts'
import { assertBundledManagerWorkspace } from './manager-workspace-state.mts'
import { COMPOSITION_SERVICE_ID } from '../../host/hep-mcp/contracts/connections.ts'
import { decode } from '../../host/hep-mcp/contracts/configuration-codec.ts'
import { nativePlugins, programToolPackages } from '../../host/hep-context/contracts/plugin-catalog.ts'
import { linkNativeManagementPackagePeers } from './profile/native-package-links.mts'
import { allocatePlatformPackageScratch } from './dsh/scratch.mts'
import { platformPackageDirectory } from './layout/temporary-gc.mts'
import { stagePluginReleaseMedia } from './plugin-release-media.mts'
import { pluginRuntimePins } from '../../host/hep-context/contracts/plugin-release-media.ts'

export interface PackOptions {
  programRoot: string
  out: string
  dataRoot?: string
  assetsDir?: string
  artifactsDir?: string
  knowledgeDir?: string
  pluginPublicationSnapshot?: string
  imageArchive?: string
  imageTag?: string
  imageId?: string
  imageFingerprint?: string
  imageArchiveSha256?: string
  includeImage: boolean
  includeData: boolean
  allowDirty: boolean
  includeWorkingTree?: boolean
  keepStaging: boolean
  arch: Arch
}

export function loadPackFrozenCompositions(program: string, directory = deployToolDirectoryForManifest({ schemaVersion: 1,
  package: { deployLayout: programDeployLayout(program, true) } })) {
  linkNativeManagementPackagePeers(program)
  const require = createRequire(join(program, 'package.json'))
  return require(join(program, directory, 'frozen-compositions.mts')) as typeof import('./frozen-compositions.mts')
}

function commitOf(programRoot: string): { commit: string; dirty: boolean } {
  try {
    const commit = run('git', ['-C', programRoot, 'rev-parse', 'HEAD']).trim()
    const dirty = run('git', ['-C', programRoot, 'status', '--porcelain']).trim().length > 0
    return { commit, dirty }
  } catch {
    return { commit: 'unknown', dirty: true }
  }
}

function releaseWarnings(programRoot: string, programCommit: string, dirty: boolean,
                         dataRepository?: ReturnType<typeof snapshotRepository>,
                         workspace?: Manifest['workspace']): string[] {
  const warnings: string[] = []
  if (dirty) warnings.push('程序仓工作树存在未提交改动；manifest 记录 HEAD 快照和 dirty=true')
  if (dataRepository?.dirty) warnings.push('数据仓工作树存在未提交改动；manifest 记录数据仓 dirty=true')
  for (const repository of workspace?.repositories ?? []) {
    if (repository.dirty) warnings.push(`工作区仓库 ${repository.name} 存在未提交改动；仅记录 dirty，不阻止打包`)
  }
  const root = dirname(programRoot)
  const layout = existsSync(join(root, '.hep/sources.json')) ? '.hep' : '.hep-lab'
  const lockPath = join(root, layout, 'workspace.lock.yaml')
  if (!existsSync(lockPath)) return warnings
  try {
    const load = createRequire(join(programRoot, 'packages/tooling/hep-deploy/platform-support/plugin/package.json'))('js-yaml').load as (text: string) => unknown
    const lock = load(readFileSync(lockPath, 'utf8')) as { repositories?: Record<string, { commit?: string }> }
    const sources: Record<string, string | undefined> = {
      workspace: workspace?.repositories.find(item => item.name === 'control')?.commit,
      platform: programCommit,
      data: dataRepository?.commit,
      platform_manager_dsh_home: workspace?.repositories.find(item => item.name === 'manager-home')?.commit,
      business_agents: workspace?.repositories.find(item => item.name === 'business')?.commit,
    }
    for (const [name, expected] of Object.entries(lock.repositories ?? {})) {
      const actual = sources[name]
      if (typeof expected?.commit === 'string' && actual && expected.commit !== actual) {
        warnings.push(`workspace lock 的 ${name}=${expected.commit} 与实际 ${actual} 不同；仅记录 warning`)
      }
    }
  } catch (error) {
    warnings.push(`workspace lock 无法读取（${error instanceof Error ? error.message : String(error)}）；仅记录 warning`)
  }
  return warnings
}

function copyAsset(source: string, target: string): void {
  mkdirSync(dirname(target), { recursive: true })
  // 打包暂存只读；同一文件系统复用离线资源的 inode，避免重复复制大安装树。
  if (statSync(source).dev === statSync(dirname(target)).dev) {
    try { run('/bin/cp', ['-al', '--', source, target], { timeout: 0 }); return }
    catch { removeTree(target) }
  }
  copyTree(source, target)
}

export function copyProgram(programRoot: string, staging: string, assetsDir?: string, workingTree = false): ReturnType<typeof snapshotRepository> {
  const target = join(staging, bundlePaths.program)
  const runtimeDirectories = workingTree
    ? [managementHostBundle, ...nativePlugins(programRoot), ...programToolPackages(programRoot)].map(pkg => pkg.directory + '/') : []
  const repository = snapshotRepository(programRoot, target, join(staging, bundlePaths.repositories, 'program.bundle'), {
    workingTree,
    runtimeFile: file => /^(?:apps\/(?:cli|web\/dsh-adapter)\/|scripts\/test\/|packages\/(?:tooling\/hep-deploy\/platform-support|runtime\/hep-business-runtime\/adapter|host\/hep-compute-variants\/tools)\/)/.test(file)
      || file === 'package.json' || file === 'pnpm-workspace.yaml'
      || /^tsconfig\.(?:base|types|platform)\.json$/.test(file) || file === 'scripts/check/types/js-yaml.d.ts'
      || runtimeDirectories.some(directory => file.startsWith(directory)),
  })
  managementHostBundleInputs(target)
  removeTree(join(target, '.git'))
  if (lfxRuntimeDirectory(target) === join(target, lfxRuntimeResourcePath)) removeTree(join(target, lfxHistoricalRuntimePath))
  // 标准镜像指纹包含已编译的 Web 文件集；Git 快照不包含这些生成文件。
  const web = join(programRoot, 'apps/web/dsh-adapter/lib')
  if (existsSync(web)) copyTree(web, join(target, 'apps/web/dsh-adapter/lib'))
  if (assetsDir) {
    const prepared = join(assetsDir, 'program')
    assertOfflineProgramDependencies(target, prepared)
    for (const directory of programDependencyProjects) {
      copyAsset(realpathSync(join(prepared, directory, 'node_modules')), join(target, directory, 'node_modules'))
    }
    assertOfflineProgramDependencies(target, target)
  }
  return repository
}

function assertPackagedMcpGroups(path: string): void {
  if (!existsSync(path)) return
  let document: { schemaVersion?: number } | null
  try { document = JSON.parse(readFileSync(path, 'utf8')) }
  catch { throw new Error('安装包 MCP 配置 mcp/manager.json 无法读取或 JSON 无效') }
  if (document?.schemaVersion !== 2) return
  const { groups, servers } = decode(document)
  const ids = new Set([COMPOSITION_SERVICE_ID, ...servers.map(server => server.id)])
  for (const group of groups) {
    for (const { serverId } of group.members) {
      if (!ids.has(serverId)) throw new Error(`安装包 MCP 配置 mcp/manager.json 中分组 ${group.id} 引用了缺失的服务器 ${serverId}`)
    }
  }
}

function copyManagerProfileModules(home: string, assets: string): void {
  const target = join(home, managerProfileProject)
  const manifest = join(target, 'package.json')
  if (!existsSync(manifest)) return
  const metadata = JSON.parse(readFileSync(manifest, 'utf8'))
  const optional = metadata.optionalDependencies ?? {}
  const required = Object.keys(metadata.dependencies ?? {}).filter(name => !Object.hasOwn(optional, name))
  const prepared = join(assets, managerProfileAssets), modules = join(prepared, 'node_modules')
  if (!required.length && !Object.keys(optional).some(name => existsSync(join(modules, safeRelative(name), 'package.json')))) return
  assertOfflineManagerProfileDependencies(home, assets)
  if (!existsSync(join(target, 'pnpm-lock.yaml'))) {
    for (const name of ['package.json', 'pnpm-lock.yaml']) {
      const frozen = join(target, name), resource = join(prepared, name)
      if (!existsSync(frozen) || !existsSync(resource) || !readFileSync(frozen).equals(readFileSync(resource))) {
        console.warn(`pack warning: 管理助手插件离线资源与当前配置不同：${resource}；保留已冻结配置`)
      }
    }
    for (const name of [...required, ...Object.keys(optional)]) {
      if (!existsSync(join(modules, safeRelative(name), 'package.json'))) {
        console.warn(`pack warning: 离线资源未登记管理助手插件依赖：${name}`)
      }
    }
  }
  copyAsset(modules, join(target, 'node_modules'))
}

function checkPackagedManagementHost(staging: string, home: string, versioned: boolean) {
  const manifest = join(home, managerProfileProject, 'package.json')
  const source = existsSync(manifest) ? readFileSync(manifest, 'utf8') : undefined
  const bundles = source && JSON.parse(source)?.dsh?.profile?.bundles
  if (versioned || Array.isArray(bundles) && bundles.some(name => name === managementHostBundle.package || name === legacyManagementHostBundle.package)) {
    managementHostLink(join(staging, bundlePaths.program), source, false)
  }
}

function copyData(dataRoot: string, staging: string, assets: string, workingTree = false, externalHome = false): ReturnType<typeof snapshotRepository> {
  const target = join(staging, bundlePaths.data)
  const repository = snapshotRepository(dataRoot, target, join(staging, bundlePaths.repositories, 'data.bundle'), { workingTree })
  const archivedData = ['.hep/state/artifacts/retained', '.hep/state/artifacts/research']
  const retired = [retiredAgentRegistryPath, ...archivedData, ...retiredDataStatePaths]
  if (retired.some(path => lstatSync(join(target, path), { throwIfNoEntry: false }))
    || run('git', ['-C', target, 'ls-tree', 'HEAD', '--', ...retired]).trim()) {
    throw Error('当前平台包不得携带退役的业务登记、历史研究数据或旧状态目录')
  }
  removeTree(join(target, '.git'))
  // 新安装通过随包镜像初始化自己的 PostgreSQL，不继承源主机的连接、凭据或项目身份。
  copyDataState(dataRoot, target, ['.hep/state/postgres', '.hep/state/asset-dependencies', '.hep/state/artifacts/agent-deployments', frozenCompositionSourceDirectory,
    '.hep/state/backups', '.hep/state/evaluation-jobs', '.hep/state/evaluation-staging', '.hep/state/artifacts/evaluation',
    '.hep/state/instance-operations', ...platformHostStatePaths, ...archivedData,
    dirname(managedProjectionDirectory), installedBusinessBuildDirectory,
    ...(externalHome ? [businessArtifactStoreDirectory] : []),
    ...deploymentInstanceStatePaths], true)
  assertPackagedMcpGroups(join(target, 'mcp/manager.json'))
  if (!externalHome) throw new Error('完整平台包需要集成工作区及已登记的管理助手 HOME')
  const targetHome = join(staging, bundlePaths.managerHome)
  checkPackagedManagementHost(staging, targetHome, externalHome)
  initializeDeploymentInstanceState(target)
  for (const path of [join(target, 'mcp/manager.json'), join(staging, bundlePaths.repositories, 'data.bundle')]) {
    if (existsSync(path)) chmodSync(path, 0o600)
  }
  const skillModules = offlineManagerSkillModules(targetHome, assets)
  if (skillModules) copyAsset(skillModules, join(targetHome, managerSkillProject, 'node_modules'))
  copyManagerProfileModules(targetHome, assets)
  // prepare 在目标机重建平台链接。
  for (const bundle of [legacyManagementHostBundle, managementHostBundle]) {
    removeTree(join(targetHome, managerProfileProject, 'node_modules', bundle.package))
  }
  return repository
}

function packagingRuntimeArchive(options: PackOptions) {
  const path = options.imageArchive ? resolve(options.imageArchive) : undefined
  if (path && !existsSync(path)) throw Error(`镜像归档不存在：${path}`)
  const archive = path && realpathSync(path)
  if (archive && !statSync(archive).isFile()) throw Error(`镜像归档必须是普通文件：${archive}`)
  if (options.imageArchiveSha256 && (!options.imageId || !archive || sha256File(archive) !== options.imageArchiveSha256)) {
    throw Error('平台包须使用锁定的标准 Runtime 归档')
  }
  return archive
}

function copyRuntimeArchive(archive: string, target: string, id: string, arch: PackOptions['arch'], expected?: string) {
  const original = sha256File(archive)
  copyAsset(archive, target)
  const copied = inspectImageArchive(target, '', arch)
  if (copied.id !== id || sha256File(target) !== original || (expected && original !== expected)) {
    throw Error('镜像归档复制期间身份或内容发生变化')
  }
}

function copyImage(options: PackOptions, staging: string, packagedSources?: PackagedDependencySources,
  publishedRuntime?: Record<string, string>): Manifest['image'] {
  if (!options.includeImage) return undefined
  const archive = packagingRuntimeArchive(options)
  const stagedProgram = join(staging, bundlePaths.program)
  const audit = assertStandardRuntimeImage(stagedProgram, options.dataRoot, options.arch, {
    archive, id: options.imageId, tag: options.imageTag, packagedSources, publishedRuntime,
  })
  writeFileSync(join(staging, 'runtime-dependencies.validation.json'), JSON.stringify(audit, null, 2) + '\n')
  const target = join(staging, bundlePaths.images)
  mkdirSync(target, { recursive: true })
  const reference = options.imageId ?? options.imageTag ?? (archive ? '' : expectedImage(stagedProgram, options.arch).tag)
  const info = archive ? inspectImageArchive(archive, options.imageTag ?? reference, options.arch) : inspectImage(reference)
  const problems = verifyImageInfo(info, { id: options.imageId, arch: options.arch, fingerprint: options.imageFingerprint })
  if (problems.length) throw new Error(problems.join('；'))
  const archiveName = options.imageArchiveSha256 ? runtimeArchiveName
    : basename(options.imageArchive || `${reference.replace(/[^A-Za-z0-9_.-]+/g, '_')}.tar`)
  if (archive) copyRuntimeArchive(archive, join(target, archiveName), info.id, options.arch, options.imageArchiveSha256)
  else saveImage(info.id, join(target, archiveName))
  return {
    tag: info.repoTags?.find(name => name === options.imageTag) ?? info.repoTags?.[0] ?? info.id,
    id: info.id,
    fingerprint: info.labels?.['org.harness-engineering-platform.dsh.image-build-fingerprint'],
    arch: info.arch as Arch | undefined,
    archive: `${bundlePaths.images}/${archiveName}`,
  }
}

function warnBundledPythonLibraries(source: string): void {
  for (const warning of bundledGlibcWarnings(source)) console.warn(`pack warning: ${warning}`)
  for (const archive of readdirSync(source).filter(name => name.endsWith('.tar.gz'))) {
    const bundled = tarList(join(source, archive)).find(isGlibcLibrary)
    if (bundled) console.warn(`pack warning: Python 离线归档包含 glibc 或动态加载器：${bundled}`)
  }
}

function stageOfflineGit(source: string, target: string, arch: Arch): RuntimeEntry {
  const path = `${bundlePaths.offline}/git`
  const hostArch = process.arch === 'arm64' ? 'arm64' : 'amd64'
  if (!existsSync(source)) {
    if (arch !== hostArch) throw new Error('跨架构打包必须提供目标架构的 git 离线资源')
    const collected = collectSystemGit(target)
    return { path, version: collected.version, source: collected.source }
  }

  assertGitBundle(source)
  copyAsset(source, target)
  let version = 'unknown'
  if (arch === hostArch) {
    try { version = run(join(target, 'git'), ['--version']).trim() }
    catch (error) { console.warn(`pack warning: Git 版本信息不可读取：${error instanceof Error ? error.message : String(error)}`) }
  }
  return { path, version, source: 'bundle' }
}

function stageOfflineRuntime(assetsDir: string, staging: string, arch: Arch): Record<string, RuntimeEntry> {
  const offline = join(staging, bundlePaths.offline)
  mkdirSync(offline, { recursive: true })
  const runtime: Record<string, RuntimeEntry> = {}
  console.error('pack: 正在收集目标架构离线资源')
  for (const name of ['node', 'pnpm', 'python', 'dsh', 'standard-node']) {
    const source = join(assetsDir, name)
    if (!existsSync(source)) continue
    if (name === 'python') warnBundledPythonLibraries(source)
    copyAsset(source, join(offline, name))
    runtime[name] = { path: `${bundlePaths.offline}/${name}` }
  }
  if (!existsSync(join(offline, 'node'))) throw new Error('安装包缺少离线 Node 资源：--assets-dir offline/node')
  if (!existsSync(join(offline, 'pnpm'))) throw new Error('安装包缺少离线 pnpm 资源：--assets-dir offline/pnpm')

  runtime.git = stageOfflineGit(join(assetsDir, 'git'), join(offline, 'git'), arch)
  for (const name of ['python', 'dsh']) if (!existsSync(join(offline, name))) throw new Error(`安装包缺少离线 ${name} 资源`)
  assertDshNativePrebuilds(join(offline, 'dsh'), arch)
  if (!existsSync(join(offline, 'standard-node/node_modules'))) throw new Error('安装包缺少标准 Runtime 的 Node 依赖与类型，请通过统一打包入口重新准备')
  return runtime
}

function stagePackageSources(options: PackOptions, staging: string, programRoot: string, assetsDir: string, dataRoot?: string) {
  console.error('pack: 正在生成程序和数据仓库快照')
  const programRepository = copyProgram(programRoot, staging, assetsDir, options.includeWorkingTree)
  const stagedProgram = join(staging, bundlePaths.program)
  const cliLayout = programCliLayout(stagedProgram)
  const deployLayout = programDeployLayout(stagedProgram, !options.includeWorkingTree)
  const deployDirectory = deployToolDirectoryForManifest({ schemaVersion: 1, package: { deployLayout } })
  assertPackagedNativePnpm(stagedProgram, join(staging, bundlePaths.offline, 'pnpm'))
  const browserTools = options.includeImage ? copyBrowserTools(staging, options.arch) : undefined
  const version = platformBuildVersion(programRepository.commit)
  copyTree(join(stagedProgram, deployDirectory, 'install.sh'), join(staging, bundlePaths.install, 'install.sh'))
  const workspace = dataRoot ? packWorkspace(programRoot, dataRoot, staging, options.includeWorkingTree, Boolean(options.pluginPublicationSnapshot)) : undefined
  const pluginMedia = stagePluginReleaseMedia(staging, options.pluginPublicationSnapshot)
  const frozen = dataRoot ? loadPackFrozenCompositions(stagedProgram, deployDirectory) : undefined
  let dataRepository: ReturnType<typeof snapshotRepository> | undefined
  let knowledge: ReturnType<typeof collectPlatformKnowledge> | undefined
  if (dataRoot && frozen) {
    dataRepository = copyData(dataRoot, staging, assetsDir, options.includeWorkingTree, Boolean(workspace))
    frozen.materializeFrozenCompositionSources(join(staging, bundlePaths.data), dataRoot, options.artifactsDir)
    knowledge = collectPlatformKnowledge(staging, options.knowledgeDir ?? join(assetsDir, 'knowledge'))
  }
  console.error('pack: 正在打包机编译已冻结的程序快照')
  const extensions = compileProgramArtifacts(stagedProgram, dataRoot ? join(staging, bundlePaths.data) : undefined)
  const frozenCompositions = frozen?.publishFrozenCompositions(staging) ?? []
  // 构建器在包的暂存程序树中分配工作目录。发布前收回这些暂存文件。
  removeTree(join(stagedProgram, '.tmp'))
  return { programRepository, dataRepository, version, cliLayout, deployLayout, workspace, browserTools, knowledge, extensions, frozenCompositions, pluginMedia }
}

function inspectPackData(dataRoot: string | undefined) {
  if (!dataRoot) return undefined
  const dataCheck = inspectDataRoot(dataRoot)
  if (dataCheck.missing.length) console.warn(`pack warning: 数据根元信息缺失：${dataCheck.missing.join('、')}；继续采用当前内容`)
  return dataCheck
}

function stagePackageImages(options: PackOptions, staging: string, programRoot: string, assetsDir: string,
  { workspace, pluginMedia }: Pick<Manifest, 'workspace' | 'pluginMedia'>) {
  const business = workspace?.repositories.find(repo => repo.name === 'business')
  const packaged = business ? { root: staging, gitRepository: business.source } : undefined
  if (!options.includeImage && options.includeData && options.dataRoot) {
    assertStandardRuntimeDependencies(join(staging, bundlePaths.program), options.dataRoot, { arch: options.arch, packagedSources: packaged })
  }
  console.error('pack: 正在核对并收集标准 Runtime 镜像')
  const image = copyImage(options, staging, packaged, pluginMedia && pluginRuntimePins(pluginMedia.packages))
  const postgres = options.includeImage ? copyPostgresImage(staging, options.arch, assetsDir) : undefined
  const hostResources = workspaceLocalPath(programRoot, 'docker-resources', options.arch)
  try { verifyDockerResourceFiles(hostResources, options.arch) }
  catch (error) { console.warn(`pack warning: ${error instanceof Error ? error.message : String(error)}`) }
  copyTree(hostResources, join(staging, bundlePaths.hostResources))
  return { image, postgres }
}

function archiveEntries(staging: string) {
  console.error('pack: 正在计算文件清单与摘要；大量依赖文件可能耗时较长')
  const files = collectEntries(staging)
  for (const file of files) {
    if (file.type !== 'symlink') continue
    const target = file.target ?? ''
    const path = relative(staging, resolve(dirname(join(staging, file.path)), target))
    if (!target || isAbsolute(target) || path === '..' || path.startsWith('../')) throw new Error(`ZIP 链接目标位于包外：${file.path}`)
  }
  return files
}

function platformArchiveManifest(options: PackOptions, input: {
  staging: string
  programRoot: string
  dataRoot?: string
  dataCheck: ReturnType<typeof inspectPackData>
  sources: ReturnType<typeof stagePackageSources>
  images: ReturnType<typeof stagePackageImages>
  runtime: Record<string, RuntimeEntry>
  warnings: string[]
}): Manifest {
  const { staging, programRoot, dataRoot, dataCheck, sources, images, runtime, warnings } = input
  const { programRepository, dataRepository, version, cliLayout, deployLayout, workspace, browserTools, extensions, frozenCompositions, pluginMedia } = sources
  const { commit, dirty } = programRepository
  if (workspace) assertBundledManagerWorkspace(staging)
  const managedRuntimeBundles = dataRoot ? stageManagedRuntimeLinks(join(staging, bundlePaths.data)) : []
  const files = archiveEntries(staging)
  return {
    schemaVersion: 1,
    gitSnapshotPolicy: repositorySnapshotPolicy,
    ...(workspace?.directoryLayoutVersion === 3 && { installationGeneration: platformInstallationGeneration }),
    package: {
      name: `harness-engineering-platform-${version}-${commit.slice(0, 12)}-${options.arch}`,
      version,
      commit,
      actual_commit: commit,
      branch: programRepository.branch,
      dirty,
      warnings,
      snapshot: options.includeWorkingTree ? 'working-tree' : 'HEAD',
      ...(cliLayout ? { cliLayout } : {}),
      ...(deployLayout ? { deployLayout } : {}),
      arch: options.arch,
      createdAt: new Date().toISOString(),
    },
    source: {
      home: userHome(),
      programRoot,
      dataRoot,
      managerDshHome: dataRoot ? managerHome(dataRoot) : undefined,
      programOrigin: programRepository.origin,
      dataOrigin: dataRepository?.origin,
    },
    files,
    workspace,
    runtime,
    extensions,
    ...(pluginMedia && { pluginMedia }),
    ...(frozenCompositions.length ? { frozenCompositions } : {}),
    ...(managedRuntimeBundles.length ? { managedRuntimeBundles } : {}),
    image: images.image,
    browserTools,
    postgres: images.postgres,
    data: dataRoot && dataCheck ? { commit: dataRepository?.commit, branch: dataRepository?.branch, dirty: dataRepository?.dirty, sensitive: true, workspaceId: dataCheck.workspaceId, skills: dataCheck.skills } : undefined,
    sensitivePaths: options.includeData ? [`${bundlePaths.data}/.hep/state`, `${bundlePaths.data}/mcp/manager.json`,
      `${bundlePaths.repositories}/data.bundle`, ...(workspace ? [bundlePaths.managerHome] : [])] : undefined,
  }
}

function writePlatformArchive(out: string, staging: string, manifest: Manifest) {
  writeManifest(join(staging, bundlePaths.manifest), manifest)
  const archive = join(out, `${manifest.package.name}.zip`)
  const output = archiveOutputScratch(dirname(staging), out)
  const staged = join(output.path, 'platform.zip')
  console.error('pack: 正在压缩安装包')
  const zipStarted = performance.now()
  try {
    zipCreate(staging, staged)
    console.error(`pack: ZIP 归档用时 ${Math.round((performance.now() - zipStarted) / 1000)} 秒`)
    console.error('pack: 正在计算安装包校验和')
    const checksum = `${sha256File(staged)}  ${basename(archive)}\n`
    const size = statSync(staged).size
    writeZipInstaller(out, 'platform')
    publishArchive(staged, archive, true)
    writeFileSync(`${archive}.sha256`, checksum, { mode: 0o644 })
    return { archive, size }
  } finally {
    try { rmSync(staged, { force: true }) } finally { output.close() }
  }
}

function closePackageScratch(temporary: ReturnType<typeof allocatePlatformPackageScratch>, keepStaging?: boolean) {
  if (keepStaging) console.error('pack: 暂存目录保留于 ' + temporary.path)
  try { temporary.close() }
  catch (error) { console.warn(`pack: 暂存目录 ${temporary.path} 清理失败（${error instanceof Error ? error.message : String(error)}）`) }
}

export function pack(options: PackOptions): { archive: string; size: number } {
  const programRoot = resolve(options.programRoot)
  const out = resolve(options.out)
  mkdirSync(out, { recursive: true })
  const initial = commitOf(programRoot)
  if (initial.dirty && !options.includeWorkingTree) {
    console.error('pack: 工作树存在未提交改动；默认打包 HEAD 快照，并在 manifest 标记 dirty=true；如需包含工作树请使用 --include-working-tree')
  }
  const { assetsDir } = options
  if (!assetsDir || !existsSync(join(assetsDir, 'dsh', 'apps', 'cli', 'lib', 'bin.js'))) {
    throw new Error('离线资源缺少已构建的 DSH CLI：--assets-dir dsh/apps/cli/lib/bin.js')
  }
  if (options.includeWorkingTree) {
    programDeployLayout(programRoot)
    assertOfflineProgramDependencies(programRoot, join(assetsDir, 'program'))
  }
  const dataRoot = options.includeData && options.dataRoot ? resolve(options.dataRoot) : undefined
  if (options.pluginPublicationSnapshot && (!dataRoot || options.includeWorkingTree)) throw new Error('插件发布介质需要固定平台和数据快照')
  if (dataRoot) requireLayout(requirePlatformLayout(programRoot, dataRoot, managerHome(dataRoot)))
  const temporary = allocatePlatformPackageScratch(programRoot, options.keepStaging)
  const staging = join(temporary.path, platformPackageDirectory)
  try {
    mkdirSync(staging, { mode: 0o700 })
    const runtime = stageOfflineRuntime(assetsDir, staging, options.arch)
    const sources = stagePackageSources(options, staging, programRoot, assetsDir, dataRoot)
    const dataCheck = inspectPackData(dataRoot && join(staging, bundlePaths.data))
    if (sources.knowledge) runtime.knowledge = sources.knowledge
    const { commit, dirty } = sources.programRepository
    const images = stagePackageImages(options, staging, programRoot, assetsDir, sources)
    const warnings = releaseWarnings(programRoot, commit, dirty, sources.dataRepository, sources.workspace)
    const currentCommit = commitOf(programRoot).commit
    if (initial.commit !== commit || currentCommit !== commit) warnings.push(`程序来源在打包期间从 ${initial.commit} 前移至 ${currentCommit}；本包使用实际冻结提交 ${commit}`)
    const manifest = platformArchiveManifest(options, { staging, programRoot, dataRoot, dataCheck, sources, images, runtime, warnings })
    return writePlatformArchive(out, staging, manifest)
  } finally {
    closePackageScratch(temporary, options.keepStaging)
  }
}
