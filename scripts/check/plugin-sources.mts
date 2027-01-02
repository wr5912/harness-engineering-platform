import { execFileSync } from 'node:child_process'
import { globSync, lstatSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path'
import { isBuiltin } from 'node:module'
import { parseArgs } from 'node:util'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import semver from 'semver'
import { parse } from 'yaml'
import { sameRepositorySource } from '../../packages/host/hep-context/contracts/repository-remotes.ts'
import { isPrivateDshImport } from '../../packages/tooling/hep-deploy/dsh/boundary.mts'
import { readStandardRuntimeNodeLock, standardDependencies } from '../../packages/runtime/hep-business-runtime/adapter/standard-dependencies.mts'
import { moduleReferences } from './module-references.mts'

type Domain = 'platform' | 'business'
type Source = { path: string; origin: string; commit: string; scope: string }
export type PluginSourcesLock = { platform: Source; business: Source; publicPlatformPackages: string[] }
type DependencyKind = 'dependencies' | 'peerDependencies' | 'optionalDependencies'
type Package = { name: string; version: string; domain: Domain; directory: string; root: string;
  exports: unknown; patches: string[]; dependencies: Record<string, string>; lockedDependencies: Map<string, string>; files: string[] }
type CordisRow = { id?: unknown; name?: unknown; group?: unknown; insert?: unknown; config?: unknown }
type CordisInclude = { path?: unknown; initial?: unknown; patches?: unknown }
type CordisList = 'entries' | 'patches'

const repositoryPaths = { platform: 'dsh-platform-plugins', business: 'manager-workspace/dsh-business-plugins' } as const
const sha = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u
const packageDirectory = /^packages\/[a-z0-9-]+\/[a-z0-9-]+\/package\.json$/u
const packageGlob = 'packages/*/*'
const runtimeSource = /\.(?:[mc]?[jt]s|[jt]sx)$/u
const testSource = /(?:^|\/)(?:tests?|fixtures)\/|\.(?:spec|test)\./u
const packageVersion = /^\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?(?:\+[a-z0-9.-]+)?$/iu
const inside = (parent: string, child: string) => !isAbsolute(relative(parent, child))
  && !relative(parent, child).split(sep).includes('..')

function strictFile(root: string, path: string) {
  const file = resolve(root, path)
  if (!inside(root, file) || !lstatSync(file, { throwIfNoEntry: false })?.isFile() || realpathSync(file) !== file) {
    throw new Error(`插件仓缺少实体文件或路径越界：${file}`)
  }
  return readFileSync(file, 'utf8')
}

function git(root: string, ...args: string[]) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')))
  return execFileSync('git', ['--no-optional-locks', '-C', root, ...args], { env, encoding: 'utf8', timeout: 10_000,
    stdio: ['ignore', 'pipe', 'ignore'] }).trim()
}

function checkedGitSource(base: string, domain: Domain, source: Source, checkout?: string) {
  if (source?.path !== repositoryPaths[domain] || !sha.test(source.commit) || !/^@[a-z0-9-]+$/u.test(source.scope)
    || typeof source.origin !== 'string' || !source.origin) throw new Error(`插件仓锁缺少规范路径、来源、提交或包命名空间：${domain}`)
  const root = checkout ?? join(base, source.path)
  if (!lstatSync(root, { throwIfNoEntry: false })?.isDirectory() || realpathSync(root) !== root
    || git(root, 'rev-parse', '--show-toplevel') !== root) throw new Error(`插件仓须为独立的实体 Git 工作树：${source.path}`)
  if (!sameRepositorySource(git(root, 'remote', 'get-url', 'origin'), source.origin)) throw new Error(`插件仓来源与锁不符：${source.path}`)
  if (git(root, 'rev-parse', 'HEAD') !== source.commit || git(root, 'status', '--porcelain=v1', '--untracked-files=normal')) {
    throw new Error(`插件仓工作树须与锁定提交一致且干净：${source.path}`)
  }
  return { root, identity: realpathSync(git(root, 'rev-parse', '--path-format=absolute', '--git-common-dir')),
    files: git(root, 'ls-files', '-z').split('\0').filter(Boolean) }
}

