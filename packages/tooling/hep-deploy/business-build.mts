import { businessPluginDirectory } from '@harness-engineering-platform/hep-assets/harness-runtime-config'
import { allocatePublicationScratch, ensurePublicationParent, withPublicationScratch } from '@harness-engineering-platform/hep-context/migration-file'
import { chmodSync, copyFileSync, existsSync, globSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, delimiter, dirname, join, posix, relative, resolve } from 'node:path'
import { sameDirectoryMount, userHome, workspaceLocalPath, workspaceLocalRelativePath } from '../../host/hep-context/contracts/paths.ts'
import { preparedBuildNpm } from './build/build-npm.mts'
import { businessSource, runtimeSource } from '@harness-engineering-platform/hep-assets/source'
import { isBusinessAncestor } from '../../host/hep-assets/contracts/business-git-history.ts'
import { businessVariantDeclarations } from '../../host/hep-compute-variants/contracts/declarations.ts'
import { dataPath } from '../../host/hep-assets/contracts/asset-files.ts'
import { assertAssetPath } from '../../host/hep-assets/contracts/candidate-files.ts'
import { businessAgentsRoot } from '../../host/hep-context/contracts/workspace.ts'
import { run } from './fsutil.mts'
import { collectEntries, sha256File, sha256Text, verifyEntries, type FileEntry, type Manifest } from './manifest.mts'
import { bundlePaths } from './bundle-layout.mts'
import { agentCommand } from './agent/process.mts'
import { businessArtifactObject, inspectBusinessArtifact, readBusinessArtifactLocks, type LockedBusinessArtifact } from './agent/artifact-groups.mts'
import type { AgentPackageHooks } from './agent/types.mts'
import { inspectWorkspaceBusinessArtifacts, verifyWorkspaceBusinessArtifacts } from './workspace-artifacts.mts'

const localReceipt = { schemaVersion: 2, node: process.version, platform: process.platform, arch: process.arch }
const installedReceipt = { schemaVersion: 1, source: 'deployment-media' }
export const installedBusinessBuildDirectory = workspaceLocalRelativePath('artifacts', 'business-builds')
const variantBuildMediaDirectory = `${bundlePaths.offline}/business-variant-builds`
const npmNetworkEnv = ['HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'no_proxy', 'all_proxy',
  'NODE_EXTRA_CA_CERTS', 'NODE_USE_SYSTEM_CA', 'SSL_CERT_FILE', 'SSL_CERT_DIR']
const npmInstallConfig = ['cache', 'offline', 'prefer_offline', 'prefer_online', 'registry', 'ca', 'cafile', 'strict_ssl', 'proxy',
  'https_proxy', 'noproxy', 'userconfig', 'globalconfig', 'logs_max']

interface BusinessBuild {
  directory: string
  root: string
  inputs: FileEntry[]
  lockedInputs: Map<string, LockedBusinessArtifact>
  inputSha256?: string
  outputs: string[]
}

interface BusinessPreparationOptions {
  offline?: boolean
  verifyOnly?: boolean
  workingTree?: boolean
  exactCommit?: boolean
  snapshot?: { checkout: string; artifactRoot: string }
}

function declaredPaths(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || !value.length || !value.every(path => typeof path === 'string')
    || new Set(value).size !== value.length) throw new Error(`业务插件构建的 ${label} 必须是非重复路径列表`)
  return value
}

function buildInputFiles(file: string, relative: string) {
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (!stat) return { files: [], type: undefined }
  if (stat.isDirectory()) {
    const files = collectEntries(file).map(entry => ({ ...entry, path: `${relative}/${entry.path}` }))
    if (files.some(entry => entry.type !== 'file')) throw new Error(`业务插件构建输入必须是普通文件：${relative}`)
    return { files, type: 'directory' }
  }
  if (!stat.isFile()) throw new Error(`业务插件构建输入必须是普通文件：${relative}`)
  return { files: [{ path: relative, type: 'file' as const, sha256: sha256File(file), mode: stat.mode & 0o777 }], type: 'file' }
}

