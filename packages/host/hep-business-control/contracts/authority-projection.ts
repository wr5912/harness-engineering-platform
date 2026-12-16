import { lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { dirname, join } from 'node:path'
import { workspaceLocalPath, workspaceScratchDirectory } from '@harness-engineering-platform/hep-context/paths'
import { workspaceIdentity } from '@harness-engineering-platform/hep-context/workspace'
import type { Restriction, SessionBinding } from './contract.ts'

export interface BusinessAuthoritySnapshot {
  restrictionVersion: number
  sessions: SessionBinding[]
  restrictions: Restriction[]
}

function authorityPath(assetRoot: string) {
  return workspaceLocalPath(assetRoot, 'platform-service', 'business-control.cache.json')
}

function binding(assetRoot: string) {
  const { id, root } = workspaceIdentity(assetRoot)
  return { id, root, host: hostname() }
}

export function readBusinessAuthorityProjection(assetRoot: string): BusinessAuthoritySnapshot | undefined {
  const path = authorityPath(assetRoot)
  try {
    const stat = lstatSync(path)
    if (!stat.isFile() || stat.mode & 0o277) return
    const { schema, cache, workspace, value } = JSON.parse(readFileSync(path, 'utf8'))
    const expected = binding(assetRoot)
    if (schema !== 1 || cache !== true || workspace?.id !== expected.id || workspace?.root !== expected.root
      || workspace?.host !== expected.host || !Number.isSafeInteger(value?.restrictionVersion)
      || value.restrictionVersion < 0 || !Array.isArray(value.sessions) || !Array.isArray(value.restrictions)) return
    return value
  } catch { return }
}

export function invalidateBusinessAuthorityProjection(assetRoot: string) {
  rmSync(authorityPath(assetRoot), { force: true })
}

export function writeBusinessAuthorityProjection(assetRoot: string, value: BusinessAuthoritySnapshot) {
  const path = authorityPath(assetRoot)
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const temporary = mkdtempSync(join(workspaceScratchDirectory(assetRoot, 'work'), 'operation-business-projection-'))
  const staged = join(temporary, 'business-control.cache.json')
  try {
    const report = { schema: 1, cache: true, generatedAt: new Date().toISOString(), workspace: binding(assetRoot), value }
    writeFileSync(staged, JSON.stringify(report) + '\n', { mode: 0o400, flag: 'wx' })
    renameSync(staged, path)
  } finally { rmSync(temporary, { recursive: true, force: true }) }
}
