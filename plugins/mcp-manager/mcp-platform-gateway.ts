// 平台管理端与平台提供的原生直连 Web 装配本地 OpenAPI；其他业务 Runtime 复用纯 MCP core。
export * from './mcp-client-core.ts'
import * as core from './mcp-client-core.ts'
import { registerGroupServer } from './mcp-group-server.ts'
import * as openapi from './openapi.ts'
import { errorResponse } from '../../platform/plugin/src/mcp/openapi-http.ts'

export const inject = [...core.inject, 'webServer', 'connection']

export function validateConfiguration(value: Parameters<typeof core.validateConfiguration>[0]): void {
  core.validateConfiguration(value, openapi)
}

export function apply(ctx: any, config: any): void {
  core.apply(ctx, { ...config, openapi, errorResponse }, registerGroupServer)
}
