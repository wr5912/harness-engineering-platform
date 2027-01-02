import { createRequire, isBuiltin } from 'node:module'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { standardNodeModulesRoot } from '@harness-engineering-platform/hep-context/paths'

const hash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex')
const inside = (root: string, file: string) => { const path = relative(root, file); return path !== '..' && !path.startsWith('../') && !isAbsolute(path) }
const SDK = '@harness-platform/workflow-runtime'
const WORKFLOW_SEQUENCE = '@harness-engineering-platform/hep-mcp/workflow-sequence'
const FIXED_COMPOSITION = '@harness-engineering-platform/hep-mcp/fixed-composition'
const MODEL_ATTEMPTS = '@harness-engineering-platform/hep-evaluation/model-attempts'
const WORKFLOW_MODEL_ROUTE = '@harness-engineering-platform/hep-evaluation/workflow-model-route'
const WORKFLOW_RUNTIME = 'packages/host/hep-engineering/src/workflow-runtime.ts'
const WORKFLOW_MODEL_ROLES = 'packages/host/hep-engineering/src/workflow-model-roles.ts'
const DSH_RUNTIME = '@harness-engineering-platform/hep-context/dsh-runtime'
const RESOLVER = 'packages/host/hep-context/contracts/dsh-runtime.ts'
const workflowContractSources = new Map([
  [WORKFLOW_SEQUENCE, 'packages/host/hep-mcp/contracts/workflow-sequence.ts'],
  [FIXED_COMPOSITION, 'packages/host/hep-mcp/contracts/fixed-composition.ts'],
  [MODEL_ATTEMPTS, 'packages/host/hep-evaluation/contracts/model-attempts.ts'],
  [WORKFLOW_MODEL_ROUTE, 'packages/host/hep-evaluation/contracts/workflow-model-route.ts'],
])
const currentBuildSources = new Set([RESOLVER, WORKFLOW_RUNTIME, WORKFLOW_MODEL_ROLES, ...workflowContractSources.values()])
export const recordedBuildSource = (path: unknown): path is string => typeof path === 'string' && currentBuildSources.has(path)
export const protectedBuildSource = (path: string) => path.split('/').some(part => part === '.env' || part.startsWith('.env.') || part.endsWith('.llm-api-key'))
export class AssetCompileError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.code = code
  }
}
export function assetCompiler(program: string) {
  const require = createRequire(join(program, 'packages/tooling/hep-deploy/platform-support/plugin/package.json'))
  const ts = require('typescript') as typeof import('typescript'), esbuild = require('esbuild') as typeof import('esbuild')
  return { ts, esbuild, receipt: { typescript: ts.version, esbuild: esbuild.version, platform_lock_sha256: hash(readFileSync(join(program, 'packages/tooling/hep-deploy/platform-support/plugin/pnpm-lock.yaml'))), standard_lock_sha256: hash(readFileSync(join(program, 'packages/runtime/hep-business-runtime/adapter/standalone-deps/package-lock.json'))) } }
}
function dependencyDeclaration(name: string, candidate: string, importer: string) {
  for (let directory = dirname(importer); inside(candidate, directory); directory = dirname(directory)) {
    const file = join(directory, 'package.json')
    if (existsSync(file)) {
      const manifest = JSON.parse(readFileSync(file, 'utf8'))
      if (manifest.dependencies?.[name] || manifest.optionalDependencies?.[name]) return { file, manifest }
    }
    if (directory === resolve(candidate)) break
  }
}

type SourceDigest = { path: string; sha256: string }
type LoadedSource = SourceDigest & { root: string }
type AssetBuildTools = ReturnType<typeof assetCompiler>
type BuildInput = {
  program: string
  candidate: string
  entry: string
  output: string
  standardDependencyIssues: (manifest: Record<string, unknown>, name: string) => string[]
  define?: Record<string, string>
  beforeBundle?: (sources: SourceDigest[], compiler: { typescript: string; esbuild: string }, platformSources: SourceDigest[]) => Record<string, string> | void
}

const packageName = (name: string) => name.startsWith('@') ? name.split('/').slice(0, 2).join('/') : name.split('/')[0]

