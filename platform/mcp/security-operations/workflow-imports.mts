import { workflowImports } from '../../plugin/src/mcp/workflow-imports.ts'

export function workflowImportAliases(programRoot: string, registered: Record<string, string> = {}) {
  return { ...workflowImports(programRoot).aliases, ...registered }
}
