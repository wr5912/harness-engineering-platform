import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseEnv } from 'node:util'
import { withoutPlatformInjectedModelCredential } from '../../../host/hep-context/contracts/model-credential.ts'
import { mcpConfigurationSchemaVersion } from '@harness-engineering-platform/hep-mcp/configuration-store'
import { readPlatformMcpSharedToken as readMcpSharedToken } from '@harness-engineering-platform/hep-mcp/mcp-configuration-scope'
import { assertStandaloneVersionSupported, codeOnlyPatch } from './standalone-source.mts'
import { runtimeSource } from '@harness-engineering-platform/hep-assets/source'
import { workspaceConfigPath } from '../../../host/hep-context/contracts/workspace.ts'
import { bindPublishedMcpConnection } from '@harness-engineering-platform/hep-mcp/connections'
import { mcpConnectionsFromPatches } from '@harness-engineering-platform/hep-mcp/harness-connections'
import { standalonePathsForSource, standaloneSourcePatches } from '../../../runtime/hep-business-runtime/adapter/standalone/source.mts'
import { runningPlatformEntry } from '../../../host/hep-context/contracts/platform-entry.ts'

type ModelProjection = (agentId: string, selection?: { provider: string; model: string; reasoningEffort?: string }, candidatePath?: string) => Promise<{ policy: any; environment: Record<string, string> }>

async function projectModel(code: ReturnType<typeof assertStandaloneVersionSupported>, agentId: string, candidate: string,
  modelProjection: ModelProjection, environment: Record<string, string>, notices: string[], signal: AbortSignal) {
  let projected: Awaited<ReturnType<ModelProjection>> | undefined
  try {
    projected = code ? { policy: { default: code, patch: codeOnlyPatch(code) }, environment: {} }
      : await modelProjection(agentId, undefined, join(candidate, '..'))
    Object.assign(environment, projected.environment)
  } catch {
    signal.throwIfAborted()
    notices.push('当前模型连接未能完整导出，可在目标环境通过 ./dsh-dev configure 配置；本地业务 Provider 仍保留。')
  }
  return projected
}

type Connections = ReturnType<typeof mcpConnectionsFromPatches>

function seedToken(assetRoot: string, separate: boolean, groups: number, needsSourceToken: boolean, notices: string[]): string {
  if (separate) {
    if (groups || needsSourceToken) notices.push('已绑定目标平台 MCP 入口，未携带当前平台凭据。请在目标环境配置对应发布凭据。')
    return ''
  }
  if (!groups) return ''
  const configuration = workspaceConfigPath(assetRoot, 'mcp-manager.json')
  if (!existsSync(configuration)) return ''
  if (mcpConfigurationSchemaVersion(configuration) !== 2) {
    notices.push('平台 MCP 配置待迁移，未复制旧凭据。已保留公开连接，可在运行 hep mcp migrate 后重新导出授权。')
    return ''
  }
  try { return readMcpSharedToken(assetRoot) }
  catch {
    notices.push('平台 MCP 发布凭据不可用，安装后可重新配置授权。')
    return ''
  }
}

function authorizationHeader(server: Connections['servers'][number]) {
  const headers: unknown = server.headers
  return Array.isArray(headers) && headers.some(header =>
    typeof header?.name === 'string' && header.name.toLowerCase() === 'authorization')
}

function projectMcpConnections(mcp: Connections, groupUrl?: (id: string) => string, sourceUrl?: (id: string) => string,
  hasChanged = (_previous: string, _current: string) => false) {
  const groups: Connections['servers'] = []
  let configureSource = false
  mcp.servers = mcp.servers.map(server => {
    const group = groupUrl && bindPublishedMcpConnection(server, 'groups', groupUrl)
    if (group) {
      if (hasChanged(server.url, group.url)) group.headers = []
      if (group.enabled !== false) groups.push(group)
      return group
    }
    const source = sourceUrl && bindPublishedMcpConnection(server, 'servers', sourceUrl)
    if (!source) return server
    if (hasChanged(server.url, source.url)) source.headers = []
    if (source.enabled !== false && !authorizationHeader(source)) configureSource = true
    return source
  })
  return { groups, configureSource }
}

function addGroupAuthorization(groups: Connections['servers'], token: string) {
  if (!token) return
  for (const server of groups) {
    if (authorizationHeader(server)) continue
    server.headers = [...(server.headers || []), { name: 'Authorization', value: `Bearer ${token}` }]
  }
}

function bindSeedMcp(mcp: Connections, assetRoot: string, programRoot: string | undefined,
  target: string | undefined, platformGroupUrl: ((id: string) => string) | undefined, notices: string[]) {
  const separateTarget = target !== undefined && target !== runningPlatformEntry(assetRoot, programRoot)
  const groupUrl = target === undefined ? platformGroupUrl : (id: string) => new URL(`mcp/groups/${id}/v2`, target).href
  const sourceUrl = target === undefined ? undefined : (id: string) => new URL(`mcp/servers/${id}/v2`, target).href
  const changedEntry = (previous: string, bound: string) => separateTarget ||
    (target !== undefined && !previous.startsWith('/') && new URL(previous).href !== bound)
  const { groups, configureSource } = projectMcpConnections(mcp, groupUrl, sourceUrl, changedEntry)
  const platformToken = seedToken(assetRoot, separateTarget, groups.length, configureSource, notices)
  if (configureSource && !separateTarget) notices.push('单来源 MCP 入口需要专用发布凭据，请在目标环境配置。')
  addGroupAuthorization(groups, platformToken)
}

export function createDeploymentSeed(assetRoot: string, modelProjection: ModelProjection, platformGroupUrl?: (id: string) => string,
  options: { targetEntry?: string; programRoot?: string } = {}) {
  return async (input: { agent_id: string; experiment_id: string }, signal: AbortSignal) => {
    signal.throwIfAborted()
    const source = runtimeSource(assetRoot, input.experiment_id)
    const code = assertStandaloneVersionSupported(source)
    if (source.agent_id !== input.agent_id) throw new Error('所选版本不属于当前智能体')
    const candidate = join(source.repository_root, source.candidate_root)
    const native = standalonePathsForSource(source)
    const environment: Record<string, string> = {}
    const envFile = join(candidate, 'workspace/.env')
    if (!native && existsSync(envFile)) Object.assign(environment, parseEnv(readFileSync(envFile, 'utf8')))
    const ambient = withoutPlatformInjectedModelCredential()
    for (const name of source.optional_env_names ?? []) if (ambient[name] !== undefined) environment[name] = ambient[name]!
    const notices: string[] = []
    const projected = await projectModel(code, input.agent_id, candidate, modelProjection, environment, notices, signal)
    const mcp = mcpConnectionsFromPatches(standaloneSourcePatches(join(candidate, '..'), join(candidate, 'managed'), source.patch, native))
    bindSeedMcp(mcp, assetRoot, options.programRoot, options.targetEntry, platformGroupUrl, notices)
    signal.throwIfAborted()
    return { seed: { agentId: input.agent_id, experimentId: input.experiment_id,
      modelPatch: projected?.policy.patch ?? [], defaultModel: projected?.policy.default, environment, mcp }, notices }
  }
}
