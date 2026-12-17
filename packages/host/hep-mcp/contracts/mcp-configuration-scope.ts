import type { McpConfigStoreScope } from './configuration-store.ts'
import { readMcpSharedToken } from './runtime-catalog.ts'
import { workspaceConfigPath } from '@harness-engineering-platform/hep-context/workspace'
import { prepareBusinessRuntimeFile } from '@harness-engineering-platform/hep-business-control/secret-file'
import { invalidateMcpAuthorityProjection, mcpRegistryEnabled, readMcpAuthorityProjection, writeMcpAuthorityProjection } from './credential-projection.ts'

function platformMcpConfigurationReader(assetRoot: string, program?: string) {
  return {
    assetRoot,
    configFile: () => workspaceConfigPath(assetRoot, 'mcp-manager.json'),
    authority: mcpRegistryEnabled(program) ? { read: () => readMcpAuthorityProjection(assetRoot) } : undefined,
  }
}

export function platformMcpConfigurationScope(assetRoot: string, program?: string): McpConfigStoreScope {
  const reader = platformMcpConfigurationReader(assetRoot, program)
  return {
    ...reader,
    authority: reader.authority && {
      ...reader.authority,
      write: value => writeMcpAuthorityProjection(assetRoot, value),
      invalidate: () => invalidateMcpAuthorityProjection(assetRoot),
    },
    prepareFile: prepareBusinessRuntimeFile,
  }
}

export function readPlatformMcpSharedToken(assetRoot: string): string {
  return readMcpSharedToken(platformMcpConfigurationReader(assetRoot))
}
