import { parseHarnessRuntime, runtimeDependencyRoots } from '@harness-engineering-platform/hep-assets/harness-runtime-config'
import { createRequire, isBuiltin } from 'node:module'
import { businessSource } from '@harness-engineering-platform/hep-assets/source'
import { businessAssetRootExclusions, businessIdentity } from '@harness-engineering-platform/hep-assets/business-identity'
import { businessVariantDeclarations } from '../../../host/hep-compute-variants/contracts/declarations.ts'
import { candidateFiles } from '../../../host/hep-assets/contracts/candidate-files.ts'
import { businessAgentsRoot } from '../../../host/hep-context/contracts/workspace.ts'
import { dependencyPackages, pythonPackages } from './snapshot.mts'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { readStandardRuntimeNodeLock, standardDependencies } from '../../../runtime/hep-business-runtime/adapter/standard-dependencies.mts'
import { runtimePeerDependencyFindings } from './peer-dependencies.mts'
import { fileImportSpecifiers, modulePackage } from '../build/business-boundary.mts'
import { runtimeBusinessOutputs } from '../business-build.mts'
import { businessRuntimeArtifacts } from '../business-runtime-projection.mts'
import { bundlePaths } from '../bundle-layout.mts'
import type { AgentPackageInput, AgentSourceSnapshot } from './types.mts'
import type { Arch } from '../manifest.mts'

export const platformMcpServerPackages = ['@modelcontextprotocol/server', '@modelcontextprotocol/node']

