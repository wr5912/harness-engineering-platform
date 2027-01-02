import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, globSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { standardNodeModulesRoot } from '../standard-dependencies.mts'
import { businessBuilds, managedBusinessOutputs, workspaceCandidates } from '../business-build.mts'
import { businessArtifacts } from '../agent/artifact-groups.mts'
import { nativeHarnessBundle, readHarnessDeclaration } from '../../../host/hep-assets/contracts/harness-runtime-config.ts'
import { validateAuthoredBusinessHarness } from '../../../host/hep-assets/contracts/business-asset-contract.ts'
import { preparedBuildNpm } from '../build/build-npm.mts'
import { run } from '../fsutil.mts'
import { sha256File } from '../manifest.mts'
import { businessAgentsRoot } from '../../../host/hep-context/contracts/workspace.ts'
import { dshSourceLockFile, readDshSourceLock, type DshSourceLock } from '../../../host/hep-context/contracts/source-lock.ts'
import { pluginTypePaths } from './typecheck.mts'
import { declarationsRoot } from './declarations.mts'
import { inspectDshInternals, type DshApiFinding as Finding } from './boundary.mts'
import { allocateDshWork } from './scratch.mts'

type Package = {
  name?: string
  version?: string
  packageManager?: string
  types?: string
  typings?: string
  main?: string
  exports?: Record<string, unknown>
  private?: boolean
  publishConfig?: { access?: string }
}

const json = <T,>(path: string): T => JSON.parse(readFileSync(path, 'utf8'))
const declaration = /\.d\.[cm]?ts$/
const nativePackage = /^@deepseek-ai\//
const sourceExtension = /\.(?:[cm]?[tj]s|tsx|jsx)$/
const ignored = ['**/node_modules', '**/.git', '**/dist', '**/lib', '**/evidence', '**/tests', '**/test', '**/fixtures']
const packagePaths = ['apps/*/package.json', 'packages/*/*/package.json', 'packages/*/package.json', 'vendor/*/package.json']
const regular = (path: string) => existsSync(path) && statSync(path).isFile()

function typeTarget(entry: unknown): string | undefined {
  if (typeof entry === 'string') return declaration.test(entry) ? entry : undefined
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return undefined
  const face = entry as Record<string, unknown>
  if (typeof face.types === 'string') return face.types
  return typeTarget(face.import) ?? typeTarget(face.default) ?? typeTarget(face.require)
}

export function publicDeclarationPaths(root: string): Record<string, string[]> {
  const mapping: Record<string, string[]> = {}
  for (const manifest of globSync(packagePaths, { cwd: root })) {
    const pkg = json<Package>(join(root, manifest))
    if (!pkg.name || !nativePackage.test(pkg.name) || pkg.private || pkg.publishConfig?.access === 'restricted') continue
    const directory = dirname(join(root, manifest))
    const entries = pkg.exports ?? { '.': { types: pkg.types ?? pkg.typings } }
    for (const [name, face] of Object.entries(entries)) {
      if (name.includes('*') || name.startsWith('./src/')) continue
      const target = name === './package.json' ? 'package.json' : typeTarget(face)
      if (!target || name !== './package.json' && !declaration.test(target)) continue
      const file = resolve(directory, target)
      const fromPackage = relative(directory, file)
      if (fromPackage.startsWith('../') || isAbsolute(fromPackage) || !regular(file)) continue
      mapping[pkg.name + (name === '.' ? '' : name.slice(1))] = [file]
    }
  }
  if (!Object.keys(mapping).length) throw Error('DSH 源目录没有编译后的公开 .d.ts')
  return mapping
}

function typedSources(root: string, patterns: string[]): string[] {
  return globSync(patterns, { cwd: root, exclude: ignored }).filter(path => sourceExtension.test(path) && !path.endsWith('.test.mjs')).sort()
}

function businessPluginRoots(root: string) {
  return workspaceCandidates(root).map(candidate => {
    const path = join(candidate, 'harness.yaml')
    const harness = readHarnessDeclaration(readFileSync(join(root, path), 'utf8'))
    validateAuthoredBusinessHarness(root, harness, path, null)
    return { candidate, plugins: join(candidate, nativeHarnessBundle(harness.loadable_assets.profile, harness.loadable_assets.home), 'plugins') }
  })
}

