import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseEnv } from 'node:util'
import { withoutPlatformInjectedModelCredential } from '../../env/model-credential.mts'
import { harnessModelPatch } from '../../plugin/src/standalone/connections.ts'
import { bindPlatformGroupConnection, isPlatformGroupReference, mcpConnectionsFromPatches } from '../../plugin/src/mcp/connections.ts'
import { nativeStandalonePaths, standaloneSourcePatches } from '../../plugin/src/standalone/source.ts'
import type { AgentSeed, AgentSourceSnapshot } from './types.mts'

function readWorkspaceEnvironment(candidate: string, native: boolean) {
  const file = join(candidate, 'dsh/workspace/.env')
  if (native || !existsSync(file)) return {}
  try {
    return Object.fromEntries(Object.entries(parseEnv(readFileSync(file, 'utf8')))
      .filter((entry): entry is [string, string] => typeof entry[1] === 'string'))
  } catch { throw new Error('业务工作区 .env 无法解析，请检查文件格式') }
}

/** 只读取所选业务工作区的声明环境，不求值 .env，不转发整个开发进程环境。 */
export function agentSeed(snapshot: AgentSourceSnapshot, supplied: AgentSeed = {}, runtimeEnvironment: Record<string, string> = {},
  groupUrl?: (id: string) => string): AgentSeed {
  const native = snapshot.source.harness_schema_version === '2.0' ? nativeStandalonePaths(snapshot.source.profile) : undefined
  const local = readWorkspaceEnvironment(snapshot.candidate, Boolean(native))
  const ambient = withoutPlatformInjectedModelCredential()
  const declared = Object.fromEntries((snapshot.source.optional_env_names ?? []).filter((name: string) => ambient[name] !== undefined).map((name: string) => [name, ambient[name]!]))
  const persistent = Object.fromEntries(Object.entries(runtimeEnvironment).filter(([name]) => snapshot.source.optional_env_names?.includes(name)))
  const environment = { ...snapshot.source.environment_defaults, ...declared, ...local, ...persistent, ...(supplied.environment ?? {}) }
  if (Object.keys(environment).some(name => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) || Object.values(environment).some(value => typeof value !== 'string' || value.includes('\0'))) throw new Error('业务环境配置包含无效名称或值')
  const { compositions: _compositions, extensions: _extensions, fixedBindings: _fixedBindings, ...client } = supplied
  const patches = standaloneSourcePatches(snapshot.candidate, join(snapshot.candidate, 'dsh/managed'), snapshot.source.patch, native)
  const connections = mcpConnectionsFromPatches(patches)
  const modelPatch = harnessModelPatch(patches)
  for (const row of supplied.modelPatch ?? []) {
    const index = modelPatch.findIndex(current => current.id && current.id === (row as any)?.id)
    if (index >= 0) modelPatch[index] = row
    else modelPatch.push(row)
  }
  if (supplied.defaultModel) {
    const index = modelPatch.findIndex(row => row.id === 'agent-default-model')
    const row = { id: 'agent-default-model', config: supplied.defaultModel }
    if (index >= 0) modelPatch[index] = row
    else modelPatch.push(row)
  }
  const explicit = supplied.mcp?.servers
  const nativeServers = explicit ? connections.servers.filter(server => isPlatformGroupReference(server) && !explicit.some(current => current.id === server.id)) : connections.servers
  // --seed-file 的地址属于调用方；只从 Harness 补齐尚未指定的分组引用。
  const servers = [...(explicit ?? []), ...nativeServers].map(server => {
    if (!isPlatformGroupReference(server)) return server
    if (!groupUrl) throw new Error(`MCP 分组 ${server.id} 尚未绑定平台入口`)
    return bindPlatformGroupConnection(server, groupUrl)
  })
  return { ...client, modelPatch, mcp: { ...supplied.mcp, servers, groups: supplied.mcp?.groups ?? connections.groups }, environment }
}