function packageDependencies(manifest: Record<string, any>, name: string): Record<string, string> {
  const sections: DependencyKind[] = ['dependencies', 'peerDependencies', 'optionalDependencies']
  const dependencies: Record<string, string> = Object.create(null)
  for (const section of sections) for (const [dependency, binding] of Object.entries(manifest[section] ?? {})) {
    if (typeof binding !== 'string' || /^(?:[./]|(?:file|link|portal|git(?:\+[^:]+)?|https?|npm):)/iu.test(binding)) {
      throw new Error(`包 ${name} 的运行依赖须使用登记版本，发现不支持的来源：${dependency}`)
    }
    if (Object.hasOwn(dependencies, dependency) && dependencies[dependency] !== binding) throw new Error(`包 ${name} 的依赖声明不一致：${dependency}`)
    dependencies[dependency] = binding
  }
  return dependencies
}

function exportTargets(value: unknown): string[] {
  if (typeof value === 'string') return [value]
  if (!value || typeof value !== 'object') return []
  return Object.values(value).flatMap(exportTargets)
}

function lockedDependencies(manifest: Record<string, any>, importer: Record<string, any>, name: string) {
  const locked = new Map<string, string>()
  for (const section of ['dependencies', 'optionalDependencies']) {
    const declared = manifest[section] ?? {}, pinned = importer[section] ?? {}
    for (const [dependency, specifier] of Object.entries(declared)) {
      const resolution = Object.hasOwn(pinned, dependency) ? pinned[dependency] : undefined
      if (resolution?.specifier !== specifier || typeof resolution?.version !== 'string' || !resolution.version) {
        throw new Error(`插件包的运行依赖与 pnpm 锁不一致：${name} ${dependency}`)
      }
      locked.set(dependency, resolution.version)
    }
  }
  return locked
}

function bundlePatches(bundle: { patch?: unknown } | undefined, name: string): string[] {
  if (bundle === undefined) return []
  const patch = bundle?.patch
  const patches = typeof patch === 'string' ? [patch] : patch
  if (!Array.isArray(patches) || !patches.every(file => typeof file === 'string' && file.trim())) {
    throw new Error(`组合包 Patch 入口无效：${name}`)
  }
  return patches
}

function checkedPackage(root: string, file: string, files: string[], domain: Domain, source: Source, importers: Record<string, any>): Package {
  const directory = dirname(file)
  const manifest = JSON.parse(strictFile(root, file))
  const name = manifest?.name, version = manifest?.version
  if (typeof name !== 'string' || !name.startsWith(source.scope + '/') || name.split('/').length !== 2
    || !/^[a-z0-9-]+$/u.test(name.split('/')[1]) || typeof version !== 'string' || !packageVersion.test(version)) {
    throw new Error(`插件包名称或版本不符合该仓的命名空间：${file}`)
  }
  if (!Object.hasOwn(importers, directory) || !importers[directory] || typeof importers[directory] !== 'object') {
    throw new Error(`插件包未纳入 pnpm 锁：${directory}`)
  }
  const patches = bundlePatches(manifest.dsh?.bundle, name)
  const targets = [...exportTargets(manifest.exports ?? manifest.main), ...patches]
  if (!targets.length) throw new Error(`插件包没有公开入口或 Bundle 配置：${name}`)
  for (const target of targets) {
    if (isAbsolute(target) || /[:\\]/u.test(target)) throw new Error(`插件包入口须为包内路径：${name} ${target}`)
    strictFile(join(root, directory), target)
  }
  return { name, version, domain, directory, root, exports: manifest.exports, patches,
    dependencies: packageDependencies(manifest, name), lockedDependencies: lockedDependencies(manifest, importers[directory], name),
    files: files.filter(path => path.startsWith(directory + '/')) }
}

