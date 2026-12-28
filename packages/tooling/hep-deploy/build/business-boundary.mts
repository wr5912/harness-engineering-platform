import { readFileSync } from 'node:fs'
import { isBuiltin } from 'node:module'
import { extname, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { pluginCatalogSourcePath } from '../../../host/hep-context/contracts/plugin-catalog.ts'

type Role = 'managed' | 'standalone' | 'native-mcp'
type BuildGraph = { metafile: {
  inputs: Readonly<Record<string, unknown>>
  outputs: Readonly<Record<string, { imports: readonly { path: string; external?: boolean }[] }>>
} }
type ModuleLoader = 'js' | 'jsx' | 'ts' | 'tsx'
type MetadataBuilder = (options: {
  entryPoints?: string[]; stdin?: { contents: string; loader: ModuleLoader; sourcefile: string }
  bundle: false; platform: 'node'; format: 'esm'; write: false; metafile: true; logLevel: 'silent'
}) => BuildGraph
const sourceLoaders: Readonly<Record<string, ModuleLoader>> = { '.jsx': 'jsx', '.ts': 'ts', '.mts': 'ts', '.cts': 'ts', '.tsx': 'tsx' }

const programRoot = fileURLToPath(new URL('../../../../', import.meta.url))
const sharedInputs = [
  'packages/host/hep-mcp/src/client-core.ts',
  'packages/host/hep-mcp/src/client-upstream.ts',
  'packages/host/hep-mcp/src/group-publication.ts',
  'packages/host/hep-mcp/contracts/composition-context.ts',
  'packages/host/hep-mcp/src/group-resources.ts',
  'packages/host/hep-mcp/src/native-client-runtime.ts',
  'packages/host/hep-mcp/contracts/connection-readiness.ts',
  'packages/host/hep-mcp/src/discovery.ts',
  'packages/host/hep-mcp/contracts/limits.ts',
  'packages/host/hep-context/contracts/http-response.ts',
  'packages/host/hep-mcp/contracts/resource-address.ts',
  'packages/host/hep-context/contracts/environment-schema.ts',
  'packages/host/hep-context/contracts/paths.ts',
  'packages/host/hep-context/contracts/migration-file.ts',
  'packages/host/hep-context/contracts/directory-layout.ts',
  'packages/host/hep-context/contracts/directory-layout-contract.ts',
  'packages/host/hep-context/contracts/directory-layout-error.ts',
  'packages/host/hep-context/contracts/directory-layout-segments.ts',
  'packages/host/hep-context/contracts/installed-workspace-identity.ts',
  'packages/host/hep-context/contracts/business-plugin-source.ts',
  'packages/host/hep-context/contracts/strict-json.ts',
  'packages/host/hep-context/contracts/temporary-gc.ts',
  'packages/host/hep-context/contracts/temporary-gc-tree.ts',
  'packages/host/hep-context/resources/directory-layout.json',
  pluginCatalogSourcePath,
  'packages/host/hep-context/contracts/applied-platform.ts',
  'packages/host/hep-context/contracts/dsh-runtime.ts',
  'packages/host/hep-mcp/contracts/native-client-loader.ts',
  'packages/host/hep-mcp/contracts/connections.ts',
  'packages/host/hep-context/contracts/mcp-group-reference.ts',
  'packages/host/hep-mcp/src/client-http.ts',
  'packages/host/hep-mcp/src/client-configuration.ts',
  'packages/host/hep-mcp/src/management-dispatch.ts',
  'packages/host/hep-assets/contracts/business-identity.ts',
]
const roleInputs = {
  managed: [
    'packages/runtime/hep-business-runtime/src/index.ts',
    'packages/runtime/hep-business-runtime/src/connection.ts',
    'packages/runtime/hep-business-runtime/src/session-policy.ts',
    'packages/runtime/hep-business-runtime/src/http-bridge.ts',
    'packages/runtime/hep-business-runtime/src/tool-policy.ts',
    'packages/runtime/hep-business-runtime/src/native-mcp.ts',
    'packages/runtime/hep-business-runtime/src/native-schedule.ts',
    'packages/runtime/hep-business-runtime/src/interval-schedule.ts',
    'packages/runtime/hep-business-runtime/src/workspace-files.ts',
    'packages/runtime/hep-business-runtime/contracts/boot.ts',
    'packages/runtime/hep-business-control-client/contracts/binding.ts',
    'packages/runtime/hep-business-control-client/src/dsh-adapter.ts',
    'packages/runtime/hep-business-control-client/src/ptc-root.ts',
    'packages/runtime/hep-business-control-client/src/core.ts',
    'packages/runtime/hep-business-feedback/src/path.ts',
    'packages/host/hep-mcp/contracts/configuration-shape.ts',
    'packages/host/hep-mcp/contracts/configuration-store.ts',
    'packages/host/hep-mcp/contracts/configuration-codec.ts',
    'packages/host/hep-mcp/contracts/configuration-json.ts',
    'packages/host/hep-mcp/contracts/runtime-catalog.ts',
    'packages/host/hep-mcp/contracts/platform-links.ts',
    'packages/host/hep-mcp/contracts/composition-config.ts',
    'packages/host/hep-mcp/contracts/composition-contract.ts',
    'packages/host/hep-mcp/contracts/composition-definition.ts',
    'packages/host/hep-mcp/contracts/composition-queries.ts',
    'packages/host/hep-mcp/contracts/composition-results.ts',
    'packages/host/hep-mcp/contracts/json-canonical.ts',
    'packages/host/hep-mcp/src/manager-assembly.ts',
    'packages/host/hep-mcp/src/source-publication-access.ts',
    'packages/host/hep-mcp/src/signed-read.ts',
    'packages/host/hep-instances/contracts/registration-identity.ts',
    'packages/host/hep-instances/contracts/business-instance.ts',
    'packages/host/hep-instances/contracts/business-access.ts',
    'packages/host/hep-instances/contracts/route-projection.ts',
    'packages/host/hep-mcp/contracts/mcp-configuration-scope.ts',
    'packages/host/hep-context/contracts/environment.ts',
    'packages/host/hep-context/contracts/config-lock.ts',
    'packages/host/hep-context/contracts/program-io.ts',
    'packages/host/hep-context/contracts/workspace.ts',
    'packages/host/hep-persistence-postgres/contracts/instance-registration.ts',
    'packages/host/hep-mcp/contracts/credential-projection.ts',
    'packages/host/hep-context/contracts/background.ts',
    'packages/host/hep-business-control/contracts/contract.ts',
    'packages/host/hep-business-control/contracts/authority-projection.ts',
    'packages/host/hep-business-control/contracts/postgres-authority.ts',
    'packages/host/hep-business-control/src/mcp-access.ts',
    'packages/host/hep-business-control/src/mcp-operation.ts',
    'packages/host/hep-business-control/src/mcp-sessions.ts',
    'packages/host/hep-business-control/contracts/configuration.ts',
    'packages/host/hep-business-control/contracts/gateway-https.ts',
    'packages/host/hep-business-control/contracts/runtime-address.ts',
    'packages/host/hep-business-control/contracts/secret-file.ts',
    'packages/host/hep-business-control/contracts/authorization-binding.ts',
    'packages/host/hep-business-control/src/runtime-control.ts',
    'packages/host/hep-business-control/src/runtime-control-context.ts',
    'packages/host/hep-business-control/src/runtime-control-execution.ts',
    'packages/host/hep-business-control/src/runtime-control-helpers.ts',
    'packages/host/hep-business-control/src/runtime-control-policy.ts',
    'packages/host/hep-business-control/src/runtime-control-provider-checks.ts',
    'packages/host/hep-business-control/src/runtime-control-replica.ts',
    'packages/host/hep-business-control/contracts/runtime-control-state.ts',
    'packages/host/hep-business-control/contracts/provider-adapter.ts',
    'packages/host/hep-business-control/contracts/provider-factories.ts',
    'packages/host/hep-business-control/contracts/provider-http.ts',
    'packages/host/hep-business-control/contracts/http-assessment-wire.ts',
    'packages/host/hep-business-control/contracts/http-identity-wire.ts',
    'packages/host/hep-business-control/contracts/http-policy-wire.ts',
    'packages/host/hep-business-control/contracts/local-provider-settings.ts',
    'packages/host/hep-business-control/contracts/local-assessment-settings.ts',
    'packages/host/hep-business-control/contracts/local-identity-settings.ts',
    'packages/host/hep-business-control/contracts/local-policy-settings.ts',
    'packages/host/hep-business-control/src/runtime-providers.ts',
    'packages/host/hep-business-control/contracts/runtime-error.ts',
    'packages/host/hep-business-control/contracts/sdk-machine-fixture.ts',
    'packages/host/hep-business-control/contracts/runtime-replica.ts',
    'packages/host/hep-business-control/contracts/runtime-transport.ts',
    'packages/host/hep-business-control/contracts/runtime-diagnostics.ts',
    'packages/host/hep-business-control/src/runtime-reports.ts',
    'packages/host/hep-context/contracts/redaction.ts',
    'packages/host/hep-context/contracts/platform-entry.ts',
  ],
  standalone: [
    'packages/host/hep-assets/contracts/candidate-path.ts',
    'packages/host/hep-mcp/src/group-server.ts',
    'packages/host/hep-mcp/contracts/harness-connections.ts',
    'packages/host/hep-mcp/contracts/standalone-connections.ts',
    'packages/tooling/hep-deploy/agent/runtime/projections.mts',
    pluginCatalogSourcePath,
    'packages/host/hep-assets/contracts/asset-error.ts',
    'packages/host/hep-assets/contracts/asset-files.ts',
    'packages/host/hep-assets/contracts/harness-runtime-config.ts',
    'packages/host/hep-assets/contracts/harness-preset-projection.ts',
    'packages/host/hep-context/contracts/redaction.ts',
    'packages/runtime/hep-business-runtime/adapter/runtime-packages.mjs',
    'packages/runtime/hep-business-runtime/adapter/profile-bundles.mts',
  ],
  'native-mcp': [
    'packages/host/hep-mcp/src/group-server.ts',
    'packages/host/hep-mcp/src/platform-gateway.ts',
    'packages/host/hep-mcp/src/openapi-manager.ts',
    'packages/host/hep-mcp/src/openapi-client.ts',
    'packages/host/hep-mcp/src/openapi-http.ts',
    'packages/host/hep-mcp/src/http.ts',
    'packages/host/hep-mcp/src/native-gateway-entry.ts',
  ],
}
const adapterDirectories = {
  managed: ['packages/tooling/hep-deploy/platform-support/plugin/src/business-control/'],
  standalone: ['packages/runtime/hep-business-runtime/adapter/standalone/'],
  'native-mcp': [],
}
const sharedPackages = ['@modelcontextprotocol/client', 'jose', 'js-yaml', 'zod']
const standalonePackages = [
  '@hono/node-server', '@modelcontextprotocol/core', '@modelcontextprotocol/node', '@modelcontextprotocol/server',
  'eventsource-parser', 'eventsource', 'pkce-challenge',
]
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
  const absolute = resolve(cwd, input)
  const suffix = absolute.split('/node_modules/').at(-1)
  if (suffix && suffix !== absolute) return { dependency: modulePackage(suffix) }
  return { source: relative(programRoot, absolute) }
}

