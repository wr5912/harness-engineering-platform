import * as manager from 'harness-mcp-manager-core'
import { readStandaloneConfig } from './config.ts'
import { mountMcpServers } from '../mcp/connections.ts'

export const name = 'standalone-agent'
export const inject = ['tools', 'agents', 'workspaceRegistry']
export const validateConfiguration = manager.validateConfiguration
export const Config = undefined

/** 复用共同 ToolDefinition 与官方 MCP SDK 接入；组合由连接的平台执行。 */
export async function apply(ctx: any, options: { home?: string; root?: string } = {}) {
  const home = options.home || process.env.DSH_HOME || '/var/lib/dsh'
  const config = () => readStandaloneConfig(home)
  const mountServers = (servers: any[]) => {
    const { mcp } = config()
    return mountMcpServers(servers, mcp.groups, mcp.mountServerIds, mcp.mountOverrides)
  }
  manager.apply(ctx, {
    servers: { get: () => config().mcp.servers },
    groups: { get: () => config().mcp.groups },
    sharedToken: { get: () => config().mcp.sharedToken },
    mountServers,
  })
  await ctx.workspaceRegistry.create('/work/harness/workspace', config().agentId)
}
