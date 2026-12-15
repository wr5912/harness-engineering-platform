import { createRequire, isBuiltin } from 'node:module'
import { businessIdentity, businessSource } from '../../plugin/src/agents/business-source.ts'
import { businessAssetRootExclusions } from '../../plugin/src/business-identity.ts'
import { businessVariantDeclarations } from '../../plugin/src/agents/business-variants.ts'
import { candidateFiles } from '../../plugin/src/tasks/files.ts'
import { businessAgentsRoot } from '../../plugin/src/workspace.ts'
import { parseHarnessRuntime } from '../../plugin/src/models/harness-runtime.ts'
import { dependencyPackages, pythonPackages, runtimeDependencyRoots } from './snapshot.mts'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, posix } from 'node:path'
import { standardDependencies } from '../../../runtime/adapters/dsh-container/standard-dependencies.mts'
import { runtimeDependenciesForRole } from '../../../runtime/adapters/dsh-container/runtime-role.mts'
import type { RuntimeRole } from '../../../runtime/adapters/dsh-container/runtime-role.mts'
import { isReplaceableMcpDeclaration, managedMcpDeclarations } from '../../../runtime/adapters/dsh-container/managed-mcp-seed.mts'
import { sha256File } from '../manifest.mts'
import { runtimePeerDependencyFindings } from './peer-dependencies.mts'
import { modulePackage } from '../../plugin/business-boundary.mts'
import { runtimeBusinessOutputs } from '../business-build.mts'
import type { AgentPackageInput, AgentSourceSnapshot } from './types.mts'
import type { Arch } from '../manifest.mts'

export const platformMcpServerPackages = ['@modelcontextprotocol/server', '@modelcontextprotocol/node']

/** 导出只使用标准镜像已锁定的第三方依赖，不复制宿主 node_modules 或 venv。 */
export function runtimeDependencies(input: AgentPackageInput, snapshot: AgentSourceSnapshot, role: RuntimeRole = 'standalone') {
  if (!snapshot.dependencies.length) return []
  const catalog = standardDependencies(input.programRoot, role)
  return snapshot.dependencies.map(dependency => {
    let missing: string[]
    if (dependency.kind === 'python') {
      const declared = dependency.requirements ?? []
      missing = dependency.unresolved ? ['未解析的 Python 环境声明'] : catalog.python(declared)
    } else {
      const path = dependency.path.startsWith('candidate/') ? dependency.path.slice(10) : `dsh/${dependency.path}`
      const pkg = JSON.parse(readFileSync(join(snapshot.candidate, path, 'package.json'), 'utf8'))
      missing = catalog.node(pkg, dependency.dependencies)
    }
    return { ...dependency, ready: missing.length === 0, reason: missing.length ? `标准镜像尚未包含兼容依赖：${missing.join('、')}；请更新平台 Runtime 依赖锁并重建共享标准镜像` : undefined }
  })
}

function runtimeArtifacts(programRoot: string): Array<{ artifact: string; imports: string[] }> {
  const library = join(programRoot, 'platform/plugin/lib')
  const projection = JSON.parse(readFileSync(join(library, 'business-runtime-dependencies.json'), 'utf8'))
  if (projection.schemaVersion !== 1 || !Array.isArray(projection.artifacts) || !projection.artifacts.length) {
    throw new Error('平台业务依赖投影无效；请重新构建平台插件')
  }
  for (const entry of projection.artifacts) {
    if (!/^[a-z][a-z0-9-]*\.js$/.test(entry?.artifact) || !Array.isArray(entry.imports)
      || entry.imports.some((name: unknown) => typeof name !== 'string' || !name.length)
      || sha256File(join(library, entry.artifact)) !== entry.sha256) {
      throw new Error(`平台业务依赖投影与产物不一致：${entry?.artifact ?? '未知'}；请重新构建平台插件`)
    }
  }
  return projection.artifacts
}

type RuntimeDependencyScope = { kind: 'selected'; source: string } | { kind: 'active' | 'release' }
type RuntimeDependencyOptions = { source?: string; arch?: Arch; role?: RuntimeRole; reuseDefault?: boolean }

function buildDependencyScope(source?: string): RuntimeDependencyScope {
  return source === undefined ? { kind: 'active' } : { kind: 'selected', source }
}

