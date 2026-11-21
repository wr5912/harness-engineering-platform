// OpenAPI 解析与上游 HTTPS 调用只由平台管理端装配；业务 Runtime 直接复用纯 MCP core。
export * from './core.ts'
import * as core from './core.ts'
import { McpServer, createMcpHandler } from '@modelcontextprotocol/server'
import { toNodeHandler } from '@modelcontextprotocol/node'
import * as openapi from './openapi.mjs'
import { closeOpenApiTransports, errorResponse, retainOpenApiTransports } from '../../platform/plugin/src/mcp/openapi-http.ts'
import { closeHttpTransports, serverFetch } from '../../platform/plugin/src/mcp/http.ts'

export const inject = [...core.inject, 'webServer', 'connection']

export function validateConfiguration(value: Parameters<typeof core.validateConfiguration>[0]): void {
  core.validateConfiguration(value, openapi)
}

export function apply(ctx: any, config: any): void {
  ctx.effect(() => () => Promise.all([closeOpenApiTransports(), closeHttpTransports()]).then(() => {}))
  core.apply(ctx, { ...config, openapi, errorResponse,
    servers: { ...config.servers, get: () => {
      const servers = config.servers.get()
      retainOpenApiTransports(servers)
      return servers
    } },
    platformFetchForServer: config.platformFetchForServer ?? (() => serverFetch),
  }, { McpServer, createMcpHandler, toNodeHandler })
}
