import { nativeHarnessBundle, nativeHarnessHome } from '@harness-engineering-platform/hep-assets/harness-runtime-config'
import { standalonePathsForSource, nativeStandaloneProfile } from '../../../runtime/hep-business-runtime/adapter/standalone/source.mts'
import { createHash } from 'node:crypto'
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { spawnSync } from 'node:child_process'
import { staticPythonDependencyArray } from '@harness-engineering-platform/hep-assets/dependency-declarations'
import { runtimeSource } from '@harness-engineering-platform/hep-assets/source'
import { businessAssetRootExclusions, businessGitPathspec, businessIdentity } from '@harness-engineering-platform/hep-assets/business-identity'
import { candidateFiles } from '../../../host/hep-assets/contracts/candidate-files.ts'
import { assertStandaloneVersionSupported } from './standalone-source.mts'
import { collectEntries, sha256File } from '../manifest.mts'
import { isGlibcLibrary } from '../fsutil.mts'
import { businessArtifacts, type BusinessArtifact } from './artifact-groups.mts'
import { preparedBusinessOutputs } from '../business-build.mts'
import type { AgentPackageInput, AgentSourceSnapshot, DependencyPackage } from './types.mts'

const allowedRoots = new Map([['dsh/workspace', 'workspace'], ['dsh/presets', 'presets'], ['dsh/managed', 'managed']])
const omittedPart = new Set(['.local', '.hep', '.tmp', '.env', '.venv', 'venv', 'RuntimeHOME', 'sessions', 'cache', '.git', 'node_modules', '__pycache__'])
const localArch = () => process.arch === 'arm64' ? 'arm64' : 'amd64'

function candidateEntries(candidate: string, artifacts?: ReadonlyMap<string, BusinessArtifact>, rootExclusions: string[] = []) {
  const files = candidateFiles(candidate, ['.venv', 'venv'], rootExclusions)
  // candidateFiles 按目录分量排序，保留工作区原位文件与从制品库读取时的同一摘要。
  const paths = artifacts?.size
    ? [...new Set([...files, ...artifacts.keys()])].map(path => path.replaceAll('/', '\0')).sort().map(path => path.replaceAll('\0', '/'))
    : files
  return paths.map(path => {
    const artifact = artifacts?.get(path)
    if (artifact) return { path, mode: 0o644, sha256: artifact.sha256 }
    const mode = lstatSync(join(candidate, path)).mode & 0o111 ? 0o755 : 0o644
    return { path, mode, sha256: sha256File(join(candidate, path)) }
  })
}

function entriesDigest(entries: ReturnType<typeof candidateEntries>) {
  const hash = createHash('sha256')
  for (const { path, mode, sha256 } of entries) hash.update(JSON.stringify([path, mode, sha256]))
  return hash.digest('hex')
}

/** 与现有 Candidate 摘要相同口径，大权重文件通过流式系统校验避免读入 Host 内存。 */
export function agentCandidateDigest(candidate: string, artifacts?: ReadonlyMap<string, BusinessArtifact>, rootExclusions: string[] = []): string {
  return entriesDigest(candidateEntries(candidate, artifacts, rootExclusions))
}

function verifyPreviewDigest(expected: string | undefined, actual: string, sourceCommit: string | undefined) {
  if (!expected || expected === actual) return
  if (sourceCommit) throw new Error('固定版本的资产与已核对预览摘要不同')
  console.error('提醒：资产与预览摘要不同；继续导出当前已保存文件')
}

function gitState(root: string, pathspec: string[]) {
  const invoke = (args: string[]) => spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', timeout: 5000, maxBuffer: 1024 * 1024 })
  const head = invoke(['rev-parse', 'HEAD']), status = invoke(['status', '--porcelain', '--', ...pathspec])
  return { commit: head.status === 0 ? head.stdout.trim() : 'unknown', dirty: status.status !== 0 || Boolean(status.stdout.trim()) }
}