function runtimeCandidates(programRoot: string, assetRoot: string, scope: RuntimeDependencyScope) {
  const { load } = createRequire(join(programRoot, 'platform/plugin/package.json'))('js-yaml')
  const repository = businessAgentsRoot(assetRoot)
  const requested = scope.kind === 'selected' ? scope.source : undefined
  const selected = requested === undefined ? undefined : businessIdentity(requested)
  const manifestPath = join(repository, 'manifest.yaml')
  const manifest = load(readFileSync(manifestPath, 'utf8'))
  if (!Array.isArray(manifest?.agents)) throw new Error(`业务仓 agents 清单无效：${manifestPath}`)
  const agents: Array<{ agent_id: string; path: string }> = manifest.agents.filter((entry: any) =>
    selected ? entry.agent_id === selected.id : scope.kind === 'release' || entry.status === 'active')
  if (selected?.tag && !agents.length) agents.push({ agent_id: selected.id, path: `agents/${selected.id}` })
  if (!agents.length) throw new Error(selected ? `业务仓未登记智能体 ${selected.id}` : `未发现 ${scope.kind === 'release' ? '已登记' : 'active'} 业务 Harness，不能跳过标准 Runtime 依赖校验`)
  if (new Set(agents.map(entry => entry.agent_id)).size !== agents.length) throw new Error('业务仓索引含重复智能体，无法确定依赖检查范围')
  const sources = agents.sort((a, b) => a.agent_id.localeCompare(b.agent_id)).map(entry => {
    const id = businessIdentity(entry.agent_id).id
    if (entry.path !== `agents/${id}`) throw new Error(`业务仓索引路径与智能体 ID 不一致：${id}`)
    return { id, source: requested ?? `business:${id}`, path: entry.path }
  })
  if (!selected) {
    const registered = businessVariantDeclarations(repository)
    if (Object.keys(registered.errors).length) throw new Error(`业务变体登记无效：${Object.keys(registered.errors).join('、')}`)
    sources.push(...registered.variants.map(variant => ({ id: variant.agent_id, source: variant.source_id, path: variant.source_path })))
  }
  return sources.map(({ id, source, path }) => {
    const identity = businessIdentity(source)
    const resolved = identity.tag || identity.variantId ? businessSource(assetRoot, source) : undefined
    const root = resolved?.repository_root ?? repository
    const candidate = join(root, resolved?.asset_root ?? path)
    const text = readFileSync(join(candidate, 'harness.yaml'), 'utf8')
    const harness = load(text) as any
    if (harness?.agent?.id !== id) throw new Error(`业务 Harness 与智能体 ID 不一致：${id}`)
    const runtime = parseHarnessRuntime(text)
    const roots = runtimeDependencyRoots(harness.schema_version, harness.loadable_assets?.profile, runtime?.project_workspace?.path)
    return { id, source, candidate, repository, fixedCommit: resolved?.source_commit, fixedSourcePath: resolved?.source_path,
      rootExclusions: businessAssetRootExclusions(identity.variantId), roots, profileManifest: harness.loadable_assets?.profile_manifest as string | undefined }
  })
}

export function runtimeBuildDependencySelection(programRoot: string, assetRoot: string, source?: string) {
  const scope = buildDependencyScope(source)
  return { scope: scope.kind, agents: runtimeCandidates(programRoot, assetRoot, scope).map(candidate => candidate.id) }
}

/** 托管渲染以平台 MCP 薄入口替换种子中的原生 manager，独立包仍核对原始入口。 */
function replacedManagedMcpEntries(candidate: string, profileManifest: string | undefined, load: (text: string) => any) {
  if (typeof profileManifest !== 'string' || !/^dsh\/managed\/[a-zA-Z0-9_./-]+\.json$/.test(profileManifest)
    || posix.normalize(profileManifest) !== profileManifest) return new Set<string>()
  const profileDir = dirname(profileManifest)
  const seed = join(candidate, profileDir, 'web-profile.seed.patch.yml')
  if (!existsSync(seed)) return new Set<string>()
  const rows = load(readFileSync(seed, 'utf8'))
  const managers = Array.isArray(rows) ? managedMcpDeclarations(rows) : []
  if (managers.length !== 1 || !isReplaceableMcpDeclaration(managers[0])
    || !/^file:\/\/\/opt\/dsh-managed\/mcp-manager\/index\.(?:mjs|js|ts)$/.test(String(managers[0].name))) return new Set<string>()
  return new Set(['mjs', 'js', 'ts'].map(extension => `${profileDir}/mcp-manager/index.${extension}`))
}

