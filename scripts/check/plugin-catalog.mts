import { lstatSync } from 'node:fs'
import { isBuiltin } from 'node:module'
import { matchesGlob, posix, resolve } from 'node:path'
import ts from 'typescript'
import { parse } from 'yaml'
import {
  isNativeManagementNode, isNativeSourceContract, isPrivateNodeRegistration, isProgramToolSourceExport, nativeRuntimeExportPath, pluginCatalogSourcePath,
} from '../../packages/host/hep-context/contracts/plugin-catalog.ts'
import { aggregatePluginRetirementProblems, isRetiredAggregateArtifact, ownedRetiredAggregateArtifacts, retiredPluginSourcePaths } from '../../packages/host/hep-context/contracts/plugin-retirement.ts'
import { checkRawPostgresCalls } from './postgres-ownership.mts'
import { checkManagementHostBundle, managementHostPatch, managementProfileOverlay } from './management-host-bundle.mts'
import { moduleReferences } from './module-references.mts'
import { aggregateManifest, aggregatePackage, compatibilitySourceFindings } from './plugin-catalog-compatibility.mts'
import { catalogExportFindings, catalogLocationFindings, historicalPluginCatalog, pluginCatalogExport, pluginCatalogPackage } from './plugin-catalog-location.mts'
import { checkEvaluationRuntime, checkProductCli, checkProfileBundleRuntime, checkResearchInspection } from './typescript-entrypoints.mts'
import type { Check, Context, Finding } from './types.mts'

interface PluginNode {
  id: string
  name: string
  package: string
  exportPath: string
  source: string
  output: string
  privateNodeEntries?: string[]
  providerAliases?: { local: string; http: string }
  ownership?: { retiredSources: string[]; retiredAggregateExports: Record<string, string>; retiredAggregateArtifacts?: string[] }
}

interface Catalog {
  version: string
  product: { nameZh: string; nameEn: string; abbreviation: string }
  packages: Record<string, string>
  nodes: PluginNode[]
  candidates: { id: string; name: string; owner: string }[]
  retiredNodes: { id: string; name: string; replacement: string }[]
  legacyNodes?: string[]
  legacyPrivateImports?: Record<string, string[]>
}

interface PackageManifest {
  name?: string
  type?: string
  private?: boolean
  main?: unknown
  exports?: Record<string, unknown>
  compatibilitySources?: unknown
  dependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
  optionalDependencies?: Record<string, string>
  devDependencies?: Record<string, string>
  dsh?: { client?: { platform?: string; inject?: string[]; external?: string[] } }
}

const catalogFile = pluginCatalogSourcePath
const profiles = [managementProfileOverlay, managementHostPatch]
const sdkBaseProfile = 'packages/runtime/hep-business-runtime/adapter/sdk-profile.patch.yml'
const checksFile = '.hep/checks.json'
const workspaceFile = 'pnpm-workspace.yaml'
const platformScope = '@harness-engineering-platform/'
const compatibilityAggregates = new Map([
  'host-context', 'asset-foundation', 'evaluation-foundation', 'managed-rpc', 'agent-management', 'business-control-services',
  'mcp-workspace', 'runtime-mcp-client', 'composition-assets', 'business-mcp-access',
].flatMap(name => [
  [`${aggregatePackage}/${name}`, name] as const,
  [`packages/tooling/hep-deploy/platform-support/plugin/src/support/${name}.ts`, name] as const,
  [`packages/tooling/hep-deploy/platform-support/plugin/lib/support-${name}.js`, name] as const,
]))
const compatibilitySources = new Map([
  [historicalPluginCatalog, pluginCatalogPackage + pluginCatalogExport.slice(1)],
  ['packages/tooling/hep-deploy/platform-support/plugin/src/mcp/action-api.ts', 'H03 ./workflow-action'],
  ['packages/tooling/hep-deploy/platform-support/plugin/src/mcp/controlled-diagnostic-proposal.ts', '数据仓登记的诊断编排适配器'],
  ['packages/tooling/hep-deploy/platform-support/plugin/src/mcp/inspection/index.ts', '数据仓登记的巡检编排适配器'],
  ['packages/tooling/hep-deploy/platform-support/store/store.mts', 'H14 ./postgres-store'],
  ['packages/tooling/hep-deploy/platform-support/store/instances.mts', 'H14 ./instance-database 或 H07 ./postgres-registry'],
  ['packages/tooling/hep-deploy/platform-support/store/read-pool.mts', 'H14 ./postgres-store'],
  ['packages/tooling/hep-deploy/platform-support/store/feedback.mts', 'H14 ./feedback-store'],
  ['packages/tooling/hep-deploy/platform-support/store/business-control.mts', 'H04 ./postgres-authority 或 ./postgres-maintenance'],
  ['packages/tooling/hep-deploy/platform-support/store/business-permission-audit.mts', 'H04 ./postgres-authority'],
  ['packages/tooling/hep-deploy/platform-support/store/native-schedule.mts', 'H04 ./postgres-authority'],
  ['packages/tooling/hep-deploy/platform-support/store/external-invocations.mts', 'H04 ./postgres-authority'],
  ['packages/tooling/hep-deploy/platform-support/store/external-management.mts', 'H04 ./postgres-authority'],
  ['packages/tooling/hep-deploy/platform-support/store/evaluation-registration.mts', 'H14 ./evaluation-registration'],
  ['packages/tooling/hep-deploy/platform-support/store/evaluation.mts', 'H06 ./postgres-maintenance 或 H14 评测存储公开入口'],
  ['packages/tooling/hep-deploy/platform-support/store/compute-training.mts', 'H14 ./training-requests'],
  ['packages/tooling/hep-deploy/platform-support/store/instance-operations.mts', 'H14 ./instance-operations'],
  ['packages/tooling/hep-deploy/platform-support/store/mcp-credentials.mts', 'H03 ./postgres-registry 或部署工具 ./mcp-registry-maintenance'],
])
const sequence = (prefix: string, count: number) => Array.from({ length: count }, (_, index) => prefix + String(index + 1).padStart(2, '0'))
const expected = [...sequence('H', 20), ...sequence('C', 2), ...sequence('R', 3)]
const providerDomains = [
  { id: 'H18', retired: 'H21', domain: 'identity' },
  { id: 'H19', retired: 'H22', domain: 'assessment' },
  { id: 'H20', retired: 'H23', domain: 'policy' },
]
const groups = ['client', 'host', 'provider', 'runtime'] as const
const sourceExtension = /\.[cm]?[jt]sx?$/
const testExtension = /\.test\.m[jt]s$/

