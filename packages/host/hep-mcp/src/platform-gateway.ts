export * from '@harness-engineering-platform/hep-mcp/client-core'
import * as core from '@harness-engineering-platform/hep-mcp/client-core'
import { registerGroupServer } from '@harness-engineering-platform/hep-mcp/group-server'
import * as openapi from '@harness-engineering-platform/hep-mcp/openapi-manager'
import { errorResponse } from '@harness-engineering-platform/hep-mcp/openapi-http'
import { validateConfiguration as validateClientConfiguration } from '@harness-engineering-platform/hep-mcp/client-configuration'

export const inject = [...core.inject, 'webServer', 'connection']

export function validateConfiguration(value: Parameters<typeof validateClientConfiguration>[0]): void {
  validateClientConfiguration(value, openapi)
}

export function apply(ctx: any, config: any): void {
  core.apply(ctx, { ...config, openapi, errorResponse }, registerGroupServer)
}