export function checkRuntimePeerDependencies(programRoot: string, assetRoot: string, options: { source?: string } = {}) {
  const lockedNode = JSON.parse(readFileSync(join(programRoot, 'runtime/adapters/dsh-container/standalone-deps/package.json'), 'utf8')).dependencies
  return runtimePeerDependencyFindings(programRoot, runtimeCandidates(programRoot, assetRoot, buildDependencyScope(options.source)), lockedNode)
}

/** 单智能体包检查其实际 Git 来源；平台包检查 active 清单。两者均检查共享入口。 */
export function assertStandardRuntimeDependencies(programRoot: string, assetRoot: string, options: RuntimeDependencyOptions = {}) {
  return inspectRuntimeDependencies(programRoot, assetRoot, buildDependencyScope(options.source), options)
}

/** 发布前的独立检查纳入清单中所有身份，不参与普通镜像构建。 */
export function auditReleaseRuntimeDependencies(programRoot: string, assetRoot: string, options: Omit<RuntimeDependencyOptions, 'source'> = {}) {
  return inspectRuntimeDependencies(programRoot, assetRoot, { kind: 'release' }, options)
}

function verifyRuntimeNodeLock(directory: string, role?: RuntimeRole) {
  const fullLock = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8')).dependencies
  const lock = JSON.parse(readFileSync(join(directory, 'package-lock.json'), 'utf8'))
  for (const [name, version] of Object.entries(fullLock)) {
    const item = lock.packages?.['node_modules/' + name]
    if (lock.packages?.['']?.dependencies?.[name] !== version || item?.version !== version || !item.integrity) {
      throw new Error(`标准 Runtime 依赖锁不一致或缺少完整性摘要：${name}@${version}`)
    }
  }
  return runtimeDependenciesForRole(fullLock, role)
}

