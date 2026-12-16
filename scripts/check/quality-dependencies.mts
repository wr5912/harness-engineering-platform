import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import ts from 'typescript'
import { readProgramPackageManifest, selectedNativePlugins } from '../../packages/host/hep-context/contracts/plugin-catalog.ts'
import { nativePackageLinkDeclarations } from '../../packages/tooling/hep-deploy/profile/native-package-links.mts'
import { moduleReferences } from './module-references.mts'
import { installedAggregateConsumers } from './quality-dependency-artifacts.mts'
import type { Context } from './types.mts'

function coldDependencyName(provider: string, importer: string, specifier: string) {
  if (!specifier.startsWith('.')) return
  const path = relative(provider, resolve(dirname(importer), specifier))
  if (isAbsolute(path) || path.startsWith('../')) return
  return /^(@[^/]+\/[^/]+|[^/.][^/]*)/.exec(path)?.[1]
}

export function coldAggregateConsumers(context: Pick<Context, 'root' | 'read' | 'allFiles'>, provider: string) {
  const dependencies = new Set<string>()
  for (const path of context.allFiles) {
    if (!/^(?:apps|packages|platform|runtime)\/.*\.[cm]?[jt]sx?$/.test(path)) continue
    const text = context.read(path)?.toString('utf8')
    if (!text?.includes('/packages/tooling/hep-deploy/platform-support/plugin/node_modules/')) continue
    const file = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true)
    for (const { at } of moduleReferences(file)) {
      const dependency = coldDependencyName(provider, join(context.root, path), at.text)
      if (dependency) dependencies.add(dependency)
    }
  }
  return dependencies
}

function clientPeerConsumers({ root, read }: Context) {
  const clients = selectedNativePlugins(root, node => node.id === 'C01' || node.id === 'C02')
  return new Set(clients.flatMap(({ id, directory, source }) => {
    const peers = Object.keys(readProgramPackageManifest(join(root, directory)).peerDependencies ?? {})
    if (id === 'C01') return peers
    const file = ts.createSourceFile(source, read(source)?.toString('utf8') ?? '', ts.ScriptTarget.Latest, true)
    const imports = new Set(moduleReferences(file).map(({ at }) => /^(@[^/]+\/[^/]+|[^/.][^/]*)/.exec(at.text)?.[1]))
    return peers.filter(name => imports.has(name))
  }))
}

export function aggregateDependencyConsumers(context: Context, candidates: ReadonlySet<string>) {
  const { root } = context
  const provider = join(root, 'packages/tooling/hep-deploy/platform-support/plugin/node_modules')
  const linked = new Set(nativePackageLinkDeclarations(root, true).map(({ peer }) => peer))
  const clientPeers = clientPeerConsumers(context)
  const cold = coldAggregateConsumers(context, provider)
  const consumed = new Set([...linked, ...clientPeers, ...cold])
  const unresolved = new Set([...candidates].filter(name => !consumed.has(name)))
  const installed = installedAggregateConsumers(provider, linked, clientPeers, unresolved)
  return new Set([...candidates].filter(name => consumed.has(name) || installed.has(name)))
}
