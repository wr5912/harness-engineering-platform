import { lstatSync } from 'node:fs'
import { join, matchesGlob, posix } from 'node:path'
import { readOptionalProgramPluginCatalog } from './plugin-catalog.ts'

const retiredManagement = {
  index: 'src/index.ts',
  client: 'src/client.tsx',
  context: 'src/plugins/context.ts',
  assets: 'src/plugins/assets.ts',
  mcp: 'src/mcp/platform-manager.ts',
  'business-control': 'src/modules/business.ts',
  engineering: 'src/plugins/engineering.ts',
  evaluation: 'src/modules/evaluation.ts',
  instances: 'src/plugins/instances.ts',
  delivery: 'src/plugins/delivery.ts',
  sdk: 'src/plugins/sdk.ts',
  gateway: 'src/modules/gateway.ts',
  'assistant-tools': 'src/modules/assistant.ts',
  branding: 'src/branding-config.ts',
  'persistence-postgres': 'src/plugins/persistence-postgres.ts',
  feedback: 'src/plugins/feedback.ts',
  'compute-variants': 'src/plugins/compute-variants.ts',
  'database-browser': 'src/database/config.ts',
}
const retiredProviderEntries = ['identity', 'assessment', 'policy'].flatMap(name => [`${name}-local`, `${name}-http`])
const retiredPackageEntries = [...Object.keys(retiredManagement), ...retiredProviderEntries, 'business-runtime', 'business-control-core']

export const retiredPluginSourcePaths = [
  ...Object.values(retiredManagement), ...retiredProviderEntries.map(name => `src/plugins/${name}.ts`), 'business/runtime.ts',
]

export const retiredPluginOutputPaths = [
  ...retiredPackageEntries.map(name => `lib/${name}.js`),
  'business/runtime.js', 'business/host', 'business/control', 'business/feedback',
]

export const retiredNativePluginOutputs = ['packages/host/hep-assistant-tools/lib/workspace-runtime.js']

type OwnedAggregateRetirement = { retiredAggregateExports?: Record<string, unknown>; retiredAggregateArtifacts?: unknown[] }

export function isRetiredAggregateArtifact(path: unknown): path is string {
  return typeof path === 'string' && /^\.\/lib\/[a-z0-9-]+\.js$/.test(path)
}

export function ownedRetiredAggregateArtifacts(ownership: OwnedAggregateRetirement): string[] {
  const artifacts = [...Object.values(ownership.retiredAggregateExports ?? {}), ...(ownership.retiredAggregateArtifacts ?? [])]
  if (!artifacts.every(isRetiredAggregateArtifact)) throw new Error('迁移目录的退役输出须为精确的 lib 制品文件')
  return artifacts
}

function aggregateRetirements(programRoot?: string): OwnedAggregateRetirement[] {
  if (!programRoot) return []
  return (readOptionalProgramPluginCatalog(programRoot)?.nodes ?? [])
    .flatMap(node => node.ownership ? [node.ownership] : [])
}

export function retiredAggregateSpecifiers(programRoot: string): Set<string> {
  return new Set(aggregateRetirements(programRoot).flatMap(ownership =>
    Object.keys(ownership.retiredAggregateExports ?? {}).map(path => '@harness-engineering-platform/harness-platform' + path.slice(1))))
}

export function retiredPluginOutputs(programRoot?: string): string[] {
  const paths = aggregateRetirements(programRoot).flatMap(ownership => ownedRetiredAggregateArtifacts(ownership).map(path => path.slice(2)))
  return [...new Set([...retiredPluginOutputPaths, ...paths])]
}

export function findRetiredPluginArtifacts(hasPath: (path: string) => boolean, programRoot?: string): string[] {
  return retiredPluginOutputs(programRoot).filter(hasPath)
}

export function assertRetiredPluginArtifactsAbsent(programRoot: string): void {
  const present = (path: string) => Boolean(lstatSync(join(programRoot, path), { throwIfNoEntry: false }))
  const remaining = [
    ...findRetiredPluginArtifacts(path => present(join('packages/tooling/hep-deploy/platform-support/plugin', path)), programRoot),
    ...retiredNativePluginOutputs.filter(present),
  ]
  if (remaining.length) throw new Error(`当前程序携带退役插件制品：${remaining.join('、')}`)
}

const retiredExportKeys = retiredPackageEntries.map(name => name === 'index' ? '.' : `./${name}`)

function retiredTarget(target: unknown): boolean {
  if (typeof target === 'string') {
    const path = posix.normalize(target.split(/[?#]/, 1)[0])
    return retiredPluginOutputPaths.some(item => item === path || path.startsWith(item + '/') || path.includes('*') && matchesGlob(item, path))
  }
  return !!target && typeof target === 'object' && Object.values(target).some(retiredTarget)
}

export function aggregatePluginRetirementProblems(manifest: { main?: unknown; exports?: unknown }): string[] {
  const issues: string[] = []
  if (retiredTarget(manifest.main)) issues.push('main 指向退役插件制品')
  const exports = manifest.exports
  if (typeof exports === 'string' || Array.isArray(exports)) {
    issues.push('出口 . 恢复了退役聚合插件')
  } else if (exports && typeof exports === 'object') {
    if (Object.keys(exports).some(key => !key.startsWith('.'))) issues.push('出口 . 恢复了退役聚合插件')
    for (const [key, target] of Object.entries(exports)) {
      if (retiredExportKeys.some(entry => key === entry || key.includes('*') && matchesGlob(entry, key)) || retiredTarget(target)) {
        issues.push(`出口 ${key} 恢复了退役聚合插件`)
      }
    }
  }
  return issues
}
