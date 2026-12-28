import { lstatSync, readFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { workspaceIdentity } from '../../hep-context/contracts/workspace.ts'
import { workspaceLocalPath } from '../../hep-context/contracts/paths.ts'

type RouteSource = Record<string, unknown>

export function gatewayProjectionPath(root: string) {
  return workspaceLocalPath(root, 'platform-service', 'gateway-routes.json')
}

export function readGatewayProjection(root: string): RouteSource[] {
  const path = gatewayProjectionPath(root)
  try {
    const stat = lstatSync(path)
    if (!stat.isFile() || stat.mode & 0o277) return []
    const value = JSON.parse(readFileSync(path, 'utf8'))
    const workspace = workspaceIdentity(root)
    if (value.schema !== 1 || value.cache !== true || !Number.isFinite(Date.parse(value.generatedAt))
      || value.workspace !== workspace.id || value.root !== workspace.root
      || value.host !== hostname() || !Array.isArray(value.routes)) return []
    return value.routes.filter((item: unknown): item is RouteSource => !!item && typeof item === 'object' && !Array.isArray(item))
  } catch { return [] }
}
