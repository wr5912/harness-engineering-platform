import { existsSync, lstatSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, join, relative } from 'node:path'
import { businessMcpManagerArtifact, businessMcpManagerModule } from '../../host/hep-mcp/contracts/native-manager-artifact.ts'
import { nativeManagementPackages, nativePlugins } from '../../host/hep-context/contracts/plugin-catalog.ts'
import { sha256File } from '../../host/hep-context/contracts/sha256-file.ts'
import { retiredNativePluginOutputs, retiredPluginOutputs } from '../../host/hep-context/contracts/plugin-retirement.ts'
import type { UpdateEntry, UpdateOptions } from './update.mts'

function rewriteCompositionIndex(path: string, output: string) {
  const index = JSON.parse(readFileSync(path, 'utf8'))
  index.artifacts = index.artifacts.map((artifact: { path: string }) => {
    const name = basename(artifact.path), file = join(output, name)
    return { path: 'packages/tooling/hep-deploy/platform-support/plugin/lib/' + name, sha256: existsSync(file) ? sha256File(file) : null }
  })
  writeFileSync(path, JSON.stringify(index, null, 2) + '\n')
}

function stagedTarget(root: string, path: string, native: string | undefined): string {
  if (native) return join(root, native)
  if (path.startsWith('native-packages/')) throw new Error(`未在目录声明的独立管理插件制品：${path}`)
  if (path.startsWith('dsh-web/')) return join(root, 'apps/web/dsh-adapter/lib', path.slice(8))
  if (path.startsWith('business/')) return join(root, 'packages/tooling/hep-deploy/platform-support/plugin/business', path.slice(9))
  return join(root, 'packages/tooling/hep-deploy/platform-support/plugin/lib', path)
}

export function collectManagementArtifacts(options: Pick<UpdateOptions, 'programRoot' | 'managementOnly'>,
  output: string, stagedFiles: readonly string[]): UpdateEntry[] {
  const { programRoot, managementOnly } = options
  const native = managementOnly ? nativeManagementPackages(programRoot) : nativePlugins(programRoot)
  const targets = new Map(native.flatMap(plugin => plugin.artifacts.map(artifact => [artifact.stagedOutput, artifact.output])))
  const entries = stagedFiles.map(source => {
    const path = relative(output, source)
    const target = stagedTarget(programRoot, path, targets.get(path))
    if (path === businessMcpManagerArtifact) writeFileSync(source, businessMcpManagerModule())
    if (path === 'composition-source-index.json') rewriteCompositionIndex(source, output)
    return { source, target }
  })
  const present = new Set(entries.map(entry => entry.target))
  for (const artifact of targets.values()) {
    if (!present.has(join(programRoot, artifact))) throw new Error(`构建缺少当前独立插件制品：${artifact}`)
  }
  return entries
}

export function currentPluginOutput(programRoot: string, id: 'C01' | 'H03') {
  const plugin = nativeManagementPackages(programRoot).find(node => node.id === id)
  return plugin && join(programRoot, plugin.output)
}
export function retiringOutputs(options: UpdateOptions) {
  if (options.clientOnly || options.preparedArtifact || !currentPluginOutput(options.programRoot, 'C01')) return []
  const aggregate = retiredPluginOutputs(options.programRoot)
    .filter(path => !options.managementOnly || path.startsWith('lib/') && path !== 'lib/business-runtime.js')
    .map(path => join('packages/tooling/hep-deploy/platform-support/plugin', path))
  return [...aggregate, ...retiredNativePluginOutputs].map(path => join(options.programRoot, path))
    .filter(path => Boolean(lstatSync(path, { throwIfNoEntry: false })))
}
