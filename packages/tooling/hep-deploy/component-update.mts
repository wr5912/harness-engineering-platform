import { closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { requireInstalledPlatformGeneration } from '../../host/hep-context/contracts/installed-workspace-identity.ts'
import { retiredAgentRegistryPath, workspaceLocalPath, workspaceScratchDirectory } from '../../host/hep-context/contracts/paths.ts'
import { platformDeveloper } from '../../host/hep-context/contracts/platform-account-store.ts'
import { splitWorkspaceForData } from '../../host/hep-context/contracts/directory-layout.ts'
import { businessArtifactObject, inspectBusinessArtifact } from './agent/artifact-groups.mts'
import { bundlePaths } from './bundle-layout.mts'
import { copyWorkspaceBusinessOutputs, preparePlatformBusinessBuilds, restoreWorkspaceBusinessOutputs, verifyWorkspaceBusinessOutputs } from './business-build.mts'
import { componentEnvironment, immediatelyAvailableData, makeComponentExtensions, verifyComponentExtensions, type ExtensionOutput } from './component-artifacts.mts'
import { verifyBusinessCatalog, verifyBusinessImports } from '@harness-engineering-platform/hep-assets/source'
import { inspectFrozenCompositions, materializeFrozenCompositionSources, publishFrozenCompositions, retainFrozenCompositionSources, restoreFrozenCompositions } from './frozen-compositions.mts'
import { archiveOutputScratch, assertArchiveDestination, copyTree, publishArchive, readJson, run, zipCreate, zipExtract } from './fsutil.mts'
import { acquireInstallationGuard, installationLockRoot } from './installation-lock.mts'
import { collectEntries, readManifest, sha256File, sha256Text, verifyEntries, type Manifest } from './manifest.mts'
import { readRepositorySnapshot, repositoryOrigin, repositorySnapshotPolicy, restoreRepository, snapshotMetadataSuffix,
  writeRepositorySnapshot } from './repository.mts'
import { businessSnapshotSelection } from './business-snapshot.mts'
import { installBusinessAssetHistory } from '../../host/hep-assets/contracts/business-git-history.ts'
import { inspectWorkspaceBusinessArtifacts, materializeWorkspaceBusinessArtifacts, packWorkspaceBusinessArtifacts, restoreWorkspaceBusinessArtifacts } from './workspace-artifacts.mts'
import { workspaceInstallDataPath } from './workspace.mts'
import { componentBusinessSourceImpact } from './business-source-impact.mts'
import { installedLocation } from './installation-files.mts'

export type Component = 'business-agents' | 'harness-engineering-platform-data'
const businessComponent = 'business-agents'
const dataComponent = 'harness-engineering-platform-data'
const components: Component[] = [businessComponent, dataComponent]
const commitPattern = /^[a-f0-9]{40}$/
const digestPattern = /^[a-f0-9]{64}$/
const manifestName = 'component-manifest.json'
const repositoryBundle = 'install/repositories/component.bundle'
const stateRoot = (prefix: string) => workspaceLocalPath(prefix, 'component-updates')
const pointer = (prefix: string) => workspaceLocalPath(prefix, 'applied-components.json')
const componentPath = (component: Component) => component === businessComponent ? bundlePaths.business : bundlePaths.data
const installedExtensionRoot = (generation: string) => `.hep/state/mcp/build-cache/component-updates/${generation}`
const git = (root: string, ...args: string[]) => run('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'submodule.recurse=false', '-C', root, ...args])
const head = (root: string) => git(root, 'rev-parse', 'HEAD').trim()
const gitRef = (root: string) => git(root, 'rev-parse', '--symbolic-full-name', 'HEAD').trim()

function installedComponentRef(component: Component, manifest: Manifest) {
  const branch = component === businessComponent ? manifest.workspace?.repositories.find(item => item.name === 'business')?.branch : manifest.data?.branch
  // 早期介质缺省分支时由安装器恢复到 main。明确固定提交的安装保留游离 HEAD。
  return branch === null ? 'HEAD' : 'refs/heads/' + (branch ?? 'main')
}

type PackOptions = { component: Component; commit: string; environment: string; out: string; programRoot: string; dataRoot: string }
type UpdateOptions = { component: Component; prefix: string; bundle?: string; dryRun?: boolean; rollback?: boolean }
type Bundle = { schema_version: 1; component: Component; commit: string; program_commit: string; environment: string; arch: Manifest['package']['arch'];
  origin: string; gitSnapshotPolicy?: typeof repositorySnapshotPolicy; extensions?: ExtensionOutput[];
  frozenCompositions?: Manifest['frozenCompositions']; files: Manifest['files'] }
type AppliedComponent = { commit: string; generation: string; previous?: string; extensions?: ExtensionOutput[] }
type Applied = { schema_version: 1; components: Partial<Record<Component, AppliedComponent>> }
type Journal = { schema_version: 1; component: Component; ref: string; from: string; to: string; changed: string[]; next: AppliedComponent }
const generationDirectory = (prefix: string, component: Component, generation: string) =>
  join(stateRoot(prefix), 'generations', component, generation)
const commitOf = (value: unknown): value is string => typeof value === 'string' && commitPattern.test(value)
const digestOf = (value: unknown): value is string => typeof value === 'string' && digestPattern.test(value)
const isComponent = (value: unknown): value is Component => components.includes(value as Component)

type ComponentScratch = 'pack' | 'apply' | 'state' | 'generation' | 'extension'
function componentScratch(root: string, operation: ComponentScratch, destination?: string) {
  const scratch = workspaceScratchDirectory(root, 'work')
  if (destination) assertArchiveDestination(scratch, destination)
  return mkdtempSync(join(scratch, `operation-component-${operation}-`))
}

function syncDirectory(directory: string) {
  const fd = openSync(directory, 'r')
  try { fsyncSync(fd) } finally { closeSync(fd) }
}

function durableJson(root: string, path: string, value: unknown) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const scratch = componentScratch(root, 'state', dirname(path))
  const temporary = join(scratch, 'record.json')
  try {
    const fd = openSync(temporary, 'wx', 0o600)
    try { writeFileSync(fd, JSON.stringify(value, null, 2) + '\n'); fsyncSync(fd) } finally { closeSync(fd) }
    renameSync(temporary, path)
    syncDirectory(dirname(path))
  } finally { rmSync(scratch, { recursive: true, force: true }) }
}

function validInstalledExtensions(extensions: unknown, generation: string) {
  return Array.isArray(extensions) && extensions.every(item => typeof item?.id === 'string' && /^[a-z][a-z0-9-]*$/.test(item.id)
    && item.output === `${installedExtensionRoot(generation)}/${item.id}`)
}

function validApplied(component: Component, item: any): item is AppliedComponent {
  return commitOf(item?.commit) && digestOf(item.generation) && (item.previous === undefined || digestOf(item.previous))
    && (component === businessComponent ? item.extensions === undefined
      : item.extensions === undefined || validInstalledExtensions(item.extensions, item.generation))
}

export function readAppliedComponents(prefix: string): Applied {
  if (!existsSync(pointer(prefix))) return { schema_version: 1, components: {} }
  const state = readJson(pointer(prefix))
  if (state?.schema_version !== 1 || !state.components || typeof state.components !== 'object'
    || Array.isArray(state.components) || Object.entries(state.components).some(([name, item]) => !isComponent(name) || !validApplied(name, item))) {
    throw new Error('组件应用记录无效')
  }
  return state
}

function verifyOrigin(origin: string) {
  if (typeof origin !== 'string' || !origin || /[\r\n\0]/.test(origin)) throw new Error('组件 Git 来源无效')
  if (/^https?:/i.test(origin)) {
    const url = new URL(origin)
    if (url.username || url.password || url.search) throw new Error('组件 Git 来源不能含访问凭据')
  }
}

function assertRepository(root: string) {
  if (!lstatSync(root, { throwIfNoEntry: false })?.isDirectory() || realpathSync(root) !== root
    || !lstatSync(join(root, '.git'), { throwIfNoEntry: false })?.isDirectory()
    || git(root, 'rev-parse', '--show-toplevel').trim() !== root) {
    throw new Error(`组件要求同一部署内独立、真实的 Git 工作树：${root}`)
  }
}

function restore(root: string, file: string, commit: string, origin: string) {
  mkdirSync(root, { recursive: true })
  restoreRepository(root, file, commit, origin, true, null)
}

function publishComponentArchive(staging: string, scratch: string, out: string) {
  const output = archiveOutputScratch(scratch, dirname(out))
  try {
    const temporary = join(output.path, 'component.zip'), checksum = temporary + '.sha256'
    writeFileSync(temporary, '', { mode: 0o600, flag: 'wx' })
    zipCreate(staging, temporary)
    const sha256 = sha256File(temporary)
    writeFileSync(checksum, `${sha256}  ${basename(out)}\n`, { mode: 0o600, flag: 'wx' })
    publishArchive(temporary, out)
    try { publishArchive(checksum, out + '.sha256') }
    catch (error) { rmSync(out, { force: true }); throw error }
    return sha256
  } finally { output.close() }
}

function manifestFor(bundle: Bundle): Manifest {
  const common = { files: bundle.files }
  if (bundle.component === businessComponent) {
    return { ...common, workspace: { repositories: [{ name: 'business', commit: bundle.commit }] } } as Manifest
  }
  return { ...common, data: { commit: bundle.commit }, frozenCompositions: bundle.frozenCompositions } as Manifest
}

function materializeComponentPair(component: Component, source: string, peerSource: string, commit: string, peerCommit: string,
  files: { bundle: string; peerBundle: string; candidate: string; peerRoot: string }) {
  const selected = component === businessComponent ? businessSnapshotSelection(source, commit) : undefined
  const peer = component === dataComponent ? businessSnapshotSelection(peerSource, peerCommit) : undefined
  writeRepositorySnapshot(source, files.bundle, commit, null, selected?.refs, selected?.assetHistory)
  restore(files.candidate, files.bundle, commit, repositoryOrigin(source))
  if (component === dataComponent && lstatSync(join(files.candidate, retiredAgentRegistryPath), { throwIfNoEntry: false })) {
    throw Error('当前数据仓更新包不得携带退役的业务来源登记')
  }
  writeRepositorySnapshot(peerSource, files.peerBundle, peerCommit, null, peer?.refs, peer?.assetHistory)
  restore(files.peerRoot, files.peerBundle, peerCommit, repositoryOrigin(peerSource))
}

function componentArchiveOutput(output: string) {
  const out = resolve(output)
  if (!out.endsWith('.zip') || existsSync(out) || existsSync(out + '.sha256')) throw new Error('组件输出须为新建的 ZIP 文件')
  return out
}

function verifyComponentSource(source: string, commit: string) {
  assertRepository(source)
  if (git(source, 'rev-parse', '--verify', `${commit}^{commit}`).trim() !== commit) throw new Error('指定的 Git 提交不存在')
  const origin = repositoryOrigin(source)
  verifyOrigin(origin)
  return origin
}

export async function packComponent(options: PackOptions) {
  const { component, commit, environment } = options
  if (!isComponent(component) || !commitOf(commit)) throw new Error('更新包须指定组件及完整 Git 提交')
  const data = realpathSync(options.dataRoot), program = realpathSync(options.programRoot)
  const business = realpathSync(splitWorkspaceForData(data)?.business ?? join(dirname(data), 'business-agents'))
  const source = component === businessComponent ? business : data
  const out = componentArchiveOutput(options.out)
  const origin = verifyComponentSource(source, commit)
  const programCommit = head(program)
  mkdirSync(dirname(out), { recursive: true, mode: 0o700 })
  const temporary = componentScratch(program, 'pack')
  try {
    const staging = join(temporary, 'media')
    const file = join(staging, repositoryBundle)
    const candidate = join(staging, componentPath(component))
    const peerRoot = join(staging, componentPath(component === businessComponent ? dataComponent : businessComponent))
    const peerSource = component === businessComponent ? data : business
    const peerCommit = head(peerSource)
    materializeComponentPair(component, source, peerSource, commit, peerCommit, {
      bundle: file, peerBundle: join(temporary, 'peer.bundle'), candidate, peerRoot,
    })
    const selectedData = component === dataComponent ? candidate : peerRoot
    const selectedBusiness = component === businessComponent ? candidate : peerRoot
    const businessCommit = component === businessComponent ? commit : peerCommit
    const arch = componentEnvironment(selectedData, environment)
    const manifest: Bundle = { schema_version: 1, gitSnapshotPolicy: repositorySnapshotPolicy,
      component, commit, program_commit: programCommit, environment, arch, origin, files: [] }
    if (component === businessComponent) verifyBusinessCatalog(selectedData, selectedBusiness)
    else immediatelyAvailableData(candidate, relative(data, business))
    const materialized = materializeWorkspaceBusinessArtifacts(staging, data)
    await preparePlatformBusinessBuilds(selectedData, {}, { snapshot: { checkout: selectedBusiness, artifactRoot: data } })
    const variantMedia = component === businessComponent ? staging : undefined
    copyWorkspaceBusinessOutputs(selectedBusiness, selectedData, businessCommit, selectedBusiness, variantMedia)
    verifyBusinessImports(selectedData, selectedBusiness)
    if (component === businessComponent) {
      for (const path of materialized) unlinkSync(path)
      packWorkspaceBusinessArtifacts(staging, data, candidate)
    } else Object.assign(manifest, packageComponentData(staging, program, candidate, peerRoot, data))
    // 介质只提供目标仓。对仓用于打包端闭包核对，始终留在临时目录。
    rmSync(peerRoot, { recursive: true, force: true })
    rmSync(join(candidate, '.git'), { recursive: true, force: true })
    manifest.files = collectEntries(staging)
    const receipt = JSON.stringify(manifest, null, 2) + '\n'
    writeFileSync(join(staging, manifestName), receipt, { mode: 0o600 })
    verifyPayload(staging, manifest, relative(data, business))
    if (head(program) !== programCommit || head(peerSource) !== peerCommit) throw new Error('打包期间平台或对仓提交变化，请重新打包')
    const sha256 = publishComponentArchive(staging, temporary, out)
    return { component, commit, environment, arch, archive: out, sha256, generation: sha256Text(receipt) }
  } finally { rmSync(temporary, { recursive: true, force: true }) }
}

function packageComponentData(staging: string, program: string, candidate: string, business: string, originalData: string) {
  materializeFrozenCompositionSources(candidate, originalData)
  const extensions = makeComponentExtensions(staging, program, candidate, business)
  const frozen = publishFrozenCompositions(staging)
  rmSync(workspaceLocalPath(candidate), { recursive: true, force: true })
  rmSync(workspaceLocalPath(candidate, 'mcp'), { recursive: true, force: true })
  return { extensions, ...(frozen.length ? { frozenCompositions: frozen } : {}) }
}

function verifyPayload(root: string, bundle: Bundle, businessPath: string) {
  const candidate = join(root, componentPath(bundle.component))
  if (bundle.component === businessComponent) {
    const manifest = manifestFor(bundle)
    const businessArtifacts = inspectWorkspaceBusinessArtifacts(root, manifest)
    return { businessArtifacts, businessOutputs: verifyWorkspaceBusinessOutputs(root, manifest, businessArtifacts), frozen: [] }
  }
  immediatelyAvailableData(candidate, businessPath)
  verifyComponentExtensions(root, candidate, bundle.files, bundle.extensions ?? [])
  return { frozen: inspectFrozenCompositions(root, manifestFor(bundle)) }
}

function inspectMedia(root: string, component: Component, installed: Manifest) {
  const receipt = join(root, manifestName)
  const bundle = readJson(receipt) as Bundle
  if (bundle?.schema_version !== 1 || bundle.component !== component || !commitOf(bundle.commit)
    || bundle.program_commit !== (installed.package.actual_commit ?? installed.package.commit)
    || bundle.arch !== installed.package.arch || !Array.isArray(bundle.files)
    || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(bundle.environment)
    || (component === businessComponent ? bundle.extensions !== undefined || bundle.frozenCompositions !== undefined : !Array.isArray(bundle.extensions))) {
    throw new Error('组件更新包与当前安装的目标、程序提交、架构或合同不兼容')
  }
  verifyOrigin(bundle.origin)
  const seen = new Set<string>()
  for (const entry of bundle.files) {
    const path = entry?.path
    if (typeof path !== 'string' || seen.has(path) || path === manifestName
      || path.split('/').some(part => !part || part === '.' || part === '..' || ['.git', '.local', '.hep', '.tmp', 'node_modules'].includes(part))
      || /[\\\r\n\0]/.test(path)
      || ![repositoryBundle, repositoryBundle + '.shallow', repositoryBundle + snapshotMetadataSuffix].includes(path)
        && !path.startsWith(componentPath(component) + '/')
        && !path.startsWith(bundlePaths.offline + (component === businessComponent ? '/business-artifacts/' : '/lfx-artifacts/'))
        && !(component === dataComponent && path.startsWith(bundlePaths.offline + '/component-extensions/'))) {
      throw new Error(`更新包文件越界或重复：${path}`)
    }
    seen.add(path)
  }
  if (!seen.has(repositoryBundle)) throw new Error('组件 Git 介质缺失')
  const problems = verifyEntries(root, bundle.files, [manifestName])
  if (problems.length) throw new Error(`组件文件摘要或权限校验失败：${problems.slice(0, 8).join('、')}`)
  if (bundle.gitSnapshotPolicy !== undefined && bundle.gitSnapshotPolicy !== repositorySnapshotPolicy) {
    throw Error('组件安装清单声明了不支持的 Git 快照策略')
  }
  readRepositorySnapshot(join(root, repositoryBundle), bundle.commit, null, bundle.gitSnapshotPolicy === repositorySnapshotPolicy)
  const candidate = join(root, componentPath(component))
  const businessPath = relative(workspaceInstallDataPath(installed.workspace?.directoryLayoutVersion), bundlePaths.business)
  return { root, bundle, candidate, generation: sha256File(receipt), artifact: verifyPayload(root, bundle, businessPath) }
}

type Media = ReturnType<typeof inspectMedia>
function assertPayloadMatchesGit(media: Media, checkout: string) {
  const paths = new Map(collectEntries(checkout, ['.git']).map(entry => [entry.path, entry]))
  const prefix = componentPath(media.bundle.component) + '/'
  const carried = new Map(media.bundle.files.filter(entry => entry.path.startsWith(prefix))
    .map(entry => [entry.path.slice(prefix.length), entry]))
  const outputs = media.artifact.businessOutputs?.main.flatMap(({ build, files }) =>
    files.map(file => join(build.root, file.path).slice(media.candidate.length + 1))) ?? []
  const external = new Map(media.artifact.frozen.map(({ asset }) => [
    `mcp/compositions/${asset.id}/versions/${asset.flowDigest}/bundle.json`, asset.sha256,
  ]))
  for (const [path, entry] of paths) {
    const item = carried.get(path)
    if (!item && entry.type === 'file' && external.get(path) === entry.sha256) continue
    if (entry.type !== item?.type || entry.sha256 !== item.sha256 || entry.target !== item.target
      || (entry.mode! & 0o111) !== (item.mode! & 0o111)) {
      throw new Error(`介质文件与指定 Git 快照不符：${path}`)
    }
    carried.delete(path)
  }
  if ([...carried.keys()].some(path => !outputs.includes(path))) throw new Error('介质包含不属于指定 Git 快照的文件')
}

function generationFile(prefix: string, component: Component, id: string) {
  return join(generationDirectory(prefix, component, id), 'generation.json')
}

function readGeneration(prefix: string, component: Component, id: string) {
  const state = readJson(generationFile(prefix, component, id)) as AppliedComponent & { baseline?: true }
  if (!validApplied(component, state) || state.generation !== id) throw new Error('保留的组件代次无效')
  return state
}

function retainGeneration(prefix: string, component: Component, record: AppliedComponent, options: { root?: string; baseline?: true }) {
  const target = generationDirectory(prefix, component, record.generation)
  if (existsSync(target)) {
    const known = readGeneration(prefix, component, record.generation)
    if (known.commit !== record.commit) throw new Error('组件代次已存在且提交身份不同')
    return
  }
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
  const temporary = componentScratch(prefix, 'generation', dirname(target))
  try {
    if (options.root) copyTree(options.root, join(temporary, 'media'))
    durableJson(prefix, join(temporary, 'generation.json'), { ...record, baseline: options.baseline })
    run('sync', ['-f', '--', temporary], { timeout: 0 })
    renameSync(temporary, target)
    syncDirectory(dirname(target))
  } finally { rmSync(temporary, { recursive: true, force: true }) }
}

function journalPath(prefix: string) { return join(stateRoot(prefix), 'transaction.json') }

function publishComponent(prefix: string, state: Applied, component: Component, next: AppliedComponent) {
  durableJson(prefix, pointer(prefix), { schema_version: 1, components: { ...state.components, [component]: next } })
}

function assertCoreCompatible(repository: string, paths: string[], from: string, to: string) {
  const protectedFiles = new Set(['workspace.json', 'config/sites.json', 'config/deployment.yaml',
    'config/business-access.json', 'config/assistant-workspace.json', 'config/repositories.json'])
  const changed = paths.filter(path => {
    if (!protectedFiles.has(path)) return false
    if (!path.endsWith('.json')) return true
    // 已部署身份和启动配置按字段比较。只有扩展声明属于数据资产。
    try {
      const before = JSON.parse(git(repository, 'show', `${from}:${path}`))
      const after = JSON.parse(git(repository, 'show', `${to}:${path}`))
      if (path === 'workspace.json') {
        delete before.extensions
        delete after.extensions
      }
      return !isDeepStrictEqual(before, after)
    } catch { return true }
  })
  if (changed.length) throw new Error(`数据仓更新改变平台启动配置，须随整包更新：${changed.join('、')}`)
}

function changedPaths(repository: string, from: string, to: string) {
  return git(repository, 'diff', '--name-only', '--no-renames', '-z', from, to, '--').split('\0').filter(Boolean)
}

function pathsOverlap(left: string, right: string) {
  return left === right || left.startsWith(right + '/') || right.startsWith(left + '/')
}

function prepareSwitch(repository: string, comparison: string, component: Component, from: string, to: string) {
  const paths = changedPaths(comparison, from, to)
  if (paths.some(path => /(^|\/)(\.git|\.local|node_modules)(\/|$)/.test(path))) throw new Error('组件提交包含运行状态或管理目录')
  if (component === dataComponent) assertCoreCompatible(comparison, paths, from, to)
  const staged = git(repository, 'diff', '--cached', '--name-only', '-z', from, '--').split('\0').filter(Boolean)
  if (staged.length || existsSync(join(repository, '.git/MERGE_HEAD'))) throw new Error('目标组件存在 Git 暂存修改或未完成合并')
  const local = git(repository, 'diff', '--name-only', '-z', '--').split('\0').filter(Boolean)
  const untracked = git(repository, 'ls-files', '--others', '--exclude-standard', '-z').split('\0').filter(Boolean)
  const conflicts = paths.filter(path => [...local, ...untracked].some(other => pathsOverlap(path, other)))
  const tracked = new Set(git(repository, 'ls-files', '-z').split('\0'))
  for (const path of paths) {
    // 现场文件和冻结制品也可能被 Git 忽略。检查新增路径，避免 Git 更新时覆盖原位字节。
    const pieces = path.split('/')
    for (let index = 1; index <= pieces.length; index++) {
      const ancestor = pieces.slice(0, index).join('/')
      const stat = lstatSync(join(repository, ancestor), { throwIfNoEntry: false })
      if (stat && !tracked.has(ancestor) && (!stat.isDirectory() || index === pieces.length)) conflicts.push(path)
    }
  }
  if (conflicts.length) throw new Error(`组件更新会覆盖现场文件：${[...new Set(conflicts)].slice(0, 8).join('、')}`)
  return paths
}

function fetchComponent(repository: string, media: Media, checkout: string) {
  const bundle = join(media.root, repositoryBundle)
  const snapshot = readRepositorySnapshot(bundle, media.bundle.commit, null)
  const refs = snapshot?.refs.map(({ ref }) => `${ref}:${ref}`) ?? []
  git(repository, 'fetch', '--atomic', '--quiet', '--no-tags', '--update-shallow', '--no-write-fetch-head', '--', checkout, 'HEAD', ...refs)
  if (git(repository, 'rev-parse', '--verify', `${media.bundle.commit}^{commit}`).trim() !== media.bundle.commit) {
    throw new Error('目标 Git 没有收到指定组件提交')
  }
  if (snapshot?.assetHistory) installBusinessAssetHistory(repository, snapshot.commit, snapshot.assetHistory)
}

function installedExtensions(media: Media) {
  return media.bundle.extensions?.map(({ id }) => ({ id, output: join(installedExtensionRoot(media.generation), id) }))
}

/** 只在显式准备时按已应用代次核验磁盘制品，启动继续读取上一次完成的快照。 */
export function validateAppliedDataExtensions(prefix: string, dataRoot: string) {
  const entry = readAppliedComponents(prefix).components[dataComponent]
  if (!entry?.extensions) return undefined
  const root = join(generationDirectory(prefix, dataComponent, entry.generation), 'media')
  if (sha256File(join(root, manifestName)) !== entry.generation) throw new Error('已应用数据介质摘要不符')
  const media = inspectMedia(root, dataComponent, readManifest(workspaceLocalPath(prefix, 'installation.json')))
  if (media.bundle.commit !== entry.commit || !isDeepStrictEqual(installedExtensions(media), entry.extensions)) {
    throw new Error('已应用数据源或制品路径与保留介质不符')
  }
  for (const { id, output } of media.bundle.extensions!) {
    const installed = join(dataRoot, installedExtensionRoot(entry.generation), id)
    if (!lstatSync(installed, { throwIfNoEntry: false })?.isDirectory() || realpathSync(installed) !== installed) {
      throw new Error(`已应用扩展目录无效：${id}`)
    }
    const dependencies = join(installed, 'node_modules')
    const link = lstatSync(dependencies, { throwIfNoEntry: false })
    if (link && (!link.isSymbolicLink() || realpathSync(dependencies) !== realpathSync(join(prefix, 'packages/tooling/hep-deploy/platform-support/plugin/node_modules')))) {
      throw new Error(`已应用扩展的程序依赖链接无效：${id}`)
    }
    const expected = media.bundle.files.filter(file => file.path.startsWith(output + '/'))
      .map(file => ({ ...file, path: file.path.slice(output.length + 1) }))
    const problems = verifyEntries(installed, expected, ['node_modules'])
    if (problems.length) throw new Error(`已应用扩展内容校验失败：${id} ${problems.slice(0, 5).join('、')}`)
  }
  return { extensions: entry.extensions, generation: entry.generation }
}

function restoreComponentArtifacts(media: Media, data: string, checkout: string) {
  if (media.bundle.component === businessComponent) {
    const artifacts = media.artifact.businessArtifacts!
    // 先核对洁净候选，然后发布只追加的对象及生成制品。
    restoreWorkspaceBusinessArtifacts(checkout, data, artifacts)
    restoreWorkspaceBusinessOutputs(data, media.bundle.commit, media.artifact.businessOutputs!, checkout)
    return
  }
  for (const { id, output } of media.bundle.extensions ?? []) {
    const target = join(data, installedExtensionRoot(media.generation), id)
    const source = join(media.root, output)
    if (existsSync(target)) {
      const problems = verifyEntries(target, collectEntries(source), ['node_modules'])
      if (problems.length) throw new Error(`已保留的组件扩展损坏：${id}`)
      continue
    }
    mkdirSync(dirname(target), { recursive: true, mode: 0o755 })
    const temporary = componentScratch(data, 'extension', dirname(target))
    try {
      copyTree(source, join(temporary, 'output'))
      renameSync(join(temporary, 'output'), target)
      syncDirectory(dirname(target))
    } finally { rmSync(temporary, { recursive: true, force: true }) }
  }
  restoreInlineArtifacts(media, checkout, '')
}

function restoreInlineArtifacts(media: Media, data: string, business: string) {
  if (media.bundle.component === businessComponent) {
    restoreWorkspaceBusinessArtifacts(business, data, media.artifact.businessArtifacts!)
    return
  }
  // 已发布制品按目录固定为不可变版本。现场既有对象验证一致后直接复用。
  restoreFrozenCompositions(data, missingFrozenArtifacts(media, data))
  retainFrozenCompositionSources(data, media.artifact.frozen)
}

function missingFrozenArtifacts(media: Media, data: string) {
  return media.artifact.frozen.filter(item => {
    const file = join(data, 'mcp/compositions', item.asset.id, 'versions', item.asset.flowDigest, 'bundle.json')
    if (!existsSync(file)) return true
    if (!lstatSync(file).isFile() || sha256File(file) !== item.asset.sha256) throw new Error(`冻结组合制品冲突：${item.asset.id}`)
    return false
  })
}

function checkInlineArtifacts(media: Media, data: string, business: string, changed: string[]) {
  missingFrozenArtifacts(media, data)
  for (const { path, lock } of media.artifact.businessArtifacts?.artifacts ?? []) {
    // 对象库按内容追加。现场未受本次 Git 切换管理的文件需要预先相符。
    inspectBusinessArtifact(businessArtifactObject(data, lock), lock)
    if (!changed.includes(path)) inspectBusinessArtifact(join(business, path), lock)
  }
}

function verifyPeer(component: Component, candidate: string, data: string, business: string) {
  if (component === businessComponent) {
    verifyBusinessCatalog(data, candidate)
    verifyBusinessImports(data, candidate)
  } else {
    immediatelyAvailableData(candidate, relative(data, business))
    verifyBusinessImports(candidate, business)
  }
}

function checkoutPrior(root: string, commit: string, staging: string, origin: string, selection?: ReturnType<typeof businessSnapshotSelection>) {
  const bundle = join(staging, 'prior.bundle')
  writeRepositorySnapshot(root, bundle, commit, null, selection?.refs, selection?.assetHistory)
  const tree = join(staging, 'prior')
  restore(tree, bundle, commit, origin)
  return tree
}

function comparisonRepository(current: string, candidate: string, temporary: string) {
  const compare = join(temporary, 'compare')
  mkdirSync(compare)
  git(compare, 'init', '--bare', '--quiet')
  const objects = [current, candidate].map(root => resolve(root, git(root, 'rev-parse', '--git-path', 'objects').trim()))
  if (objects.some(directory => /[\r\n]/.test(directory))) throw new Error('组件 Git 对象目录不能包含换行')
  writeFileSync(join(compare, 'objects/info/alternates'), objects.join('\n') + '\n', { mode: 0o600 })
  return compare
}

export async function updateComponent(options: UpdateOptions) {
  const { component, dryRun, rollback } = options
  if (!isComponent(component) || !isAbsolute(options.prefix) || (rollback ? Boolean(options.bundle) : !options.bundle)) {
    throw new Error('请选择单一组件和更新 ZIP，或选择单组件回滚')
  }
  const prefix = resolve(options.prefix), workspace = dirname(prefix)
  if (prefix !== join(workspace, bundlePaths.program) || !existsSync(workspaceLocalPath(prefix, 'applied-platform.json'))) {
    throw new Error('组件更新需要具有启动快照的平台离线安装，请先全新安装当前平台')
  }
  const installed = readManifest(workspaceLocalPath(prefix, 'installation.json'))
  if (!installed.workspace?.repositories.some(item => item.name === 'business') || !installed.data?.commit) {
    throw new Error('当前安装清单没有完整的随包仓库来源')
  }
  const data = join(workspace, workspaceInstallDataPath(installed.workspace.directoryLayoutVersion))
  requireInstalledPlatformGeneration(prefix, data)
  if (component === businessComponent && platformDeveloper(data)) throw new Error('个人业务工作树通过 Git 协作同步，不能用业务快照替换')
  const business = join(workspace, bundlePaths.business)
  const repository = component === businessComponent ? business : data
  assertRepository(data)
  assertRepository(business)
  const release = acquireInstallationGuard(installationLockRoot(prefix, data), `component-${rollback ? 'rollback' : 'update'}`, !dryRun)
  try {
    const temporary = componentScratch(prefix, 'apply')
    try {
      const pending = journalPath(prefix)
      if (existsSync(pending)) {
        if (dryRun) throw new Error('组件更新有待恢复的事务，请在同一安装上重试正式命令')
        recoverTransaction(prefix, data, business, installed)
      }
      return await applyComponent({
        component, prefix, data, business, repository, installed, temporary, rollback, dryRun, archive: options.bundle,
      })
    } finally { rmSync(temporary, { recursive: true, force: true }) }
  } finally { release() }
}

function prepareComponentCheckout(input: { component: Component; repository: string; temporary: string },
  commit: string, origin: string, media?: Media) {
  const { component, repository, temporary } = input
  if (!media) {
    const selection = component === businessComponent ? businessSnapshotSelection(repository, commit) : undefined
    return checkoutPrior(repository, commit, temporary, origin, selection)
  }
  const checkout = join(temporary, 'checkout')
  restore(checkout, join(media.root, repositoryBundle), commit, origin)
  assertPayloadMatchesGit(media, checkout)
  if (component === businessComponent) copyPackagedBusinessBuilds(media, checkout)
  return checkout
}

function copyPackagedBusinessBuilds(media: Media, checkout: string) {
  for (const { build, files } of media.artifact.businessOutputs!.main) {
    const relative = build.root.slice(media.candidate.length + 1)
    for (const file of files) {
      const target = join(checkout, relative, file.path)
      if (!existsSync(target)) copyTree(join(build.root, file.path), target)
    }
  }
}

function readApplicationMedia(input: {
  component: Component; prefix: string; data: string; installed: Manifest; temporary: string; archive?: string
}, origin: string, prior?: ReturnType<typeof readGeneration>) {
  const { component, prefix, data, installed, temporary } = input
  if (prior?.baseline) return
  const root = prior ? join(generationDirectory(prefix, component, prior.generation), 'media') : join(temporary, 'media')
  if (!prior) {
    const archive = resolve(input.archive!)
    if (!lstatSync(archive, { throwIfNoEntry: false })?.isFile()) throw new Error('组件更新包必须是普通文件')
    const checksum = archive + '.sha256'
    if (existsSync(checksum) && readFileSync(checksum, 'utf8').split(/\s+/)[0] !== sha256File(archive)) throw new Error('组件 ZIP 的 SHA-256 校验失败')
    zipExtract(archive, root)
  }
  const media = inspectMedia(root, component, installed)
  if (prior && (media.generation !== prior.generation || media.bundle.commit !== prior.commit)) throw new Error('回滚介质和保留的应用代次不符')
  if (media.bundle.origin !== origin) throw new Error('组件更新包来源与已安装 Git 仓不一致')
  if (componentEnvironment(data, media.bundle.environment) !== media.bundle.arch) throw new Error('更新包环境与当前部署条件不符')
  return media
}

async function applyComponent(input: { component: Component; prefix: string; data: string; business: string; repository: string;
  installed: Manifest; temporary: string; rollback?: boolean; dryRun?: boolean; archive?: string }) {
  const { component, prefix, data, business, repository, installed, temporary, rollback, dryRun } = input
  const state = readAppliedComponents(prefix)
  const current = state.components[component]
  const baseline = (component === businessComponent ? installed.workspace?.repositories.find(item => item.name === 'business')?.commit : installed.data?.commit)!
  const from = head(repository)
  const ref = gitRef(repository)
  if (ref !== installedComponentRef(component, installed) || from !== (current?.commit ?? baseline)) {
    throw new Error('目标组件 Git 分支或提交偏离应用记录，保留现场并停止更新')
  }
  const origin = repositoryOrigin(repository)
  if (rollback && !current?.previous) throw new Error('组件没有可回滚的已应用代次')
  const prior = rollback ? readGeneration(prefix, component, current!.previous!) : undefined
  const media = readApplicationMedia(input, origin, prior)
  const to = media?.bundle.commit ?? prior!.commit
  const original = current ?? { commit: from, generation: sha256Text(JSON.stringify({ component, baseline: from, program: installed.package.commit })) }
  const recorded = media ? { commit: to, generation: media.generation, extensions: installedExtensions(media) } : prior!
  const result = {
    component, previous_commit: from, applied_commit: to, generation: recorded.generation,
    activation: component === dataComponent
      ? 'pending-offline-prepare' : 'next-business-source-read',
    running_version: 'unverified',
  }
  if (original.generation === recorded.generation) return { status: 'unchanged', ...result }

  const checkout = prepareComponentCheckout(input, to, origin, media)
  const compare = comparisonRepository(repository, checkout, temporary)
  const changed = prepareSwitch(repository, compare, component, from, to)
  if (media) checkInlineArtifacts(media, data, business, changed)
  await verifyComponentApplication(component, checkout, prefix, data, business)
  if (dryRun) return { status: 'planned', ...result, changed }

  const next = { ...recorded, previous: original.generation }
  delete (next as typeof next & { baseline?: true }).baseline
  retainGeneration(prefix, component, original, { baseline: !current ? true : undefined })
  if (!current) git(repository, 'update-ref', `refs/hep/component-updates/${original.generation}`, from)
  if (media) {
    retainGeneration(prefix, component, next, { root: media.root })
    restoreComponentArtifacts(media, data, checkout)
    fetchComponent(repository, media, checkout)
  }
  const transaction: Journal = { schema_version: 1, component, ref, from, to, changed, next }
  commitComponentApplication(input, transaction, media)
  return { status: rollback ? 'rolled-back' : 'applied', ...result, changed }
}

async function verifyComponentApplication(component: Component, checkout: string, prefix: string, data: string, business: string) {
  verifyPeer(component, checkout, data, business)
  if (component !== businessComponent) return
  const blocked = await componentBusinessSourceImpact(installedLocation(prefix, data), business, checkout)
  if (blocked.length) throw Error(blocked.join('\n'))
}

function commitComponentApplication(input: { prefix: string; data: string; business: string; repository: string },
  transaction: Journal, media?: Media) {
  const { prefix, data, business, repository } = input
  const { from, to, ref } = transaction
  git(repository, 'read-tree', '-n', '-m', '-u', from, to)
  if (head(repository) !== from || gitRef(repository) !== ref) throw new Error('组件分支在应用前变化')
  durableJson(prefix, journalPath(prefix), transaction)
  try { completeTransaction(prefix, data, business, transaction, media) }
  catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    try { undoTransaction(prefix, repository, transaction) }
    catch (recovery) {
      const recoveryReason = recovery instanceof Error ? recovery.message : String(recovery)
      throw new Error(`组件事务需要恢复，保留事务记录：${reason}。恢复检查：${recoveryReason}`, { cause: error })
    }
    throw new Error(`组件应用失败，已恢复到 ${from}：${reason}`, { cause: error })
  }
}