export function readPluginSourcePackages(base: string, domain: Domain, source: Source, checkout?: string) {
  const { root, identity, files } = checkedGitSource(base, domain, source, checkout)
  const workspace = parse(strictFile(root, 'pnpm-workspace.yaml'))
  const lock = parse(strictFile(root, 'pnpm-lock.yaml'))
  if (!Array.isArray(workspace?.packages) || workspace.packages.length !== 1
    || workspace.packages[0] !== packageGlob || !lock?.importers) {
    throw new Error(`插件仓须有覆盖 packages/*/* 的工作区和依赖锁：${source.path}`)
  }
  const candidates = globSync(packageGlob + '/package.json', { cwd: root }).sort()
  if (!candidates.length) throw new Error(`插件仓没有可核对的包：${source.path}`)
  const tracked = new Set(files)
  for (const path of candidates) {
    if (!packageDirectory.test(path)) throw new Error(`插件包目录名称无效：${path}`)
    if (!tracked.has(path)) throw new Error(`插件包未登记于 Git：${path}`)
  }
  const declarations = new Set(candidates)
  const missing = files.find(path => packageDirectory.test(path) && !declarations.has(path))
  if (missing) throw new Error(`插件包声明缺少实体文件：${missing}`)
  return { identity, packages: candidates.map(file => checkedPackage(root, file, files, domain, source, lock.importers)) }
}

function packageName(specifier: string) {
  return specifier.split('/').slice(0, specifier.startsWith('@') ? 2 : 1).join('/')
}

function validateReference(pkg: Package, source: string, specifier: string, packages: Map<string, Package>, allowNativeBundleEntry = false) {
  if (isPrivateDshImport(specifier)) throw new Error(`插件须使用 DSH 公开入口：${source} ${specifier}`)
  if (specifier.startsWith('.')) {
    const target = posix.normalize(posix.join(dirname(source), specifier))
    if (!target.startsWith(pkg.directory + '/')) throw new Error(`插件源文件不能相对引用包外资产：${source}`)
    return
  }
  if (isBuiltin(specifier)) return
  const dependency = packageName(specifier)
  const target = packages.get(dependency)
  // Bundle 的原生 DSH 条目由锁定的 Runtime 提供。
  if (allowNativeBundleEntry && !target && dependency.startsWith('@deepseek-ai/')) return
  if (!Object.hasOwn(pkg.dependencies, dependency) && pkg.name !== dependency) throw new Error(`插件引用未声明的运行依赖：${source} ${dependency}`)
  if (target && specifier !== dependency && (!target.exports || !Object.hasOwn(target.exports, '.' + specifier.slice(dependency.length)))) {
    throw new Error(`插件引用未公开的包路径：${source} ${specifier}`)
  }
}

function isDshBrowserLoader(expression: ts.Expression) {
  if (!ts.isPropertyAccessExpression(expression) || expression.name.text !== 'load') return false
  const loader = expression.expression
  return ts.isPropertyAccessExpression(loader) && loader.name.text === '__ModuleLoader__'
    && ts.isIdentifier(loader.expression) && loader.expression.text === 'window'
}

function isDshBrowserReact(at: ts.StringLiteralLike, typeChecker: () => ts.TypeChecker) {
  const call = at.parent
  if (at.text !== 'react' || !ts.isCallExpression(call) || call.arguments.length !== 1
    || !ts.isIdentifier(call.expression) || call.expression.text !== 'require') return false
  const declarations = typeChecker().getSymbolAtLocation(call.expression)?.declarations
  if (declarations?.length !== 1 || !ts.isParameter(declarations[0])) return false
  const parameter = declarations[0]
  const factory = parameter.parent
  if (!ts.isMethodDeclaration(factory) || !ts.isIdentifier(factory.name) || factory.name.text !== 'factory'
    || parameter !== factory.parameters[0] || parameter.initializer || parameter.dotDotDotToken) return false
  // JavaScript 工厂体内的同名函数声明会覆盖参数，即使它出现在读取语句之后。
  if (factory.body?.statements.some(node => ts.isFunctionDeclaration(node) && node.name?.text === 'require')) return false
  const registration = factory.parent
  const load = registration.parent
  return ts.isObjectLiteralExpression(registration) && ts.isCallExpression(load)
    && load.arguments.length === 1 && load.arguments[0] === registration && isDshBrowserLoader(load.expression)
    && ts.isExpressionStatement(load.parent) && ts.isSourceFile(load.parent.parent)
}

