import { closeSync, constants, fstatSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { dirname } from 'node:path'
import { loadEnvironment } from '../env/config.mts'
import { defaultProgramRoot, workspaceLocalPath } from '../paths.mts'
import { workspaceIdentity } from '../plugin/src/workspace.ts'
import type { McpConfiguration } from '../plugin/src/mcp/store.ts'

export type McpCredentialProjection = Pick<McpConfiguration, 'servers' | 'sharedToken'> & { revision: string }

export function mcpRegistryEnabled(program = defaultProgramRoot()) {
  return loadEnvironment({ root: program }).HEP_MCP_PG_ENABLED.value === true
}

export function mcpAuthorityProjectionPath(root: string) {
  return workspaceLocalPath(root, 'cache', 'mcp-authority.json')
}

export function readMcpAuthorityProjection(root: string): McpCredentialProjection {
  let descriptor: number | undefined
  try {
    descriptor = openSync(mcpAuthorityProjectionPath(root), constants.O_RDONLY | constants.O_NOFOLLOW)
    const stat = fstatSync(descriptor)
    if (!stat.isFile() || stat.mode & 0o077 || stat.uid !== process.getuid?.()) throw new Error()
    const data = JSON.parse(readFileSync(descriptor, 'utf8'))
    if (data.schemaVersion !== 1 || data.workspaceId !== workspaceIdentity(root).id || !/^[a-f0-9]{64}$/.test(data.revision)
      || !Array.isArray(data.servers) || typeof data.sharedToken !== 'string') throw new Error()
    return { revision: data.revision, servers: data.servers, sharedToken: data.sharedToken }
  } catch {
    throw new Error('PostgreSQL MCP 投影缺失或无效，请刷新该工作区的 MCP 登记')
  } finally { if (descriptor !== undefined) closeSync(descriptor) }
}

export function writeMcpAuthorityProjection(root: string, data: McpCredentialProjection) {
  const path = mcpAuthorityProjectionPath(root)
  const directory = dirname(path)
  mkdirSync(directory, { mode: 0o700, recursive: true })
  const temporary = path + '.' + randomUUID()
  const descriptor = openSync(temporary, 'wx', 0o600)
  try {
    try {
      const value = { schemaVersion: 1, workspaceId: workspaceIdentity(root).id, ...data }
      writeFileSync(descriptor, JSON.stringify(value) + '\n')
      fsyncSync(descriptor)
    } finally { closeSync(descriptor) }
    renameSync(temporary, path)
  } catch (error) {
    try { unlinkSync(temporary) } catch (cleanup) { if ((cleanup as NodeJS.ErrnoException).code !== 'ENOENT') throw cleanup }
    throw error
  }
}
