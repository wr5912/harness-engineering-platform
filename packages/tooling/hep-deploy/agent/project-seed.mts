import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseEnv } from 'node:util'
import { withoutPlatformInjectedModelCredential } from '../../../host/hep-context/contracts/model-credential.ts'
import { mcpConfigurationSchemaVersion } from '@harness-engineering-platform/hep-mcp/configuration-store'
import { readPlatformMcpSharedToken as readMcpSharedToken } from '@harness-engineering-platform/hep-mcp/mcp-configuration-scope'
import { assertStandaloneVersionSupported } from './standalone-source.mts'
import { runtimeSource } from '@harness-engineering-platform/hep-assets/source'
import { workspaceConfigPath } from '../../../host/hep-context/contracts/workspace.ts'
import { bindPublishedMcpConnection } from '@harness-engineering-platform/hep-mcp/connections'
import { mcpConnectionsFromPatches } from '@harness-engineering-platform/hep-mcp/harness-connections'
import { standalonePathsForSource, standaloneSourcePatches } from '../../../runtime/hep-business-runtime/adapter/standalone/source.mts'
import { runningPlatformEntry } from '../../../host/hep-context/contracts/platform-entry.ts'

type ModelProjection = (agentId: string, selection?: { provider: string; model: string; reasoningEffort?: string }, candidatePath?: string) => Promise<{ policy: any; environment: Record<string, string> }>

export function createDeploymentSeed(assetRoot: string, modelProjection: ModelProjection, platformGroupUrl?: (id: string) => string,
  options: { targetEntry?: string; programRoot?: string } = {}) {
  return async (input: { agent_id: string; experiment_id: string }, signal: AbortSignal) => {
    signal.throwIfAborted()
    const source = runtimeSource(assetRoot, input.experiment_id)
    assertStandaloneVersionSupported(source)
    if (source.agent_id !== input.agent_id) throw new Error('所选版本不属于当前智能体')
    const candidate = join(source.repository_root, source.candidate_root)
    const native = standalonePathsForSource(source)
    const environment: Record<string, string> = {}
    const envFile = join(candidate, 'workspace/.env')
    if (!native && existsSync(envFile)) Object.assign(environment, parseEnv(readFileSync(envFile, 'utf8')))
    const ambient = withoutPlatformInjectedModelCredential()
    for (const name of source.optional_env_names ?? []) if (ambient[name] !== undefined) environment[name] = ambient[name]!
    const notices: string[] = []
    let projected: Awaited<ReturnType<ModelProjection>> | undefined
    try {
      projected = await modelProjection(input.agent_id, undefined, join(candidate, '..'))
      Object.assign(environment, projected.environment)
    } catch {
      signal.throwIfAborted()
      notices.push('当前模型连接未能完整导出，可在目标环境通过 ./dsh-dev configure 配置；本地业务 Provider 仍保留。')
    }
    const mcp = mcpConnectionsFromPatches(standaloneSourcePatches(join(candidate, '..'), join(candidate, 'managed'), source.patch, native))
    const target = options.targetEntry
    const separateTarget = target !== undefined && target !== runningPlatformEntry(assetRoot, options.programRoot)
    const groupUrl = target === undefined ? platformGroupUrl : (id: string) => new URL(`mcp/groups/${id}/v2`, target).href
    const sourceUrl = target === undefined ? undefined : (id: string) => new URL(`mcp/servers/${id}/v2`, target).href
    const changedEntry = (previous: string, bound: string) => separateTarget ||
      (target !== undefined && !previous.startsWith('/') && new URL(previous).href !== bound)
    const publishedGroups: typeof mcp.servers = []
    let configureSource = false
    mcp.servers = mcp.servers.map(server => {
      const group = groupUrl ? bindPublishedMcpConnection(server, 'groups', groupUrl) : undefined
      if (group) {
        if (changedEntry(server.url, group.url)) group.headers = []
        if (group.enabled !== false) publishedGroups.push(group)
        return group
      }
      const boundSource = sourceUrl ? bindPublishedMcpConnection(server, 'servers', sourceUrl) : undefined
      if (!boundSource) return server
      if (changedEntry(server.url, boundSource.url)) boundSource.headers = []
      if (boundSource.enabled !== false && !boundSource.headers?.some((header: any) => header.name.toLowerCase() === 'authorization')) configureSource = true
      return boundSource
    })
    let platformToken = ''
    if (separateTarget && (publishedGroups.length || configureSource)) {
      notices.push('已绑定目标平台 MCP 入口，未携带当前平台凭据。请在目标环境配置对应发布凭据。')
    } else if (publishedGroups.length && existsSync(workspaceConfigPath(assetRoot, 'mcp-manager.json'))) {
      if (mcpConfigurationSchemaVersion(workspaceConfigPath(assetRoot, 'mcp-manager.json')) === 2) {
        try { platformToken = readMcpSharedToken(assetRoot) }
        catch { notices.push('平台 MCP 发布凭据不可用，已保留公开连接，安装后可重新配置授权。') }
      } else notices.push('平台 MCP 配置待迁移，未复制旧凭据。已保留公开连接，可在运行 hep mcp migrate 后重新导出授权。')
    }
    if (configureSource && !separateTarget) notices.push('单来源 MCP 入口需要专用发布凭据，请在目标环境配置。')
    for (const server of publishedGroups) {
      if (platformToken && !(server.headers || []).some((header: any) => header.name.toLowerCase() === 'authorization')) {
        server.headers = [...(server.headers || []), { name: 'Authorization', value: `Bearer ${platformToken}` }]
      }
    }
    signal.throwIfAborted()
    return { seed: { agentId: input.agent_id, experimentId: input.experiment_id,
      modelPatch: projected?.policy.patch ?? [], defaultModel: projected?.policy.default, environment, mcp }, notices }
  }
}
