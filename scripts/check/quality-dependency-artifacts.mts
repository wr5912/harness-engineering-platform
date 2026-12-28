import { readFileSync, realpathSync, statSync } from 'node:fs'
import { createRequire, findPackageJSON, isBuiltin } from 'node:module'
import { dirname, isAbsolute, join, relative } from 'node:path'
import ts from 'typescript'
import { moduleReferences } from './module-references.mts'

type InstalledPackage = {
  path: string
  manifest: { name?: string; type?: string; exports?: unknown; peerDependencies?: Record<string, string> }
}

function installedPackage(provider: string, name: string): InstalledPackage | undefined {
  try {
    const path = realpathSync(join(provider, name, 'package.json'))
    const manifest = JSON.parse(readFileSync(path, 'utf8'))
    if (manifest.name === name) return { path, manifest }
  } catch { return undefined }
}

const importConditions = new Set(['default', 'import', 'node', 'node-addons', 'module-sync'])

function importTarget(value: unknown): string | null | undefined {
  if (value === null || typeof value === 'string') return value
  if (!value || typeof value !== 'object' || Array.isArray(value)) return
  for (const [condition, entry] of Object.entries(value)) {
    if (!importConditions.has(condition)) continue
    const target = importTarget(entry)
    if (target !== undefined) return target
  }
}

function publishedImport({ path, manifest }: InstalledPackage, key: string): string | undefined {
  const { exports } = manifest
  const subpaths = exports && typeof exports === 'object' && Object.keys(exports).some(name => name.startsWith('.'))
  const target = importTarget(subpaths ? (exports as Record<string, unknown>)[key] : key === '.' ? exports : undefined)
  if (!target?.startsWith('./')) return
  const directory = dirname(path)
  const file = realpathSync(join(directory, target))
  const withinPackage = relative(directory, file)
  if (withinPackage && withinPackage !== '..' && !withinPackage.startsWith('../') && !isAbsolute(withinPackage) && statSync(file).isFile()) return file
}

function resolvesToProvider(specifier: string, from: string, dependency: InstalledPackage, name: string): boolean {
  if (isBuiltin(specifier)) return false
  try {
    const resolution = findPackageJSON(specifier, from)
    if (!resolution || realpathSync(resolution) !== dependency.path) return false
    if (dependency.manifest.exports !== undefined) return !!publishedImport(dependency, '.' + specifier.slice(name.length))
    return statSync(createRequire(from).resolve(specifier)).isFile()
  } catch { return false }
}

function addNativePeerConsumers(name: string, pkg: InstalledPackage, candidates: ReadonlyMap<string, InstalledPackage | undefined>, consumers: Set<string>) {
  for (const peer of Object.keys(pkg.manifest.peerDependencies ?? {})) {
    const dependency = candidates.get(peer)
    if (peer !== name && dependency && resolvesToProvider(peer, pkg.path, dependency, peer)) consumers.add(peer)
  }
}

function readClientEntry(pkg: InstalledPackage): ts.SourceFile | undefined {
  try {
    // HEP 客户端也从包根导入只发布通用组件的 SDK 包。
    const entry = publishedImport(pkg, './client') ?? publishedImport(pkg, '.')
    if (!entry || !(/\.mjs$/.test(entry) || pkg.manifest.type === 'module' && /\.js$/.test(entry))) return
    return ts.createSourceFile(entry, readFileSync(entry, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
  } catch { return undefined }
}

function usesClientLoader(node: ts.CallExpression) {
  if (!ts.isIdentifier(node.expression) || node.expression.text !== 'require') return false
  const factory = ts.findAncestor(node, ts.isFunctionLike)
  if (!factory || !ts.isPropertyAssignment(factory.parent) || factory.parent.name.getText() !== 'factory') return false
  const parameter = factory.parameters[0]?.name
  if (!parameter || !ts.isIdentifier(parameter) || parameter.text !== node.expression.text) return false
  const loader = factory.parent.parent.parent
  return ts.isCallExpression(loader) && loader.expression.getText() === 'window.__ModuleLoader__.load'
}

function addClientImportConsumers(name: string, file: ts.SourceFile, candidates: ReadonlyMap<string, InstalledPackage | undefined>, consumers: Set<string>) {
  for (const { at, typeOnly } of moduleReferences(file)) {
    const node = at.parent
    const literalImport = ts.isImportDeclaration(node) || ts.isExportDeclaration(node)
      || ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || usesClientLoader(node))
    if (typeOnly || !literalImport) continue
    const dependencyName = /^(@[^/]+\/[^/]+|[^./#][^/]*)(?:\/|$)/.exec(at.text)?.[1]
    if (!dependencyName || dependencyName === name || consumers.has(dependencyName)) continue
    const dependency = candidates.get(dependencyName)
    if (dependency && resolvesToProvider(at.text, file.fileName, dependency, dependencyName)) consumers.add(dependencyName)
  }
}

export function installedAggregateConsumers(
  provider: string, nativeNames: ReadonlySet<string>, clientPeers: ReadonlySet<string>, candidates: ReadonlySet<string>,
): Set<string> {
  const candidatePackages = new Map([...candidates].map(name => [name, installedPackage(provider, name)]))
  const consumers = new Set<string>()
  for (const name of new Set([...nativeNames, ...clientPeers])) {
    const pkg = installedPackage(provider, name)
    if (!pkg) continue
    if (nativeNames.has(name)) addNativePeerConsumers(name, pkg, candidatePackages, consumers)
    if (!clientPeers.has(name)) continue
    const client = readClientEntry(pkg)
    if (client) addClientImportConsumers(name, client, candidatePackages, consumers)
  }
  return consumers
}
