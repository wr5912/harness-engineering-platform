import * as manager from 'harness-mcp-client-core'
import { registerGroupServer } from 'harness-mcp-group-server'
import { readStandaloneConfig } from './config.ts'
import { mountMcpServers } from '../mcp/connections.ts'

export const name = 'standalone-agent'
export const inject = ['webServer', 'connection', 'tools', 'agents', 'workspaceRegistry']
export const validateConfiguration = manager.validateConfiguration
export const Config = undefined

/** 复用共同 ToolDefinition 与官方 MCP SDK 接入；组合由连接的平台执行。 */
export async function apply(ctx: any, options: { home?: string; root?: string } = {}) {
  const home = options.home || process.env.DSH_HOME || '/var/lib/dsh'
  const config = () => readStandaloneConfig(home)
  const groupUrl = (id: string) => new URL(ctx.webServer.publicPath(`/mcp/groups/${id}/v2`), ctx.webServer.getOrigin()).href
  // 原生客户端分组只聚合远端连接；不包含平台组合目录或执行器。
  const mountServers = (servers: any[]) => {
    const { mcp } = config()
    return mountMcpServers(servers, mcp.groups, mcp.mountServerIds, mcp.mountOverrides,
      id => ({ url: groupUrl(id), headers: [{ name: 'Authorization', value: `Bearer ${mcp.sharedToken}` }] }))
  }
  manager.apply(ctx, {
    servers: { get: () => config().mcp.servers },
    groups: { get: () => config().mcp.groups },
    sharedToken: { get: () => config().mcp.sharedToken },
    mountServers,
    groupUrl,
  }, registerGroupServer)
  await ctx.workspaceRegistry.create(process.env.DSH_WORKSPACE_PATH ?? '/work/harness/workspace', config().agentId)
}