function workflowSourcePolicy(program: string, candidate: string) {
  const runtime = join(program, WORKFLOW_RUNTIME)
  const modelRolesFile = join(program, WORKFLOW_MODEL_ROLES)
  const workflowContracts = new Map([...workflowContractSources].map(([name, file]) => [name, join(program, file)]))
  workflowContracts.set(modelRolesFile, modelRolesFile)
  const contractFiles = new Set(workflowContracts.values())
  const attemptsFile = workflowContracts.get(MODEL_ATTEMPTS)!
  const resolver = join(program, RESOLVER)
  const programPath = (file: string) => relative(program, file).split('\\').join('/')
  const trusted = (file: string) => currentBuildSources.has(programPath(file))
  const legacySource = (file: string) => {
    const path = programPath(file)
    const recorded = path.replace(/^packages\/tooling\/hep-deploy\/platform-support\/plugin\/src\//u, 'platform/plugin/src/')
    return recorded.startsWith('platform/plugin/src/workflows/')
      || recorded === 'platform/plugin/src/evaluation/model-attempts.ts'
      || path === 'runtime/adapters/dsh-web/src/resolve-runtime.ts'
      || path === 'apps/web/dsh-adapter/src/resolve-runtime.ts'
  }
  const sdkImport = (specifier: string, importer: string) => {
    if (importer === runtime && specifier === './workflow-model-roles.ts') return modelRolesFile
    return importer === attemptsFile && specifier === './workflow-model-route.ts' ? WORKFLOW_MODEL_ROUTE : specifier
  }
  const permitsWorkflowContract = (name: string, importer: string) =>
    importer === runtime || (importer === attemptsFile && name === WORKFLOW_MODEL_ROUTE)
  let sourcePolicyError: AssetCompileError | undefined
  const rejectSource = (message: string) => {
    sourcePolicyError = new AssetCompileError('invalid_request', message)
    throw sourcePolicyError
  }
  const rejectWorkflowContract = () => rejectSource('Managed 入口不能直接导入平台工作流内部实现')
  const assertBuildSource = (file: string) => {
    if (inside(candidate, resolve(file)) && protectedBuildSource(relative(candidate, resolve(file)).split('\\').join('/'))) {
      rejectSource('Managed 构建不能读取凭据文件；请使用运行环境引用')
    }
  }
  const rethrowSourceError = () => { if (sourcePolicyError) throw sourcePolicyError }
  return { runtime, resolver, workflowContracts, contractFiles, trusted, legacySource, sdkImport, permitsWorkflowContract,
    rejectWorkflowContract, assertBuildSource, rethrowSourceError }
}

type WorkflowSourcePolicy = ReturnType<typeof workflowSourcePolicy>

function standardTypeImports(input: BuildInput, ts: AssetBuildTools['ts'],
  options: import('typescript').CompilerOptions, host: import('typescript').CompilerHost) {
  const { program } = input
  const standardLock = JSON.parse(readFileSync(join(program, 'packages/runtime/hep-business-runtime/adapter/standalone-deps/package.json'), 'utf8')).dependencies ?? {}
  const standardImports = new Map<string, { file: string; version: string; directory: string }>(), declarations = new Map<string, string>()
  const prepareCommand = `packages/tooling/hep-deploy/platform-support/dsh-deploy release-prepare --environment lab --kind platform --program-root ${program}`
  const standardImport = (name: string, containing: string) => {
    const pkg = packageName(name), version = standardLock[pkg]
    if (!version) throw new AssetCompileError('dependency_pending', `标准 Runtime 尚未包含业务模块 ${pkg}；请更新 Runtime 依赖锁并重建共享镜像`)
    const declaration = dependencyDeclaration(pkg, input.candidate, containing)
    if (!declaration) throw new AssetCompileError('dependency_pending', `业务模块 ${pkg} 缺少 Harness 内的依赖声明`)
    const missing = input.standardDependencyIssues(declaration.manifest, pkg)
    if (missing.length) throw new AssetCompileError('dependency_pending', `标准 Runtime 依赖不兼容：${missing.join('、')}`)
    declarations.set(declaration.file, hash(readFileSync(declaration.file)))
    const existing = standardImports.get(name)
    if (existing) return ts.resolveModuleName(name, join(dirname(existing.directory), '__harness_types__.mts'), options, host).resolvedModule
    const directory = standardNodeModulesRoot(program), packageFile = join(directory, pkg, 'package.json')
    let actual: string | undefined
    try { actual = JSON.parse(readFileSync(packageFile, 'utf8')).version } catch {   }
    if (actual !== version) throw new AssetCompileError('dependency_pending', `标准 Runtime 编译资源 ${pkg} 需要精确版本 ${version}，实际 ${actual ?? '未准备'}；请执行 ${prepareCommand}`)
    const found = ts.resolveModuleName(name, join(dirname(directory), '__harness_types__.mts'), options, host).resolvedModule
    if (!found || !inside(realpathSync(directory), realpathSync(found.resolvedFileName))) throw new AssetCompileError('dependency_pending', `标准 Runtime 编译资源 ${name} 缺少兼容类型声明；请执行 ${prepareCommand}`)
    standardImports.set(name, { file: found.resolvedFileName, version, directory })
    return found
  }
  return { standardImports, declarations, standardImport }
}

function valueExports(ts: AssetBuildTools['ts'], checker: import('typescript').TypeChecker, module: import('typescript').Symbol) {
  return checker.getExportsOfModule(module).filter(item => {
    try { return ((item.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(item) : item).flags & ts.SymbolFlags.Value) !== 0 }
    catch { return false }
  }).map(item => item.name)
}

function importedNativeExports(ts: AssetBuildTools['ts'], compiler: import('typescript').Program, checker: import('typescript').TypeChecker) {
  const dshExports = new Map<string, string[]>()
  for (const file of compiler.getSourceFiles()) for (const statement of file.statements) {
    const specifier = (ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement)) && statement.moduleSpecifier
    if (!specifier || !ts.isStringLiteral(specifier) || !specifier.text.startsWith('@deepseek-ai/')) continue
    const module = checker.getSymbolAtLocation(specifier)
    if (module) dshExports.set(specifier.text, valueExports(ts, checker, module))
  }
  return dshExports
}

