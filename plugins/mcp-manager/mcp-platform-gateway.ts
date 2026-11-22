// OpenAPI 解析与上游 HTTPS 调用只由平台管理端装配；业务 Runtime 直接复用纯 MCP core。
export * from './mcp-client-core.ts'
import * as core from './mcp-client-core.ts'
import { registerGroupServer } from './mcp-group-server.ts'
import * as openapi from './openapi.ts'
import { errorResponse } from '../../platform/plugin/src/mcp/openapi-http.ts'

export function validateConfiguration(value: Parameters<typeof core.validateConfiguration>[0]): void {
  core.validateConfiguration(value, openapi)
}

export function apply(ctx: any, config: any): void {
  core.apply(ctx, { ...config, openapi, errorResponse }, registerGroupServer)
}
