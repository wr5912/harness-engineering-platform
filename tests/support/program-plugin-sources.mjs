import { registerHooks } from 'node:module'
import { fileURLToPath } from 'node:url'
import { nativeManagementPackages } from '@harness-engineering-platform/hep-context/plugin-catalog'

export function registerProgramPluginSources(programRoot) {
  const sources = new Map()
  for (const node of nativeManagementPackages(fileURLToPath(programRoot))) {
    for (const entry of [{ key: '.', source: node.source }, ...node.entries, ...node.sourceContracts]) {
      sources.set(node.package + entry.key.slice(1), new URL(entry.source, programRoot).href)
    }
  }
  return registerHooks({ resolve(name, context, next) { return next(sources.get(name) ?? name, context) } })
}
