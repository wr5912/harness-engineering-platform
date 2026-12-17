import { existsSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { readBusinessIdentity } from '../../hep-assets/contracts/business-identity.ts'
import { appliedPlatform, workspaceIdentity } from '../../hep-context/contracts/workspace.ts'

export function workspaceOwnsInstance(assetRoot: string, manifest: Record<string, unknown>): boolean {
  const workspace = workspaceIdentity(assetRoot)
  const initialized = Boolean(appliedPlatform(assetRoot)) || existsSync(join(workspace.root, 'workspace.json'))
  const roots = [workspace.root, ...workspace.legacyRoots]
  const source = readBusinessIdentity(manifest.source_id)
  if (!source) return false
  if (!source.variantId && String(manifest.source_id).includes('/')) return false
  if (manifest.source_ref !== undefined && (typeof manifest.source_ref !== 'string' || !/^git:[a-f0-9]{40}$/.test(manifest.source_ref))) return false
  if (source.variantId && (manifest.source_ref !== undefined && manifest.source_ref !== `git:${source.tag}`
    || manifest.agent_id !== undefined && manifest.agent_id !== source.id)) return false
  if (manifest.workspace_id != null && (!initialized || manifest.workspace_id !== workspace.id)) return false
  return typeof manifest.asset_root === 'string' && isAbsolute(manifest.asset_root) && roots.includes(resolve(manifest.asset_root))
}

export function instanceContainerName(record: Record<string, unknown>, logicalName: string): string {
  const actual = record.container_name ?? logicalName
  if (record.name !== undefined && record.name !== logicalName
      || typeof actual !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(actual)) {
    throw new Error(`实例容器登记无效：${logicalName}`)
  }
  return actual
}