function importedDsh(ts: typeof import('typescript'), input: string) {
  const staticImports = ts.preProcessFile(input, true, true).importedFiles.filter(item => nativePackage.test(item.fileName))
  const runtimeImports = [...input.matchAll(/\b(?:runtimeModule|runtimeRequire|runtimePackageManifest)\(\s*(["'])(@deepseek-ai\/[^"']+)\1/g)]
    .map(match => ({ fileName: match[2], pos: match.index }))
  return [...staticImports, ...runtimeImports]
}

function typeMap(programRoot: string, exports: Record<string, string[]>) {
  const require = createRequire(join(programRoot, 'packages/tooling/hep-deploy/platform-support/plugin/package.json'))
  const modules = join(programRoot, 'packages/tooling/hep-deploy/platform-support/plugin/node_modules')
  const arch = process.arch === 'arm64' ? 'arm64' : 'amd64'
  const standard = standardNodeModulesRoot(programRoot, arch)
  const standardManifest = json<{ dependencies?: Record<string, string> }>(join(programRoot, 'packages/runtime/hep-business-runtime/adapter/standalone-deps/package.json'))
  const programManifest = json<{ dependencies?: Record<string, string>, peerDependencies?: Record<string, string> }>(join(programRoot, 'packages/tooling/hep-deploy/platform-support/plugin/package.json'))
  const mapped: Record<string, string[]> = { ...exports,
    '@harness-platform/workflow-runtime': [join(programRoot, 'packages/host/hep-engineering/src/workflow-runtime.ts')] }
  for (const dependency of Object.keys({ ...programManifest.peerDependencies, ...programManifest.dependencies, ...standardManifest.dependencies })) {
    // 独立包尚有旧版原生 peer。升级检查始终只使用这次锁定版 DSH 公开声明。
    if (nativePackage.test(dependency)) continue
    const prepared = join(standard, dependency)
    const pkg = regular(join(prepared, 'package.json')) ? prepared : join(modules, dependency)
    const file = join(pkg, 'package.json')
    if (!regular(file)) continue
    const meta = json<Package>(file)
    if (pkg === prepared && meta.version !== standardManifest.dependencies?.[dependency]) continue
    const typeManifest = join(modules, '@types', dependency.replace(/^@/, '').replace('/', '__'), 'package.json')
    if (regular(typeManifest)) {
      const typePackage = json<Package>(typeManifest)
      const types = join(dirname(typeManifest), typePackage.types ?? typePackage.typings ?? 'index.d.ts')
      if (regular(types)) { mapped[dependency] = [types]; continue }
    }
    const candidate = typeTarget(meta.exports?.['.']) ?? meta.types ?? meta.typings ?? meta.main ?? 'index.js'
    const selected = [candidate, candidate + '.d.ts', candidate + '.js'].map(target => join(pkg, target)).find(regular)
    if (selected) mapped[dependency] = [selected]
  }
  return { mapped, require, modules }
}

function compileProject(programRoot: string, compiler: string, config: object, name: string, diagnosticRoot: string): Finding[] {
  const temporary = allocateDshWork(programRoot, 'program', 'dsh-api-compile')
  try {
    const configPath = join(temporary, 'tsconfig.json')
    writeFileSync(configPath, JSON.stringify(config), { mode: 0o600 })
    const result = spawnSync(process.execPath, [compiler, '-p', configPath, '--noEmit', '--pretty', 'false'], {
      cwd: diagnosticRoot, encoding: 'utf8', timeout: 110_000, maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env, TMPDIR: temporary, TMP: temporary, TEMP: temporary },
    })
    if (result.error || result.status === null) throw Error(`${name} tsc 执行异常：${result.error?.message ?? result.signal}`)
    if (result.status === 0) return []
    const lines = (result.stdout + result.stderr).split(/\r?\n/).filter(Boolean)
    const findings = lines.flatMap(line => {
      const detail = /^(.+)\((\d+),(\d+)\): (error TS.+)$/.exec(line)
      if (detail) return [{ path: detail[1], line: Number(detail[2]), message: `${name} 列 ${detail[3]} ${detail[4]}` }]
      return /^(?:error TS|Error:)/.test(line) ? [{ path: dshSourceLockFile, message: `${name} ${line}` }] : []
    })
    return findings.length ? findings : [{ path: dshSourceLockFile, message: `${name} tsc 退出码 ${result.status}` }]
  } finally { rmSync(temporary, { force: true, recursive: true }) }
}

/** 源码及跨包引用沿用原目录布局，生成文件和依赖在投影内准备。 */
function linkBusinessSources(root: string, target: string, replaced: ReadonlySet<string>) {
  const directories = new Set(['.'])
  for (const lib of replaced) {
    for (let parent = dirname(lib); parent !== '.'; parent = dirname(parent)) directories.add(parent)
  }
  for (const directory of directories) {
    mkdirSync(join(target, directory), { recursive: true })
    const source = join(root, directory)
    if (replaced.has(directory) || !existsSync(source)) continue
    for (const name of readdirSync(source)) {
      if (name === '.git' || name === '.local' || name === '.tmp') continue
      const path = join(directory, name)
      if (!directories.has(path) && !replaced.has(path)) symlinkSync(join(root, path), join(target, path))
    }
  }
}

function businessInputProjection(root: string, dataRoot: string) {
  const projected = new Map<string, { sourcePath: string; sha256: string }>()
  const roots = businessPluginRoots(root)
  const packages = roots.flatMap(({ candidate }) =>
    businessBuilds(join(root, candidate)).map(({ directory }) => join(candidate, directory)))
  const replaced = new Set(packages.map(path => join(path, 'node_modules')))
  for (const { candidate, plugins } of roots) {
    const harness = join(root, candidate)
    const artifacts = businessArtifacts(harness, dataRoot)
    for (const [file, entry] of managedBusinessOutputs(harness, dataRoot)) {
      const path = join(candidate, file)
      const [plugin] = relative(plugins, path).split('/')
      const artifact = artifacts.get(file)
      if (artifact && artifact.sha256 !== entry.sha256) throw Error(`业务制品与同一文件的编译输出摘要不同：${path}`)
      projected.set(path, entry)
      replaced.add(join(plugins, plugin, 'lib'))
    }
    for (const [file, entry] of artifacts) {
      const path = join(candidate, file)
      const [plugin, directory] = relative(plugins, path).split('/')
      const replacedLibrary = directory === 'lib' && replaced.has(join(plugins, plugin, directory))
      if (projected.has(path) || !replacedLibrary && lstatSync(join(root, path), { throwIfNoEntry: false })?.isFile()) continue
      projected.set(path, entry)
      replaced.add(path)
    }
  }
  return { packages, projected, replaced }
}

function projectBusinessInputs(root: string, dataRoot: string, target: string): boolean {
  const { packages, projected, replaced } = businessInputProjection(root, dataRoot)
  if (!replaced.size) return false
  linkBusinessSources(root, target, replaced)
  for (const [path, { sourcePath, sha256 }] of projected) {
    const file = join(target, path)
    mkdirSync(dirname(file), { recursive: true })
    copyFileSync(sourcePath, file)
    if (sha256File(file) !== sha256) throw Error(`业务制品在类型检查投影期间变化：${path}`)
  }
  if (!packages.length) return true
  const npm = preparedBuildNpm()
  for (const path of packages) {
    // 类型检查重用已缓存的锁定依赖，构建脚本只在制品准备入口执行。
    try {
      run(npm, ['ci', '--offline', '--include=dev', '--legacy-peer-deps', '--ignore-scripts', '--no-audit', '--no-fund'], {
        cwd: join(target, path), env: { ...process.env, TMPDIR: target, TMP: target, TEMP: target },
      })
    } catch (error) {
      throw Error(`业务插件 ${path} 的锁定依赖不可用，请先准备业务制品：${(error as Error).message}`)
    }
  }
  return true
}

function compileBusiness(
  programRoot: string, compiler: string, root: string, files: string[], compilerOptions: object, dataRoot?: string,
): Finding[] {
  const binding = dataRoot && businessAgentsRoot(dataRoot)
  const temporary = dataRoot && binding && existsSync(binding) && realpathSync(binding) === realpathSync(root)
    ? allocateDshWork(dataRoot, 'data', 'dsh-api-business') : undefined
  try {
    let source = root
    if (temporary && dataRoot) {
      try { source = projectBusinessInputs(root, dataRoot, temporary) ? temporary : root }
      catch (error) {
        return [{ path: root, message: error instanceof Error ? error.message : String(error) }]
      }
    }
    const options = source === root ? compilerOptions : { ...compilerOptions, preserveSymlinks: true }
    return compileProject(programRoot, compiler, { files: files.map(path => join(source, path)), compilerOptions: options }, '业务插件', source)
      .map(item => {
        const absolute = resolve(source, item.path), path = relative(source, absolute)
        return { ...item, path: path === '..' || path.startsWith('../') || isAbsolute(path) ? absolute : join(root, path) }
      })
  } finally { if (temporary) rmSync(temporary, { recursive: true, force: true }) }
}

function platformTypeProject(programRoot: string) {
  const current = join(programRoot, 'tsconfig.platform.json')
  return existsSync(current) || existsSync(join(programRoot, 'tsconfig.base.json'))
    ? current : join(programRoot, 'packages/tooling/hep-deploy/platform-support/plugin/tsconfig.json')
}

function inspectSourceImports(ts: typeof import('typescript'), paths: Record<string, string[]>,
  root: string, files: string[], label: '平台' | '业务') {
  const findings: Finding[] = []
  for (const path of files) {
    const source = readFileSync(join(root, path), 'utf8')
    const displayPath = label === '业务' ? join(root, path) : path
    findings.push(...inspectDshInternals(displayPath, source).map(item => ({ ...item, message: `C-EXT-01 ${item.message}` })))
    for (const item of importedDsh(ts, source)) {
      if (paths[item.fileName]) continue
      findings.push({
        path: displayPath,
        line: source.slice(0, item.pos).split('\n').length,
        message: `${label}使用的 ${item.fileName} 缺少锁定版公开类型声明`,
      })
    }
  }
  return findings
}

function checkSources(programRoot: string, businessRoot: string | undefined, lock: DshSourceLock, explicit?: string, dataRoot?: string) {
  const dsh = declarationsRoot(programRoot, lock, explicit)
  const paths = publicDeclarationPaths(dsh)
  const { require, mapped, modules } = typeMap(programRoot, paths)
  const ts: typeof import('typescript') = require('typescript')
  const compiler = require.resolve('typescript/lib/tsc.js')
  const pluginFiles = typedSources(programRoot, ['packages/tooling/hep-deploy/platform-support/plugin/src/**/*.{ts,tsx}', 'packages/*/*/src/**/*.{ts,tsx}'])
  const adapters = typedSources(programRoot, ['apps/web/dsh-adapter/src/**/*.{ts,tsx}', 'plugins/mcp-manager/**/*.{ts,tsx}'])
  const platformFiles = [...pluginFiles, ...adapters]
  const businessFiles = businessRoot
    ? typedSources(businessRoot, businessPluginRoots(businessRoot).map(({ plugins }) => join(plugins, '**/*.{ts,tsx,mts,js,mjs}')))
      .filter(path => !/\.[cm]?js$/.test(path) || statSync(join(businessRoot, path)).size <= 1_000_000)
    : []
  if (!platformFiles.length || businessRoot && !businessFiles.length) {
    throw Error('平台或业务仓未发现待查的源码，请核对程序根与业务仓根')
  }
  const findings = inspectSourceImports(ts, paths, programRoot, platformFiles, '平台')
  if (businessRoot) findings.push(...inspectSourceImports(ts, paths, businessRoot, businessFiles, '业务'))
  const overrides = { paths: mapped, typeRoots: [join(modules, '@types')], noEmit: true }
  const platformPaths = { ...pluginTypePaths(programRoot, dataRoot), ...paths }
  const platform = compileProject(programRoot, compiler, {
    extends: platformTypeProject(programRoot), compilerOptions: { ...overrides, paths: platformPaths },
  }, '平台插件', programRoot)
  const projectOptions = { ...overrides, module: 'ESNext', moduleResolution: 'Bundler', target: 'ES2023', jsx: 'react-jsx',
    skipLibCheck: true, allowJs: true, strict: false, allowImportingTsExtensions: true, types: ['node'] }
  if (adapters.length) platform.push(...compileProject(programRoot, compiler, {
    files: adapters.map(path => join(programRoot, path)), compilerOptions: { ...projectOptions, paths: platformPaths, strictNullChecks: true },
  }, '平台通用插件和适配器', programRoot))
  // 业务插件使用各自的 React 声明。只有 DSH 公开 API 统一覆盖全部项目。
  const { react: _react, 'react-dom': _reactDom, ...businessPaths } = mapped
  const business = businessRoot
    ? compileBusiness(programRoot, compiler, businessRoot, businessFiles, { ...projectOptions, paths: businessPaths }, dataRoot)
    : []
  return { declarationsRoot: dsh, version: lock.cli_version, commit: lock.commit, publicExports: Object.keys(paths).length,
    sources: { platform: platformFiles.length, business: businessFiles.length }, findings: [...findings, ...platform, ...business] }
}

export function checkDshApi(programRoot: string, businessRoot: string, lock = readDshSourceLock(programRoot, { requireIdentity: true }),
  explicit?: string, dataRoot?: string) {
  if (!businessRoot) throw Error('需要明确业务仓根执行完整 DSH API 检查')
  return checkSources(programRoot, businessRoot, lock, explicit, dataRoot)
}

export function checkRuntimeDshApi(programRoot: string, explicit?: string, dataRoot?: string) {
  return checkSources(programRoot, undefined, readDshSourceLock(programRoot, { requireIdentity: true }), explicit, dataRoot)
}
