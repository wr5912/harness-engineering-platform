import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { dirname, join } from 'node:path'
import { nativeMcpGroupIds } from '../../hep-business-control/contracts/runtime-transport.ts'
import { workspaceIdentity } from '../../hep-context/contracts/workspace.ts'
import { workspaceScratchDirectory } from '../../hep-context/contracts/paths.ts'
import { gatewayProjectionPath } from './route-projection.ts'

type RouteSource = Record<string, unknown>
const providerKinds = new Set(['authentication', 'identityTrust', 'riskAssessment', 'accessAuthorization'])

export function projectedRegistration(payload?: RouteSource): RouteSource | null {
  const control = payload?.business_control
  if (!payload || payload.profile === 'sdk' || payload.route_ready === false || !control || typeof control !== 'object' || Array.isArray(control)) return null
  const { name, agent_id, source_id, source_ref, asset_root, workspace_id, web_base_path } = payload
  const { origin, runtime_generation, source_digest, access_mode, identity_mode, provider_bindings, feedback_mode } = control as RouteSource
  const nativeGroups = nativeMcpGroupIds((control as RouteSource).native_mcp_group_ids)
  if (provider_bindings !== undefined && (!provider_bindings || typeof provider_bindings !== 'object' || Array.isArray(provider_bindings)
    || Object.entries(provider_bindings).some(([kind, id]) => !providerKinds.has(kind)
      || id !== null && (typeof id !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id))))) return null
  return { name, agent_id, source_id, source_ref, asset_root, workspace_id, web_base_path,
    business_control: { origin, runtime_generation, source_digest, access_mode, identity_mode,
      ...(nativeGroups?.length ? { native_mcp_group_ids: nativeGroups } : {}),
      ...(provider_bindings === undefined ? {} : { provider_bindings }),
      ...(feedback_mode === true && identity_mode === 'development' ? { feedback_mode: true } : {}) } }
}

export function invalidateGatewayProjection(root: string) {
  rmSync(gatewayProjectionPath(root), { force: true })
}

export function writeGatewayProjection(root: string, payloads: RouteSource[]) {
  const workspace = workspaceIdentity(root)
  const path = gatewayProjectionPath(root)
  const routes = payloads.map(projectedRegistration).filter(route => route !== null)
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const temporary = mkdtempSync(join(workspaceScratchDirectory(root, 'work'), 'operation-gateway-projection-'))
  const staged = join(temporary, 'gateway-routes.json')
  try {
    writeFileSync(staged, JSON.stringify({
      schema: 1, cache: true, generatedAt: new Date().toISOString(),
      workspace: workspace.id, root: workspace.root, host: hostname(), routes,
    }) + '\n', { mode: 0o400, flag: 'wx' })
    renameSync(staged, path)
  } finally { rmSync(temporary, { recursive: true, force: true }) }
  return routes.length
}