type AddFinding = (path: string, message: string, line?: number) => void
type PackageInfo = { directory: string; manifest: PackageManifest }
type Packages = ReadonlyMap<string, PackageInfo>

function packageRoot(node: PluginNode) {
  const group = node.id.startsWith('R') ? 'runtime' : node.id.startsWith('C') ? 'client'
    : Number(node.id.slice(1)) >= 18 ? 'provider' : 'host'
  return 'packages/' + group + '/' + node.name
}

const publicEntry = (node: PluginNode) => node.package + (node.exportPath === '.' ? '' : node.exportPath.slice(1))

function exportedPath(value: unknown): string | undefined {
  if (typeof value === 'string') return value
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const record = value as Record<string, unknown>
    return exportedPath(record.import ?? record.default ?? record.node)
  }
}

function containedPath(directory: string, value: string) {
  return value.startsWith('./') && !value.includes('\\') && value.split('/').slice(1).every(part => part && part !== '..' && part !== 'node_modules')
    && posix.join(directory, value).startsWith(directory + '/')
}

function validExportTargets(directory: string, value: unknown): boolean {
  if (typeof value === 'string') return containedPath(directory, value)
  if (value === null) return true
  if (value && typeof value === 'object') return Object.values(value).every(target => validExportTargets(directory, target))
  return false
}

function someExportTarget(value: unknown, matches: (target: string) => boolean): boolean {
  if (typeof value === 'string') return matches(value)
  return !!value && typeof value === 'object' && Object.values(value).some(target => someExportTarget(target, matches))
}

