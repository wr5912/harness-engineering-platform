import { userHome, workspaceLocalPath } from '../paths.mts'
import { assertPackagedNativePnpm } from '../build-env.mts'
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { bundledGlibcWarnings, copyTree, ensureEmptyDir, isGlibcLibrary, removeTree, run, safeRelative, zipCreate, writeZipInstaller, tarList } from './fsutil.mts'
import { collectEntries, sha256File, writeManifest, type Arch, type Manifest, type RuntimeEntry } from './manifest.mts'
import { assertGitBundle, collectSystemGit } from './git.mts'
import { verifyDockerResourceFiles } from './docker-resources.mts'
import { expectedImage, inspectImage, inspectImageArchive, saveImage, verifyImageInfo } from './image.mts'
import { inspectDataRoot } from './data.mts'
import { snapshotRepository } from './repository.mts'
import { collectPlatformKnowledge } from './knowledge/platform.mts'
import { copyDataState, deploymentInstanceStatePaths, initializeDeploymentInstanceState } from './state.mts'
import { managerHome } from '../manager-home.mts'
import { managerSubscriptionsState, packWorkspace, restrictManagerCredentialPermissions } from './workspace.mts'
import { businessArtifactStoreDirectory } from './agent/artifact-groups.mts'
import { managedProjectionDirectory } from '../../runtime/adapters/dsh-container/managed-artifacts.mts'
import { installedBusinessBuildDirectory } from './business-build.mts'
import { compileProgramArtifacts } from './compiled-artifacts.mts'
import { assertStandardRuntimeDependencies } from './agent/dependencies.mts'
import { assertStandardRuntimeImage } from './standard-runtime.mts'
import { bundlePaths } from './bundle-layout.mts'
import { copyPostgresImage } from './postgres-image.mts'
import { copyBrowserTools } from './browser-image.mts'
import { assertOfflineProgramDependencies, programDependencyProjects } from './program-dependencies.mts'
import { frozenCompositionSourceDirectory, materializeFrozenCompositionSources, publishFrozenCompositions } from './frozen-compositions.mts'
import { assertBundledManagerWorkspace } from './manager-workspace-state.mts'
import { COMPOSITION_SERVICE_ID } from '../plugin/src/mcp/connections.ts'
import { decode } from '../plugin/src/mcp/store.ts'

export interface PackOptions {
  programRoot: string
  out: string
  dataRoot?: string
  assetsDir?: string
  artifactsDir?: string
  knowledgeDir?: string
  imageArchive?: string
  imageTag?: string
  imageId?: string
  imageFingerprint?: string
  includeImage: boolean
  includeData: boolean
  allowDirty: boolean
  includeWorkingTree?: boolean
  keepStaging: boolean
  arch: Arch
}

