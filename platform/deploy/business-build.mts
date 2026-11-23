import { chmodSync, copyFileSync, existsSync, globSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, delimiter, dirname, join, posix, resolve } from 'node:path'
import { userHome, workspaceLocalPath } from '../paths.mts'
import { preparedBuildNpm } from '../build-env.mts'
import { runtimeSource } from '../plugin/src/agents/business-source.ts'
import { assertAssetPath, dataPath } from '../plugin/src/tasks/files.ts'
import { businessAgentsRoot } from '../plugin/src/workspace.ts'
import { run } from './fsutil.mts'
import { collectEntries, sha256File, sha256Text, verifyEntries, type FileEntry, type Manifest } from './manifest.mts'
import { bundlePaths } from './bundle-layout.mts'
import { agentCommand } from './agent/process.mts'
import type { AgentPackageHooks } from './agent/types.mts'

const buildToolchain = { node: process.version, platform: process.platform, arch: process.arch }
const buildCacheSchema = 2
const npmNetworkEnv = ['HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'no_proxy', 'all_proxy',
  'NODE_EXTRA_CA_CERTS', 'NODE_USE_SYSTEM_CA', 'SSL_CERT_FILE', 'SSL_CERT_DIR']
const npmInstallConfig = ['cache', 'offline', 'prefer_offline', 'prefer_online', 'registry', 'ca', 'cafile', 'strict_ssl', 'proxy',
  'https_proxy', 'noproxy', 'userconfig', 'globalconfig', 'logs_max']

interface BusinessBuild {
  directory: string
  root: string
  inputs: FileEntry[]
  outputs: string[]
}

function declaredPaths(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || !value.length || !value.every(path => typeof path === 'string')
    || new Set(value).size !== value.length) throw new Error(`业务插件构建的 ${label} 必须是非重复路径列表`)
  return value
}

function declaredInputs(root: string, paths: string[]): FileEntry[] {
  const entries = new Map<string, FileEntry>()
  for (const relative of paths) {
    assertAssetPath(relative)
    if (relative.split('/').some(part => part === '.local' || part === 'lib')) throw new Error('业务插件构建输入不能包含生成文件或本地状态')
    const file = dataPath(root, relative), stat = lstatSync(file)
    const nested = stat.isDirectory() ? collectEntries(file).map(entry => ({ ...entry, path: `${relative}/${entry.path}` }))
      : stat.isFile() ? [{ path: relative, type: 'file' as const, sha256: sha256File(file), mode: stat.mode & 0o777 }] : []
    if (!nested.length || nested.some(entry => entry.type !== 'file')) throw new Error(`业务插件构建输入不是非空普通文件集：${relative}`)
    for (const entry of nested) {
      assertAssetPath(entry.path)
      // Git 快照只保留可执行位，打包与来源解包的 umask 不改变输入身份。
      entries.set(entry.path, { ...entry, mode: entry.mode! & 0o111 ? 0o755 : 0o644 })
    }
  }
  return [...entries.values()].sort((a, b) => a.path.localeCompare(b.path))
}

