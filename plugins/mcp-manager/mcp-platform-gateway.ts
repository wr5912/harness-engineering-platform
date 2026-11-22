// OpenAPI 解析与上游 HTTPS 调用只由平台管理端装配；业务 Runtime 直接复用纯 MCP core。
export * from 'harness-mcp-client-core'
import * as core from 'harness-mcp-client-core'
import { registerGroupServer } from 'harness-mcp-group-server'
import * as openapi from 'harness-mcp-manager-openapi'
import { errorResponse } from '../../platform/plugin/src/mcp/openapi-http.ts'

export function validateConfiguration(value: Parameters<typeof core.validateConfiguration>[0]): void {
  core.validateConfiguration(value, openapi)
}

export function apply(ctx: any, config: any): void {
  core.apply(ctx, { ...config, openapi, errorResponse }, registerGroupServer)
}