function versionOf(programRoot: string): string {
  const path = join(programRoot, 'VERSION.md')
  if (!existsSync(path)) return 'unknown'
  const match = readFileSync(path, 'utf8').match(/`(\d+\.\d+\.\d+)`/)
  return match ? match[1] : 'unknown'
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
  const lockPath = join(dirname(programRoot), '.hep-lab/workspace.lock.yaml')
  if (!existsSync(lockPath)) return warnings
  try {
    const load = createRequire(join(programRoot, 'platform/plugin/package.json'))('js-yaml').load as (text: string) => unknown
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
  const repository = snapshotRepository(programRoot, target, join(staging, bundlePaths.repositories, 'program.bundle'), workingTree,
    file => /^(?:packages\/business-(?:feedback|host|control)\/|platform\/plugin\/|runtime\/adapters\/dsh-(?:container|web)\/)/.test(file))
  removeTree(join(target, '.git'))
  // 标准镜像指纹包含已编译的 Web 文件集；Git 快照不包含这些生成文件。
  const web = join(programRoot, 'runtime/adapters/dsh-web/lib')
  if (existsSync(web)) copyTree(web, join(target, 'runtime/adapters/dsh-web/lib'))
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

function copyData(dataRoot: string, staging: string, assets: string, workingTree = false, externalHome = false): ReturnType<typeof snapshotRepository> {
  const target = join(staging, bundlePaths.data)
  const repository = snapshotRepository(dataRoot, target, join(staging, bundlePaths.repositories, 'data.bundle'), workingTree)
  removeTree(join(target, '.git'))
  // 新安装通过随包镜像初始化自己的 PostgreSQL，不继承源主机的连接、凭据或项目身份。
  copyDataState(dataRoot, target, !externalHome, ['.local/postgres', '.local/asset-dependencies', '.local/artifacts/agent-deployments', frozenCompositionSourceDirectory,
    managedProjectionDirectory, installedBusinessBuildDirectory,
    ...(externalHome ? [businessArtifactStoreDirectory] : []),
    `.local/platform-home/${managerSubscriptionsState}`, ...deploymentInstanceStatePaths], true)
  assertPackagedMcpGroups(join(target, 'mcp/manager.json'))
  if (!externalHome) restrictManagerCredentialPermissions(join(target, '.local/platform-home'))
  initializeDeploymentInstanceState(target)
  for (const path of [join(target, 'mcp/manager.json'), join(staging, bundlePaths.repositories, 'data.bundle')]) {
    if (existsSync(path)) chmodSync(path, 0o600)
  }
  const targetHome = externalHome ? join(staging, bundlePaths.managerHome) : join(target, '.local/platform-home')
  const targetProfile = join(targetHome, 'profiles/harness-platform')
  const manifest = join(targetProfile, 'package.json')
  if (existsSync(manifest)) {
    const metadata = JSON.parse(readFileSync(manifest, 'utf8'))
    const dependencies = Object.keys({ ...metadata.dependencies, ...metadata.optionalDependencies })
    if (dependencies.length) {
      const prepared = join(assets, 'data/.local/platform-home/profiles/harness-platform')
      for (const name of ['package.json', 'pnpm-lock.yaml']) {
        const source = join(targetProfile, name), resource = join(prepared, name)
        if (!existsSync(source) || !existsSync(resource) || !readFileSync(source).equals(readFileSync(resource))) {
          console.warn(`pack warning: 管理助手插件离线资源与当前配置不同：${resource}；保留已冻结配置`)
        }
      }
      const modules = join(prepared, 'node_modules')
      for (const dependency of dependencies) {
        if (!existsSync(join(modules, safeRelative(dependency), 'package.json'))) {
          console.warn(`pack warning: 离线资源未登记管理助手插件依赖：${dependency}`)
        }
      }
      const required = Object.keys(metadata.dependencies ?? {}).some(name => !Object.hasOwn(metadata.optionalDependencies ?? {}, name))
      if (existsSync(modules) || required) copyAsset(modules, join(targetProfile, 'node_modules'))
    }
  }
  // prepare 在目标机重建平台链接。
  removeTree(join(targetProfile, 'node_modules/@harness-engineering-platform/harness-platform'))
  return repository
}

function copyImage(options: PackOptions, staging: string): Manifest['image'] {
  if (!options.includeImage) return undefined
  const archivePath = options.imageArchive ? resolve(options.imageArchive) : undefined
  if (archivePath && !existsSync(archivePath)) throw new Error(`镜像归档不存在：${archivePath}`)
  // 镜像归档是单文件交付物，包内按调用者提供的文件名写入实际内容。
  const archive = archivePath ? realpathSync(archivePath) : undefined
  if (archive && !statSync(archive).isFile()) throw new Error(`镜像归档必须是普通文件：${archivePath}`)
  const audit = assertStandardRuntimeImage(resolve(options.programRoot), options.dataRoot, options.arch, {
    archive, id: options.imageId, tag: options.imageTag,
  })
  writeFileSync(join(staging, 'runtime-dependencies.validation.json'), JSON.stringify(audit, null, 2) + '\n')
  const target = join(staging, bundlePaths.images)
  mkdirSync(target, { recursive: true })
  const reference = options.imageId ?? options.imageTag ?? (archive ? '' : expectedImage(join(staging, bundlePaths.program), options.arch).tag)
  const info = archive ? inspectImageArchive(archive, options.imageTag ?? reference, options.arch) : inspectImage(reference)
  const problems = verifyImageInfo(info, { id: options.imageId, arch: options.arch, fingerprint: options.imageFingerprint })
  if (problems.length) throw new Error(problems.join('；'))
  const archiveName = archivePath ? basename(archivePath) : `${reference.replace(/[^A-Za-z0-9_.-]+/g, '_')}.tar`
  if (archive) copyAsset(archive, join(target, archiveName))
  else saveImage(reference, join(target, archiveName))
  return {
    tag: info.repoTags?.find(name => name === options.imageTag) ?? info.repoTags?.[0] ?? info.id,
    id: info.id,
    fingerprint: info.labels?.['org.harness-engineering-platform.dsh.image-build-fingerprint'],
    arch: info.arch as Arch | undefined,
    role: audit.role,
    archive: `${bundlePaths.images}/${archiveName}`,
  }
}

export function pack(options: PackOptions): { archive: string; size: number } {
  const programRoot = resolve(options.programRoot)
  const out = resolve(options.out)
  mkdirSync(out, { recursive: true })
  const initial = commitOf(programRoot)
  let { commit, dirty } = initial
  if (dirty && !options.includeWorkingTree) {
    console.error('pack: 工作树存在未提交改动；默认打包 HEAD 快照，并在 manifest 标记 dirty=true；如需包含工作树请使用 --include-working-tree')
  }
  if (!options.assetsDir || !existsSync(join(options.assetsDir, 'dsh', 'apps', 'cli', 'lib', 'bin.js'))) {
    throw new Error('离线资源缺少已构建的 DSH CLI：--assets-dir dsh/apps/cli/lib/bin.js')
  }
  const dataRoot = options.includeData && options.dataRoot ? resolve(options.dataRoot) : undefined
  if (dataRoot) assertStandardRuntimeDependencies(programRoot, dataRoot)
  const dataCheck = dataRoot ? inspectDataRoot(dataRoot) : undefined
  if (dataCheck?.missing.length) console.warn(`pack warning: 数据根元信息缺失：${dataCheck.missing.join('、')}；继续采用当前内容`)
  let packageName = `harness-engineering-platform-${versionOf(programRoot)}-${commit.slice(0, 12)}-${options.arch}`
  const staging = join(out, '.staging', packageName)
  if (existsSync(staging)) removeTree(staging)
  ensureEmptyDir(staging)
  // 所需资源先检查，再建立仓库快照，避免留下半包。

  const offline = join(staging, bundlePaths.offline)
  mkdirSync(offline, { recursive: true })
  const runtime: Record<string, RuntimeEntry> = {}
  console.error('pack: 正在收集目标架构离线资源')
  for (const name of ['node', 'pnpm', 'python', 'dsh', 'standard-node']) {
    const source = options.assetsDir ? join(options.assetsDir, name) : undefined
    if (source && existsSync(source)) {
      if (name === 'python') {
        for (const warning of bundledGlibcWarnings(source)) console.warn(`pack warning: ${warning}`)
        for (const archive of readdirSync(source).filter(name => name.endsWith('.tar.gz'))) {
          const bundled = tarList(join(source, archive)).find(isGlibcLibrary)
          if (bundled) console.warn(`pack warning: Python 离线归档包含 glibc 或动态加载器：${bundled}`)
        }
      }
      copyAsset(source, join(offline, name))
      runtime[name] = { path: `${bundlePaths.offline}/${name}` }
    }
  }
  if (!existsSync(join(offline, 'node'))) throw new Error('安装包缺少离线 Node 资源：--assets-dir offline/node')
  if (!existsSync(join(offline, 'pnpm'))) throw new Error('安装包缺少离线 pnpm 资源：--assets-dir offline/pnpm')

  const gitSource = options.assetsDir ? join(options.assetsDir, 'git') : undefined
  if (gitSource && existsSync(gitSource)) {
    assertGitBundle(gitSource)
    copyAsset(gitSource, join(offline, 'git'))
    let version = 'unknown'
    if (options.arch === (process.arch === 'arm64' ? 'arm64' : 'amd64')) {
      try { version = run(join(offline, 'git', 'git'), ['--version']).trim() }
      catch (error) { console.warn(`pack warning: Git 版本信息不可读取：${error instanceof Error ? error.message : String(error)}`) }
    }
    runtime.git = { path: `${bundlePaths.offline}/git`, version, source: 'bundle' }
  } else {
    if (options.arch !== (process.arch === 'arm64' ? 'arm64' : 'amd64')) throw new Error('跨架构打包必须提供目标架构的 git 离线资源')
    const collected = collectSystemGit(join(offline, 'git'))
    runtime.git = { path: `${bundlePaths.offline}/git`, version: collected.version, source: collected.source }
  }

  let dataRepository: ReturnType<typeof snapshotRepository> | undefined
  for (const name of ['python', 'dsh']) if (!existsSync(join(offline, name))) throw new Error(`安装包缺少离线 ${name} 资源`)
  if (!existsSync(join(offline, 'standard-node/node_modules'))) throw new Error('安装包缺少标准 Runtime 的 Node 依赖与类型，请通过统一打包入口重新准备')
  console.error('pack: 正在生成程序和数据仓库快照')
  const programRepository = copyProgram(programRoot, staging, options.assetsDir, options.includeWorkingTree)
  assertPackagedNativePnpm(join(staging, bundlePaths.program), join(offline, 'pnpm'))
  const browserTools = options.includeImage ? copyBrowserTools(staging, options.arch) : undefined
  commit = programRepository.commit
  dirty = programRepository.dirty
  const version = versionOf(join(staging, bundlePaths.program))
  packageName = `harness-engineering-platform-${version}-${commit.slice(0, 12)}-${options.arch}`
  copyTree(join(staging, bundlePaths.program, 'platform/deploy/install.sh'), join(staging, bundlePaths.install, 'install.sh'))
  const workspace = dataRoot ? packWorkspace(programRoot, dataRoot, staging, options.includeWorkingTree) : undefined
  if (dataRoot) {
    dataRepository = copyData(dataRoot, staging, options.assetsDir!, options.includeWorkingTree, Boolean(workspace))
    materializeFrozenCompositionSources(join(staging, bundlePaths.data), dataRoot, options.artifactsDir)
    const knowledge = collectPlatformKnowledge(staging, options.knowledgeDir ?? join(options.assetsDir!, 'knowledge'))
    if (knowledge) runtime.knowledge = knowledge
  }
  console.error('pack: 正在打包机编译已冻结的程序快照')
  const extensions = compileProgramArtifacts(join(staging, bundlePaths.program), dataRoot ? join(staging, bundlePaths.data) : undefined)
  const frozenCompositions = dataRoot ? publishFrozenCompositions(staging) : []
  console.error('pack: 正在核对并收集标准 Runtime 镜像')
  const image = copyImage(options, staging)
  const postgres = options.includeImage ? copyPostgresImage(staging, options.arch, options.assetsDir!) : undefined
  const hostResources = workspaceLocalPath(programRoot, 'docker-resources', options.arch)
  try { verifyDockerResourceFiles(hostResources, options.arch) }
  catch (error) { console.warn(`pack warning: ${error instanceof Error ? error.message : String(error)}`) }
  copyTree(hostResources, join(staging, bundlePaths.hostResources))
  const packageWarnings = releaseWarnings(programRoot, commit, dirty, dataRepository, workspace)
  const currentCommit = commitOf(programRoot).commit
  if (initial.commit !== commit || currentCommit !== commit) packageWarnings.push(`程序来源在打包期间从 ${initial.commit} 前移至 ${currentCommit}；本包使用实际冻结提交 ${commit}`)
  if (workspace) assertBundledManagerWorkspace(staging)
  console.error('pack: 正在计算文件清单与摘要；大量依赖文件可能耗时较长')
  const files = collectEntries(staging)
  const manifest: Manifest = {
    schemaVersion: 1,
    package: {
      name: packageName,
      version,
      commit,
      actual_commit: commit,
      dirty,
      warnings: packageWarnings,
      snapshot: options.includeWorkingTree ? 'working-tree' : 'HEAD',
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
    ...(frozenCompositions.length ? { frozenCompositions } : {}),
    image,
    browserTools,
    postgres,
    data: dataRoot && dataCheck ? { commit: dataRepository?.commit, dirty: dataRepository?.dirty, sensitive: true, workspaceId: dataCheck.workspaceId, skills: dataCheck.skills } : undefined,
    sensitivePaths: options.includeData ? [`${bundlePaths.data}/.local`, `${bundlePaths.data}/mcp/.local`, `${bundlePaths.data}/mcp/manager.json`,
      `${bundlePaths.repositories}/data.bundle`, ...(workspace ? [bundlePaths.managerHome] : [])] : undefined,
  }
  writeManifest(join(staging, bundlePaths.manifest), manifest)
  const archive = join(out, `${packageName}.zip`)
  console.error('pack: 正在压缩安装包')
  const zipStarted = performance.now()
  zipCreate(staging, archive)
  console.error(`pack: ZIP 归档用时 ${Math.round((performance.now() - zipStarted) / 1000)} 秒`)
  writeZipInstaller(out, 'platform')
  console.error('pack: 正在计算安装包校验和')
  const checksum = `${sha256File(archive)}  ${basename(archive)}\n`
  writeFileSync(`${archive}.sha256`, checksum, { mode: 0o644 })
  const size = statSync(archive).size
  if (!options.keepStaging) removeTree(join(out, '.staging'))
  return { archive, size }
}