function localTypeChecker(file: ts.SourceFile) {
  const options: ts.CompilerOptions = { allowJs: true, noEmit: true, noLib: true, noResolve: true }
  const host = ts.createCompilerHost(options)
  host.getSourceFile = name => name === file.fileName ? file : undefined
  return ts.createProgram([file.fileName], options, host).getTypeChecker()
}

function verifyModuleImports(pkg: Package, packages: Map<string, Package>) {
  for (const path of pkg.files.filter(file => runtimeSource.test(file) && !testSource.test(file.slice(pkg.directory.length + 1)))) {
    const source = ts.createSourceFile(path, strictFile(pkg.root, path), ts.ScriptTarget.Latest, true)
    let checker: ts.TypeChecker | undefined
    // 原生 Web ModuleLoader 向客户端工厂提供 React。常规 Node 导入继续按 Runtime 依赖合同核对。
    for (const { at } of moduleReferences(source)) {
      if (!isDshBrowserReact(at, () => checker ??= localTypeChecker(source))) validateReference(pkg, path, at.text, packages)
    }
  }
}

function bundleFile(pkg: Package, parent: string, reference: unknown) {
  if (typeof reference !== 'string' || !reference || isAbsolute(reference) || /[:\\?#]/u.test(reference)) {
    throw new Error(`组合包引用须使用包内的相对路径：${parent}`)
  }
  const path = posix.normalize(posix.join(posix.dirname(parent), reference))
  if (!path.startsWith(pkg.directory + '/') || !pkg.files.includes(path)) {
    throw new Error(`组合包引用须为锁定提交中的包内文件：${path}`)
  }
  return path
}

function verifyBundleReferences(pkg: Package, packages: Map<string, Package>) {
  if (!pkg.patches.length) return
  const loaded = new Set<string>(), active = new Set<string>()
  const groups = new WeakSet<object>()
  function visit(file: string, kind: CordisList) {
    if (active.has(file)) throw new Error(`组合包配置出现循环引用：${file}`)
    const key = kind + ':' + file
    if (loaded.has(key)) return
    active.add(file)
    // 使用原生 !!js 标签的字面形态读取配置，发布时的模块名仍须可确定。
    const rows = parse(strictFile(pkg.root, file), { customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: value => ({ expression: value }) }] })
    visitRows(rows, file, kind)
    active.delete(file)
    loaded.add(key)
  }

  function visitRows(rows: unknown, file: string, kind: CordisList) {
    if (!Array.isArray(rows) || groups.has(rows)) throw new Error(`组合包配置须为无循环的原生条目列表：${file}`)
    groups.add(rows)
    const entryIds = new Set<string>()
    for (const entry of rows) {
      const row = compositionRow(entry, file, kind, entryIds)
      visitRow(row, file)
    }
    groups.delete(rows)
  }

  function visitRow(row: CordisRow, file: string) {
    if (row.insert !== undefined) visitRows(row.insert, file, 'entries')
    if (row.group === true || row.name === 'cordis:group') visitRows(row.config ?? [], file, 'entries')
    const preset = presetPlugins(row)
    if (preset !== undefined) visitRows(preset, file, 'entries')
    if (row.name == null || row.name === 'cordis:group') return
    if (row.name !== 'cordis:include') return verifyBundleEntry(pkg, packages, file, row.name)
    const config = row.config as CordisInclude | undefined
    const included = bundleFile(pkg, file, config?.path)
    visit(included, 'entries')
    if (config?.initial !== undefined) visitRows(config.initial, included, 'entries')
    if (config?.patches !== undefined) visitRows(config.patches, included, 'patches')
  }

  const patches = pkg.patches.map(file => bundleFile(pkg, posix.join(pkg.directory, 'package.json'), file))
  if (new Set(patches).size !== patches.length) throw new Error(`组合包 Patch 重复装配：${pkg.name}`)
  for (const patch of patches) visit(patch, 'patches')
}

