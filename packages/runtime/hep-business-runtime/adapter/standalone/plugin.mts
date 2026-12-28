import * as manager from '@harness-engineering-platform/hep-mcp/client-core'
import { registerGroupServer } from '@harness-engineering-platform/hep-mcp/group-server'
import { readStandaloneConfig } from './config.mts'
import { observeStandalonePluginRelease } from './plugin-observation.mts'
import { mountMcpServers } from '../../../../host/hep-mcp/contracts/connections.ts'

export const name = 'standalone-agent'
export const inject = ['webServer', 'connection', 'tools', 'agents', 'workspaceRegistry']
export const validateConfiguration = manager.validateConfiguration
export const Config = undefined
export { inspectStandalonePluginRelease, waitForStandalonePluginRelease } from './plugin-observation.mts'

export async function apply(ctx: any, options: { home?: string; root?: string } = {}) {
  const home = options.home || process.env.DSH_HOME || '/var/lib/dsh'
  const config = () => readStandaloneConfig(home)
  const groupUrl = (id: string) => new URL(ctx.webServer.publicPath(`/mcp/groups/${id}/v2`), ctx.webServer.getOrigin()).href
  const mountServers = (servers: any[]) => {
    const { mcp } = config()
    return mountMcpServers(servers, mcp.groups, mcp.mountServerIds, mcp.mountOverrides,
      id => ({ url: groupUrl(id), headers: [{ name: 'Authorization', value: `Bearer ${mcp.sharedToken}` }] }))
  }
  manager.apply(ctx, {
    servers: { get: () => config().mcp.servers },
    groups: { get: () => config().mcp.groups },
    sharedToken: { get: () => config().mcp.sharedToken },
    exposeManagementRoutes: false,
    hidePlatformCompositionTools: true,
    mountServers,
    groupUrl,
  }, registerGroupServer)
  await ctx.workspaceRegistry.create(process.env.DSH_WORKSPACE_PATH ?? '/work/harness/workspace', config().agentId)
  observeStandalonePluginRelease(ctx)
}