function checkManagedTypes(input: BuildInput, ts: AssetBuildTools['ts'], modules: string, policy: WorkflowSourcePolicy) {
  const { program } = input
  const { runtime, resolver, workflowContracts, contractFiles, trusted, legacySource, sdkImport, permitsWorkflowContract,
    rejectWorkflowContract, assertBuildSource, rethrowSourceError } = policy
  const options: import('typescript').CompilerOptions = { target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler, strict: true, skipLibCheck: true, noEmit: true, allowImportingTsExtensions: true,
    esModuleInterop: true, resolveJsonModule: true, types: ['node'], typeRoots: [join(modules, '@types')], baseUrl: program,
    paths: { [SDK]: [runtime], [DSH_RUNTIME]: [resolver],
      ...Object.fromEntries([...workflowContracts].map(([name, file]) => [name, [file]])),
      '@deepseek-ai/*': [join(modules, '@deepseek-ai/*')] } }
  const host = ts.createCompilerHost(options)
  const readSource = host.readFile
  host.readFile = file => {
    assertBuildSource(file)
    if (legacySource(resolve(file))) rejectWorkflowContract()
    return readSource(file)
  }
  const { standardImports, declarations, standardImport } = standardTypeImports(input, ts, options, host)
  host.resolveModuleNames = (names, containing) => names.map(specifier => {
    const name = sdkImport(specifier, containing)
    if ((isAbsolute(name) || name.startsWith('.')) && legacySource(resolve(dirname(containing), name))) rejectWorkflowContract()
    if (workflowContracts.has(name) && !permitsWorkflowContract(name, containing)) rejectWorkflowContract()
    if (inside(input.candidate, containing) && !name.startsWith('.') && !isAbsolute(name)
      && !isBuiltin(name) && name !== SDK && !name.startsWith('@deepseek-ai/')) return standardImport(name, containing)
    const resolved = ts.resolveModuleName(name, containing, options, host).resolvedModule
      ?? (name.startsWith('@deepseek-ai/')
        ? ts.resolveModuleName(name, join(program, 'packages/tooling/hep-deploy/platform-support/plugin/index.ts'), options, host).resolvedModule : undefined)
    if (resolved) {
      const file = host.realpath?.(resolved.resolvedFileName) ?? resolved.resolvedFileName
      if (legacySource(file) || (file === runtime && name !== SDK)
        || (contractFiles.has(file) && workflowContracts.get(name) !== file)) rejectWorkflowContract()
    }
    return resolved
  })
  const compiler = ts.createProgram([input.entry], options, host), diagnostics = ts.getPreEmitDiagnostics(compiler)
  rethrowSourceError()
  if (diagnostics.length) throw new AssetCompileError('build_failed', `TypeScript 检查失败：${diagnostics.slice(0, 8).map(item => ts.flattenDiagnosticMessageText(item.messageText, ' ')).join('；')}`)
  const sources = compiler.getSourceFiles().map(item => resolve(item.fileName)).filter(file => inside(input.candidate, file)).map(file => ({ path: relative(input.candidate, file).split('\\').join('/'), sha256: hash(readFileSync(file)) })).sort((a, b) => a.path.localeCompare(b.path))
  for (const [file, sha256] of declarations) if (!sources.some(item => item.path === relative(input.candidate, file))) sources.push({ path: relative(input.candidate, file).split('\\').join('/'), sha256 })
  const platformSources = [...new Set([...compiler.getSourceFiles().map(item => resolve(item.fileName)).filter(file => trusted(file)), join(program, RESOLVER)])]
    .map(file => ({ path: relative(program, file).split('\\').join('/'), sha256: hash(readFileSync(file)) })).sort((a, b) => a.path.localeCompare(b.path))
  const checker = compiler.getTypeChecker()
  const dshExports = importedNativeExports(ts, compiler, checker)
  const standardExports = new Map([...standardImports].map(([name, source]) => {
    const symbol = checker.getSymbolAtLocation(compiler.getSourceFile(source.file)!)
    return [name, symbol ? valueExports(ts, checker, symbol) : []] as const
  }))
  return { sources, platformSources, standardImports, dshExports, standardExports }
}

