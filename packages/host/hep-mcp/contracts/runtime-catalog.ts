import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { McpConfiguration, McpCredentialProjection } from './configuration-shape.ts'
import { readJson } from './configuration-json.ts'

export type McpConfigurationReader = {
  assetRoot: string
  configFile(): string
  authority?: { read(): McpCredentialProjection }
}

export function readMcpSharedToken(scope: McpConfigurationReader): string {
  if (scope.authority) {
    const token = scope.authority.read().sharedToken
    if (!token) throw new Error('MCP 分组凭据不可用')
    return token
  }
  const file = scope.configFile()
  const document = existsSync(file) ? readJson(file).value : undefined
  if (document && document.schemaVersion !== 2) throw new Error('MCP 分组凭据不可用；请先运行 hep mcp migrate')
  const token = document ? document.publicationAuth?.bearerToken : readMcpRuntimeCatalog(scope.assetRoot)?.sharedToken
  if (typeof token !== 'string' || !token) throw new Error('MCP 分组凭据不可用')
  return token
}

export function mcpRuntimeCatalogPath(assetRoot: string): string {
  return join(assetRoot, '.hep/state/mcp/cache/host/manager.json')
}

export function readMcpRuntimeCatalog(assetRoot: string): McpConfiguration | undefined {
  const path = mcpRuntimeCatalogPath(assetRoot)
  if (!existsSync(path)) return undefined
  const { value } = readJson(path)
  if (value?.schemaVersion !== 'runtime' || !Array.isArray(value.servers) || !Array.isArray(value.groups)
    || typeof value.publicationAuth?.bearerToken !== 'string') {
    throw new Error('业务 MCP 目录格式无效')
  }
  return { servers: value.servers, groups: value.groups, sharedToken: value.publicationAuth.bearerToken }
}