/** 检查所有已带入的原生库，不能以主机目录名代替目标架构。 */
export function assertDependencyArchitecture(root: string, arch: string): void {
  if (lstatSync(root).isSymbolicLink()) throw new Error('依赖根不能是指向包外的符号链接，请准备普通目录')
  const expected = arch === 'arm64' ? 183 : 62
  const walk = (directory: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name)
      if (isGlibcLibrary(path)) throw new Error('业务依赖不能夹带宿主 glibc 或动态加载器')
      if (entry.isSymbolicLink()) {
        const target = resolve(dirname(path), readlinkSync(path))
        if (target !== resolve(root) && !target.startsWith(resolve(root) + sep)) throw new Error('依赖包含包外符号链接，请先准备可移植的目标架构依赖')
        if (!existsSync(target)) throw new Error('依赖包含悬空符号链接，请重新准备依赖')
      } else if (entry.isDirectory()) walk(path)
      else if (entry.isFile() && /\.(?:node|so(?:\.\d+)*)$/.test(entry.name)) {
        const bytes = readFileSync(path)
        if (bytes.subarray(0, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46]))) {
          const machine = bytes[5] === 2 ? bytes.readUInt16BE(18) : bytes.readUInt16LE(18)
          if (machine !== expected) console.error(`提醒：业务原生依赖架构记录不同：${relative(root, path)}；继续由目标 Runtime 执行`)
        }
      }
    }
  }
  walk(root)
}

function portableDependencyPath(candidate: string, directory: string) {
  const path = relative(join(candidate, 'dsh'), directory).split(sep).join('/')
  return path === '..' || path.startsWith('../') ? `candidate/${relative(candidate, directory).split(sep).join('/')}` : path
}

/** 只检查实际装载的 Harness 目录，Profile 自身由锁定的 DSH 安装解析。 */
export function runtimeDependencyRoots(schemaVersion: unknown, profile: unknown, project?: string): string[] {
  const home = nativeHarnessHome(schemaVersion)
  const roots = home
    ? [nativeHarnessBundle(profile, home), `${home}/skills`, `${home}/references`]
    : ['dsh/managed', 'dsh/workspace']
  if (project && !roots.some(root => project === root || project.startsWith(root + '/'))) roots.push(project)
  return roots
}