function managedBundler(input: BuildInput, esbuild: AssetBuildTools['esbuild'], modules: string, policy: WorkflowSourcePolicy,
  types: ReturnType<typeof checkManagedTypes>, loadedSources: Map<string, LoadedSource>) {
  const { program } = input
  const { runtime, resolver, workflowContracts, contractFiles, trusted, legacySource, sdkImport, permitsWorkflowContract,
    rejectWorkflowContract, assertBuildSource, rethrowSourceError } = policy
  const { standardImports, dshExports, standardExports } = types
  const declaredDsh = JSON.parse(readFileSync(join(program, 'packages/tooling/hep-deploy/platform-support/plugin/package.json'), 'utf8'))
  const nativePackages = new Set(Object.keys({ ...declaredDsh.peerDependencies, ...declaredDsh.devDependencies }).filter(name => name.startsWith('@deepseek-ai/')))
  return async (defines: Record<string, string> = {}) => {
    try { return await esbuild.build({ absWorkingDir: input.candidate, entryPoints: [input.entry], outfile: input.output, bundle: true, write: false, metafile: true,
    platform: 'node', target: 'node24', format: 'esm', packages: 'bundle', logLevel: 'silent', nodePaths: [modules],
    define: { ...input.define, ...defines },
    plugins: [{ name: 'controlled-managed-source', setup(build) {
      build.onResolve({ filter: /.*/ }, args => {
        const name = sdkImport(args.path, args.importer)
        if (name === SDK) return { path: runtime, namespace: 'workflow-sdk' }
        if (name === DSH_RUNTIME && args.importer === runtime) return { path: resolver }
        const contractFile = workflowContracts.get(name)
        if (contractFile) {
          if (!permitsWorkflowContract(name, args.importer)) rejectWorkflowContract()
          return { path: contractFile, namespace: 'workflow-contract' }
        }
        if (isBuiltin(args.path)) return { path: args.path, external: true }
        if (args.path.startsWith('@deepseek-ai/')) {
          if (!nativePackages.has(packageName(args.path)) || !dshExports.has(args.path)) throw new AssetCompileError('dependency_pending', `目标标准 Runtime 未提供共享模块 ${args.path}`)
          return { path: args.path, namespace: 'native-dsh' }
        }
        if (args.importer && inside(input.candidate, args.importer) && !args.path.startsWith('.') && !isAbsolute(args.path)) {
          if (!standardImports.has(args.path)) throw new AssetCompileError('dependency_pending', `业务模块 ${args.path} 未通过标准 Runtime 核对`)
          return { path: args.path, namespace: 'standard-runtime' }
        }
        return undefined
      })
      build.onLoad({ filter: /.*/, namespace: 'native-dsh' }, args => {
        const values = dshExports.get(args.path) ?? []
        const named = values.filter(name => name !== 'default' && /^[A-Za-z_$][\w$]*$/.test(name))
        const require = createRequire(join(program, 'packages/tooling/hep-deploy/platform-support/plugin/package.json'))
        const metadata = JSON.parse(readFileSync(require.resolve(`${packageName(args.path)}/package.json`), 'utf8'))
        const manifest = metadata.repository?.directory ? `/opt/dsh/${metadata.repository.directory}/package.json` : ''
        return { contents: `import {existsSync} from 'node:fs';import {runtimeModule} from ${JSON.stringify(join(program, RESOLVER))};const manifest=${JSON.stringify(manifest)};const native=await runtimeModule(${JSON.stringify(args.path)},existsSync(manifest)?manifest:undefined);\n${named.map((name, index) => `const value${index}=native[${JSON.stringify(name)}];export {value${index} as ${name}};`).join('\n')}\n${values.includes('default') ? 'export default native.default;' : ''}`, loader: 'js', resolveDir: program }
      })
      build.onLoad({ filter: /.*/, namespace: 'standard-runtime' }, args => {
        const source = standardImports.get(args.path)!, values = standardExports.get(args.path) ?? [], pkg = packageName(args.path)
        const named = values.filter(name => name !== 'default' && /^[A-Za-z_$][\w$]*$/.test(name))
        const deployed = '/opt/dsh-standalone/dependencies/package.json', local = join(source.directory, pkg, 'package.json')
        return { contents: `import {existsSync,readFileSync} from 'node:fs';import {dirname,join} from 'node:path';import {runtimeModule} from ${JSON.stringify(join(program, RESOLVER))};const deployed=existsSync(${JSON.stringify(deployed)});const manifest=deployed?${JSON.stringify(deployed)}:${JSON.stringify(local)};const metadata=JSON.parse(readFileSync(deployed?join(dirname(manifest),'node_modules',${JSON.stringify(pkg)},'package.json'):manifest,'utf8'));if(metadata.version!==${JSON.stringify(source.version)})throw new Error('标准 Runtime 模块版本不一致');const native=await runtimeModule(${JSON.stringify(args.path)},manifest);\n${named.map((name, index) => `const value${index}=native[${JSON.stringify(name)}];export {value${index} as ${name}};`).join('\n')}\n${values.includes('default') ? 'export default native.default;' : ''}`, loader: 'js', resolveDir: program }
      })
      const loadSource = (args: import('esbuild').OnLoadArgs) => {
        const file = realpathSync(args.path)
        assertBuildSource(file)
        if (legacySource(file) || (file === runtime && args.namespace !== 'workflow-sdk')
          || (contractFiles.has(file) && args.namespace !== 'workflow-contract')) rejectWorkflowContract()
        if (!inside(input.candidate, file) && !trusted(file) && !inside(realpathSync(modules), file)) throw new AssetCompileError('invalid_request', 'Managed 入口不能导入其他 Candidate 或未固定的外部源码')
        if (inside(input.candidate, file) || trusted(file)) {
          const contents = readFileSync(file), root = inside(input.candidate, file) ? input.candidate : program
          loadedSources.set(file, { root, path: relative(root, file).split('\\').join('/'), sha256: hash(contents) })
          const extension = file.slice(file.lastIndexOf('.') + 1)
          const loader = ({ ts: 'ts', mts: 'ts', cts: 'ts', tsx: 'tsx', js: 'js', mjs: 'js', cjs: 'js', jsx: 'jsx', json: 'json' } as Record<string, import('esbuild').Loader>)[extension]
          if (loader) return { contents, loader, resolveDir: dirname(file) }
        }
        return undefined
      }
      build.onLoad({ filter: /.*/, namespace: 'file' }, loadSource)
      build.onLoad({ filter: /.*/, namespace: 'workflow-sdk' }, loadSource)
      build.onLoad({ filter: /.*/, namespace: 'workflow-contract' }, loadSource)
    } }] }) } catch (error) {
      rethrowSourceError()
      throw error
    }
  }
}

