import { randomUUID } from 'node:crypto'
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { dirname } from 'node:path'
import { workspaceIdentity } from '../plugin/src/workspace.ts'
import { gatewayProjectionPath } from '../plugin/src/business-control/route-projection.ts'

type RouteSource = Record<string, unknown>

/** 仅投影业务路由需要的登记字段，实例运行环境和凭据均不进入缓存。 */
export function projectedRegistration(payload?: RouteSource): RouteSource | null {
  const control = payload?.business_control
  if (!payload || payload.route_ready === false || !control || typeof control !== 'object' || Array.isArray(control)) return null
  const { name, agent_id, source_id, source_ref, asset_root, workspace_id, web_base_path } = payload
  const { origin, runtime_generation, source_digest, access_mode, identity_mode } = control as RouteSource
  return { name, agent_id, source_id, source_ref, asset_root, workspace_id, web_base_path,
    business_control: { origin, runtime_generation, source_digest, access_mode, identity_mode } }
}

export function invalidateGatewayProjection(root: string) {
  rmSync(gatewayProjectionPath(root), { force: true })
}

export function writeGatewayProjection(root: string, payloads: RouteSource[]) {
  const workspace = workspaceIdentity(root)
  const path = gatewayProjectionPath(root)
  const temporary = `${path}.${randomUUID()}.tmp`
  const routes = payloads.map(projectedRegistration).filter(route => route !== null)
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  try {
    writeFileSync(temporary, JSON.stringify({
      schema: 1, cache: true, generatedAt: new Date().toISOString(),
      workspace: workspace.id, root: workspace.root, host: hostname(), routes,
    }) + '\n', { mode: 0o400, flag: 'wx' })
    renameSync(temporary, path)
  } finally { rmSync(temporary, { force: true }) }
  return routes.length
}