export function pythonPackages(candidate: string, input: AgentPackageInput, roots: string[], rootExclusions: string[] = []): DependencyPackage[] {
  const result: DependencyPackage[] = []
  let preparedPackages: Array<{ path: string; lockSha256?: string; preparedTarget?: DependencyPackage['preparedTarget'] }> = []
  try { preparedPackages = JSON.parse(readFileSync(join(input.resourcesDir!, 'resources.json'), 'utf8')).dependencies ?? [] } catch { /* 未准备的资源保持明确缺口。 */ }
  for (const declaration of candidateFiles(candidate, ['.venv', 'venv'], rootExclusions)) {
    if (!roots.some(root => declaration.startsWith(root + '/')) || declaration.split('/').some(name => omittedPart.has(name))) continue
    const filename = declaration.split('/').at(-1)!
    if (!/^(?:requirements(?:[-_.][A-Za-z0-9_-]+)?\.txt|pyproject\.toml)$/.test(filename)) continue
    const path = `python/${portableDependencyPath(candidate, dirname(join(candidate, declaration)))}`
    // 同一目录只保留一个环境声明事实，pyproject 优先于附带的requirements投影。
    if (result.some(item => item.path === path)) continue
    const directory = dirname(join(candidate, declaration))
    const declarations = readdirSync(directory).filter(name => /^(?:requirements(?:[-_.][A-Za-z0-9_-]+)?\.txt|pyproject\.toml)$/.test(name)).sort()
    const lockSha256 = createHash('sha256').update(JSON.stringify(declarations.map(name => [name, sha256File(join(directory, name))]))).digest('hex')
    const text = readFileSync(join(candidate, declaration), 'utf8')
    const requirementLines = filename.endsWith('.txt') ? text.split(/\r?\n/).filter(line => line.trim() && !line.trim().startsWith('#')) : []
    let project = '', section = ''
    if (filename.endsWith('.toml')) for (const line of text.split(/\r?\n/)) {
      if (/^\s*\[/.test(line)) section = line.trim()
      else if (section === '[project]') project += line + '\n'
    }
    const declared = staticPythonDependencyArray(project)
    const entries = filename.endsWith('.txt') ? requirementLines : declared !== undefined ? [...declared.matchAll(/"([^"\r\n]*)"|'([^'\r\n]*)'/g)].map(match => match[1] ?? match[2]) : []
    const names = entries.map(line => /^\s*([A-Za-z0-9][A-Za-z0-9_.-]*)/.exec(line)?.[1]).filter((name): name is string => Boolean(name))
    const unresolved = filename.endsWith('.txt') ? entries.some(line => !/^\s*[A-Za-z0-9][A-Za-z0-9_.-]*/.test(line)) : declared === undefined
    const prepared = input.resourcesDir ? join(input.resourcesDir, 'dependencies', path, 'site-packages') : ''
    const preparedPackage = preparedPackages.find(item => item.path === path && item.lockSha256 === lockSha256)
    const preparedMatches = Boolean(preparedPackage)
    const vendor = ['vendor/site-packages', 'site-packages'].map(name => join(directory, name)).find(existsSync)
    let native = false
    if (vendor) {
      const inspect = (folder: string) => {
        for (const entry of readdirSync(folder, { withFileTypes: true })) {
          const file = join(folder, entry.name)
          if (entry.isDirectory()) inspect(file)
          else if (entry.isSymbolicLink() || /\.(?:so(?:\.\d+)*|pyd|dll)$/.test(entry.name)) native = true
        }
      }
      inspect(vendor)
    }
    const modulesPath = prepared && preparedMatches && existsSync(prepared) ? prepared : vendor && !native ? vendor : undefined
    let ready = Boolean(modulesPath) && !unresolved
    if (ready && names.length) {
      const entries = readdirSync(modulesPath!)
      ready = names.every(name => {
        const normalized = name.toLowerCase().replace(/[-_.]+/g, '_')
        return entries.some(entry => {
          const value = entry.toLowerCase().replace(/[-_.]+/g, '_')
          return value === normalized || value === normalized + '_py' || value.startsWith(normalized + '_') && value.endsWith('_dist_info')
        })
      })
    }
    if (ready) { try { assertDependencyArchitecture(modulesPath!, input.arch) } catch { ready = false } }
    result.push({ kind: 'python', path, name: `Python 环境（${relative(join(candidate, 'dsh'), directory).split(sep).join('/')}）`,
      sourceFile: declaration, requirements: entries, unresolved, dependencies: names.length ? names : ['Python 项目声明'], lockSha256,
      ...(modulesPath ? { modulesPath } : {}), ...(modulesPath === prepared && preparedPackage?.preparedTarget ? { preparedTarget: preparedPackage.preparedTarget } : {}), ready,
      ...(!ready ? { reason: unresolved ? 'Python 声明含未解析的环境/引用，需先准备明确的便携依赖，不能按零依赖出包'
        : native ? '含原生 Python 扩展，需要与目标 DSH 镜像兼容的已准备依赖；不会复制宿主 venv 或执行安装 Hook'
        : modulesPath ? '已有 Python 库目录未包含全部声明包，或目标架构不匹配，请补齐后重试'
          : '缺少可移植的 vendor/site-packages 或目标架构 site-packages；不会在目标机联网 pip install' } : {}) })
  }
  return result
}

export function dependencyPackages(candidate: string, input: AgentPackageInput, roots: string[]): DependencyPackage[] {
  const result: DependencyPackage[] = []
  let preparedPackages: Array<{ path: string; lockSha256?: string; preparedTarget?: DependencyPackage['preparedTarget'] }> = []
  if (input.resourcesDir) {
    try { preparedPackages = JSON.parse(readFileSync(join(input.resourcesDir, 'resources.json'), 'utf8')).dependencies ?? [] }
    catch { /* 未生成清单的目录不能冒充已核对的依赖缓存。 */ }
  }
  const walk = (path: string) => {
    const manifest = join(path, 'package.json')
    if (existsSync(manifest)) {
      const pkg = JSON.parse(readFileSync(manifest, 'utf8'))
      // Web 客户端的 React 由原生 ModuleLoader 提供，不是容器内的 Node 依赖。
      const dependencies = [...new Set([...Object.keys(pkg.dependencies ?? {}), ...Object.keys(pkg.optionalDependencies ?? {}), ...Object.keys(pkg.peerDependencies ?? {}).filter(name => !pkg.peerDependenciesMeta?.[name]?.optional
        && !(name === 'react' && pkg.dsh?.client?.platform === 'web')
        && !name.startsWith('@deepseek-ai/'))])]
      if (dependencies.length) {
        const relativePath = portableDependencyPath(candidate, path)
        const lock = ['pnpm-lock.yaml', 'package-lock.json', 'npm-shrinkwrap.json'].map(name => join(path, name)).find(existsSync)
        const lockSha256 = lock ? sha256File(lock) : createHash('sha256').update(readFileSync(manifest)).digest('hex')
        const prepared = input.resourcesDir ? join(input.resourcesDir, 'dependencies', relativePath, 'node_modules') : ''
        const local = join(path, 'node_modules')
        const preparedPackage = preparedPackages.find(item => item.path === relativePath && item.lockSha256 === lockSha256)
        const preparedMatches = Boolean(preparedPackage)
        const modules = prepared && preparedMatches && existsSync(prepared) ? prepared : localArch() === input.arch && existsSync(local) ? local : undefined
        let ready = Boolean(modules && dependencies.every(name => existsSync(join(modules, name))))
        if (ready) { try { assertDependencyArchitecture(modules!, input.arch) } catch { ready = false } }
        result.push({ path: relativePath, name: pkg.name ?? relativePath, dependencies, lockSha256, ...(modules ? { modulesPath: modules } : {}),
          ...(modules === prepared && preparedPackage?.preparedTarget ? { preparedTarget: preparedPackage.preparedTarget } : {}), ready })
      }
    }
    for (const entry of readdirSync(path, { withFileTypes: true })) if (entry.isDirectory() && !omittedPart.has(entry.name)) walk(join(path, entry.name))
  }
  for (const name of roots) if (existsSync(join(candidate, name))) walk(join(candidate, name))
  return result
}

type RuntimeSource = ReturnType<typeof runtimeSource>
type NativePaths = ReturnType<typeof standalonePathsForSource>

function verifyStandaloneProfile(candidate: string, source: RuntimeSource, native: NativePaths) {
  if (native) { nativeStandaloneProfile(candidate, native); return }
  if (source.profile !== 'sdk' || !source.profile_manifest) return
  const profile = JSON.parse(readFileSync(join(source.repository_root, source.profile_manifest), 'utf8'))
  const bundles = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-sdk-app']
  if (JSON.stringify(profile.dsh?.profile?.bundles) !== JSON.stringify(bundles)) {
    throw new Error('当前 SDK 独立运行包只支持原生 dsh-base 与 dsh-sdk-app Profile；额外或不同的 bundle 尚未承接，请使用平台实例运行')
  }
  if (Object.keys(profile.dependencies ?? {}).some(name => !bundles.includes(name))) {
    throw new Error('当前 SDK 独立运行包尚未承接额外的 Profile 插件依赖，请使用平台实例运行')
  }
}

function snapshotTargetPath(path: string, source: RuntimeSource, native: NativePaths,
  roots: ReadonlyArray<readonly [string, string]>, extraRoots: string[]) {
  if (path.split('/').some(part => omittedPart.has(part)) || path.endsWith('.llm-api-key')) return
  if (path === 'harness.yaml' || native && [`${native.home}/AGENTS.md`, 'deployment.env.example'].includes(path)) return `assets/${path}`
  if (source.profile === 'sdk' && path.startsWith('sdk/')) return path
  const root = roots.find(([prefix]) => path.startsWith(prefix + '/'))
  if (root) return `assets/${root[1]}/${path.slice(root[0].length + 1)}`
  if (extraRoots.some(root => path === root || path.startsWith(root + '/'))) return `assets/candidate/${path}`
}

function snapshotAssetFiles(candidate: string, source: RuntimeSource, native: NativePaths, entries: ReturnType<typeof candidateEntries>) {
  const files: AgentSourceSnapshot['files'] = [], omitted: string[] = []
  const runtime = source.harness_runtime
  const projectDirectories = runtime?.project_workspace ? [runtime.project_workspace.path] : []
  const extraRoots = [...projectDirectories, ...Object.values(runtime?.role_instructions ?? {})]
  const roots = native
    ? [native.profileDirectory, `${native.home}/skills`, `${native.home}/references`].map(path => [path, path] as const)
    : [...allowedRoots]
  for (const { path, mode, sha256 } of entries) {
    const target = snapshotTargetPath(path, source, native, roots, extraRoots)
    if (!target) { omitted.push(path); continue }
    files.push({ path: target, sourcePath: path, sha256, mode })
  }
  verifySnapshotAssets(candidate, source, native, files, extraRoots)
  return { files, omitted }
}

function verifySnapshotAssets(candidate: string, source: RuntimeSource, native: NativePaths, files: AgentSourceSnapshot['files'], extraRoots: string[]) {
  const missingDirectory = native ? undefined : [...allowedRoots.keys()].find(prefix =>
    !lstatSync(join(candidate, prefix), { throwIfNoEntry: false })?.isDirectory())
  if (missingDirectory) throw new Error(`来源缺少装载目录：${missingDirectory}`)
  const sourcePaths = new Set(files.map(file => file.sourcePath))
  const required = [native?.bundlePatch ?? `dsh/managed/${source.patch}`, `${native?.presets ?? 'dsh/presets'}/${source.preset}`]
  if (native) required.push(`${native.home}/AGENTS.md`, native.profileManifest, native.profilePatch, native.bundleManifest)
  if (native && source.guard) required.push(`${native.plugins}/${source.guard}`)
  const missingAsset = required.find(path => !sourcePaths.has(path))
  if (missingAsset) throw new Error('来源缺少独立包运行资产：' + missingAsset)
  const missingSdkAsset = source.profile === 'sdk' ? ['sdk/README.md', 'sdk/example.ts'].find(path => !sourcePaths.has(path)) : undefined
  if (missingSdkAsset) throw new Error(`SDK 版本缺少接入资产：${missingSdkAsset}`)
  const missingExtraRoot = extraRoots.find(path => !sourcePaths.has(path) && !files.some(file => file.sourcePath.startsWith(path + '/')))
  if (missingExtraRoot) throw new Error(`Harness 运行资产未包含在快照中：${missingExtraRoot}`)
}

function snapshotDependencies(candidate: string, source: RuntimeSource, input: AgentPackageInput, rootExclusions: string[], targetImage?: { tag: string; id: string }) {
  const roots = runtimeDependencyRoots(source.harness_schema_version, source.profile, source.harness_runtime?.project_workspace?.path)
  const dependencies = [...dependencyPackages(candidate, input, roots), ...pythonPackages(candidate, input, roots, rootExclusions)]
  let image: { tag?: string; id?: string } = targetImage ?? {}
  if (!targetImage && input.resourcesDir) {
    try { image = JSON.parse(readFileSync(join(input.resourcesDir, 'resources.json'), 'utf8')).image ?? {} }
    catch { /* 运行资源缺失由调用方报告。 */ }
  }
  const matchesTarget = (dependency: DependencyPackage) => !dependency.preparedTarget || !image.id || dependency.preparedTarget.imageId === image.id && dependency.preparedTarget.image === image.tag
  for (const dependency of dependencies) if (!matchesTarget(dependency)) {
    dependency.ready = false; dependency.reason = '已准备业务依赖对应另一标准镜像，需要针对当前运行资源重新准备'
  }
  return dependencies
}

export function inspectAgentSnapshot(input: AgentPackageInput, targetImage?: { tag: string; id: string }): AgentSourceSnapshot {
  if (!['amd64', 'arm64'].includes(input.arch) || !['online', 'offline'].includes(input.mode)) throw new Error('部署架构或模式无效')
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(input.agentId)) throw new Error('智能体身份无效')
  const source = runtimeSource(input.assetRoot, input.experimentId)
  assertStandaloneVersionSupported(source)
  if (source.agent_id !== input.agentId) throw new Error('所选版本不属于当前智能体')
  if (source.variant_id && !source.source_commit) throw new Error('导出算力变体须选择固定 Git 提交')
  if (!source.preset_id) throw new Error('独立运行包需要 Harness 的 preset_id')
  const candidate = resolve(source.repository_root, source.candidate_root, '..')
  const native = standalonePathsForSource(source)
  verifyStandaloneProfile(candidate, source, native)
  const git = source.source_commit ? { commit: source.source_commit, dirty: false }
    : gitState(source.business_repository, businessGitPathspec(businessIdentity(source.source_id)))
  const artifacts = new Map(businessArtifacts(candidate, input.assetRoot))
  for (const [path, file] of preparedBusinessOutputs(candidate, input.assetRoot, git.commit, !source.source_commit,
    source.source_commit ? source.business_repository : undefined, source.source_path)) {
    if (artifacts.has(path)) throw new Error(`业务插件构建输出不能同时是锁定制品：${path}`)
    artifacts.set(path, file)
  }
  const rootExclusions = businessAssetRootExclusions(source.variant_id)
  const entries = candidateEntries(candidate, artifacts, rootExclusions)
  const digest = entriesDigest(entries)
  verifyPreviewDigest(input.expectedCandidateSha256, digest, source.source_commit)
  const { files, omitted } = snapshotAssetFiles(candidate, source, native, entries)
  const dependencies = snapshotDependencies(candidate, source, input, rootExclusions, targetImage)
  return { agentId: input.agentId, experimentId: input.experimentId, candidate, candidateSha256: digest, source, files, omitted, artifacts,
    dependencies, git }
}

