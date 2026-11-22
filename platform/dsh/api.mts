import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, globSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { standardNodeModulesRoot } from '../deploy/standard-dependencies.mts'
import { workspaceLocalPath } from '../paths.mts'
import type { Finding } from '../check/types.mts'
import { inspectDshInternals } from './boundary.mts'

export const sourceLockPath = 'runtime/adapters/dsh-container/source.lock.json'
export type DshLock = {
  schema_version: string
  repository: string
  commit: string
  tree: string
  cli_package: string
  cli_version: string
  package_manager: string
  pnpm_lock_sha256: string
  node_base: string
  local_image_tag: string
}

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
const hash = (data: Buffer) => createHash('sha256').update(data).digest('hex')
const declaration = /\.d\.[cm]?ts$/
const nativePackage = /^@deepseek-ai\//
const sourceExtension = /\.(?:[cm]?[tj]s|tsx|jsx)$/
const ignored = ['**/node_modules', '**/.git', '**/dist', '**/lib', '**/evidence', '**/tests', '**/test', '**/fixtures']
const packagePaths = ['apps/*/package.json', 'packages/*/*/package.json', 'packages/*/package.json', 'vendor/*/package.json']
const regular = (path: string) => existsSync(path) && statSync(path).isFile()

export function readDshLock(root: string): DshLock {
  const lock = json<DshLock>(join(root, sourceLockPath))
  if (!/^[0-9a-f]{40}$/.test(lock.commit) || !/^[0-9a-f]{40}$/.test(lock.tree)
    || !/^[0-9a-f]{64}$/.test(lock.pnpm_lock_sha256) || typeof lock.cli_version !== 'string'
    || typeof lock.repository !== 'string' || typeof lock.package_manager !== 'string') throw Error('source.lock.json 缺少完整 DSH 来源身份')
  return lock
}

function checkSnapshot(root: string, lock: DshLock) {
  const manifest = json<Package>(join(root, 'package.json'))
  if (manifest.version !== lock.cli_version || manifest.packageManager?.split('+')[0] !== lock.package_manager
    || hash(readFileSync(join(root, 'pnpm-lock.yaml'))) !== lock.pnpm_lock_sha256) {
    throw Error('DSH 声明目录的版本、包管理器或 pnpm 锁摘要不匹配')
  }
  if (existsSync(join(root, '.git'))) {
    const git = (ref: string) => spawnSync('git', ['-C', root, 'rev-parse', ref], { encoding: 'utf8', timeout: 5000 }).stdout?.trim()
    if (git('HEAD') !== lock.commit || git('HEAD^{tree}') !== lock.tree) throw Error('DSH 声明目录的 Git 提交或树不匹配')
  }
}

export function declarationsRoot(programRoot: string, lock: DshLock, explicit?: string): string {
  const arch = process.arch === 'arm64' ? 'arm64' : 'amd64'
  const supplied = explicit || process.env.HEP_DSH_DECLARATIONS_ROOT
  const candidates = supplied ? [resolve(supplied)] : [
    join(programRoot, 'runtime/dsh'),
    workspaceLocalPath(programRoot, 'deploy-platform-assets', arch, 'dsh'),
  ]
  const notes: string[] = []
  for (const root of candidates) {
    if (!existsSync(root)) continue
    try { checkSnapshot(root, lock); return root }
    catch (error) { notes.push(`${root} ${(error as Error).message}`) }
  }
  throw Error(`未找到与 ${lock.cli_version} / ${lock.commit.slice(0, 9)} 一致的 DSH 声明。请先准备锁定版离线 DSH 资产，或指定 HEP_DSH_DECLARATIONS_ROOT。 ${notes.join(' | ')}`)
}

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