function compositionRow(entry: unknown, file: string, kind: CordisList, entryIds: Set<string>): CordisRow {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error(`组合包配置条目无效：${file}`)
  const row: CordisRow = entry
  if (row.group != null && typeof row.group !== 'boolean') throw new Error(`组合包插件组须为固定声明：${file}`)
  if (row.id !== undefined && (typeof row.id !== 'string' || !row.id.trim())) throw new Error(`组合包条目 ID 无效：${file}`)
  if (kind === 'patches' && row.insert === undefined && !row.id) throw new Error(`组合包覆盖缺少目标 ID：${file}`)
  if (kind === 'entries') {
    if (row.insert !== undefined) throw new Error(`组合包声明列表不能包含 Patch 插入操作：${file}`)
    if (typeof row.id === 'string') {
      if (entryIds.has(row.id)) throw new Error(`组合包包含重复装载 ID ${row.id}：${file}`)
      entryIds.add(row.id)
    }
  }
  return row
}

function presetPlugins(row: CordisRow) {
  const config = row.config as { id?: unknown; plugins?: unknown } | undefined
  if (row.name === '@deepseek-ai/dsh-agent-preset' || !row.name && typeof config?.id === 'string') return config?.plugins
}

function verifyBundleEntry(pkg: Package, packages: Map<string, Package>, file: string, name: unknown) {
  if (typeof name !== 'string' || !name || isAbsolute(name) || /[:\\?#]/u.test(name)) {
    throw new Error(`组合包插件入口须为可锁定的包名或包内模块：${file}`)
  }
  if (name.startsWith('.')) { bundleFile(pkg, file, name); return }
  validateReference(pkg, file, name, packages, true)
}

function verifyLockedDependency(pkg: Package, name: string, target?: Package) {
  const locked = pkg.lockedDependencies.get(name)
  if (!locked) return
  if (/^(?:link|file|portal):/iu.test(locked)) {
    const linked = locked.slice('link:'.length)
    if (!locked.startsWith('link:') || !pkg.dependencies[name].startsWith('workspace:')
      || !target || target.domain !== pkg.domain || posix.normalize(posix.join(pkg.directory, linked)) !== target.directory) {
      throw new Error(`插件运行依赖的 pnpm 锁指向仓外或未登记资产：${pkg.name} ${name}`)
    }
    return
  }
  const version = locked.split('(')[0]
  if (!packageVersion.test(version)) throw new Error(`插件运行依赖未锁定登记版本：${pkg.name} ${name}`)
  if (target && target.domain !== pkg.domain && version !== target.version) {
    throw new Error(`跨仓依赖的 pnpm 锁制品版本与登记不一致：${pkg.name} ${name}`)
  }
}

function orderPackages(packages: Map<string, Package>, lock: PluginSourcesLock) {
  const active = new Set<string>(), ordered = new Set<string>()
  const scopes = [lock.platform.scope + '/', lock.business.scope + '/']
  const visit = (pkg: Package) => {
    if (ordered.has(pkg.name)) return
    if (active.has(pkg.name)) throw new Error(`插件依赖循环：${pkg.name}`)
    active.add(pkg.name)
    for (const [name, version] of Object.entries(pkg.dependencies)) {
      verifyLockedDependency(pkg, name, packages.get(name))
      if (!scopes.some(scope => name.startsWith(scope))) continue
      const target = packages.get(name)
      if (!target) throw new Error(`插件依赖缺少锁定来源：${pkg.name} ${name}`)
      if (pkg.domain === 'platform' && target.domain === 'business') throw new Error(`平台插件不能依赖业务插件：${pkg.name} ${name}`)
      if (pkg.domain !== target.domain && (!lock.publicPlatformPackages.includes(name) || version !== target.version)) {
        throw new Error(`跨仓依赖只允许精确版本的公开平台包：${pkg.name} ${name}`)
      }
      visit(target)
    }
    active.delete(pkg.name)
    ordered.add(pkg.name)
  }
  for (const pkg of packages.values()) visit(pkg)
  return [...ordered]
}

function verifySharedRuntimePackages(packages: Map<string, Package>, program: string) {
  const locked = readStandardRuntimeNodeLock(program)
  const shared = new Map<string, Record<string, string>>()
  let catalog: ReturnType<typeof standardDependencies> | undefined
  for (const plugin of packages.values()) {
    const names = Object.keys(plugin.dependencies).filter(name => !packages.has(name)
      && (Object.hasOwn(locked, name) || !name.startsWith('@deepseek-ai/')))
    if (!names.length) continue
    catalog ??= standardDependencies(program, semver.satisfies)
    const missing = catalog.node({ dependencies: plugin.dependencies }, names)
    if (missing.length) throw new Error(`发布插件 ${plugin.name} 的公共依赖需纳入标准 Runtime 锁：${missing.join('、')}`)
    const pins = Object.fromEntries(names.sort().map(name => {
      const sourcePin = plugin.lockedDependencies.get(name)?.split('(')[0]
      if (sourcePin && sourcePin !== locked[name]) throw new Error(`发布插件 ${plugin.name} 的 pnpm 锁与标准 Runtime 版本不一致：${name}`)
      return [name, locked[name]]
    }))
    shared.set(plugin.name, pins)
  }
  return shared
}

export function verifyPluginSources(root: string, lock: PluginSourcesLock, checkouts?: Partial<Record<Domain, string>>) {
  if (!lock?.platform || !lock.business || lock.platform.scope === lock.business.scope
    || typeof lock.platform.origin !== 'string' || typeof lock.business.origin !== 'string'
    || !Array.isArray(lock.publicPlatformPackages) || sameRepositorySource(lock.platform.origin, lock.business.origin)) {
    throw new Error('须锁定两个独立插件仓的来源、包命名空间和公共包范围')
  }
  const platform = readPluginSourcePackages(root, 'platform', lock.platform, checkouts?.platform)
  const business = readPluginSourcePackages(root, 'business', lock.business, checkouts?.business)
  if (platform.identity === business.identity) throw new Error('平台和业务插件须有独立 Git 事实源')
  const packages = new Map<string, Package>()
  for (const pkg of [...platform.packages, ...business.packages]) {
    if (packages.has(pkg.name)) throw new Error(`插件包名称重复：${pkg.name}`)
    packages.set(pkg.name, pkg)
  }
  if (lock.publicPlatformPackages.some(name => packages.get(name)?.domain !== 'platform')) throw new Error('公共包目录包含未登记的平台包')
  const dependencyOrder = orderPackages(packages, lock)
  const shared = verifySharedRuntimePackages(packages, fileURLToPath(new URL('../../', import.meta.url)))
  for (const pkg of packages.values()) {
    verifyModuleImports(pkg, packages)
    verifyBundleReferences(pkg, packages)
  }
  return { platform: lock.platform.commit, business: lock.business.commit, dependencyOrder,
    packages: [...packages.values()].map(({ name, version, directory, domain, dependencies }) => ({
      name, version, directory, domain, dependencies, ...(shared.has(name) && { sharedRuntime: shared.get(name)! }),
    })) }
}

if (import.meta.main) {
  try {
    const { values } = parseArgs({ options: { root: { type: 'string' } } })
    if (!values.root) throw new Error('检查插件源仓需要 --root')
    const root = resolve(values.root)
    const lock = JSON.parse(strictFile(root, '.hep/workspace.lock.yaml'))
    console.log(JSON.stringify(verifyPluginSources(root, lock.pluginSources), null, 2))
  } catch (error) {
    console.error((error as Error).message)
    process.exitCode = 1
  }
}