function inspectRuntimeDependencies(programRoot: string, assetRoot: string, scope: RuntimeDependencyScope, options: Omit<RuntimeDependencyOptions, 'source'>) {
  const directory = join(programRoot, 'runtime/adapters/dsh-container/standalone-deps')
  const lockedNode = options.reuseDefault ? undefined : verifyRuntimeNodeLock(directory, options.role)
  const catalog = lockedNode && standardDependencies(programRoot, options.role)
  const candidates = runtimeCandidates(programRoot, assetRoot, scope)
  const require = createRequire(join(programRoot, 'platform/plugin/package.json'))
  const { buildSync } = require('esbuild')
  const { load } = require('js-yaml')
  const specifiers = (path: string): string[] => {
    const result = buildSync({ entryPoints: [path], bundle: false, platform: 'node', format: 'esm', write: false, metafile: true, logLevel: 'silent' })
    return [...new Set(Object.values(result.metafile.outputs).flatMap((output: any) => output.imports.map((item: any) => item.path)) as string[])]
      // workflow-runtime 由业务构建器内联 SDK；DSH 原生包由固定上游构建提供。
      .filter(name => !name.startsWith('.') && !name.startsWith('/') && !isBuiltin(name) && !name.startsWith('@deepseek-ai/') && name !== '@harness-platform/workflow-runtime')
  }
  const problems = lockedNode ? runtimePeerDependencyFindings(programRoot, candidates, lockedNode).map(finding => `${finding.path}: ${finding.message}`) : []
  const agentReports: Array<{ agent: string; source: string; imports: string[]; python: string[]; problems: string[] }> = []
  const imports = new Set<string>()
  const python = new Set<string>()
  const ranges: Record<string, string[]> = Object.create(null)
  const requireRange = (name: string, manifest: any) => {
    const range = manifest.dependencies?.[name] ?? manifest.peerDependencies?.[name]
    if (typeof range === 'string') (ranges[name] ??= []).push(range)
  }
  for (const { id, source, candidate, repository, fixedCommit, fixedSourcePath, rootExclusions, roots, profileManifest } of candidates) {
    const input = { programRoot, assetRoot, arch: options.arch ?? (process.arch === 'arm64' ? 'arm64' : 'amd64') } as AgentPackageInput
    const agentImports = new Set<string>()
    const agentPython = new Set<string>()
    const agentProblems: string[] = []
    const replaced = options.role === 'managed' ? replacedManagedMcpEntries(candidate, profileManifest, load) : new Set()
    const dependencies = [...dependencyPackages(candidate, input, roots), ...pythonPackages(candidate, input, roots, rootExclusions)]
    for (const dependency of dependencies) {
      if (dependency.kind === 'python') {
        if (options.reuseDefault && dependency.unresolved) agentProblems.push(`${id}/${dependency.path}: 未解析的 Python 环境声明`)
        dependency.requirements?.forEach(line => agentPython.add(line.split(' --hash=')[0].trim()))
        continue
      }
      const path = dependency.path.startsWith('candidate/') ? dependency.path.slice(10) : `dsh/${dependency.path}`
      const pkg = JSON.parse(readFileSync(join(candidate, path, 'package.json'), 'utf8'))
      const required = options.reuseDefault
        ? dependency.dependencies.filter(name => !Object.hasOwn(pkg.optionalDependencies ?? {}, name))
        : dependency.dependencies
      required.forEach(name => {
        agentImports.add(name)
        if (options.reuseDefault) requireRange(name, pkg)
      })
    }
    // 无 package.json 的业务脚本也必须声明可装载的第三方模块；不能只检查清单。
    const generated = runtimeBusinessOutputs(candidate, assetRoot, repository, fixedCommit, fixedSourcePath)
    for (const file of new Set([...candidateFiles(candidate, ['.venv', 'venv'], rootExclusions), ...generated.files.keys()])) {
      if (!/\.(?:[cm]?js|ts)$/.test(file) || /(?:^|\/)(?:test|tests|__tests__)(?:\/)|\.(?:test|spec)\./.test(file)) continue
      if (replaced.has(file) || generated.missing.has(file) || generated.buildInputs.has(file) || /(?:^|\/)(?:smoke-client|build)\.m?js$/.test(file)) continue
      if (!roots.some(root => file.startsWith(root + '/'))) continue
      for (const specifier of specifiers(generated.files.get(file)?.sourcePath ?? join(candidate, file))) {
        agentImports.add(specifier)
        const name = modulePackage(specifier)
        if (lockedNode && !Object.hasOwn(lockedNode, name)) agentProblems.push(`${id}/${file}: 未锁定第三方导入 ${specifier}`)
      }
    }
    for (const dep of options.reuseDefault ? [] : runtimeDependencies(input, { candidate, dependencies } as AgentSourceSnapshot, options.role)) {
      if (!dep.ready) agentProblems.push(`${id}/${dep.path}: ${dep.reason}`)
    }
    agentReports.push({ agent: id, source, imports: [...agentImports].sort(), python: [...agentPython].sort(), problems: agentProblems })
    for (const name of agentImports) imports.add(name)
    for (const line of agentPython) python.add(line)
    problems.push(...agentProblems)
  }
  const pluginManifest = JSON.parse(readFileSync(join(programRoot, 'platform/plugin/package.json'), 'utf8'))
  for (const { artifact, imports: required } of runtimeArtifacts(programRoot)) {
    const specifiers = required.filter(name => !name.startsWith('@deepseek-ai/'))
    for (const specifier of specifiers) imports.add(specifier)
    if (catalog) for (const missing of catalog.node(pluginManifest, specifiers.map(modulePackage))) problems.push(`platform/${artifact}: ${missing}`)
    else for (const specifier of specifiers) requireRange(modulePackage(specifier), pluginManifest)
  }
  if (problems.length) throw new Error(`共享标准 Runtime 依赖不完整，请更新依赖锁并重建镜像：\n${problems.join('\n')}`)
  const node = lockedNode ?? Object.fromEntries([...new Set([...imports].map(modulePackage))].map(name => [name, ranges[name] ?? []]))
  // 无根导出的库按实际使用的子路径验证；其余全部直接依赖也必须实际加载。
  for (const name of Object.keys(node)) if (![...imports].some(item => item.startsWith(name + '/'))) imports.add(name)
  if (!options.reuseDefault) for (const line of readFileSync(join(directory, 'requirements.txt'), 'utf8').split(/\r?\n/)) if (line.trim() && !line.startsWith('#')) python.add(line.split(' --hash=')[0].trim())
  return { role: options.role ?? 'standalone', scope: scope.kind, agents: agentReports.map(report => report.agent), agentReports, node, imports: [...imports].sort(), python: [...python].sort(), reuseDefault: Boolean(options.reuseDefault) }
}