export function runtimeImports(result: BuildGraph): string[] {
  return [...new Set(Object.values(result.metafile.outputs).flatMap(output => output.imports
    .filter(item => item.external && !isBuiltin(item.path)).map(item => item.path)))].sort()
}

export function fileImportSpecifiers(build: MetadataBuilder, path: string, logicalPath = path): string[] {
  const extension = extname(logicalPath)
  const input = extname(path) === extension ? { entryPoints: [path] }
    : { stdin: { contents: readFileSync(path, 'utf8'), loader: sourceLoaders[extension] ?? 'js', sourcefile: logicalPath } }
  const { metafile } = build({ ...input, bundle: false, platform: 'node', format: 'esm',
    write: false, metafile: true, logLevel: 'silent' })
  return [...new Set(Object.values(metafile.outputs).flatMap(output => output.imports.map(item => item.path)))]
}

export function assertBusinessMcpBoundary<T extends BuildGraph>(result: T,
  { role = 'standalone', cwd = process.cwd() }: { role?: Role; cwd?: string } = {}): T {
  const bundled = role !== 'managed'
  const packages = new Set([...sharedPackages, ...(bundled ? standalonePackages : [])])
  if (role === 'native-mcp') for (const name of nativeOpenApiPackages) packages.add(name)
  const files = new Set([...sharedInputs, ...roleInputs[role]])
  const directories = adapterDirectories[role]
  const invalid = Object.keys(result.metafile.inputs).flatMap(input => {
    const { dependency, source } = fileIdentity(input, cwd)
    if (dependency) return bundled && packages.has(dependency) ? [] : [dependency]
    if (source && (files.has(source) || directories.some(directory => source.startsWith(directory)))) return []
    return [source ?? input]
  })
  for (const name of runtimeImports(result)) {
    const packageName = modulePackage(name)
    if (!name.startsWith('@deepseek-ai/') &&
      (!packages.has(packageName) || role === 'native-mcp' && nativeOpenApiPackages.includes(packageName))) invalid.push(name)
  }
  if (invalid.length) throw new Error(`C-DEP-01 业务 MCP 制品超出 ${role} 白名单：${[...new Set(invalid)].join(', ')}`)
  return result
}