export function assertAgentSnapshotSource(snapshot: AgentSourceSnapshot) {
  if (agentCandidateDigest(snapshot.candidate, snapshot.artifacts, businessAssetRootExclusions(snapshot.source.variant_id)) !== snapshot.candidateSha256) {
    throw new Error('导出期间来源快照变化，请重新导出')
  }
}

export function copyAgentSnapshot(snapshot: AgentSourceSnapshot, staging: string, signal?: AbortSignal): void {
  for (const file of snapshot.files) {
    signal?.throwIfAborted()
    const artifact = snapshot.artifacts?.get(file.sourcePath)
    const source = artifact?.sourcePath ?? join(snapshot.candidate, file.sourcePath), target = join(staging, file.path)
    const info = lstatSync(source)
    if (!info.isFile() || (!artifact && (info.mode & 0o111 ? 0o755 : 0o644) !== file.mode)) {
      throw new Error('导出期间来源类型或权限变化：' + file.sourcePath)
    }
    mkdirSync(dirname(target), { recursive: true })
    copyFileSync(source, target)
    chmodSync(target, file.mode)
    const copiedDigest = sha256File(target)
    if (artifact && copiedDigest !== artifact.sha256) throw new Error(`业务制品摘要不符：${file.sourcePath}，期望 ${artifact.sha256}`)
    if (copiedDigest !== file.sha256) throw new Error('导出期间文件内容变化：' + file.sourcePath)
  }
  signal?.throwIfAborted()
  assertAgentSnapshotSource(snapshot)
  for (const file of snapshot.files) {
    const target = join(staging, file.path)
    const info = lstatSync(target)
    if (!info.isFile() || (info.mode & 0o777) !== file.mode || sha256File(target) !== file.sha256) {
      throw new Error('导出暂存文件不符合快照：' + file.sourcePath)
    }
  }
}

export function dependencyEntries(path: string) { return collectEntries(realpathSync(path)) }
