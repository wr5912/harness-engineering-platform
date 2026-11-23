import { isBuiltin } from 'node:module'
import { relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Metafile } from 'esbuild'

type Role = 'managed' | 'standalone'
type BuildGraph = { metafile: Metafile }

const programRoot = fileURLToPath(new URL('../../', import.meta.url))
const sharedInputs = [
  'manager-source:mcp-client-core.ts',
  'plugins/mcp-manager/connection.ts',
  'plugins/mcp-manager/discovery.ts',
  'plugins/mcp-manager/limits.ts',
  'plugins/mcp-manager/resource-address.ts',
  'platform/env/schema.mts',
  'platform/paths.mts',
  'runtime/adapters/dsh-web/src/resolve-runtime.ts',
  'platform/plugin/src/mcp/connections.ts',
  'platform/plugin/src/mcp/client-http.ts',
  'platform/plugin/src/workspace.ts',
]
const roleInputs = {
  managed: [
    'platform/env/config.mts',
    'platform/env/file-lock.mts',
    'platform/store/registration.mts',
    'platform/store/mcp-credentials-projection.mts',
    'platform/plugin/assets/mcp-credential-layout.json',
    'platform/plugin/src/background.ts',
    'platform/plugin/src/platform-entry.ts',
    ...['compositions', 'configuration-shape', 'control', 'credential-path', 'definition', 'draft-bindings', 'manager', 'store']
      .map(name => `platform/plugin/src/mcp/${name}.ts`),
  ],
  standalone: [
    'manager-source:mcp-group-server.ts',
    'platform/deploy/agent/runtime/projections.mts',
    'platform/plugin/src/agents/run-files.ts',
    'platform/plugin/src/evaluation/review-state.ts',
    'platform/plugin/src/models/harness-runtime.ts',
    'platform/plugin/src/redact.ts',
    'runtime/adapters/dsh-container/runtime-packages.mjs',
  ],
}
const adapterDirectories = {
  managed: ['agent-access', 'business-control', 'instances/external'],
  standalone: ['standalone', 'standalone-knowledge'],
}
const sharedPackages = ['@modelcontextprotocol/client', 'jose', 'js-yaml', 'zod']
const standalonePackages = [
  '@hono/node-server', '@modelcontextprotocol/core', '@modelcontextprotocol/node', '@modelcontextprotocol/server',
  'eventsource-parser', 'eventsource', 'fflate', 'pkce-challenge',
]
export const modulePackage = (name: string): string => name.startsWith('@') ? name.split('/').slice(0, 2).join('/') : name.split('/')[0]

function fileIdentity(input: string, cwd: string) {
  if (input.startsWith('manager-source:')) return { source: input }
  const absolute = resolve(cwd, input)
  const suffix = absolute.split('/node_modules/').at(-1)
  if (suffix && suffix !== absolute) return { dependency: modulePackage(suffix) }
  return { source: relative(programRoot, absolute) }
}

export function runtimeImports(result: BuildGraph): string[] {
  return [...new Set(Object.values(result.metafile.outputs).flatMap(output => output.imports
    .filter(item => item.external && !isBuiltin(item.path)).map(item => item.path)))].sort()
}

/** C-DEP-01 对实际进入制品的源码和依赖逐项判定。 */
export function assertBusinessMcpBoundary<T extends BuildGraph>(result: T,
  { role = 'standalone', cwd = process.cwd() }: { role?: Role; cwd?: string } = {}): T {
  const packages = new Set([...sharedPackages, ...(role === 'standalone' ? standalonePackages : [])])
  const files = new Set([...sharedInputs, ...roleInputs[role]])
  const directories = adapterDirectories[role].map(name => `platform/plugin/src/${name}/`)
  const invalid = Object.keys(result.metafile.inputs).filter(input => {
    const { dependency, source } = fileIdentity(input, cwd)
    if (dependency) return role !== 'standalone' || !packages.has(dependency)
    return source === undefined || !files.has(source) && !directories.some(directory => source.startsWith(directory))
  })
  for (const name of runtimeImports(result)) {
    if (!name.startsWith('@deepseek-ai/') && !packages.has(modulePackage(name))) invalid.push(name)
  }
  if (invalid.length) throw new Error(`C-DEP-01 业务 MCP 制品超出 ${role} 白名单：${[...new Set(invalid)].join(', ')}`)
  return result
}