export async function compileManagedAsset(input: BuildInput, signal?: AbortSignal) {
  const { program } = input
  const { ts, esbuild } = assetCompiler(program)
  const modules = join(program, 'packages/tooling/hep-deploy/platform-support/plugin/node_modules')
  const policy = workflowSourcePolicy(program, input.candidate)
  const types = checkManagedTypes(input, ts, modules, policy)
  const { sources, platformSources } = types
  const loadedSources = new Map<string, LoadedSource>()
  signal?.throwIfAborted()
  if ([...sources.map(item => ({ ...item, root: input.candidate })), ...platformSources.map(item => ({ ...item, root: program }))]
    .some(item => hash(readFileSync(join(item.root, item.path))) !== item.sha256)) throw new AssetCompileError('conflict', '编译期间来源或共享运行器已变化，请重新预览')
  const bundle = managedBundler(input, esbuild, modules, policy, types, loadedSources)
  let built = await bundle()
  signal?.throwIfAborted()
  for (const item of loadedSources.values()) {
    const target = item.root === input.candidate ? sources : platformSources
    const existing = target.find(source => source.path === item.path)
    if (existing && existing.sha256 !== item.sha256) throw new AssetCompileError('conflict', '编译期间来源已变化，请重新预览')
    if (!existing) target.push({ path: item.path, sha256: item.sha256 })
  }
  sources.sort((a, b) => a.path.localeCompare(b.path)); platformSources.sort((a, b) => a.path.localeCompare(b.path))
  if ([...sources.map(item => ({ ...item, root: input.candidate })), ...platformSources.map(item => ({ ...item, root: program }))]
    .some(item => hash(readFileSync(join(item.root, item.path))) !== item.sha256)) throw new AssetCompileError('conflict', '编译期间来源或共享运行器已变化，请重新预览')
  const defines = input.beforeBundle?.(sources, { typescript: ts.version, esbuild: esbuild.version }, platformSources)
  if (defines && Object.keys(defines).length) built = await bundle(defines)
  signal?.throwIfAborted()
  if ([...loadedSources.values()].some(item => !(item.root === input.candidate ? sources : platformSources)
    .some(source => source.path === item.path && source.sha256 === item.sha256))
    || [...sources.map(item => ({ ...item, root: input.candidate })), ...platformSources.map(item => ({ ...item, root: program }))]
      .some(item => hash(readFileSync(join(item.root, item.path))) !== item.sha256)) throw new AssetCompileError('conflict', '编译期间来源已变化，请重新预览')
  const artifact = built.outputFiles?.find(file => file.path === input.output)
  if (!artifact) throw new AssetCompileError('build_failed', '编译器没有产生约定 ESM 制品')
  const imports = Object.values(built.metafile!.outputs).flatMap(output => output.imports.map(item => item.path))
  if (imports.some(name => !isBuiltin(name))) throw new AssetCompileError('dependency_pending', 'ESM 制品仍引用未核对的业务依赖')
  return { artifact: artifact.contents, sources, platform_sources: platformSources, runtime_imports: [...new Set(imports)], compiler: { typescript: ts.version, esbuild: esbuild.version } }
}
