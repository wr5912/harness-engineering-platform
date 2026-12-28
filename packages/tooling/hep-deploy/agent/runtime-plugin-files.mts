import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, posix } from 'node:path'
import type { NativeStandalonePaths } from '../../../runtime/hep-business-runtime/adapter/standalone/source.mts'
import { fileImportSpecifiers, modulePackage } from '../build/business-boundary.mts'
import type { BusinessArtifact } from './artifact-groups.mts'

const require = createRequire(new URL('../platform-support/plugin/package.json', import.meta.url))
const runtimeModule = /\.(?:[cm]?[jt]s|[jt]sx)$/u
const typeDeclaration = /\.d\.[cm]?ts$/u
const moduleSuffixes = ['', '.js', '.mjs', '.cjs', '.ts', '.mts', '.cts', '.json', '.node']
type PackagePolicy = { name?: string; bundle: boolean; dependencies: string[]; patterns?: string[]; tests: Set<string>; entrypoints: string[] }
type RuntimeReferences = { files: ReadonlySet<string>; names: ReadonlySet<string> }

function* strings(value: unknown): Generator<string> {
  if (typeof value === 'string') { yield value; return }
  if (value && typeof value === 'object') {
    for (const entry of Object.values(value)) yield* strings(entry)
  }
}

function relativePattern(pattern: string) {
  if (pattern === '.' || pattern === './') return '**/*'
  const relative = pattern.replace(/^\.\//, '').replace(/\/$/, '')
  return relative && !relative.startsWith('!') && !posix.isAbsolute(relative)
    && !relative.includes('\\') && !relative.split('/').includes('..') ? relative : undefined
}

function entrypointPatterns(manifest: Record<string, any>) {
  return [...new Set(strings([
    manifest.main, manifest.module, manifest.types, manifest.typings, manifest.browser, manifest.bin,
    manifest.exports, manifest.imports, manifest.dsh?.bundle?.patch, manifest.dsh?.client?.entry,
  ]))].map(relativePattern).filter((path): path is string => Boolean(path))
}

function testEntrypoints(script: unknown) {
  const invocation = typeof script === 'string' && /^node\s+--test\s+(.+)$/u.exec(script.trim())
  const arguments_ = invocation ? invocation[1].split(/\s+/u) : []
  const files = arguments_.every(path => /^[A-Za-z0-9_.\/][-A-Za-z0-9_.\/]*\.[cm]?[jt]s$/u.test(path))
    ? arguments_.map(relativePattern) : []
  return new Set(files.filter((path): path is string => Boolean(path)))
}

function pluginPackageRoot(path: string) {
  const components = path.split('/')
  return components.slice(0, components[0].startsWith('@') ? 2 : 1).join('/')
}

function packagePolicies(paths: string[], plugins: string, sourcePath: (path: string) => string) {
  const result = new Map<string, PackagePolicy>()
  for (const path of paths.filter(path => path.endsWith('/package.json'))) {
    const relative = path.slice(plugins.length + 1), root = pluginPackageRoot(relative)
    if (relative !== `${root}/package.json`) continue
    const manifest = JSON.parse(readFileSync(sourcePath(path), 'utf8'))
    const entrypoints = entrypointPatterns(manifest)
    const declared = Array.isArray(manifest.files) && manifest.files.every(
      (file: unknown) => typeof file === 'string' && relativePattern(file))
    const patterns = declared ? [...(manifest.files as string[]).map(file => relativePattern(file)!), ...entrypoints] : undefined
    const tests = testEntrypoints(manifest.scripts?.test)
    result.set(root, { name: typeof manifest.name === 'string' ? manifest.name : undefined,
      bundle: typeof manifest.dsh?.bundle?.patch === 'string', patterns, tests, entrypoints,
      dependencies: Object.keys({ ...manifest.dependencies, ...manifest.optionalDependencies, ...manifest.peerDependencies }) })
  }
  return result
}

function matchesPackagePaths(relative: string, patterns: string[]) {
  for (let part = relative; part && part !== '.'; part = posix.dirname(part)) {
    if (patterns.some(pattern => part === pattern || posix.matchesGlob(part, pattern))) return true
  }
  return false
}

function inPackageProjection(path: string, policies: Map<string, PackagePolicy>) {
  const root = pluginPackageRoot(path), policy = policies.get(root)
  if (!policy) return true
  const relative = path.slice(root.length + 1)
  if (!policy.patterns) return !policy.tests.has(relative) || matchesPackagePaths(relative, policy.entrypoints)
  if (relative === 'package.json' || /^(?:licen[cs]e|copying|notice)(?:\..*)?$/iu.test(relative)) return true
  return matchesPackagePaths(relative, policy.patterns)
}

function localModulePaths(inventory: Set<string>, file: string, specifier: string, native: NativeStandalonePaths) {
  const location = specifier.split(/[?#]/u, 1)[0].replace(/^file:\/\/\/var\/lib\/dsh\//u, '/var/lib/dsh/')
  const target = location.startsWith('/var/lib/dsh/') ? native.home + location.slice('/var/lib/dsh'.length)
    : location.startsWith('./') || location.startsWith('../') ? posix.normalize(posix.join(posix.dirname(file), location))
    : undefined
  if (!target?.startsWith(native.plugins + '/')) return []
  return moduleSuffixes.flatMap(suffix => [target + suffix, target + '/index' + suffix]).filter(path => inventory.has(path))
}

function includeLocalModules(files: Set<string>, inventory: Set<string>, sourcePath: (path: string) => string, native: NativeStandalonePaths,
  retainPath: (path: string) => void, retainName: (name: string) => void) {
  const { buildSync } = require('esbuild')
  // Set 的迭代会继续访问新发现的相对依赖，循环引用只处理一次。
  for (const file of files) {
    if (!runtimeModule.test(file) || typeDeclaration.test(file)) continue
    const imports = fileImportSpecifiers(buildSync, sourcePath(file), file)
    for (const specifier of imports) {
      for (const path of localModulePaths(inventory, file, specifier, native)) retainPath(path)
      if (!specifier.startsWith('.') && !specifier.startsWith('/') && !specifier.includes(':')) retainName(modulePackage(specifier))
    }
  }
}

/** 以随包文件声明、原生装配及已锁定制品为根，保留可解析的本地模块闭包。 */
export function standalonePluginFiles(candidate: string, native: NativeStandalonePaths, paths: string[],
  artifacts: ReadonlyMap<string, BusinessArtifact>, declaredArtifacts: ReadonlySet<string>, references?: RuntimeReferences) {
  const prefix = native.plugins + '/'
  const pluginPaths = paths.filter(path => path.startsWith(prefix))
  const sourcePath = (path: string) => artifacts.get(path)?.sourcePath ?? join(candidate, path)
  const policies = packagePolicies(pluginPaths, native.plugins, sourcePath)
  if (!policies.size) return
  const packages = new Map<string, string[]>(), names = new Map<string, string[]>()
  const rootOf = (path: string) => pluginPackageRoot(path.slice(prefix.length))
  for (const path of pluginPaths) {
    const root = rootOf(path)
    const files = packages.get(root) ?? []
    files.push(path)
    packages.set(root, files)
  }
  for (const [root, policy] of policies) if (policy.name) {
    const roots = names.get(policy.name) ?? []
    roots.push(root)
    names.set(policy.name, roots)
  }
  const selected = new Set<string>(), included = new Set<string>()
  const modules = new Set(paths.filter(path => !path.startsWith(prefix) && (path.startsWith(native.profileDirectory + '/')
    || path.startsWith(`${native.home}/skills/`) || path.startsWith('sdk/')) && runtimeModule.test(path)))
  function retain(path: string) {
    selected.add(path)
    modules.add(path)
  }
  function retainPackage(root: string) {
    if (included.has(root)) return
    included.add(root)
    for (const path of packages.get(root) ?? []) {
      if (artifacts.has(path) || inPackageProjection(path.slice(prefix.length), policies)) retain(path)
    }
    for (const name of policies.get(root)?.dependencies ?? []) retainName(name)
  }
  function retainName(name: string) {
    for (const root of names.get(name) ?? []) retainPackage(root)
  }
  const referenced = [...references?.files ?? []].filter(path => path.startsWith(prefix))
  // 原生 Bundle 由 Profile、装配条目、依赖或显式制品选入。脚本和普通资源包沿用目录装载。
  for (const root of packages.keys()) if (!references || !policies.get(root)?.bundle) retainPackage(root)
  for (const name of references?.names ?? []) retainName(modulePackage(name))
  for (const path of pluginPaths) if (declaredArtifacts.has(path) || referenced.some(file => path === file || path.startsWith(file + '/'))) {
    retainPackage(rootOf(path))
    retain(path)
  }
  includeLocalModules(modules, new Set(pluginPaths), sourcePath, native, path => {
    retainPackage(rootOf(path))
    retain(path)
  }, retainName)
  return selected
}
