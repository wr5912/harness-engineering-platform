import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { workspaceLocalPath } from '../../hep-context/contracts/paths.ts'

export function mcpLocalPath(assetRoot: string, area: string, ...parts: string[]): string {
  if (area === 'runs' || existsSync(join(assetRoot, 'mcp/manager.json'))) return join(resolve(assetRoot), '.hep/state/mcp', area, ...parts)
  return area === 'executions' ? workspaceLocalPath(assetRoot, 'mcp-composition-executions', ...parts) : workspaceLocalPath(assetRoot, area, ...parts)
}