function businessBuilds(candidate: string): BusinessBuild[] {
  return globSync('dsh/managed/*/package.json', { cwd: candidate }).sort().flatMap(path => {
    const directory = posix.dirname(path), root = dataPath(candidate, directory)
    const pkg = JSON.parse(readFileSync(dataPath(candidate, path), 'utf8'))
    const build = pkg.hep?.build
    if (build === undefined) return []
    const inputs = declaredPaths(build?.inputs, 'inputs'), outputs = declaredPaths(build?.outputs, 'outputs')
    if (!inputs.includes('package.json') || !inputs.includes('package-lock.json') || typeof pkg.scripts?.build !== 'string'
      || outputs.some(file => !/^lib\/(?:[A-Za-z0-9][A-Za-z0-9_.-]*\/)*[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(file))) {
      throw new Error(`业务插件构建需要 npm build、锁文件及明确的 lib 输出：${directory}`)
    }
    return [{ directory, root, inputs: declaredInputs(root, inputs), outputs: [...outputs].sort() }]
  })
}

function cachePath(dataRoot: string, build: BusinessBuild, commit: string): string {
  if (!/^[a-f0-9]{40}$/.test(commit)) throw new Error('无法取得业务插件明确的完整 Git 提交')
  const key = sha256Text(JSON.stringify({ schemaVersion: buildCacheSchema, commit, ...buildToolchain, inputs: build.inputs }))
  return workspaceLocalPath(dataRoot, 'build-cache', 'business-plugins', key)
}

function cachedFiles(root: string, build: BusinessBuild): FileEntry[] | undefined {
  if (!existsSync(root)) return
  if (!lstatSync(root).isDirectory()) throw new Error('业务插件构建缓存不是普通目录')
  const { schemaVersion, key, node, platform, arch, files } = JSON.parse(readFileSync(dataPath(root, 'receipt.json'), 'utf8'))
  if (schemaVersion !== buildCacheSchema || key !== basename(root) || node !== buildToolchain.node
    || platform !== buildToolchain.platform || arch !== buildToolchain.arch || !Array.isArray(files)
    || JSON.stringify(files.map(entry => entry.path).sort()) !== JSON.stringify(build.outputs)
    || files.some(entry => entry.type !== 'file' || !/^[a-f0-9]{64}$/.test(entry.sha256))) throw new Error('业务插件构建缓存清单不完整')
  const problems = verifyEntries(dataPath(root, 'files'), files)
  if (problems.length) throw new Error(`业务插件构建缓存校验失败：${problems.join('、')}`)
  return files
}

function copyEntry(source: string, target: string, entry: FileEntry): void {
  const destination = dataPath(target, entry.path)
  mkdirSync(dirname(destination), { recursive: true })
  copyFileSync(dataPath(source, entry.path), destination)
  chmodSync(destination, entry.mode!)
  if (sha256File(destination) !== entry.sha256) throw new Error(`业务插件构建文件在复制期间变化：${entry.path}`)
}

function buildEnvironments(home: string, commit: string) {
  const base = { HOME: home, PATH: `${dirname(process.execPath)}${delimiter}${process.env.PATH ?? '/usr/bin:/bin'}` }
  const hostHome = userHome()
  const install: NodeJS.ProcessEnv = { ...base, npm_config_cache: join(hostHome, '.npm'), npm_config_userconfig: join(hostHome, '.npmrc') }
  for (const name of npmNetworkEnv) if (process.env[name] !== undefined) install[name] = process.env[name]
  for (const setting of npmInstallConfig) {
    const key = `npm_config_${setting}`, value = process.env[key] ?? process.env[key.toUpperCase()]
    if (value !== undefined) install[key] = value
  }
  // 仅取包进程可读取打包机的 npm 设置。配方用私有 HOME 和自身已锁定的依赖。
  const build = { ...base, HEP_BUSINESS_BUILD_COMMIT: commit, npm_config_offline: 'true',
    npm_config_userconfig: join(home, 'npm-userrc'), npm_config_globalconfig: join(home, 'npm-globalrc') }
  return { install, build }
}

async function prepareBuild(dataRoot: string, build: BusinessBuild, commit: string, hooks: AgentPackageHooks): Promise<void> {
  const target = cachePath(dataRoot, build, commit)
  if (cachedFiles(target, build)) return
  mkdirSync(dirname(target), { recursive: true })
  const temporary = mkdtempSync(join(dirname(target), 'prepare-'))
  const source = join(temporary, 'source'), staged = join(temporary, 'result'), files = join(staged, 'files'), home = join(temporary, 'home')
  try {
    for (const entry of build.inputs) copyEntry(build.root, source, entry)
    mkdirSync(home, { mode: 0o700 })
    const env = buildEnvironments(home, commit)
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
    writeFileSync(join(staged, 'receipt.json'), JSON.stringify({ schemaVersion: buildCacheSchema, key: basename(target), commit,
      ...buildToolchain, files: collectEntries(files) }) + '\n')
    hooks.signal?.throwIfAborted()
    try { renameSync(staged, target) }
    catch (error) { if (!cachedFiles(target, build)) throw error }
  } finally { rmSync(temporary, { recursive: true, force: true }) }
}

function businessGitHead(repository: string): string {
  return run('git', ['-C', repository, 'rev-parse', 'HEAD']).trim()
}

export async function prepareSelectedBusinessBuilds(dataRoot: string, selector: string, hooks: AgentPackageHooks = {}): Promise<void> {
  const source = runtimeSource(dataRoot, selector)
  const candidate = resolve(source.repository_root, source.candidate_root, '..')
  const builds = businessBuilds(candidate)
  if (!builds.length) return
  const commit = source.source_commit ?? businessGitHead(source.business_repository)
  for (const build of builds) await prepareBuild(dataRoot, build, commit, hooks)
}

export async function preparePlatformBusinessBuilds(dataRoot: string, hooks: AgentPackageHooks = {}): Promise<void> {
  const repository = businessAgentsRoot(dataRoot)
  if (!existsSync(join(repository, '.git'))) return
  const commit = businessGitHead(repository)
  const manifests = run('git', ['-C', repository, 'ls-tree', '-r', '--name-only', commit, '--', 'agents']).split('\n')
    .filter(path => /^agents\/[a-z0-9-]+\/dsh\/managed\/[^/]+\/package\.json$/.test(path))
  const selected = new Set(manifests.filter(path => JSON.parse(run('git', ['-C', repository, 'show', `${commit}:${path}`])).hep?.build !== undefined)
    .map(path => path.split('/')[1]))
  for (const id of selected) await prepareSelectedBusinessBuilds(dataRoot, `business:${id}@${commit}`, hooks)
}

function businessOutputProjection(candidate: string, dataRoot: string, commit: () => string, liveCheckout: boolean) {
  const files = new Map<string, { sourcePath: string; sha256: string }>()
  const missing = new Set<string>()
  for (const build of businessBuilds(candidate)) {
    const complete = build.outputs.every(path => lstatSync(dataPath(build.root, path), { throwIfNoEntry: false })?.isFile())
    const tracked = complete && liveCheckout ? new Set(run('git', ['-C', build.root, 'ls-files', '-z', '--', ...build.outputs]).split('\0')) : undefined
    if (complete && (!tracked || build.outputs.every(path => tracked.has(path)))) continue
    const target = cachePath(dataRoot, build, commit()), prepared = cachedFiles(target, build)
    if (!prepared) {
      for (const path of build.outputs) missing.add(`${build.directory}/${path}`)
      continue
    }
    for (const entry of prepared) {
      files.set(`${build.directory}/${entry.path}`, { sourcePath: dataPath(target, `files/${entry.path}`), sha256: entry.sha256! })
    }
  }
  return { files, missing }
}

/** 构建输出仅在打包机读取。旧提交内的完整 lib 布局仍可以正常交付。 */
export function preparedBusinessOutputs(candidate: string, dataRoot: string, commit: string, liveCheckout = false) {
  const { files, missing } = businessOutputProjection(candidate, dataRoot, () => commit, liveCheckout)
  if (missing.size) throw new Error(`业务插件构建产物尚未准备：${[...missing].join('、')}；请先运行 release-prepare 或 agent-prepare`)
  return files
}

/** 镜像可先检查源码及依赖声明，包内实际生成文件就绪后使用同一份投影。 */
export function runtimeBusinessOutputs(candidate: string, dataRoot: string, repository: string, fixedCommit?: string) {
  return businessOutputProjection(candidate, dataRoot, () => fixedCommit ?? businessGitHead(repository), !fixedCommit)
}

function workspaceCandidates(business: string) {
  return globSync('agents/*/harness.yaml', { cwd: business }).sort().map(path => posix.dirname(path))
}

export function copyWorkspaceBusinessOutputs(business: string, dataRoot: string, commit: string): void {
  for (const relative of workspaceCandidates(business)) {
    const candidate = dataPath(business, relative)
    for (const [path, source] of preparedBusinessOutputs(candidate, dataRoot, commit)) {
      const target = dataPath(candidate, path)
      mkdirSync(dirname(target), { recursive: true })
      copyFileSync(source.sourcePath, target)
      if (sha256File(target) !== source.sha256) throw new Error(`业务插件构建文件在复制期间变化：${path}`)
    }
  }
}

/** 检查全量介质中的生成文件，安装机不参与构建。 */
export function verifyWorkspaceBusinessOutputs(bundleRoot: string, manifest: Manifest): void {
  if (!manifest.workspace?.repositories.some(repository => repository.name === 'business')) return
  const business = dataPath(bundleRoot, bundlePaths.business)
  const indexed = new Map(manifest.files.map(file => [file.path, file]))
  const outputs = workspaceCandidates(business).flatMap(relative => businessBuilds(dataPath(business, relative))
    .flatMap(build => build.outputs.map(output => `${bundlePaths.business}/${relative}/${build.directory}/${output}`)))
  for (const path of outputs) {
    const entry = indexed.get(path), file = dataPath(bundleRoot, path)
    if (entry?.type !== 'file' || !lstatSync(file, { throwIfNoEntry: false })?.isFile() || sha256File(file) !== entry.sha256) {
      throw new Error(`安装介质的业务插件生成文件缺失或摘要不符：${path}`)
    }
  }
}
