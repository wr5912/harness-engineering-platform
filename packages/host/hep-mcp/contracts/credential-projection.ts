import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { hostname } from 'node:os'
import { dirname } from 'node:path'
import { loadEnvironment } from '@harness-engineering-platform/hep-context/environment'
import { defaultProgramRoot, workspaceLocalPath } from '@harness-engineering-platform/hep-context/paths'
import { workspaceIdentity } from '@harness-engineering-platform/hep-context/workspace'
import type { McpCredentialProjection } from './configuration-shape.ts'

export function mcpRegistryEnabled(program = defaultProgramRoot()) {
  return loadEnvironment({ root: program }).HEP_MCP_PG_ENABLED.value === true
}

export function mcpAuthorityProjectionPath(root: string) {
  return workspaceLocalPath(root, 'cache', 'mcp-authority.json')
}

export function invalidateMcpAuthorityProjection(root: string) {
  try { unlinkSync(mcpAuthorityProjectionPath(root)) }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
}

export function readMcpAuthorityProjection(root: string): McpCredentialProjection {
  let descriptor: number | undefined
  try {
    const path = mcpAuthorityProjectionPath(root)
    if (![workspaceLocalPath(root), dirname(path)].every(part => lstatSync(part).isDirectory())) throw new Error()
    descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
    const stat = fstatSync(descriptor)
    if (!stat.isFile() || stat.mode & 0o077 || stat.uid !== process.getuid?.()) throw new Error()
    const data = JSON.parse(readFileSync(descriptor, 'utf8'))
    const workspace = workspaceIdentity(root)
    if (data.schemaVersion !== 2 || data.workspaceId !== workspace.id || data.root !== workspace.root || data.host !== hostname()
      || !/^[a-f0-9]{64}$/.test(data.revision)
      || !Array.isArray(data.servers) || typeof data.sharedToken !== 'string') throw new Error()
    return { revision: data.revision, servers: data.servers, sharedToken: data.sharedToken,
      ...(data.sourceTokenDigests ? { sourceTokenDigests: data.sourceTokenDigests } : {}) }
  } catch {
    throw new Error('PostgreSQL MCP 投影缺失或无效，请刷新该工作区的 MCP 登记')
  } finally { if (descriptor !== undefined) closeSync(descriptor) }
}

export function writeMcpAuthorityProjection(root: string, data: McpCredentialProjection) {
  const path = mcpAuthorityProjectionPath(root)
  const directory = dirname(path)
  mkdirSync(directory, { mode: 0o700, recursive: true })
  if (![workspaceLocalPath(root), directory].every(part => lstatSync(part).isDirectory())) throw new Error('MCP 登记投影目录必须为当前工作区内的实体目录')
  const temporary = path + '.' + randomUUID()
  const descriptor = openSync(temporary, 'wx', 0o600)
  try {
    try {
      const workspace = workspaceIdentity(root)
      const value = { schemaVersion: 2, workspaceId: workspace.id, root: workspace.root, host: hostname(), ...data }
      writeFileSync(descriptor, JSON.stringify(value) + '\n')
      fsyncSync(descriptor)
    } finally { closeSync(descriptor) }
    renameSync(temporary, path)
  } catch (error) {
    try { unlinkSync(temporary) } catch (cleanup) { if ((cleanup as NodeJS.ErrnoException).code !== 'ENOENT') throw cleanup }
    throw error
  }
}