function clearTransaction(prefix: string) {
  rmSync(journalPath(prefix))
  syncDirectory(stateRoot(prefix))
}

function undoTransaction(prefix: string, repository: string, transaction: Journal) {
  const { component, ref, from, to, changed, next } = transaction
  if (readAppliedComponents(prefix).components[component]?.generation === next.generation) throw new Error('应用指针已发布，需要完成回读')
  const current = head(repository)
  if (gitRef(repository) !== ref || (current !== from && current !== to)) throw new Error('组件 Git 分支已被外部修改')
  const indexDiff = (commit: string) => git(repository, 'diff', '--cached', '--name-only', '-z', commit, '--')
  if (from !== to && !indexDiff(to)) git(repository, 'read-tree', '-m', '-u', to, from)
  else if (indexDiff(from)) throw new Error('组件 Git 索引不属于本次事务')
  const remaining = git(repository, 'diff', '--name-only', '-z', from, '--').split('\0')
  if (remaining.some(path => changed.includes(path))) throw new Error('组件 Git 仍有部分文件处于切换中')
  if (current !== from) git(repository, 'update-ref', '--no-deref', ref, from, current)
  run('sync', ['-f', '--', repository], { timeout: 0 })
  clearTransaction(prefix)
}

function completeTransaction(prefix: string, data: string, business: string, transaction: Journal, media?: Media) {
  const { component, ref, from, to, next } = transaction
  const repository = component === businessComponent ? business : data
  const current = head(repository)
  if (gitRef(repository) !== ref || (current !== from && current !== to)) throw new Error('恢复期间组件 Git 分支发生外部变化')
  if (current !== to) {
    git(repository, 'read-tree', '-m', '-u', from, to)
    git(repository, 'update-ref', '--no-deref', ref, to, from)
  }
  if (media) restoreInlineArtifacts(media, data, business)
  verifyPeer(component, repository, data, business)
  if (head(repository) !== to) throw new Error('应用后回读的组件提交不符')
  run('sync', ['-f', '--', repository], { timeout: 0 })
  publishComponent(prefix, readAppliedComponents(prefix), component, next)
  clearTransaction(prefix)
}

function recoverTransaction(prefix: string, data: string, business: string, installed: Manifest) {
  const transaction = readJson(journalPath(prefix)) as Journal
  if (transaction?.schema_version !== 1 || !isComponent(transaction.component) || transaction.ref !== installedComponentRef(transaction.component, installed)
    || !commitOf(transaction.from) || !commitOf(transaction.to) || !validApplied(transaction.component, transaction.next)
    || !Array.isArray(transaction.changed) || transaction.changed.some(path => typeof path !== 'string')
    || transaction.next.commit !== transaction.to) throw new Error('组件恢复记录无效')
  const generation = readGeneration(prefix, transaction.component, transaction.next.generation)
  const media = generation.baseline ? undefined : inspectMedia(
    join(generationDirectory(prefix, transaction.component, generation.generation), 'media'), transaction.component, installed)
  if (media && (media.generation !== generation.generation || media.bundle.commit !== transaction.to)) throw new Error('组件恢复介质有误')
  completeTransaction(prefix, data, business, transaction, media)
}