function buildInputProjection(root: string, relative: string, locks: ReadonlyMap<string, LockedBusinessArtifact>) {
  const { files, type } = buildInputFiles(dataPath(root, relative), relative)
  const selected = new Map(files.map(entry => [entry.path, entry]))
  for (const [path, lock] of locks) {
    const direct = path === relative
    if (!direct && !path.startsWith(relative + '/')) continue
    if ((direct && type === 'directory') || (!direct && type === 'file')) {
      throw new Error(`业务插件构建输入与锁定文件的路径类型冲突：${path}`)
    }
    const inline = selected.get(path)
    if (inline && inline.sha256 !== lock.sha256) throw new Error(`业务插件构建输入的摘要与锁不符：${path}`)
    selected.set(path, { path, type: 'file', sha256: lock.sha256, mode: 0o644 })
  }
  if (!selected.size) throw new Error(`业务插件构建输入不是非空普通文件集：${relative}`)
  return selected.values()
}

function declaredInputs(root: string, paths: string[], locks: ReadonlyMap<string, LockedBusinessArtifact>): FileEntry[] {
  const entries = new Map<string, FileEntry>()
  for (const relative of paths) {
    assertAssetPath(relative)
    if (relative.split('/').some(part => part === '.hep/state' || part === 'lib')) throw new Error('业务插件构建输入不能包含生成文件或本地状态')
    for (const entry of buildInputProjection(root, relative, locks)) {
      assertAssetPath(entry.path)
      // Git 快照只保留可执行位，打包与来源解包的 umask 不改变输入身份。
      entries.set(entry.path, { ...entry, mode: entry.mode! & 0o111 ? 0o755 : 0o644 })
    }
  }
  return [...entries.values()].sort((a, b) => a.path.localeCompare(b.path))
}