const privateExportTarget = (target: string) => /^src(?:\/|$)/.test(posix.normalize(target.split(/[?#]/, 1)[0]))

function declaredDependency(manifest: PackageManifest, name: string, development: boolean) {
  return Object.hasOwn(manifest.dependencies ?? {}, name) || Object.hasOwn(manifest.peerDependencies ?? {}, name)
    || Object.hasOwn(manifest.optionalDependencies ?? {}, name) || development && Object.hasOwn(manifest.devDependencies ?? {}, name)
}

function specifierPackage(specifier: string): string {
  return specifier.split('/').slice(0, specifier.startsWith('@') ? 2 : 1).join('/')
}

function namedRuntimeExport(node: ts.Statement, name: string) {
  if (!ts.isExportDeclaration(node) || node.isTypeOnly || !node.exportClause) return false
  return ts.isNamespaceExport(node.exportClause) ? node.exportClause.name.text === name
    : node.exportClause.elements.some(element => !element.isTypeOnly && element.name.text === name)
}

function defaultRuntimeExport(node: ts.Statement) {
  if (ts.isExportAssignment(node)) return !node.isExportEquals
  return namedRuntimeExport(node, 'default') || (ts.isClassDeclaration(node) || ts.isFunctionDeclaration(node))
    && Boolean(ts.getModifiers(node)?.some(modifier => modifier.kind === ts.SyntaxKind.DefaultKeyword))
}

function hasApplyBinding(name: ts.BindingName): boolean {
  return ts.isIdentifier(name) ? name.text === 'apply'
    : name.elements.some(element => ts.isBindingElement(element) && hasApplyBinding(element.name))
}

function declaredApply(node: ts.Statement) {
  if (!ts.isFunctionDeclaration(node) && !ts.isVariableStatement(node)) return false
  const modifiers = ts.getModifiers(node) ?? []
  if (!modifiers.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword)
    || modifiers.some(modifier => modifier.kind === ts.SyntaxKind.DefaultKeyword || modifier.kind === ts.SyntaxKind.DeclareKeyword)) return false
  return ts.isFunctionDeclaration(node) ? node.name?.text === 'apply' && !!node.body
    : node.declarationList.declarations.some(declaration => hasApplyBinding(declaration.name))
}

function starExportTarget(specifier: string, file: string, packages: Packages) {
  if (specifier.startsWith('.')) return posix.join(posix.dirname(file), specifier)
  const name = specifierPackage(specifier), item = packages.get(name)
  if (!item) return
  const target = nativeRuntimeExportPath(item.manifest.exports?.['.' + specifier.slice(name.length)])
  if (target) return posix.join(item.directory, target.replace(/^\.\/lib\//, './src/'))
}

function starExportSource(node: ts.Statement, file: string, read: Context['read'], packages: Packages) {
  if (!ts.isExportDeclaration(node) || node.isTypeOnly || node.exportClause || !node.moduleSpecifier
    || !ts.isStringLiteral(node.moduleSpecifier)) return
  const target = starExportTarget(node.moduleSpecifier.text, file, packages)
  if (!target) return
  for (const path of new Set([target, target.replace(/\.(m?)jsx?$/, '.$1ts'), target.replace(/\.jsx$/, '.tsx')])) {
    const source = read(path)?.toString('utf8')
    if (source !== undefined) return ts.createSourceFile(path, source, ts.ScriptTarget.Latest)
  }
}

function hasRuntimeApply(file: ts.SourceFile, read: Context['read'], packages: Packages, seen: Set<string>): boolean {
  if (seen.has(file.fileName)) return false
  seen.add(file.fileName)
  return file.statements.some(node => {
    if (namedRuntimeExport(node, 'apply') || declaredApply(node)) return true
    const source = starExportSource(node, file.fileName, read, packages)
    return source !== undefined && hasRuntimeApply(source, read, packages, seen)
  })
}

function exportedDependencyIssue(specifier: string, name: string, directory: string, other: PackageInfo, typeOnly: boolean) {
  const key = '.' + specifier.slice(name.length)
  const target = other.manifest.exports?.[key]
  const entry = exportedPath(target)
  if (!entry || !validExportTargets(other.directory, target)) return `${specifier} 不是所属包的明确公开出口`
  if (other.directory === directory) return
  if (key === './src' || key.startsWith('./src/') || someExportTarget(target, privateExportTarget)) return `${specifier} 直接访问其他包私有源码`
  if (!typeOnly && directory.startsWith('packages/client/') && other.directory.startsWith('packages/client/')) {
    return `浏览器插件不可导入另一浏览器插件的运行实现 ${specifier}；通过原生服务或 slot 连接`
  }
}

function resolutionIssue(specifier: string, path: string, { directory, manifest }: PackageInfo, packages: Packages, typeOnly: boolean) {
  if (isBuiltin(specifier)) return
  if (specifier.startsWith('.')) {
    const target = posix.normalize(posix.join(posix.dirname(path), specifier))
    if (target.startsWith(directory + '/')) return
    const application = directory.startsWith('apps/')
    if (application || path.startsWith(directory + '/contracts/')) {
      for (const [name, owner] of packages) {
        if (!target.startsWith(owner.directory + '/') || !declaredDependency(manifest, name, typeOnly)) continue
        if (Object.entries(owner.manifest.exports ?? {}).some(([key, entry]) =>
          typeof entry === 'string' && posix.join(owner.directory, entry) === target
          && (isNativeSourceContract(key, entry)
            || application && owner.directory.startsWith('packages/tooling/') && isProgramToolSourceExport(key, entry)))) return
      }
    }
    return `依赖 ${specifier} 指向包外私有实现；使用所有者的公开出口`
  }
  if (specifier.startsWith('/') || specifier.startsWith('#') || specifier.includes(':') || specifier.includes('\\')) {
    return `依赖 ${specifier} 绕过包解析；使用包内相对导入或公开出口`
  }
  const name = specifierPackage(specifier)
  const development = typeOnly || path.startsWith(directory + '/tests/') || path === posix.join(directory, 'build.mjs')
  if (name !== manifest.name && !declaredDependency(manifest, name, development)) {
    return `缺少对 ${name} 的显式依赖声明`
  }
  const other = packages.get(name)
  if (other) return exportedDependencyIssue(specifier, name, directory, other, typeOnly)
  if (name.startsWith(platformScope)) return `${name} 缺少正式目录中的 workspace 包映射`
}

function checkPackageSources(pkg: PackageInfo, paths: readonly string[], read: Context['read'], packages: Packages,
  testPatterns: readonly string[], add: AddFinding) {
  const { directory } = pkg
  const folders = directory.startsWith('packages/runtime/') ? ['src', 'contracts', 'tests'] : ['src', 'tests']
  const files = paths.filter(path => sourceExtension.test(path) && folders.some(folder => path.startsWith(`${directory}/${folder}/`)))
  if (!files.some(path => path.startsWith(directory + '/tests/') && testExtension.test(path) && read(path)?.length
    && testPatterns.some(pattern => matchesGlob(path, pattern)))) {
    add(directory + '/tests', '独立插件包须维护包内测试，并通过 C-TEST-01 接入实际套件')
  }
  for (const path of files) {
    const source = read(path)?.toString('utf8')
    if (!source) continue
    const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true)
    const defaultExport = path === directory + '/src/index.ts' && file.statements.find(defaultRuntimeExport)
    if (defaultExport && hasRuntimeApply(file, read, packages, new Set())) {
      add(path, '原生 Node Loader 优先使用默认导出，禁止与命名 apply 同时导出', file.getLineAndCharacterOfPosition(defaultExport.getStart(file)).line + 1)
    }
    for (const { at, typeOnly } of moduleReferences(file)) {
      const message = resolutionIssue(at.text, path, pkg, packages, typeOnly)
      if (message) add(path, message, file.getLineAndCharacterOfPosition(at.getStart(file)).line + 1)
    }
  }
}

function checkRetiredProviders(path: string, rows: LoaderPatch[], add: AddFinding) {
  const retired = providerDomains.flatMap(({ domain }) => [`hep-${domain}-local`, `hep-${domain}-http`])
  const configured = new Set(rows.flatMap(row => [row.id, ...(row.insert ?? []).map(entry => entry.id)]))
  for (const id of retired) {
    if (configured.has(id)) {
      add(path, `管理 Profile 不得声明已退役 Provider Loader ${id}`)
    }
  }
}

function activeHostPlugins(read: Context['read'], add: AddFinding) {
  const active = new Map<string, string[]>()
  for (const path of profiles) {
    let entries: LoaderEntry[]
    try {
      const content = read(path)!.toString().replace(/\{\{[A-Z_]+\}\}/g, 'runtime-entry')
      const rows: LoaderPatch[] = parse(content, { logLevel: 'silent' })
      if (rows.some(row => row.insert != null && !Array.isArray(row.insert))) throw new Error('insert 必须是数组')
      checkRetiredProviders(path, rows, add)
      entries = rows.flatMap(row => row.insert ?? []).filter(entry => entry.id?.startsWith('hep-') && entry.disabled !== true)
    } catch { add(path, '无法解析实际 Loader 配置'); continue }
    for (const entry of entries) {
      active.set(entry.id, [...(active.get(entry.id) ?? []), entry.name])
    }
  }
  return active
}

function checkPublicEntry(n: PluginNode, { directory, manifest }: PackageInfo, add: AddFinding) {
  const entry = nativeRuntimeExportPath(manifest.exports?.[n.exportPath])
  const manifestPath = directory + '/package.json'
  if (manifest.name !== n.package || !entry || !containedPath(directory, entry) || posix.join(directory, entry) !== n.output) {
    add(manifestPath, n.id + ' 的包名或公开导出与目录不一致')
  }
  if (n.id.startsWith('C') && manifest.dsh?.client?.platform !== 'web') add(manifestPath, n.id + ' 缺少 DSH 浏览器客户端声明')
}

function inHostProfile(n: PluginNode) {
  return isNativeManagementNode(n.id)
}

function checkHostEntry(n: PluginNode, active: Map<string, string[]>, add: AddFinding) {
  const specifier = n.id === 'C01' ? n.package : publicEntry(n)
  const registered = active.get(n.name)
  if (registered?.length !== 1 || registered[0] !== specifier) add(profiles[0], n.id + ' 必须唯一装配公开入口 ' + specifier)
}

function workspaceExports(pkg: PackageInfo, read: Context['read']) {
  const { directory, manifest } = pkg
  return Object.entries(manifest.exports ?? {}).every(([key, target]) => key !== './src' && !key.startsWith('./src/')
    && validExportTargets(directory, target) && !someExportTarget(target, privateExportTarget)
    && (!someExportTarget(target, value => /^contracts(?:\/|$)/.test(posix.normalize(value)))
      || isNativeSourceContract(key, target) && Boolean(read(posix.join(directory, target)))))
}

function checkPublicContractTypeRoots(root: string, item: PackageInfo, add: AddFinding) {
  const { directory, manifest } = item
  const contracts = Object.entries(manifest.exports ?? {})
    .flatMap(([key, target]) => isNativeSourceContract(key, target) ? [target] : [])
  if (!contracts.length) return
  const config = directory + '/tsconfig.json'
  const project = ts.getParsedCommandLineOfConfigFile(resolve(root, config), {}, {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic: () => {},
  })
  if (!project) {
    add(config, '无法读取公开冷合同所属的 TypeScript 工程')
    return
  }
  const files = new Set(project.fileNames.map(file => resolve(file)))
  for (const contract of new Set(contracts)) {
    if (!files.has(resolve(root, directory, contract))) add(config, `公开冷合同 ${contract} 须进入独立 TypeScript 工程的根文件`)
  }
}

function checkWorkspaceNode(n: PluginNode, item: PackageInfo, read: Context['read'], add: AddFinding) {
  const { directory, manifest } = item
  const expectedDirectory = packageRoot(n)
  if (directory !== expectedDirectory || n.package !== platformScope + n.name || !n.source.startsWith(directory + '/src/')) {
    add(catalogFile, n.id + ' 须独立归属 ' + expectedDirectory + '，使用同名 workspace 包和包内源码入口')
  }
  const config = directory + '/tsconfig.json'
  const project = read(config)
  if (!read(directory + '/src/index.ts') || !read(directory + '/README.md') || !project) {
    add(directory, n.id + ' 缺少原生 Node 入口、README 或 TypeScript 工程声明')
  }
  if (project) {
    const { config: parsed, error } = ts.parseConfigFileTextToJson(config, project.toString())
    const shared = ['tsconfig.base.json', 'tsconfig.types.json'].map(path => posix.relative(directory, path))
    if (error || JSON.stringify(parsed?.extends) !== JSON.stringify(shared) || !Array.isArray(parsed?.include) || !parsed.include.length) {
      add(config, n.id + ' 须直接继承共享编译选项和类型声明，并声明本包检查范围')
    }
  }
  if (manifest.type !== 'module' || manifest.private !== true || !workspaceExports(item, read)) {
    add(directory + '/package.json', n.id + ' 须使用私有 ESM workspace 包，公开出口须排除私有源码与包外文件')
  }
  if (declaredDependency(manifest, aggregatePackage, false)) {
    add(directory + '/package.json', n.id + ' 的生产依赖禁止声明平台聚合包，须依赖实际所有者的公开出口')
  }
  if (nativeRuntimeExportPath(manifest.exports?.['.']) !== './lib/index.js') {
    add(directory + '/package.json', n.id + ' 的 Node Loader 根出口须指向 ./lib/index.js')
  }
  for (const [key, value] of Object.entries(manifest.exports ?? {})) {
    if (!nativeRuntimeExportPath(value)) add(directory + '/package.json', `${n.id} 的公开出口 ${key} 必须指向单一运行制品`)
  }
  checkPrivateNodeEntries(n, item, read, add)
  checkBrowserEntry(n, directory, manifest, add)
}

function checkPrivateNodeEntries(n: PluginNode, { directory, manifest }: PackageInfo, read: Context['read'], add: AddFinding) {
  const names = n.privateNodeEntries
  if (names === undefined) return
  if (!isPrivateNodeRegistration(n.id, names)) {
    add(catalogFile, `${n.id} 的私有 Node 制品仅支持管理节点和 R03，由所属包唯一登记`)
    return
  }
  for (const name of names) {
    const source = `${directory}/src/${name}.ts`
    const output = `lib/${name}.js`
    if (!read(source)) add(source, `${n.id} 缺少私有 Node 制品源码`)
    if (someExportTarget(manifest.exports, target => {
      const relative = posix.normalize(target)
      return relative === output || relative.includes('*') && matchesGlob(output, relative)
    })) add(directory + '/package.json', `${n.id} 私有 Node 制品 ${output} 不得公开导出`)
  }
}

function checkBrowserEntry(n: PluginNode, directory: string, manifest: PackageManifest, add: AddFinding) {
  if (!n.id.startsWith('C')) {
    if (n.exportPath !== '.' || n.source !== directory + '/src/index.ts') add(catalogFile, n.id + ' 须登记原生 Node Loader 入口')
    return
  }
  const entry = nativeRuntimeExportPath(manifest.exports?.['./client'])
  if (!entry?.startsWith('./lib/') || entry === './lib/index.js' || n.exportPath !== './client' || n.source === directory + '/src/index.ts') {
    add(directory + '/package.json', n.id + ' 须同时公开独立的 Node Loader 入口和 ./client 浏览器入口')
  }
  const { inject = [], external = [] } = manifest.dsh?.client ?? {}
  for (const dependencies of [inject, external]) {
    if (!Array.isArray(dependencies) || dependencies.some(name => typeof name !== 'string' || !declaredDependency(manifest, specifierPackage(name), false))) {
      add(directory + '/package.json', n.id + ' 的浏览器模块依赖须在包清单显式声明')
    }
  }
}

function registeredTests(read: Context['read'], suite?: string) {
  try {
    const suites = JSON.parse(read(checksFile)!.toString()).test_suites as Record<string, unknown>
    const selected = suite ? [suites[suite]] : Object.values(suites)
    return selected.flatMap(patterns => Array.isArray(patterns) && patterns.every(pattern => typeof pattern === 'string') ? patterns : []) as string[]
  } catch { /* 独立包须有可发现的测试，缺失清单会触发同一规则。 */ }
  return []
}

type LoaderEntry = { id: string; name: string; disabled?: boolean }
type LoaderPatch = { id?: string; disabled?: boolean; insert?: LoaderEntry[] }

function checkSdkRow(row: LoaderPatch, forbidden: ReadonlySet<string>, add: AddFinding) {
  if (row.id && row.disabled === false && forbidden.has(row.id)) add(sdkBaseProfile, 'SDK 基础 Profile 启用了不适用的节点 ' + row.id)
  for (const entry of row.insert ?? []) {
    if (entry.disabled !== true && (forbidden.has(entry.id) || forbidden.has(entry.name))) {
      add(sdkBaseProfile, 'SDK 基础 Profile 装入了宿主、浏览器或候选节点 ' + entry.id)
    }
  }
}

/** SDK 基础 Patch 由 stdio 启动器载入，各业务的附加 Patch 在各自的装载测试中核对。 */
function checkSdkBase(catalog: Catalog, read: Context['read'], add: AddFinding) {
  const forbidden = new Set(catalog.nodes.filter(node => node.id !== 'R02').flatMap(node =>
    [node.name, node.package, publicEntry(node), ...Object.values(node.providerAliases ?? {})]))
  forbidden.add('hep-composition-runtime')
  try {
    for (const row of parse(read(sdkBaseProfile)!.toString())) checkSdkRow(row, forbidden, add)
  } catch { add(sdkBaseProfile, '无法解析 SDK 基础 Loader 配置') }
}

function validNode(node: PluginNode) {
  const fields = ['id', 'name', 'package', 'exportPath', 'source', 'output'] as const
  return node && fields.every(key => typeof node[key] === 'string') && /^hep-[a-z0-9-]+$/.test(node.name)
}

function validCatalog(catalog: Catalog) {
  return catalog?.version === '4.3' && Array.isArray(catalog.nodes) && Array.isArray(catalog.candidates)
    && Array.isArray(catalog.retiredNodes)
    && catalog.packages && typeof catalog.packages === 'object' && !Array.isArray(catalog.packages) && catalog.nodes.every(validNode)
}

function checkCatalogIdentity(catalog: Catalog, add: AddFinding) {
  if (catalog.product?.nameZh !== 'Harness工程平台' || catalog.product.nameEn !== 'Harness Engineering Platform'
    || catalog.product.abbreviation !== 'HEP') add(catalogFile, '项目正式中文名、英文名或简称与 v4.3 不一致')
  const ids = new Set(catalog.nodes.map(n => n.id))
  const names = new Set(catalog.nodes.map(n => n.name))
  if (catalog.nodes.length !== expected.length || names.size !== expected.length || expected.some(id => !ids.has(id))) {
    add(catalogFile, '正式目录须含 H01–H20、C01–C02 和 R01–R03，每个 ID 和名称唯一')
  }
  const candidate = catalog.candidates[0]
  if (catalog.candidates.length !== 1 || candidate?.id !== 'H24' || candidate.name !== 'hep-composition-runtime'
    || candidate.owner !== 'H03' || names.has(candidate.name)) add(catalogFile, 'H24 应作为 H03 内部组合运行候选保留')
}

function checkProviderConsolidation(catalog: Catalog, add: AddFinding) {
  if (catalog.retiredNodes.length !== providerDomains.length) add(catalogFile, '须保留三个已合并节点的替代关系')
  for (const { id, retired, domain } of providerDomains) {
    const node = catalog.nodes.find(entry => entry.id === id)
    const previous = catalog.retiredNodes.find(entry => entry?.id === retired)
    const prefix = 'hep-' + domain
    if (node?.name !== prefix + '-provider' || node.providerAliases?.local !== prefix + '-local'
      || node.providerAliases?.http !== prefix + '-http' || previous?.name !== prefix + '-http' || previous.replacement !== id) {
      add(catalogFile, `${id} 须由一个 Provider 承载 local 与 HTTP，并保留 ${retired} 的历史映射`)
    }
  }
}

function readCatalogPackages(catalog: Catalog, read: Context['read'], add: AddFinding) {
  const packages = new Map<string, PackageInfo>()
  for (const [name, directory] of Object.entries(catalog.packages)) {
    try {
      if (typeof directory !== 'string' || !containedPath('program-root', './' + directory)) throw new Error()
      const manifest = JSON.parse(read(directory + '/package.json')!.toString()) as PackageManifest
      if (manifest.name !== name) throw new Error()
      packages.set(name, { directory, manifest })
    } catch { add(catalogFile, name + ' 对应的包清单无效或超出程序仓') }
  }
  return packages
}

function reachesPackage(graph: ReadonlyMap<string, readonly string[]>, from: string, to: string) {
  const queue = new Set([from])
  for (const name of queue) {
    if (name === to) return true
    for (const next of graph.get(name) ?? []) queue.add(next)
  }
  return false
}

function checkPackageCycles(packages: Packages, add: AddFinding) {
  const workspace = new Map([...packages].filter(([, { directory }]) => /^packages\/[^/]+\/[^/]+$/.test(directory)))
  const graph = new Map([...workspace].map(([name, { manifest }]) => [name,
    Object.keys({ ...manifest.dependencies, ...manifest.peerDependencies, ...manifest.optionalDependencies })
      .filter(dependency => workspace.has(dependency))]))
  for (const [from, dependencies] of graph) {
    for (const to of dependencies) {
      if (!reachesPackage(graph, to, from)) continue
      const edge = `${from.slice(platformScope.length)} → ${to.slice(platformScope.length)}`
      add(workspace.get(from)!.directory + '/package.json', `生产依赖构成包循环 ${edge}`)
    }
  }
}

function workspacePatterns(read: Context['read'], add: AddFinding): string[] {
  try {
    const { packages } = parse(read(workspaceFile)!.toString())
    if (Array.isArray(packages) && packages.every(pattern => typeof pattern === 'string')) {
      if (groups.some(group => !packages.includes('packages/' + group + '/*'))) add(workspaceFile, 'pnpm workspace 须登记四组正式插件包')
      return packages
    }
  } catch { /* 无法读取包发现范围。 */ }
  add(workspaceFile, 'pnpm workspace 须登记四组正式插件包')
  return []
}

function checkExampleAssembly(read: Context['read'], allFiles: readonly string[], patterns: readonly string[], add: AddFinding) {
  const manifest = 'examples/package.json'
  if (!patterns.includes('examples')) add(workspaceFile, '可运行样例须由 examples 工作区成员统一声明依赖')
  try {
    const { dependencies, private: isPrivate } = JSON.parse(read(manifest)?.toString() ?? '{}')
    const packages = ['hep-context', 'hep-engineering', 'hep-instances']
    if (!isPrivate || packages.some(name => dependencies?.[platformScope + name] !== 'workspace:*')) throw new Error()
  } catch {
    add(manifest, '跨框架样例须声明所用工作区包')
  }
  for (const path of allFiles.filter(path => path.startsWith('platform/cross-framework/') && read(path))) {
    add(path, '跨框架样例已迁至 examples/cross-framework')
  }
}

function isWorkspacePackage(directory: string, patterns: readonly string[]) {
  const matches = patterns.filter(pattern => matchesGlob(directory, pattern.replace(/^!/, '').replace(/^\.\/|\/+$/g, '')))
  return matches.some(pattern => !pattern.startsWith('!')) && !matches.some(pattern => pattern.startsWith('!'))
}

function checkProgramToolPackages(catalog: Catalog, packages: Packages, patterns: readonly string[], read: Context['read'], add: AddFinding) {
  const plugins = new Set(catalog.nodes.map(node => node.package))
  for (const [name, { directory, manifest }] of packages) {
    if (name === aggregatePackage || plugins.has(name)) continue
    const packagePath = `${directory}/package.json`
    if (directory !== `packages/tooling/${name.slice(platformScope.length)}`) {
      add(packagePath, '部署维护工具须由 packages/tooling 下的同名包维护')
    }
    if (!isWorkspacePackage(directory, patterns)) add(workspaceFile, `${name} 的工具包目录 ${directory} 未纳入 workspace`)
    const sourceExports = Object.entries(manifest.exports ?? {}).filter(([key, target]) => key !== './package.json' || target !== './package.json')
    if (manifest.type !== 'module' || manifest.private !== true || manifest.dsh !== undefined || !sourceExports.length) {
      add(packagePath, '离线工具须用私有 ESM 包声明可直接执行的 TypeScript 源码出口')
    }
    for (const [key, target] of sourceExports) {
      if (!isProgramToolSourceExport(key, target) || privateExportTarget(target) || !read(posix.join(directory, target))) {
        add(packagePath, `${key} 须指向工具包内真实的 TypeScript 公开源码`)
      }
    }
  }
}

function checkGroupDirectories(catalog: Catalog, read: Context['read'], allFiles: readonly string[], add: AddFinding) {
  for (const group of groups) {
    const file = 'packages/' + group + '/package.json'
    if (read(file)) add(file, '插件分组目录只承担归类；包声明位于正式节点目录')
  }
  const registered = new Set(catalog.nodes.map(node => packageRoot(node) + '/package.json'))
  const adapter = 'packages/runtime/hep-business-runtime/adapter'
  const adapterPackages = ['browser-deps', 'business-web-defaults', 'runtime-compat', 'schedule-compat',
    'standalone-deps', 'web-skip-testing-notice', 'web-unsafe-no-auth']
  for (const name of adapterPackages) registered.add(posix.join(adapter, name, 'package.json'))
  for (const file of allFiles) {
    if (/^packages\/(client|host|provider|runtime)\/.*\/package\.json$/.test(file) && !registered.has(file) && read(file)) {
      add(file, '插件分组只允许正式节点的独立 workspace 包')
    }
  }
  const oldDeploySource = allFiles.find(file => file.startsWith('platform/deploy/') && read(file))
  if (oldDeploySource) add(oldDeploySource, '旧部署工具目录已退役；当前实现归属 packages/tooling/hep-deploy')
  const historicalPostgresLock = 'packages/tooling/hep-deploy/platform-support/store/postgres-image.lock.json'
  const deploymentPostgresLock = 'packages/tooling/hep-deploy/postgres-image.lock.json'
  if (read(historicalPostgresLock)) add(historicalPostgresLock, '当前 PostgreSQL 镜像来源锁归部署工具包')
  if (read('packages/tooling/hep-deploy/postgres-image.mts') && !read(deploymentPostgresLock)) {
    add(deploymentPostgresLock, '部署工具应携带 PostgreSQL 镜像来源锁')
  }
}

function repositorySourcePath(path: unknown): path is string {
  return typeof path === 'string' && sourceExtension.test(path) && posix.normalize(path) === path
    && !/[*?[\]{}]/.test(path) && containedPath('program-root', './' + path)
}

function ownershipValid(value: NonNullable<PluginNode['ownership']>): boolean {
  return !!value && !Array.isArray(value) && Object.keys(value).every(key => key === 'retiredSources' || key === 'retiredAggregateExports' || key === 'retiredAggregateArtifacts')
    && Array.isArray(value.retiredSources) && value.retiredSources.every(repositorySourcePath)
    && !!value.retiredAggregateExports && typeof value.retiredAggregateExports === 'object' && !Array.isArray(value.retiredAggregateExports)
    && Object.entries(value.retiredAggregateExports).every(([key, target]) => /^\.\/[a-z0-9][a-z0-9/-]*$/.test(key)
      && isRetiredAggregateArtifact(target))
    && (value.retiredAggregateArtifacts === undefined || Array.isArray(value.retiredAggregateArtifacts) && value.retiredAggregateArtifacts.every(isRetiredAggregateArtifact))
}

function checkOwnedRetirement(node: PluginNode, aggregate: PackageManifest | undefined, read: Context['read'], add: AddFinding, root?: string) {
  const ownership = node.ownership
  if (ownership === undefined) return
  if (!ownershipValid(ownership)) { add(catalogFile, `${node.id} 的所有权退役清单无效`); return }
  for (const path of ownership.retiredSources) {
    if (read(path) || root && lstatSync(resolve(root, path), { throwIfNoEntry: false })) add(path, `${node.id} 已迁移的专用源码不得重新进入当前程序`)
  }
  const retiredFiles = ownedRetiredAggregateArtifacts(ownership).map(path => posix.normalize(path))
  const retiredKeys = Object.keys(ownership.retiredAggregateExports)
  const targetsRetired = (candidate: string) => {
    const normalized = posix.normalize(candidate.split(/[?#]/, 1)[0])
    return retiredFiles.some(path => normalized === path || normalized.includes('*') && matchesGlob(path, normalized))
  }
  for (const [exportKey, value] of Object.entries(aggregate?.exports ?? {})) {
    if (retiredKeys.some(key => exportKey === key || exportKey.includes('*') && matchesGlob(key, exportKey)) || someExportTarget(value, targetsRetired)) {
      add(aggregateManifest, `${node.id} 的专用聚合出口 ${exportKey} 已退役`)
    }
  }
  if (someExportTarget(aggregate?.main, targetsRetired)) add(aggregateManifest, `${node.id} 的退役制品不得作为聚合包 main`)
}

function checkAggregateRetirement(nodes: PluginNode[], read: Context['read'], add: AddFinding, root?: string) {
  for (const source of retiredPluginSourcePaths) {
    const path = `packages/tooling/hep-deploy/platform-support/plugin/${source}`
    if (read(path)) add(path, '退役插件源码不得重新进入当前程序')
  }
  const content = read(aggregateManifest)
  let aggregate: PackageManifest | undefined
  try {
    if (content) {
      const parsed = JSON.parse(content.toString('utf8')) as PackageManifest
      for (const problem of aggregatePluginRetirementProblems(parsed)) add(aggregateManifest, problem)
      aggregate = parsed
    }
  } catch {
    add(aggregateManifest, '无法解析聚合包的退役插件出口')
  }
  for (const node of nodes) checkOwnedRetirement(node, aggregate, read, add, root)
  return aggregate
}

type PrivateImportOwners = ReadonlyMap<string, string>
type LegacyImports = Map<string, Set<string>>
type OwnershipImports = {
  owners: PrivateImportOwners
  migrated: ReadonlySet<string>
  retired: ReadonlyMap<string, string>
  packages: Packages
}
type LegacyImportCheck = { expected: Set<string>; found: Set<string> }

function retiredOwnerReferences(nodes: PluginNode[]) {
  const references = new Map<string, string>()
  for (const { id, ownership } of nodes) {
    if (!ownership || !ownershipValid(ownership)) continue
    for (const path of ownership.retiredSources) references.set(path, id)
    for (const entry of Object.keys(ownership.retiredAggregateExports)) references.set(aggregatePackage + entry.slice(1), id)
    for (const output of ownedRetiredAggregateArtifacts(ownership)) references.set(posix.join('packages/tooling/hep-deploy/platform-support/plugin', output), id)
  }
  return references
}

function legacyImportEdges(value: Catalog['legacyPrivateImports'], add: AddFinding): LegacyImports {
  const edges: LegacyImports = new Map()
  if (value === undefined) return edges
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    add(catalogFile, '旧私有依赖须按调用文件和目标源码精确登记')
    return edges
  }
  for (const [caller, targets] of Object.entries(value)) {
    const allowed = Array.isArray(targets) ? new Set(targets) : undefined
    if (!repositorySourcePath(caller) || !allowed?.size || allowed.size !== targets.length || !targets.every(repositorySourcePath)) {
      add(catalogFile, '旧私有依赖登记无效：' + caller)
    } else edges.set(caller, allowed)
  }
  return edges
}

function productionSource(path: string) {
  return /^(apps|packages|examples|scripts|platform|plugins|runtime)\//.test(path) && sourceExtension.test(path)
    && !/(^|\/)(tests?|testkit|fixtures)\/|(^|\/)test[-_]|\.test\.[cm]?[jt]sx?$/.test(path)
}

function owningPrivateSource(target: string, owners: PrivateImportOwners) {
  const directory = /^(packages\/[^/]+\/[^/]+)\/src(?:\/|$)/.exec(target)?.[1]
  return directory && owners.has(directory) ? directory : undefined
}

function applicationPackages(allFiles: readonly string[], read: Context['read'], add: AddFinding) {
  const result = new Map<string, PackageInfo>()
  for (const path of allFiles.filter(path => /^apps\/(?:web\/dsh-adapter|[^/]+)\/package\.json$/.test(path))) {
    const directory = posix.dirname(path)
    const content = read(path)
    if (!content) continue
    try {
      const manifest = JSON.parse(content.toString('utf8'))
      if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest) || typeof manifest.name !== 'string') throw new Error()
      result.set(directory, { directory, manifest })
    }
    catch { add(path, '产品入口包声明无法解析') }
  }
  return result
}

function hostSourceContracts(packages: Packages) {
  const hostContracts = new Map<string, PackageInfo>()
  for (const pkg of packages.values()) {
    if (!pkg.directory.startsWith('packages/host/')) continue
    for (const [key, target] of Object.entries(pkg.manifest.exports ?? {})) {
      if (isNativeSourceContract(key, target)) hostContracts.set(posix.join(pkg.directory, target), pkg)
    }
  }
  return hostContracts
}

function hostContractImportIssue(specifier: string, typeOnly: boolean, path: string, host: PackageInfo, packages: Packages,
  read: Context['read'], transition?: LegacyImportCheck) {
  const message = resolutionIssue(specifier, path, host, packages, typeOnly)
  if (!message || !transition || !specifier.startsWith('.')) return message
  const target = posix.join(posix.dirname(path), specifier)
  if (target.startsWith('packages/') || !productionSource(target) || !transition.expected.has(target) || !read(target)) return message
  transition.found.add(target)
}

function sourceImportIssue(specifier: string, typeOnly: boolean, { path, owner, hostContract, ownership, read, transition }: {
  path: string; owner?: PackageInfo; hostContract?: PackageInfo; ownership: OwnershipImports; read: Context['read']; transition?: LegacyImportCheck
}) {
  const target = sourceImportTarget(specifier, path)
  const compatibility = compatibilitySources.get(target)
  if (compatibility) return `${target} 仅供旧制品兼容，请使用 ${compatibility}`
  const aggregate = compatibilityAggregates.get(target)
  if (aggregate) return `聚合 ${aggregate} 仅供旧制品兼容，请使用所属包的公开入口`
  if (owner) return resolutionIssue(specifier, path, owner, ownership.packages, typeOnly)
  const message = importEdgeIssue(specifier, typeOnly, path, ownership, hostContract ? undefined : transition)
  if (message || !hostContract) return message
  return hostContractImportIssue(specifier, typeOnly, path, hostContract, ownership.packages, read, transition)
}

function checkPrivateImportEdges(catalog: Catalog, packages: Packages, retired: ReadonlyMap<string, string>,
  allFiles: readonly string[], read: Context['read'], add: AddFinding) {
  const ownership = {
    owners: new Map(catalog.nodes.map(node => [packageRoot(node), node.id])),
    migrated: new Set(catalog.nodes.filter(node => node.ownership !== undefined).map(packageRoot)),
    retired,
    packages,
  }
  const legacy = legacyImportEdges(catalog.legacyPrivateImports, add)
  const applications = applicationPackages(allFiles, read, add)
  const hostContracts = hostSourceContracts(packages)
  for (const path of allFiles.filter(productionSource)) {
    const source = read(path)?.toString('utf8')
    if (!source) continue
    const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true)
    checkRawPostgresCalls(file, add)
    const expected = legacy.get(path)
    const transition = expected && { expected, found: new Set<string>() }
    const app = /^apps\/(?:web\/dsh-adapter|[^/]+)(?=\/)/.exec(path)?.[0]
    const owner = applications.get(app ?? '')
    const hostContract = hostContracts.get(path)
    if (app && !owner) add(path, '产品入口须声明所属应用包')
    const importContext = { path, owner, hostContract, ownership, read, transition }
    for (const { at, typeOnly } of moduleReferences(file)) {
      const message = sourceImportIssue(at.text, typeOnly, importContext)
      if (message) add(path, message, file.getLineAndCharacterOfPosition(at.getStart(file)).line + 1)
    }
    transition?.found.forEach(entry => transition.expected.delete(entry))
  }
  for (const [path, entries] of legacy) {
    for (const entry of entries) add(catalogFile, `移除已迁移或失效的旧私有依赖 ${path} → ${entry}`)
  }
}

function sourceImportTarget(specifier: string, path: string): string {
  return specifier.startsWith('.') ? posix.join(posix.dirname(path), specifier.split(/[?#]/, 1)[0]) : specifier
}

function checkRetiredTestImports(nodes: PluginNode[], paths: readonly string[], patterns: readonly string[], read: Context['read'], add: AddFinding) {
  const retired = retiredOwnerReferences(nodes)
  if (!retired.size) return
  for (const path of paths) {
    if (!sourceExtension.test(path) || productionSource(path) || !patterns.some(pattern => matchesGlob(path, pattern))) continue
    const source = read(path)?.toString('utf8')
    if (!source) continue
    const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true)
    for (const { at } of moduleReferences(file)) {
      const owner = retired.get(sourceImportTarget(at.text, path))
      if (owner) add(path, `已登记的测试应使用 ${owner} 的当前公开入口，${at.text} 已退役`, file.getLineAndCharacterOfPosition(at.getStart(file)).line + 1)
    }
  }
}

function importEdgeIssue(specifier: string, typeOnly: boolean, path: string, { owners, migrated, retired, packages }: OwnershipImports,
  legacy?: LegacyImportCheck) {
  const relative = specifier.startsWith('.')
  const target = sourceImportTarget(specifier, path)
  if (target.startsWith('platform/deploy/')) return '旧部署工具路径已退役；请使用 hep-deploy 的公开入口'
  const retiredOwner = retired.get(target)
  if (retiredOwner) return `${retiredOwner} 只能使用当前公开入口，${specifier} 已退役`
  if (!relative) {
    const name = specifierPackage(specifier)
    const other = packages.get(name)
    return other && !owningPrivateSource(path, owners) ? exportedDependencyIssue(specifier, name, path, other, typeOnly) : undefined
  }
  const owner = owningPrivateSource(target, owners)
  if (!owner || path.startsWith(owner + '/')) return
  if (!migrated.has(owner) && legacy?.expected.has(target)) { legacy.found.add(target); return }
  return `${owners.get(owner)} 私有源码 ${target} 只能经所属包公开出口消费`
}

/** 核对目标目录与真实声明；真实应用、卸载和业务结果由各宿主验收。 */
export function checkPluginCatalog(read: Context['read'], allFiles: readonly string[], root?: string): Finding[] {
  const issues = catalogLocationFindings(read, root)
  const add: AddFinding = (path, message, line) => issues.push(line === undefined ? { path, message } : { path, message, line })
  let catalog: Catalog
  try { catalog = JSON.parse(read(catalogFile)!.toString()) }
  catch { return [...issues, { path: catalogFile, message: '插件目录缺失或无法解析' }] }
  if (!validCatalog(catalog)) return [...issues, { path: catalogFile, message: '缺少有效的 v4.3 节点、候选或包映射' }]
  checkCatalogIdentity(catalog, add)
  checkProviderConsolidation(catalog, add)
  if (Object.hasOwn(catalog, 'legacyNodes')) add(catalogFile, '正式节点已退出原包，移除 legacyNodes 登记')
  if (Object.hasOwn(catalog, 'legacyPackageCycles')) add(catalogFile, '生产包依赖图须无环，移除已退役的 legacyPackageCycles 登记')
  for (const path of allFiles.filter(path => path.startsWith('platform/check/') && read(path))) {
    add(path, '工程检查已迁至 scripts/check，当前程序禁止恢复退役目录')
  }
  const aggregate = checkAggregateRetirement(catalog.nodes, read, add, root)
  const packages = readCatalogPackages(catalog, read, add)
  const retired = retiredOwnerReferences(catalog.nodes)
  const pluginPackages = new Map(catalog.nodes.map(node => [node.package, packages.get(node.package)]))
  issues.push(...compatibilitySourceFindings(aggregate, pluginPackages, read, Boolean(catalog.packages[aggregatePackage]), retired))
  issues.push(...catalogExportFindings(packages.get(pluginCatalogPackage)))
  checkPackageCycles(packages, add)
  const patterns = workspacePatterns(read, add)
  checkProgramToolPackages(catalog, packages, patterns, read, add)
  checkExampleAssembly(read, allFiles, patterns, add)
  checkGroupDirectories(catalog, read, allFiles, add)
  const active = activeHostPlugins(read, add)
  checkSdkBase(catalog, read, add)
  const hosts = new Set(catalog.nodes.filter(inHostProfile).map(n => n.name))
  for (const id of active.keys()) if (!hosts.has(id)) add(profiles[0], '管理 Profile 含未登记的节点 ' + id)
  const testPatterns = registeredTests(read, 'test-plugin')
  for (const n of catalog.nodes) {
    const item = packages.get(n.package)
    if (!item || !read(n.source)) { add(catalogFile, n.id + ' 的包或源码入口缺失'); continue }
    checkPublicEntry(n, item, add)
    if (inHostProfile(n)) checkHostEntry(n, active, add)
    checkWorkspaceNode(n, item, read, add)
    if (root) checkPublicContractTypeRoots(root, item, add)
    checkPackageSources(item, allFiles, read, packages, testPatterns, add)
  }
  checkPrivateImportEdges(catalog, packages, retired, allFiles, read, add)
  checkRetiredTestImports(catalog.nodes, allFiles, registeredTests(read), read, add)
  return issues
}

export const pluginCatalogCheck: Check = {
  id: 'C-DOC-04', mode: 'block', scope: 'files', points: ['L', 'B'],
  run: ({ read, allFiles, root }) => [...checkManagementHostBundle({ read, root }), ...checkPluginCatalog(read, allFiles, root), ...checkProductCli(read, allFiles),
    ...checkEvaluationRuntime(read, allFiles), ...checkProfileBundleRuntime(read), ...checkResearchInspection(read)],
}