function importedDsh(ts: typeof import('typescript'), input: string) {
  const staticImports = ts.preProcessFile(input, true, true).importedFiles.filter(item => nativePackage.test(item.fileName))
  const runtimeImports = [...input.matchAll(/\b(?:runtimeModule|runtimeRequire|runtimePackageManifest)\(\s*(["'])(@deepseek-ai\/[^"']+)\1/g)]
    .map(match => ({ fileName: match[2], pos: match.index }))
  return [...staticImports, ...runtimeImports]
}

function typeMap(programRoot: string, exports: Record<string, string[]>) {
  const require = createRequire(join(programRoot, 'platform/plugin/package.json'))
  const modules = join(programRoot, 'platform/plugin/node_modules')
  const arch = process.arch === 'arm64' ? 'arm64' : 'amd64'
  const standard = standardNodeModulesRoot(programRoot, arch)
  const standardManifest = json<{ dependencies?: Record<string, string> }>(join(programRoot, 'runtime/adapters/dsh-container/standalone-deps/package.json'))
  const programManifest = json<{ dependencies?: Record<string, string>, peerDependencies?: Record<string, string> }>(join(programRoot, 'platform/plugin/package.json'))
  const mapped: Record<string, string[]> = { ...exports,
    '@harness-platform/workflow-runtime': [join(programRoot, 'platform/plugin/src/workflows/runtime.ts')] }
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

function compileProject(compiler: string, config: object, name: string, diagnosticRoot: string): Finding[] {
  const temporary = mkdtempSync(join(tmpdir(), 'hep-dsh-compile-'))
  try {
    const configPath = join(temporary, 'tsconfig.json')
    writeFileSync(configPath, JSON.stringify(config), { mode: 0o600 })
    const result = spawnSync(process.execPath, [compiler, '-p', configPath, '--noEmit', '--pretty', 'false'], {
      cwd: diagnosticRoot, encoding: 'utf8', timeout: 110_000, maxBuffer: 8 * 1024 * 1024,
    })
    if (result.error || result.status === null) throw Error(`${name} tsc 执行异常：${result.error?.message ?? result.signal}`)
    if (result.status === 0) return []
    const lines = (result.stdout + result.stderr).split(/\r?\n/).filter(Boolean)
    const findings = lines.flatMap(line => {
      const detail = /^(.+)\((\d+),(\d+)\): (error TS.+)$/.exec(line)
      if (detail) return [{ path: detail[1], line: Number(detail[2]), message: `${name} 列 ${detail[3]} ${detail[4]}` }]
      return /^(?:error TS|Error:)/.test(line) ? [{ path: sourceLockPath, message: `${name} ${line}` }] : []
    })
    return findings.length ? findings : [{ path: sourceLockPath, message: `${name} tsc 退出码 ${result.status}` }]
  } finally { rmSync(temporary, { force: true, recursive: true }) }
}

export function checkDshApi(programRoot: string, businessRoot: string, lock = readDshLock(programRoot), explicit?: string) {
  const dsh = declarationsRoot(programRoot, lock, explicit)
  const paths = publicDeclarationPaths(dsh)
  const { require, mapped, modules } = typeMap(programRoot, paths)
  const ts: typeof import('typescript') = require('typescript')
  const compiler = require.resolve('typescript/lib/tsc.js')
  const platformFiles = typedSources(programRoot, ['platform/plugin/src/**/*.{ts,tsx}', 'runtime/adapters/dsh-web/src/**/*.{ts,tsx}', 'plugins/mcp-manager/**/*.{ts,tsx}'])
  const businessFiles = typedSources(businessRoot, ['agents/*/dsh/managed/**/*.{ts,tsx,mts,js,mjs}'])
    .filter(path => !/\.[cm]?js$/.test(path) || statSync(join(businessRoot, path)).size <= 1_000_000)
  if (!platformFiles.length || !businessFiles.length) throw Error('平台或业务仓未发现待查的源码，请核对程序根与业务仓根')
  const findings: Finding[] = []
  for (const [root, files, label] of [[programRoot, platformFiles, '平台'], [businessRoot, businessFiles, '业务']] as const) {
    for (const path of files) {
      const source = readFileSync(join(root, path), 'utf8')
      const displayPath = label === '业务' ? join(businessRoot, path) : path
      findings.push(...inspectDshInternals(displayPath, source).map(item => ({ ...item, message: `C-EXT-01 ${item.message}` })))
      for (const item of importedDsh(ts, source)) {
        if (!paths[item.fileName]) findings.push({
          path: displayPath,
          line: source.slice(0, item.pos).split('\n').length,
          message: `${label}使用的 ${item.fileName} 缺少锁定版公开类型声明`,
        })
      }
    }
  }
  const overrides = { paths: mapped, typeRoots: [join(modules, '@types')], noEmit: true }
  const platform = compileProject(compiler, {
    extends: join(programRoot, 'platform/plugin/tsconfig.json'), compilerOptions: { ...overrides, paths },
  }, '平台插件', programRoot)
  const projectOptions = { ...overrides, module: 'ESNext', moduleResolution: 'Bundler', target: 'ES2023', jsx: 'react-jsx',
    skipLibCheck: true, allowJs: true, strict: false, allowImportingTsExtensions: true, types: ['node'] }
  const adapters = platformFiles.filter(path => !path.startsWith('platform/plugin/src/'))
  if (adapters.length) platform.push(...compileProject(compiler, {
    files: adapters.map(path => join(programRoot, path)), compilerOptions: projectOptions,
  }, '平台通用插件和适配器', programRoot))
  // 业务插件使用各自的 React 声明。只有 DSH 公开 API 统一覆盖全部项目。
  const { react: _react, 'react-dom': _reactDom, ...businessPaths } = mapped
  const business = compileProject(compiler, {
    files: businessFiles.map(path => join(businessRoot, path)), compilerOptions: { ...projectOptions, paths: businessPaths },
  }, '业务插件', businessRoot).map(item => ({
    ...item, path: isAbsolute(item.path) ? item.path : join(businessRoot, item.path),
  }))
  return { declarationsRoot: dsh, version: lock.cli_version, commit: lock.commit, publicExports: Object.keys(paths).length,
    sources: { platform: platformFiles.length, business: businessFiles.length }, findings: [...findings, ...platform, ...business] }
}