export function businessBuilds(candidate: string): BusinessBuild[] {
  const locks = readBusinessArtifactLocks(candidate)
  return globSync(businessPluginDirectory(candidate) + '/*/package.json', { cwd: candidate }).sort().flatMap(path => {
    const directory = posix.dirname(path), root = dataPath(candidate, directory)
    const pkg = JSON.parse(readFileSync(dataPath(candidate, path), 'utf8'))
    const build = pkg.hep?.build
    if (build === undefined) return []
    const inputs = declaredPaths(build?.inputs, 'inputs'), outputs = declaredPaths(build?.outputs, 'outputs')
    if (!inputs.includes('package.json') || !inputs.includes('package-lock.json') || typeof pkg.scripts?.build !== 'string'
      || outputs.some(file => !/^lib\/(?:[A-Za-z0-9][A-Za-z0-9_.-]*\/)*[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(file))) {
      throw new Error(`业务插件构建需要 npm build、锁文件及明确的 lib 输出：${directory}`)
    }
    if (build.identity !== undefined && build.identity !== 'commit' && build.identity !== 'inputs') {
      throw new Error(`业务插件构建的 identity 必须是 commit 或 inputs：${directory}`)
    }
    const prefix = directory + '/'
    const packageLocks = new Map(locks.filter(lock => lock.path.startsWith(prefix)).map(lock => [lock.path.slice(prefix.length), lock]))
    const entries = declaredInputs(root, inputs, packageLocks)
    const lockedInputs = new Map(entries.flatMap(({ path }) => {
      const lock = packageLocks.get(path)
      return lock ? [[path, lock] as const] : []
    }))
    const inputSha256 = build.identity === 'inputs' ? sha256Text(JSON.stringify(entries)) : undefined
    return [{ directory, root, inputs: entries, lockedInputs, inputSha256, outputs: [...outputs].sort() }]
  })
}

function buildKey(build: BusinessBuild, commit: string, identity: typeof localReceipt | typeof installedReceipt, exactCommit = identity === installedReceipt): string {
  if (!/^[a-f0-9]{40}$/.test(commit)) throw new Error('无法取得业务插件明确的完整 Git 提交')
  const { schemaVersion, ...producer } = identity
  if (build.inputSha256) return sha256Text(JSON.stringify({ schemaVersion, ...producer, inputSha256: build.inputSha256,
    ...(exactCommit && { commit }) }))
  return sha256Text(JSON.stringify({ schemaVersion, commit, ...producer, inputs: build.inputs }))
}

function cachePath(dataRoot: string, build: BusinessBuild, commit: string, exactCommit = false): string {
  return workspaceLocalPath(dataRoot, 'artifacts', 'business-builds', buildKey(build, commit, localReceipt, exactCommit))
}

function installedBuildPath(dataRoot: string, build: BusinessBuild, commit: string): string {
  return dataPath(dataRoot, `${installedBusinessBuildDirectory}/${buildKey(build, commit, installedReceipt)}`)
}

function cachedFiles(root: string, build: BusinessBuild, commit: string, identity: typeof localReceipt | typeof installedReceipt, exactCommit = false): FileEntry[] | undefined {
  if (!existsSync(root)) return
  if (!lstatSync(root).isDirectory()) throw new Error('业务插件构建缓存不是普通目录')
  const receipt = JSON.parse(readFileSync(dataPath(root, 'receipt.json'), 'utf8')), { files } = receipt
  if (receipt.key !== basename(root) || !/^[a-f0-9]{40}$/.test(receipt.commit)
    || receipt.inputSha256 !== build.inputSha256 || ((exactCommit || identity === installedReceipt || !build.inputSha256) && receipt.commit !== commit)
    || Object.entries(identity).some(([name, value]) => receipt[name] !== value)
    || !Array.isArray(files)
    || JSON.stringify(files.map(entry => entry.path).sort()) !== JSON.stringify(build.outputs)
    || files.some(entry => entry.type !== 'file' || !/^[a-f0-9]{64}$/.test(entry.sha256))) throw new Error('业务插件构建缓存清单不完整')
  const problems = verifyEntries(dataPath(root, 'files'), files)
  if (problems.length) throw new Error(`业务插件构建缓存校验失败：${problems.join('、')}`)
  return files
}

function readInstalledBuild(parent: string, build: BusinessBuild, commit: string) {
  const current = dataPath(parent, buildKey(build, commit, installedReceipt))
  const files = cachedFiles(current, build, commit, installedReceipt)
  if (files || !build.inputSha256) return { directory: current, files }
  const previous = dataPath(parent, buildKey(build, commit, installedReceipt, false))
  if (!existsSync(previous)) return { directory: current, files }
  const receipt = JSON.parse(readFileSync(dataPath(previous, 'receipt.json'), 'utf8'))
  if (receipt.commit !== commit) return { directory: current, files }
  return { directory: previous, files: cachedFiles(previous, build, commit, installedReceipt) }
}

function publishBuild(target: string, staging: string, build: BusinessBuild, commit: string, identity: typeof localReceipt | typeof installedReceipt, exactCommit = false) {
  const files = collectEntries(dataPath(staging, 'files'))
  writeFileSync(join(staging, 'receipt.json'), JSON.stringify({
    ...identity, key: basename(target), commit, inputSha256: build.inputSha256, files,
  }) + '\n')
  try { renameSync(staging, target) }
  catch (error) {
    const existing = cachedFiles(target, build, commit, identity, exactCommit)
    if (!existing) throw error
    if (JSON.stringify(existing) !== JSON.stringify(files)) throw new Error(`同一业务插件构建身份出现不同输出：${build.directory}`)
  }
}

function copyEntry(source: string, target: string, entry: FileEntry, sourceFile = dataPath(source, entry.path)): void {
  const destination = dataPath(target, entry.path)
  mkdirSync(dirname(destination), { recursive: true })
  copyFileSync(sourceFile, destination)
  chmodSync(destination, entry.mode!)
  if (sha256File(destination) !== entry.sha256) throw new Error(`业务插件构建文件在复制期间变化：${entry.path}`)
}

function buildStaging(scratch: string, target: string): string {
  if (!sameDirectoryMount(scratch, dirname(target))) throw new Error('业务构建产物与数据仓 .tmp 须在同一文件系统')
  const staging = join(scratch, 'build')
  mkdirSync(staging, { mode: 0o700 })
  return staging
}

function publishInstalledBuild(dataRoot: string, target: string, { build, commit, files, from, mode = 0o700 }: {
  build: BusinessBuild; commit: string; files: FileEntry[]; from: string; mode?: number
}) {
  ensurePublicationParent(target, dataRoot)
  withPublicationScratch(dataRoot, scratch => {
    const staging = buildStaging(scratch, target)
    for (const entry of files) copyEntry(from, join(staging, 'files'), entry)
    chmodSync(staging, mode)
    publishBuild(target, staging, build, commit, installedReceipt)
  })
}

function lockedBuildInput(dataRoot: string, lock: LockedBusinessArtifact) {
  if (inspectBusinessArtifact(lock.inline, lock)) return lock.inline
  const source = businessArtifactObject(dataRoot, lock)
  if (!inspectBusinessArtifact(source, lock)) throw new Error(`业务插件构建输入制品缺失：${lock.path}`)
  return source
}

function buildEnvironments(home: string, source: NodeJS.ProcessEnv, offline: boolean) {
  const temporary = dirname(home)
  const base = { HOME: home, TMPDIR: temporary, TMP: temporary, TEMP: temporary,
    PATH: `${dirname(process.execPath)}${delimiter}${process.env.PATH ?? '/usr/bin:/bin'}` }
  const hostHome = userHome()
  const install: NodeJS.ProcessEnv = { ...base, npm_config_cache: join(hostHome, '.npm'), npm_config_userconfig: join(hostHome, '.npmrc') }
  for (const name of npmNetworkEnv) if (process.env[name] !== undefined) install[name] = process.env[name]
  for (const setting of npmInstallConfig) {
    const key = `npm_config_${setting}`, value = process.env[key] ?? process.env[key.toUpperCase()]
    if (value !== undefined) install[key] = value
  }
  if (offline) install.npm_config_offline = 'true'
  // 仅取包进程可读取打包机的 npm 设置。配方用私有 HOME 和自身已锁定的依赖。
  const build = { ...base, ...source, npm_config_offline: 'true',
    npm_config_userconfig: join(home, 'npm-userrc'), npm_config_globalconfig: join(home, 'npm-globalrc') }
  return { install, build }
}

async function prepareBuild(dataRoot: string, build: BusinessBuild, commit: string, hooks: AgentPackageHooks, offline: boolean,
  artifactRoot = dataRoot, exactCommit = false): Promise<void> {
  if (readInstalledBuild(dataPath(dataRoot, installedBusinessBuildDirectory), build, commit).files) return
  const target = cachePath(dataRoot, build, commit, exactCommit)
  if (cachedFiles(target, build, commit, localReceipt, exactCommit)) return
  ensurePublicationParent(target, dataRoot)
  const scratch = allocatePublicationScratch(dataRoot)
  try {
    const temporary = buildStaging(scratch.path, target)
    const source = join(temporary, 'source'), staged = join(temporary, 'result'), files = join(staged, 'files'), home = join(temporary, 'home')
    for (const entry of build.inputs) {
      const lock = build.lockedInputs.get(entry.path)
      copyEntry(build.root, source, entry, lock && lockedBuildInput(artifactRoot, lock))
    }
    mkdirSync(home, { mode: 0o700 })
    const identity = build.inputSha256 ? { HEP_BUSINESS_BUILD_INPUT_SHA256: build.inputSha256 } : { HEP_BUSINESS_BUILD_COMMIT: commit }
    const env = buildEnvironments(home, identity, offline)
    hooks.onProgress?.({ stage: 'resources', message: `正在准备业务插件构建：${build.directory}` })
    const npm = preparedBuildNpm(env.build)
    const command = { cwd: source, signal: hooks.signal, capture: false }
    const path = [dirname(process.execPath), dirname(npm), process.env.PATH ?? '/usr/bin:/bin'].join(delimiter)
    await agentCommand(npm, ['ci', '--prefer-offline', '--legacy-peer-deps', '--ignore-scripts', '--no-audit', '--no-fund'], { ...command, env: { ...env.install, PATH: path } })
    await agentCommand(npm, ['run', 'build'], { ...command, env: { ...env.build, PATH: path } })
    for (const path of build.outputs) {
      const generated = dataPath(source, path)
      if (!lstatSync(generated, { throwIfNoEntry: false })?.isFile()) throw new Error(`业务插件构建未生成声明文件：${path}`)
      const output = dataPath(files, path)
      mkdirSync(dirname(output), { recursive: true })
      copyFileSync(generated, output)
    }
    hooks.signal?.throwIfAborted()
    publishBuild(target, staged, build, commit, localReceipt, exactCommit)
  } finally { scratch.close() }
}

function businessGitHead(repository: string): string {
  return run('git', ['-C', repository, 'rev-parse', 'HEAD']).trim()
}

export async function prepareSelectedBusinessBuilds(dataRoot: string, selector: string, hooks: AgentPackageHooks = {},
  { offline = process.env.HEP_OFFLINE === '1' }: Pick<BusinessPreparationOptions, 'offline'> = {}): Promise<void> {
  const source = runtimeSource(dataRoot, selector)
  const candidate = resolve(source.repository_root, source.candidate_root, '..')
  const builds = businessBuilds(candidate)
  if (!builds.length) return
  const commit = source.source_commit ?? businessGitHead(source.business_repository)
  for (const build of builds) await prepareBuild(dataRoot, build, commit, hooks, offline)
}

async function prepareWorkspaceBusinessBuilds(repository: string, dataRoot: string, commit: string,
  hooks: AgentPackageHooks, options: BusinessPreparationOptions) {
  const candidates = workspaceCandidates(repository).map(relative => dataPath(repository, relative))
  if (!options.verifyOnly) {
    const offline = options.offline ?? process.env.HEP_OFFLINE === '1'
    for (const candidate of candidates) {
      for (const build of businessBuilds(candidate)) {
        await prepareBuild(dataRoot, build, commit, hooks, offline, options.snapshot?.artifactRoot, options.exactCommit)
      }
    }
  }
  // 开发和介质验证都核对 Runtime 实际装载的输入，包含未提交的改动。
  for (const candidate of candidates) preparedBusinessOutputs(candidate, dataRoot, commit, !options.exactCommit,
    options.exactCommit ? repository : undefined, undefined, options.exactCommit)
}

export async function preparePlatformBusinessBuilds(dataRoot: string, hooks: AgentPackageHooks = {},
  options: BusinessPreparationOptions = {}): Promise<void> {
  const repository = options.snapshot?.checkout ?? businessAgentsRoot(dataRoot)
  if (!existsSync(join(repository, '.git'))) return
  const commit = businessGitHead(repository)
  if (options.verifyOnly || options.workingTree || options.snapshot) {
    await prepareWorkspaceBusinessBuilds(repository, dataRoot, commit, hooks, options)
  } else {
    const tree = run('git', ['-C', repository, 'ls-tree', '-r', '--name-only', commit, '--', 'agents']).split('\n')
    const harnesses = new Set(tree.filter(path => /^agents\/[a-z0-9-]+\/harness\.yaml$/.test(path)).map(path => path.split('/')[1]))
    const manifests = tree.filter(path => /^agents\/[a-z0-9-]+\/dsh-home\/profiles\/(?:web|sdk)\/harness-bundle\/plugins\/[^/]+\/package\.json$/.test(path)
      && harnesses.has(path.split('/')[1]))
    const selected = new Set(manifests.filter(path => JSON.parse(run('git', ['-C', repository, 'show', `${commit}:${path}`])).hep?.build !== undefined)
      .map(path => path.split('/')[1]))
    for (const id of selected) await prepareSelectedBusinessBuilds(dataRoot, `business:${id}@${commit}`, hooks, options)
  }
  for (const { build, commit: frozen } of variantBuilds(dataRoot, repository, repository, commit)) {
    if (!options.verifyOnly) await prepareBuild(dataRoot, build, frozen, hooks, options.offline ?? process.env.HEP_OFFLINE === '1',
      options.snapshot?.artifactRoot, options.exactCommit)
    if (!readPreparedBuild(dataRoot, build, frozen, undefined, options.exactCommit).files) {
      throw new Error(`固定变体的业务插件构建产物尚未准备：${build.directory}`)
    }
  }
  if (businessGitHead(repository) !== commit) throw new Error('业务来源在制品准备期间变化，请按当前提交重新准备')
}

export async function verifyFrozenWorkspaceBusinessBuilds(dataRoot: string, repository: string, commit: string, prepare = false) {
  if (businessGitHead(repository) !== commit || run('git', ['-C', repository, 'status', '--porcelain=v1', '--untracked-files=normal']).trim()) {
    throw new Error('正式业务构建须使用当前来源锁对应的干净提交')
  }
  verifyWorkspaceBusinessArtifacts(repository, dataRoot)
  await preparePlatformBusinessBuilds(dataRoot, {}, {
    snapshot: { checkout: repository, artifactRoot: dataRoot }, exactCommit: true, verifyOnly: !prepare,
  })
}

function trackedOutputs(build: BusinessBuild, candidate: string, commit: () => string, liveCheckout: boolean, fixedRepository?: string, fixedSourcePath?: string) {
  if (liveCheckout) return new Set(run('git', ['-C', build.root, 'ls-files', '-z', '--', ...build.outputs]).split('\0'))
  if (!fixedRepository) return
  const prefix = `${fixedSourcePath ?? `agents/${basename(candidate)}`}/${build.directory}/`
  const names = run('git', ['-C', fixedRepository, 'ls-tree', '-r', '--name-only', '-z', commit(), '--', prefix]).split('\0')
  return new Set(names.filter(path => path.startsWith(prefix)).map(path => path.slice(prefix.length)))
}

function readPreparedBuild(dataRoot: string, build: BusinessBuild, commit: string, mediaRoot?: string, exactCommit = false) {
  const parent = mediaRoot ? dataPath(mediaRoot, variantBuildMediaDirectory) : dataPath(dataRoot, installedBusinessBuildDirectory)
  const installed = readInstalledBuild(parent, build, commit)
  if (installed.files || mediaRoot) return installed
  const exact = cachePath(dataRoot, build, commit, true)
  const files = cachedFiles(exact, build, commit, localReceipt, true)
  if (files || exactCommit) return { directory: exact, files }
  const local = cachePath(dataRoot, build, commit)
  return { directory: local, files: cachedFiles(local, build, commit, localReceipt) }
}

function businessOutputProjection(candidate: string, dataRoot: string, resolveCommit: () => string, liveCheckout: boolean, fixedRepository?: string,
  fixedSourcePath?: string, mediaRoot?: string, exactCommit = false) {
  const files = new Map<string, { sourcePath: string; sha256: string }>()
  const missing = new Set<string>()
  const builds = businessBuilds(candidate)
  const buildInputs = new Set(builds.flatMap(build => build.inputs.map(entry => `${build.directory}/${entry.path}`)))
  let resolved: string | undefined
  const commit = () => resolved ??= resolveCommit()
  for (const build of builds) {
    const complete = build.outputs.every(path => lstatSync(dataPath(build.root, path), { throwIfNoEntry: false })?.isFile())
    const tracked = complete ? trackedOutputs(build, candidate, commit, liveCheckout, fixedRepository, fixedSourcePath) : undefined
    if (complete && (!tracked || build.outputs.every(path => tracked.has(path)))) continue
    const prepared = readPreparedBuild(dataRoot, build, commit(), mediaRoot, exactCommit)
    if (!prepared.files) {
      for (const path of build.outputs) missing.add(`${build.directory}/${path}`)
      continue
    }
    for (const entry of prepared.files) {
      files.set(`${build.directory}/${entry.path}`, { sourcePath: dataPath(prepared.directory, `files/${entry.path}`), sha256: entry.sha256! })
    }
  }
  return { files, missing, buildInputs }
}

/** 构建输出仅在打包机读取。旧提交内的完整 lib 布局仍可以正常交付。 */
export function preparedBusinessOutputs(candidate: string, dataRoot: string, commit: string, liveCheckout = false, fixedRepository?: string, fixedSourcePath?: string, exactCommit = false) {
  const { files, missing } = businessOutputProjection(candidate, dataRoot, () => commit, liveCheckout, fixedRepository, fixedSourcePath, undefined, exactCommit)
  if (missing.size) throw new Error(`业务插件构建产物尚未准备：${[...missing].join('、')}；请先运行 release-prepare 或 agent-prepare`)
  return files
}

export function managedBusinessOutputs(candidate: string, dataRoot: string, sourceRef?: string, fixedSourcePath?: string) {
  const { files, missing } = businessOutputProjection(candidate, dataRoot,
    () => sourceRef ? sourceRef.replace(/^git:/, '') : businessGitHead(candidate), !sourceRef,
    sourceRef ? businessAgentsRoot(dataRoot) : undefined, fixedSourcePath)
  if (missing.size) {
    const prepare = sourceRef ? '请为该固定版本运行 agent-prepare，或使用包含该版本制品的离线介质'
      : '请先运行 dsh-platform prepare --business-only，或使用包含当前构建输入制品的离线介质'
    throw new Error(`托管业务插件构建产物尚未准备：${[...missing].join('、')}；${prepare}`)
  }
  return files
}

/** 镜像可先检查源码及依赖声明，包内实际生成文件就绪后使用同一份投影。 */
export function runtimeBusinessOutputs(candidate: string, dataRoot: string, repository: string, fixedCommit?: string,
  fixedSourcePath?: string, mediaRoot?: string) {
  const projection = businessOutputProjection(candidate, dataRoot, () => fixedCommit ?? businessGitHead(repository), !fixedCommit && !mediaRoot,
    fixedCommit ? repository : undefined, fixedSourcePath, mediaRoot)
  if (mediaRoot && projection.missing.size) throw new Error('介质缺少业务构建产物：' + [...projection.missing].join('、'))
  return projection
}

export function workspaceCandidates(business: string) {
  return globSync('agents/*/harness.yaml', { cwd: business }).sort().map(path => posix.dirname(path))
}

function assertBundledSource(repository: string, head: string, commit: string): void {
  const ancestors = run('git', ['-C', repository, 'for-each-ref', '--contains', commit, '--format=%(refname)', 'refs/tags']).trim()
  if (!ancestors && !isBusinessAncestor(repository, commit, head)) {
    throw new Error(`变体的固定 Git 提交不可随当前业务仓发布：${commit}`)
  }
}

function variantBuilds(data: string, declarations: string, repository: string, head: string) {
  const { variants, errors } = businessVariantDeclarations(declarations)
  if (Object.keys(errors).length) throw new Error(`业务变体登记无效：${Object.keys(errors).join('、')}`)
  const prepared = new Map<string, { build: BusinessBuild; commit: string }>()
  for (const variant of variants) {
    const commit = variant.source_commit
    assertBundledSource(repository, head, commit)
    assertBundledSource(repository, head, variant.parent_commit)
    const source = businessSource(data, variant.source_id, repository)
    const candidate = dataPath(source.repository_root, source.asset_root)
    for (const build of businessBuilds(candidate)) {
      const tracked = trackedOutputs(build, candidate, () => commit, false, repository, variant.source_path)
      if (build.outputs.every(path => tracked?.has(path) && lstatSync(dataPath(build.root, path), { throwIfNoEntry: false })?.isFile())) continue
      prepared.set(buildKey(build, commit, installedReceipt), { build, commit })
    }
  }
  return prepared.values()
}

export function copyPreparedBusinessOutputs(candidate: string, dataRoot: string, commit: string, repository?: string, exactCommit = false): void {
  const outputs = preparedBusinessOutputs(candidate, dataRoot, commit, false, exactCommit ? repository : undefined, undefined, exactCommit)
  if (!outputs.size) return
  const artifacts = new Map(readBusinessArtifactLocks(candidate).map(artifact => [artifact.path, artifact.sha256]))
  for (const [path, source] of outputs) {
    const artifact = artifacts.get(path)
    if (artifact && artifact !== source.sha256) throw new Error(`业务插件构建文件与冻结制品摘要不一致：${path}`)
    const target = dataPath(candidate, path)
    mkdirSync(dirname(target), { recursive: true })
    copyFileSync(source.sourcePath, target)
    if (sha256File(target) !== source.sha256) throw new Error(`业务插件构建文件在复制期间变化：${path}`)
  }
}

/** 主线制品沿用原位交付。固定变体制品跟随其提交和构建输入，避免写入另一工作树版本。 */
export function copyWorkspaceBusinessOutputs(business: string, dataRoot: string, commit: string, repository?: string, mediaRoot?: string, exactCommit = false): void {
  for (const relative of workspaceCandidates(business)) copyPreparedBusinessOutputs(dataPath(business, relative), dataRoot, commit, repository, exactCommit)
  if (!repository || !mediaRoot) return
  for (const { build, commit: frozen } of variantBuilds(dataRoot, business, repository, commit)) {
    const { directory, files } = readPreparedBuild(dataRoot, build, frozen, undefined, exactCommit)
    if (!files) throw new Error(`固定变体的业务插件构建产物尚未准备：${build.directory}`)
    const target = dataPath(mediaRoot, `${variantBuildMediaDirectory}/${buildKey(build, frozen, installedReceipt)}`)
    publishInstalledBuild(dataRoot, target, { build, commit: frozen, files, from: dataPath(directory, 'files') })
  }
}

/** 检查全量介质中的生成文件，安装机不参与构建。 */
export function verifyWorkspaceBusinessOutputs(bundleRoot: string, manifest: Manifest,
  verifiedArtifacts = inspectWorkspaceBusinessArtifacts(bundleRoot, manifest)) {
  const variantMedia = dataPath(bundleRoot, variantBuildMediaDirectory)
  const mediaEntries = manifest.files.filter(file => file.path.startsWith(`${variantBuildMediaDirectory}/`))
  if (!manifest.workspace?.repositories.some(repository => repository.name === 'business')) {
    if (mediaEntries.length) throw new Error('固定变体制品缺少随包业务仓')
    return { main: [], variantMedia }
  }
  const business = dataPath(bundleRoot, bundlePaths.business)
  const indexed = new Map(manifest.files.map(file => [file.path, file]))
  const artifactDigests = new Map(verifiedArtifacts.artifacts.map(({ path, lock }) => [path, lock.sha256]))
  const builds = workspaceCandidates(business).flatMap(candidate => businessBuilds(dataPath(business, candidate)))
  const main = builds.map(build => {
    for (const input of build.inputs) {
      const file = join(build.root, input.path), path = relative(bundleRoot, file), entry = indexed.get(path)
      const digest = entry?.type === 'file' ? entry.sha256 : artifactDigests.get(relative(business, file))
      if (digest !== input.sha256) throw new Error(`安装介质的业务插件构建输入摘要不符：${path}`)
    }
    const files = build.outputs.map(output => {
      const path = relative(bundleRoot, join(build.root, output)), entry = indexed.get(path), file = dataPath(bundleRoot, path)
      if (entry?.type !== 'file' || !lstatSync(file, { throwIfNoEntry: false })?.isFile() || sha256File(file) !== entry.sha256) {
        throw new Error(`安装介质的业务插件生成文件缺失或摘要不符：${path}`)
      }
      return { ...entry, path: output, mode: 0o644 }
    })
    return { build, files }
  })
  const listed = mediaEntries.map(file => ({ ...file, path: file.path.slice(variantBuildMediaDirectory.length + 1) }))
  if (existsSync(variantMedia)) {
    const problems = verifyEntries(variantMedia, listed)
    if (problems.length) throw new Error(`固定变体制品介质校验失败：${problems.join('、')}`)
  } else if (listed.length) throw new Error('固定变体制品介质缺失')
  return { main, variantMedia, business }
}

/** 随包发行文件按业务来源固化，固定 Git 解包和现场升级共用；不依赖打包机 Node。 */
export function restoreWorkspaceBusinessOutputs(dataRoot: string, commit: string, outputs: ReturnType<typeof verifyWorkspaceBusinessOutputs>, repository?: string) {
  function install(build: BusinessBuild, files: FileEntry[], from: string, fixed: string) {
    const target = installedBuildPath(dataRoot, build, fixed)
    if (cachedFiles(target, build, fixed, installedReceipt)) {
      if (verifyEntries(dataPath(target, 'files'), files).length) throw new Error(`同一业务插件构建身份出现不同输出：${build.directory}`)
      return
    }
    publishInstalledBuild(dataRoot, target, { build, commit: fixed, files, from, mode: 0o755 })
  }
  const groups = new Set(existsSync(outputs.variantMedia) ? readdirSync(outputs.variantMedia) : [])
  const frozen = repository ? [...variantBuilds(dataRoot, repository, repository, commit)].map(({ build, commit }) => {
    const { directory, files } = readInstalledBuild(outputs.variantMedia, build, commit)
    if (!files) throw new Error(`离线介质缺少固定变体制品：${build.directory}`)
    groups.delete(basename(directory))
    return { build, files, from: dataPath(directory, 'files'), commit }
  }) : []
  if (groups.size) throw new Error('离线介质含未登记变体的构建产物')
  for (const { build, files } of outputs.main) install(build, files, build.root, commit)
  for (const item of frozen) install(item.build, item.files, item.from, item.commit)
}

/** 缓存已验证就位后，从新安装工作树回收随包展开的未跟踪构建副本。 */
export function removeInstalledBusinessOutputCopies(repository: string, outputs: ReturnType<typeof verifyWorkspaceBusinessOutputs>) {
  const { business } = outputs
  if (!business) return
  const tracked = new Set(run('git', ['-C', repository, 'ls-files', '-z']).split('\0'))
  const duplicates = []
  for (const { build, files } of outputs.main) {
    for (const file of files) {
      const path = relative(business, dataPath(build.root, file.path))
      if (tracked.has(path)) continue
      const target = dataPath(repository, path)
      const info = lstatSync(target, { throwIfNoEntry: false })
      if (!info) continue
      if (!info.isFile() || sha256File(target) !== file.sha256) throw new Error(`安装生成副本与已核验的制品不同：${path}`)
      duplicates.push(target)
    }
  }
  for (const target of duplicates) unlinkSync(target)
}
