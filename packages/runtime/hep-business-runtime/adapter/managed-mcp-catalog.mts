import { createHash } from 'node:crypto'
import { lstatSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { directoryAt, ensureDirectory, requirePlatformLayout } from '../../../host/hep-context/contracts/directory-layout.ts'
import { writeMigrationFile } from '../../../host/hep-context/contracts/migration-file.ts'
import { workspaceScratchDirectory } from '../../../host/hep-context/contracts/paths.ts'
import type { McpConfiguration } from '../../../host/hep-mcp/contracts/configuration-shape.ts'

const digest = (value: Buffer | string) => createHash('sha256').update(value).digest('hex')
const revisionPattern = /^[a-f0-9]{64}$/
const identifier = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/

function catalogPath(dataRoot: string, name: string, revision: string) {
  if (!identifier.test(name) || !revisionPattern.test(revision)) throw new Error('实例 MCP 投影的身份或修订无效')
  return join(dataRoot, '.hep/state/mcp/runtime', name, revision, 'manager.json')
}

export function verifyManagedMcpCatalog(program: string, dataRoot: string, name: string, revision: string) {
  const root = requirePlatformLayout(program, dataRoot)
  const path = catalogPath(dataRoot, name, revision)
  if (!directoryAt(root, relative(root, dirname(path)))) throw new Error('实例绑定的 MCP 投影目录缺失')
  const info = lstatSync(path, { throwIfNoEntry: false })
  if (!info?.isFile() || info.nlink !== 1 || digest(readFileSync(path)) !== revision) {
    throw new Error('实例绑定的 MCP 投影缺失或摘要不符')
  }
  return path
}

export function scopedManagedMcpCatalog({ program, dataRoot, name, catalog, selected, unrestricted, materialize }: {
  program: string; dataRoot: string; name: string; catalog: McpConfiguration;
  selected: Iterable<string>; unrestricted: boolean; materialize: boolean
}) {
  const selectedIds = new Set(selected)
  const groups = catalog.groups.filter(group => selectedIds.has(group.id))
  for (const group of groups) for (const member of group.members) selectedIds.add(member.serverId)
  const servers = catalog.servers.filter(server => selectedIds.has(server.id) && server.enabled !== false)
    .map(({ id, enabled, tools, specUrl, url }) => ({ id, enabled, tools, specUrl, url }))
  const document = JSON.stringify({ schemaVersion: 'runtime', servers, groups,
    publicationAuth: { bearerToken: unrestricted ? catalog.sharedToken : '' } }) + '\n'
  const revision = digest(document), path = catalogPath(dataRoot, name, revision)
  if (!materialize) return { path, revision }
  const root = requirePlatformLayout(program, dataRoot)
  ensureDirectory(root, relative(root, dirname(path)))
  if (!lstatSync(path, { throwIfNoEntry: false })) {
    const stage = mkdtempSync(join(workspaceScratchDirectory(dataRoot, 'work'), 'operation-mcp-runtime-'))
    const owner = unrestricted && process.geteuid?.() === 0 ? { uid: 1000, gid: 1000 } : undefined
    try { writeMigrationFile(path, document, unrestricted ? 0o600 : 0o644, true, undefined, owner, stage) }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
    finally { rmSync(stage, { recursive: true, force: true }) }
  }
  verifyManagedMcpCatalog(program, dataRoot, name, revision)
  return { path, revision }
}
