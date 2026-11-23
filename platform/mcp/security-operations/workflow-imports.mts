import { join } from 'node:path'

export function workflowImportAliases(programRoot: string, registered: Record<string, string> = {}) {
  const framework = join(programRoot, 'platform/mcp/security-operations/src')
  return {
    '@mcp/inspection': join(framework, 'inspection/index.ts'),
    '@harness-platform/security-operations': framework,
    '@harness-platform/mcp': join(programRoot, 'platform/plugin/src/mcp'),
    ...registered,
  }
}
