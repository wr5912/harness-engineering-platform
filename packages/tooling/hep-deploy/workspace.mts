import { chmodSync, existsSync, globSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { copyTree, run, safeRelative } from './fsutil.mts'
import { copyRepositoryWorkingTree, repositorySnapshotPolicy, snapshotRepository } from './repository.mts'
import { businessSnapshotSelection } from './business-snapshot.mts'
import { collectEntries, type Manifest } from './manifest.mts'
import { assertPlatformInstallationGeneration } from '../../host/hep-context/contracts/installed-workspace-identity.ts'
import { managerHomeSource } from '../../host/hep-context/contracts/manager-home.ts'
import { isHepLabLocalFile, isHepLabRoot } from '../../host/hep-context/contracts/paths.ts'
import { bundlePaths } from './bundle-layout.mts'
import { materializeWorkspaceBusinessArtifacts, packWorkspaceBusinessArtifacts } from './workspace-artifacts.mts'
import { copyPreparedBusinessOutputs, copyWorkspaceBusinessOutputs, workspaceCandidates } from './business-build.mts'
import { assertManagerWorkspaceHistory, isControlWorkingFile, managerWorkspaceMarker, managerWorkspaceRoot } from './manager-workspace-state.mts'
import { installationHome } from '../../runtime/hep-business-runtime/adapter/install-location.mts'
import { contract, workspaceDirectoryLayout } from '../../host/hep-context/contracts/directory-layout.ts'
import { businessPluginRepositoryId, businessPluginRepositoryPath } from '../../host/hep-context/contracts/business-plugin-source.ts'
import type { StateCopySource } from './state.mts'
import { readBusinessManifest, validateAuthoredBusinessHarness } from '../../host/hep-assets/contracts/business-asset-contract.ts'
import { dataPath } from '../../host/hep-assets/contracts/asset-files.ts'
import { readHarnessDeclaration } from '../../host/hep-assets/contracts/harness-runtime-config.ts'
import { assertCandidatePath } from '../../host/hep-assets/contracts/candidate-path.ts'
import type { BootstrapRepositories } from './bootstrap/repository-draft.ts'
import { businessRepositoryUrl, type BusinessRepositoryRequest } from '../../host/hep-assets/contracts/business-repository.ts'

export function workspaceInstallDataPath(layoutVersion?: number) {
  if (layoutVersion === undefined || layoutVersion === contract.schemaVersion) return bundlePaths.data
  if (layoutVersion === contract.splitWorkspace.version) return contract.splitWorkspace.data
  throw new Error('安装介质声明了不受支持的工作区目录合同')
}

export function resolveFullInstallationTargets(options: { prefix?: string; dataRoot?: string; directoryLayoutVersion?: number } = {}, accountHome = installationHome()) {
  const root = join(accountHome, 'hep-lab')
  const prefix = join(root, bundlePaths.program), dataRoot = join(root, workspaceInstallDataPath(options.directoryLayoutVersion))
  for (const [option, actual, expected] of [['--prefix', options.prefix, prefix], ['--data-root', options.dataRoot, dataRoot]] as const) {
    if (actual !== undefined && (!isAbsolute(actual) || resolve(actual) !== expected)) throw new Error(`${option} 须为当前账户的规范安装路径：${expected}`)
  }
  return { root, prefix, dataRoot, managerHome: join(root, bundlePaths.managerHome), business: join(root, bundlePaths.business) }
}

export function assertRealInstallationDirectory(path: string, empty = false): void {
  let existing = path
  let info = lstatSync(existing, { throwIfNoEntry: false })
  while (!info) {
    existing = dirname(existing)
    info = lstatSync(existing, { throwIfNoEntry: false })
  }
  if (!info.isDirectory() || realpathSync(existing) !== existing) throw new Error(`安装路径须为真实目录：${existing}`)
  if (existing === path && process.geteuid && info.uid !== process.geteuid()) throw new Error(`安装目录不属于当前账户：${path}`)
  if (empty && existing === path && readdirSync(path).length) throw new Error(`平台安装目录已存在且非空：${path}`)
}

export const managerSubscriptionsState = 'plugins/subscriptions'
const managerRuntimeState = ['sessions', 'attachments', 'storages', 'state', 'indexes', 'office-kit/outputs',
  'llm-deepseek/files-v3.json', '.anonymous-user-id', managerSubscriptionsState]

/** Git 不记录文件读写权限，DSH 的 credentials-local 要求凭据仅可由属主访问。 */
export function restrictManagerCredentialPermissions(home: string): void {
  const credentials = join(home, '.credentials.yaml')
  if (lstatSync(credentials, { throwIfNoEntry: false })?.isFile()) chmodSync(credentials, 0o600)
}

export function managerStateSources(source: string): StateCopySource[] {
  const transient = new Set(['.git', 'node_modules', 'cache', 'tmp', 'logs', '.cache', '__pycache__', 'runtime', 'backups', '.local', '.hep', '.tmp'])
  const filter = (file: string) => !relative(source, file).split('/').some(part => transient.has(part))
  return [...managerRuntimeState, '.credentials.yaml'].map(path => ({ path, source: join(source, path), filter }))
    .filter(entry => existsSync(entry.source))
}

/** 只追加未入库的原生状态，不能覆盖选定提交中的 Harness 文件。 */
export function copyManagerState(source: string, target: string): void {
  for (const entry of managerStateSources(source)) {
    copyTree(entry.source, join(target, entry.path), entry.filter)
  }
  restrictManagerCredentialPermissions(target)
}

function verifyPackagedControlWorkspace(target: string) {
  assertManagerWorkspaceHistory(target)
  const marker = lstatSync(join(target, managerWorkspaceRoot, managerWorkspaceMarker), { throwIfNoEntry: false })
  if (marker && !marker.isFile()) throw new Error('manager-workspace/.manager-workspace 须为普通文件')
}

function workspacePackagingRoots(root: string, data: string) {
  const binding = workspaceDirectoryLayout(root)
  if (binding.version !== 3) throw new Error('当前平台打包需要七仓分离布局')
  if (data !== join(root, binding.repositories.data)) throw new Error('数据快照来源与工作区目录合同不一致')
  return { business: join(root, binding.repositories.business), directoryLayoutVersion: 3 as const }
}

type WorkspaceRepository = NonNullable<Manifest['workspace']>['repositories'][number]

const businessAssetPath = new RegExp(`^agents/${contract.segments['agent-id']}/(?:variants/${contract.segments['variant-id']}/)?(.+)$`, 'u')

function businessRuntimeFile(file: string) {
  const asset = businessAssetPath.exec(file)?.[1] ?? ''
  return /^dsh-home\/(?:AGENTS\.md$|skills\/|references\/|profiles\/(?:web|sdk)\/(?:harness-bundle\/|(?:cordis(?:\.patch)?\.yml|package\.json)$))/u.test(asset)
}

function workspaceSnapshotOptions(name: WorkspaceRepository['name']) {
  if (name === 'business') return { runtimeFile: businessRuntimeFile }
  if (name === 'manager-home') return { includeWorkingFile: (file: string) =>
    !managerRuntimeState.some(path => file === path || file.startsWith(path + '/')) }
  if (name === 'control') return { includeWorkingFile: (file: string) => isControlWorkingFile(file) && !isHepLabLocalFile(file) }
  return {}
}

export function verifyPackagedBusinessLayout(repository: string) {
  const retired = globSync(['agents/*/dsh', 'agents/*/variants/*/dsh'], { cwd: repository })
  if (retired.length) throw new Error(`业务交付包含已退役的 Harness 目录：${retired.join('、')}`)
  for (const path of globSync(['agents/*/harness.yaml', 'agents/*/variants/*/harness.yaml'], { cwd: repository })) {
    validateAuthoredBusinessHarness(repository, readHarnessDeclaration(readFileSync(assertCandidatePath(repository, path), 'utf8')), path)
  }
}

/** 将业务目录检查所需的工作树、冻结制品和对应提交的生成物放入私有临时目录。 */
export function stageWorkspaceBusinessAssets(staging: string, business: string, data: string, commit: string, activeOnly = false) {
  const agents = dataPath(business, 'agents')
  const currentSource = () => ({
    files: collectEntries(business, ['.git', '.hep', '.tmp', 'node_modules', '__pycache__']),
    directories: readdirSync(agents, { recursive: true, withFileTypes: true }).filter(entry => entry.isDirectory())
      .map(entry => relative(agents, join(entry.parentPath, entry.name))).sort(),
  })
  const checkCommit = () => {
    if (run('git', ['-C', business, 'rev-parse', 'HEAD']).trim() !== commit) {
      throw new Error(`业务目录校验的工作树与锁定提交不符：${commit}`)
    }
  }
  checkCommit()
  const before = currentSource()
  const assertSource = () => {
    checkCommit()
    if (!isDeepStrictEqual(currentSource(), before)) throw new Error('业务目录校验期间工作树内容发生变化')
  }
  const target = dataPath(staging, bundlePaths.business)
  copyRepositoryWorkingTree(business, target, { includeWorkingFile: path => path !== 'agents' && !path.startsWith('agents/') })
  // 业务目录校验也检查未入 Git 的实体目录与运行残留。
  copyTree(agents, dataPath(target, 'agents'))
  const candidates = workspaceCandidates(target)
  const active = activeOnly && new Set(readBusinessManifest(target)?.agents?.filter(agent => agent.status === 'active').map(agent => agent.path))
  const selected = active ? candidates.filter(path => active.has(path)) : candidates
  materializeWorkspaceBusinessArtifacts(staging, data, activeOnly ? selected : undefined)
  for (const path of selected) {
    copyPreparedBusinessOutputs(dataPath(target, path), data, commit, business, true)
  }
  assertSource()
  return { target, assertSource }
}

/** 在标准 hep-lab 工作区打包时，四个独立资产仓与控制仓一起交付。 */
export function packWorkspace(program: string, data: string, staging: string, workingTree = false, exactBuilds = false): Manifest['workspace'] {
  const root = dirname(program)
  if (!isHepLabRoot(root)) return undefined
  const { business: businessRoot, directoryLayoutVersion } = workspacePackagingRoots(root, data)
  const repositories: WorkspaceRepository[] = []
  for (const [name, source, path] of [
    ['control', root, '.'],
    ['manager-home', managerHomeSource(data), bundlePaths.managerHome],
    ['business', businessRoot, bundlePaths.business],
  ] as const) {
    const target = join(staging, path)
    const selection = name === 'business' ? businessSnapshotSelection(source, run('git', ['-C', source, 'rev-parse', 'HEAD']).trim()) : undefined
    const repository = snapshotRepository(source, target, join(staging, bundlePaths.repositories, `${name}.bundle`),
      { workingTree, ...selection, ...workspaceSnapshotOptions(name) })
    if (name === 'control') verifyPackagedControlWorkspace(target)
    rmSync(join(target, '.git'), { recursive: true, force: true })
    if (name === 'manager-home') {
      const persisted = managerRuntimeState.find(file => lstatSync(join(target, file), { throwIfNoEntry: false }))
      if (persisted) throw new Error(`管理 HOME 快照包含运行现场数据：${persisted}`)
      restrictManagerCredentialPermissions(target)
    }
    if (name === 'business') {
      verifyPackagedBusinessLayout(target)
      copyWorkspaceBusinessOutputs(target, data, repository.commit, source, staging, exactBuilds)
    }
    repositories.push({ name, source, path, ...repository })
  }
  packWorkspaceBusinessArtifacts(staging, data, businessRoot)
  return { sourceRoot: root, repositories, directoryLayoutVersion }
}

export function workspaceTargets(manifest: Manifest, prefix: string, dataRoot: string): { root: string; managerHome: string; business: string } | undefined {
  if (!manifest.workspace) return undefined
  const root = dirname(resolve(prefix))
  if (basename(resolve(prefix)) !== bundlePaths.program) throw new Error(`平台包的程序目录须为 ${bundlePaths.program}`)
  const dataPath = workspaceInstallDataPath(manifest.workspace.directoryLayoutVersion)
  if (resolve(dataRoot) !== join(root, dataPath)) {
    throw new Error(`平台包的数据目录须符合安装介质声明的 ${dataPath}`)
  }
  return { root, managerHome: join(root, bundlePaths.managerHome), business: join(root, bundlePaths.business) }
}

export function assertFullOfflineManifest(manifest: Manifest) {
  assertPlatformInstallationGeneration(manifest.installationGeneration)
  if (manifest.gitSnapshotPolicy !== repositorySnapshotPolicy) throw new Error('平台介质须使用受控的浅 Git 快照')
  if (manifest.workspace?.directoryLayoutVersion !== contract.splitWorkspace.version) throw new Error('完整平台介质须使用当前数据根布局')
  const declared = manifest.workspace?.repositories
  const names = [['control', '.'], ['manager-home', bundlePaths.managerHome], ['business', bundlePaths.business]] as const
  if (!manifest.data || !manifest.source?.programOrigin || !manifest.source?.dataOrigin || !Array.isArray(declared)
    || declared.length !== names.length || !names.every(([name, path]) => declared.some(item => item.name === name && item.path === path && typeof item.origin === 'string' && item.origin))) {
    throw new Error('完整离线安装介质缺少工作区冻结来源或数据快照')
  }
}

export function splitAssistantWorkspaceConfig(scope: Record<string, unknown>) {
  if (scope?.schemaVersion !== 1 || scope.defaultRepositoryId !== 'manager-workspace' || !Array.isArray(scope.excludedRepositoryIds)) {
    throw new Error('分离数据根需要有效的管理助手工作区合同')
  }
  return {
    ...scope,
    workspaceRoot: '../manager-workspace',
    allowedRepositoryIds: ['business-agents'],
    excludedRepositoryIds: [...new Set([...scope.excludedRepositoryIds, 'data'])],
  }
}

function selectInitialRepository(entry: Record<string, unknown>, request: BusinessRepositoryRequest) {
  Object.assign(entry, { url: request.url, ref: request.baseBranch, base_ref: request.baseBranch })
  delete entry.base_commit
  if (request.credentialRef) entry.credential_ref = request.credentialRef
  else delete entry.credential_ref
}

/** 在完整新装中应用首次选择的 Git 服务，版本来源仍以安装快照为准。 */
export function alignBusinessRepository(manifest: Manifest, prefix: string, dataRoot: string, initial?: BootstrapRepositories): void {
  const workspace = workspaceTargets(manifest, prefix, dataRoot)
  const business = manifest.workspace?.repositories.find(repository => repository.name === 'business')
  if (!workspace || !business) return
  const file = join(dataRoot, 'config/repositories.json')
  const config = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : { schemaVersion: 1, repositories: [] }
  if (!Array.isArray(config.repositories)) throw new Error(`${file} 的 repositories 必须为数组`)
  let entry = config.repositories.find((item: { id: string }) => item.id === 'business-agents')
  if (!entry) config.repositories.push(entry = { id: 'business-agents', url: business.origin })
  const snapshotRef = business.branch === null ? business.commit : business.branch ?? 'main'
  Object.assign(entry, { path: relative(dataRoot, workspace.business), ref: entry.ref ?? snapshotRef })
  delete entry.commit
  let plugins = config.repositories.find((item: { id: string }) => item.id === businessPluginRepositoryId)
  const pluginRepository = businessPluginRepositoryPath(workspace.root)
  if (!plugins && initial?.businessPluginRepository) config.repositories.push(plugins = { id: businessPluginRepositoryId })
  if (plugins) plugins.path = relative(dataRoot, pluginRepository)
  if (initial?.businessRepository) selectInitialRepository(entry, initial.businessRepository)
  if (initial?.businessPluginRepository) selectInitialRepository(plugins, initial.businessPluginRepository)
  if (entry.url && entry.url !== business.origin) {
    run('git', ['-C', workspace.business, 'remote', 'set-url', '--', 'origin', businessRepositoryUrl(entry.url)])
  }
  if (initial?.repositoryUrl) run('git', ['-C', dataRoot, 'remote', 'set-url', '--', 'origin', initial.repositoryUrl])
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify(config, null, 2) + '\n')
  if (manifest.workspace?.directoryLayoutVersion === contract.splitWorkspace.version) {
    const scopePath = join(dataRoot, 'config/assistant-workspace.json')
    const scope = splitAssistantWorkspaceConfig(JSON.parse(readFileSync(scopePath, 'utf8')))
    writeFileSync(scopePath, JSON.stringify(scope, null, 2) + '\n')
  }
}
