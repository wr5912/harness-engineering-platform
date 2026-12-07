import { isBuiltin } from 'node:module'
import { relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Metafile } from 'esbuild'

type Role = 'managed' | 'standalone' | 'native-mcp'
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
  'platform/plugin/src/business-identity.ts',
  'platform/plugin/src/workspace.ts',
]
const roleInputs = {
  managed: [
    'packages/business-host/src/runtime.ts',
    'packages/business-control/src/dsh-adapter.ts',
    'packages/business-control/src/contracts.ts',
    'packages/business-feedback/src/path.ts',
    'platform/env/config.mts',
    'platform/env/file-lock.mts',
    'platform/store/registration.mts',
    'platform/store/mcp-credentials-projection.mts',
    'platform/plugin/src/background.ts',
    'platform/plugin/src/redact.ts',
    'platform/plugin/src/platform-entry.ts',
    ...['compositions', 'configuration-shape', 'control', 'credential-path', 'definition', 'draft-bindings', 'manager', 'store']
      .map(name => `platform/plugin/src/mcp/${name}.ts`),
  ],
  standalone: [
    'manager-source:mcp-group-server.ts',
    'platform/deploy/agent/runtime/projections.mts',
    'platform/plugin/src/models/harness-runtime.ts',
    'platform/plugin/src/redact.ts',
    'runtime/adapters/dsh-container/runtime-packages.mjs',
    'runtime/adapters/dsh-container/profile-bundles.mjs',
  ],
  'native-mcp': [
    'manager-source:mcp-group-server.ts',
    'manager-source:mcp-platform-gateway.ts',
    'manager-source:openapi.ts',
    'platform/plugin/src/mcp/openapi-client.ts',
    'platform/plugin/src/mcp/openapi-http.ts',
    'platform/plugin/src/mcp/http.ts',
    'platform/plugin/src/standalone/native-mcp.ts',
  ],
}
const adapterDirectories = {
  managed: ['agent-access', 'business-control', 'instances/external'],
  standalone: ['standalone', 'standalone-knowledge'],
  'native-mcp': [],
}
const sharedPackages = ['@modelcontextprotocol/client', 'jose', 'js-yaml', 'zod']
const standalonePackages = [
  '@hono/node-server', '@modelcontextprotocol/core', '@modelcontextprotocol/node', '@modelcontextprotocol/server',
  'eventsource-parser', 'eventsource', 'pkce-challenge',
]
// 仅平台提供给原生直连 Web 的入口包含 OpenAPI 解析与 HTTP 传输。
const nativeOpenApiPackages = [
  '@apidevtools/json-schema-ref-parser', '@babel/runtime-corejs3',
  '@swagger-api/apidom-ast', '@swagger-api/apidom-core', '@swagger-api/apidom-error',
  '@swagger-api/apidom-json-pointer', '@swagger-api/apidom-ns-json-schema-2019-09',
  '@swagger-api/apidom-ns-json-schema-2020-12', '@swagger-api/apidom-ns-json-schema-draft-4',
  '@swagger-api/apidom-ns-json-schema-draft-6', '@swagger-api/apidom-ns-json-schema-draft-7',
  '@swagger-api/apidom-ns-openapi-3-0', '@swagger-api/apidom-ns-openapi-3-1', '@swagger-api/apidom-ns-openapi-3-2',
  '@swagger-api/apidom-reference', '@swaggerexpert/cookie', '@swaggerexpert/json-pointer', 'core-js-pure',
  'deepmerge', 'fast-json-patch', 'lodash', 'minim', 'neotraverse', 'node-abort-controller',
  'openapi-path-templating', 'openapi-server-url-templating', 'ramda', 'ramda-adjunct',
  'short-unique-id', 'swagger-client', 'swagger-converter', 'ts-mixer', 'undici', 'unraw', 'urijs',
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
  const bundled = role !== 'managed'
  const packages = new Set([...sharedPackages, ...(bundled ? standalonePackages : [])])
  if (role === 'native-mcp') for (const name of nativeOpenApiPackages) packages.add(name)
  const files = new Set([...sharedInputs, ...roleInputs[role]])
  const directories = adapterDirectories[role].map(name => `platform/plugin/src/${name}/`)
  const invalid = Object.keys(result.metafile.inputs).filter(input => {
    const { dependency, source } = fileIdentity(input, cwd)
    if (dependency) return !bundled || !packages.has(dependency)
    return source === undefined || !files.has(source) && !directories.some(directory => source.startsWith(directory))
  })
  for (const name of runtimeImports(result)) {
    const packageName = modulePackage(name)
    if (!name.startsWith('@deepseek-ai/') &&
      (!packages.has(packageName) || role === 'native-mcp' && nativeOpenApiPackages.includes(packageName))) invalid.push(name)
  }
  if (invalid.length) throw new Error(`C-DEP-01 业务 MCP 制品超出 ${role} 白名单：${[...new Set(invalid)].join(', ')}`)
  return result
}
