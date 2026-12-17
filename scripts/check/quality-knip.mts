import { existsSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { nativePlugins, platformPluginTypeSources, platformSupportSources } from '../../packages/host/hep-context/contracts/plugin-catalog.ts'
import { nativeMcpClientSource, nativeMcpHostSource } from '../../packages/host/hep-mcp/contracts/native-manager-artifact.ts'

function entryPaths(node: ts.Node): string[] {
  if (ts.isStringLiteral(node)) return /^(?:src\/|business\/|\.\.\/)/.test(node.text) ? [node.text] : []
  if (ts.isArrayLiteralExpression(node)) return node.elements.flatMap(entryPaths)
  if (ts.isObjectLiteralExpression(node)) return node.properties.flatMap(entryPaths)
  if (ts.isPropertyAssignment(node)) return entryPaths(node.initializer)
  return []
}

function buildEntries(project: string, path: string): string[] {
  const file = ts.createSourceFile(path, readFileSync(join(project, path), 'utf8'), ts.ScriptTarget.Latest, true)
  const entries: string[] = []
  function visit(node: ts.Node) {
    if (ts.isPropertyAssignment(node) && node.name.getText(file) === 'entryPoints') {
      entries.push(...entryPaths(node.initializer))
    } else if (ts.isVariableDeclaration(node) && node.name.getText(file) === 'managedEntries' && node.initializer) {
      entries.push(...entryPaths(node.initializer))
    } else if (ts.isCallExpression(node) && node.expression.getText(file) === 'browserModule') {
      entries.push(...node.arguments.slice(0, 1).flatMap(entryPaths))
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
  return entries
}

export default () => {
  const project = process.cwd()
  const root = fileURLToPath(new URL('../..', import.meta.url))
  const source = (path: string) => relative(project, path)
  const builds = ['platform-bundles.mts', 'runtime-bundles.mts'].map(path => source(join(root, 'packages/tooling/hep-deploy/build', path)))
  const nodes = nativePlugins(root)
  const publicEntries = [...platformSupportSources(root).filter(entry => entry.source !== undefined),
    ...nodes.flatMap(node => [...node.entries, ...node.sourceContracts,
      ...(node.id.startsWith('C') ? [{ key: './client', source: node.source }] : [])].map(entry => {
      const path = join(root, entry.source)
      const source = [path, path + 'x'].find(existsSync)
      if (!source) throw Error(`无法解析 Knip 公开源码入口：${node.package} ${entry.key}`)
      return { source, specifier: node.package + entry.key.slice(1) }
    }))]
  const sourcePaths = Object.fromEntries(Object.entries(platformPluginTypeSources(root))
    .map(([specifier, paths]) => [specifier, paths.map(source)]))
  const nodeDirectories = nodes.map(node => source(join(root, node.directory)))
  const privateEntries = nodes.flatMap(node => node.privateEntries.map(entry => source(join(root, entry.source))))
  const nativeMcpEntries = [nativeMcpHostSource, nativeMcpClientSource].map(path => source(join(root, path)))
  return {
    entry: [...new Set([...builds, ...builds.flatMap(path => buildEntries(project, path)), ...nativeMcpEntries,
      source(join(root, 'packages/host/hep-engineering/src/workflow-runtime.ts')),
      ...publicEntries.map(entry => source(entry.source)), ...privateEntries, 'test/**/*.test.mjs',
      ...nodeDirectories.map(path => path + '/tests/**/*.test.{mjs,ts,tsx,mts}')])],
    paths: { ...sourcePaths, ...Object.fromEntries(publicEntries.map(entry => [entry.specifier, [source(entry.source)]])) },
    project: ['src/**/*.{ts,tsx,mts}', '*.mjs', ...nodeDirectories.map(path => path + '/src/**/*.{ts,tsx,mts}')],
    include: ['files', 'exports', 'dependencies', 'devDependencies'],
  }
}