/** 导出只使用标准镜像已锁定的第三方依赖，不复制宿主 node_modules 或 venv。 */
export function runtimeDependencies(input: AgentPackageInput, snapshot: AgentSourceSnapshot) {
  if (!snapshot.dependencies.length) return []
  const catalog = standardDependencies(input.programRoot)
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


type RuntimeDependencyScope = { kind: 'selected'; source: string } | { kind: 'active' | 'release' }
export type PackagedDependencySources = { root: string; gitRepository: string }
type RuntimeDependencyOptions = { source?: string; arch?: Arch; reuseDefault?: boolean; packagedSources?: PackagedDependencySources }

function buildDependencyScope(source?: string): RuntimeDependencyScope {
  return source === undefined ? { kind: 'active' } : { kind: 'selected', source }
}

function dependencySources(repository: string, scope: RuntimeDependencyScope, load: (text: string) => any) {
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
  return sources
}

function runtimeCandidates(programRoot: string, assetRoot: string, scope: RuntimeDependencyScope, packaged?: PackagedDependencySources) {
  const { load } = createRequire(join(programRoot, 'packages/tooling/hep-deploy/platform-support/plugin/package.json'))('js-yaml')
  const repository = packaged ? join(packaged.root, bundlePaths.business) : businessAgentsRoot(assetRoot)
  const gitRepository = packaged?.gitRepository ?? repository
  return dependencySources(repository, scope, load).map(({ id, source, path }) => {
    const identity = businessIdentity(source)
    const resolved = identity.tag || identity.variantId ? businessSource(assetRoot, source, gitRepository) : undefined
    const root = resolved?.repository_root ?? repository
    const candidate = join(root, resolved?.asset_root ?? path)
    const text = readFileSync(join(candidate, 'harness.yaml'), 'utf8')
    const harness = load(text) as any
    if (harness?.agent?.id !== id) throw new Error(`业务 Harness 与智能体 ID 不一致：${id}`)
    if (harness.schema_version !== '3.0' || harness.loadable_assets?.home !== 'dsh-home') {
      throw new Error(`标准 Runtime 依赖校验要求使用 dsh-home 的 Harness v3：${source}`)
    }
    const runtime = parseHarnessRuntime(text)
    const roots = runtimeDependencyRoots(harness.schema_version, harness.loadable_assets?.profile, runtime?.project_workspace?.path)
    return { id, source, candidate, repository: gitRepository, fixedCommit: resolved?.source_commit, fixedSourcePath: resolved?.source_path,
      rootExclusions: businessAssetRootExclusions(identity.variantId), roots }
  })
}

export function runtimeBuildDependencySelection(programRoot: string, assetRoot: string, source?: string) {
  const scope = buildDependencyScope(source)
  return { scope: scope.kind, agents: runtimeCandidates(programRoot, assetRoot, scope).map(candidate => candidate.id) }
}

export function checkRuntimePeerDependencies(programRoot: string, assetRoot: string, options: { source?: string } = {}) {
  const lockedNode = JSON.parse(readFileSync(join(programRoot, 'packages/runtime/hep-business-runtime/adapter/standalone-deps/package.json'), 'utf8')).dependencies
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

function inspectRuntimeDependencies(programRoot: string, assetRoot: string, scope: RuntimeDependencyScope, options: Omit<RuntimeDependencyOptions, 'source'>) {
  const directory = join(programRoot, 'packages/runtime/hep-business-runtime/adapter/standalone-deps')
  const lockedNode = options.reuseDefault ? undefined : readStandardRuntimeNodeLock(programRoot)
  const catalog = lockedNode && standardDependencies(programRoot)
  const candidates = runtimeCandidates(programRoot, assetRoot, scope, options.packagedSources)
  const require = createRequire(join(programRoot, 'packages/tooling/hep-deploy/platform-support/plugin/package.json'))
  const { buildSync } = require('esbuild')
  // workflow-runtime 由业务构建器内联 SDK；DSH 原生包由固定上游构建提供。
  const specifiers = (path: string) => fileImportSpecifiers(buildSync, path)
    .filter(name => !name.startsWith('.') && !name.startsWith('/') && !isBuiltin(name) && !name.startsWith('@deepseek-ai/') && name !== '@harness-platform/workflow-runtime')
  const problems = lockedNode ? runtimePeerDependencyFindings(programRoot, candidates, lockedNode, options.packagedSources?.root)
    .map(finding => `${finding.path}: ${finding.message}`) : []
  const agentReports: Array<{ agent: string; source: string; imports: string[]; python: string[]; problems: string[] }> = []
  const imports = new Set<string>()
  const python = new Set<string>()
  const ranges: Record<string, string[]> = Object.create(null)
  const requireRange = (name: string, manifest: any) => {
    const range = manifest.dependencies?.[name] ?? manifest.peerDependencies?.[name]
    if (typeof range === 'string') (ranges[name] ??= []).push(range)
  }
  for (const { id, source, candidate, repository, fixedCommit, fixedSourcePath, rootExclusions, roots } of candidates) {
    const input = { programRoot, assetRoot, arch: options.arch ?? (process.arch === 'arm64' ? 'arm64' : 'amd64') } as AgentPackageInput
    const agentImports = new Set<string>()
    const agentPython = new Set<string>()
    const agentProblems: string[] = []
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
    const generated = runtimeBusinessOutputs(candidate, assetRoot, repository, fixedCommit, fixedSourcePath, options.packagedSources?.root)
    for (const file of new Set([...candidateFiles(candidate, ['.venv', 'venv'], rootExclusions), ...generated.files.keys()])) {
      if (!/\.(?:[cm]?js|ts)$/.test(file) || /(?:^|\/)(?:test|tests|__tests__)(?:\/)|\.(?:test|spec)\./.test(file)) continue
      if (generated.missing.has(file) || generated.buildInputs.has(file) || /(?:^|\/)(?:smoke-client|build)\.m?js$/.test(file)) continue
      if (!roots.some(root => file.startsWith(root + '/'))) continue
      for (const specifier of specifiers(generated.files.get(file)?.sourcePath ?? join(candidate, file))) {
        agentImports.add(specifier)
        const name = modulePackage(specifier)
        if (lockedNode && !Object.hasOwn(lockedNode, name)) agentProblems.push(`${id}/${file}: 未锁定第三方导入 ${specifier}`)
      }
    }
    for (const dep of options.reuseDefault ? [] : runtimeDependencies(input, { candidate, dependencies } as AgentSourceSnapshot)) {
      if (!dep.ready) agentProblems.push(`${id}/${dep.path}: ${dep.reason}`)
    }
    agentReports.push({ agent: id, source, imports: [...agentImports].sort(), python: [...agentPython].sort(), problems: agentProblems })
    for (const name of agentImports) imports.add(name)
    for (const line of agentPython) python.add(line)
    problems.push(...agentProblems)
  }
  const pluginManifest = JSON.parse(readFileSync(join(programRoot, 'packages/tooling/hep-deploy/platform-support/plugin/package.json'), 'utf8'))
  for (const { artifact, imports: required } of businessRuntimeArtifacts(programRoot)) {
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
  return { scope: scope.kind, agents: agentReports.map(report => report.agent), agentReports, node, imports: [...imports].sort(), python: [...python].sort(), reuseDefault: Boolean(options.reuseDefault) }
}
