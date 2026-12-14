import type { InstanceBinding, InstanceProviderBindings } from './contracts.ts'
export interface BusinessRuntimeConfig {
  assetRoot: string; stateRoot: string; sharedSecretFile?: string; coordinatorOrigin: string
  basePath?: string; workspacePath?: string; presetId?: string; localTools?: string[]; binding: InstanceBinding
  feedbackMode?: boolean
  providerBindingRevision?: string
  access?: { accessMode: 'anonymous' | 'authenticated'; identityMode: 'development' | 'published'; providerBindings?: InstanceProviderBindings }
}
export const businessRuntimeInject = ['webServer', 'remoteAccess', 'tools', 'approval', 'workspaceRegistry', 'fs', 'typert', 'sessions', 'workingDirectory']
/** 独立业务 Profile 保留 HOME；原生工具启停由业务来源决定。 */
export function createBusinessRuntimePatch(config: BusinessRuntimeConfig, runtimePlugin: string, mcpManagerPlugin?: string, mcpManagerConfig: Record<string, unknown> = {}): unknown[] {
  const disabled = ['connection', 'authentication-token', 'open-in-app', 'ui-open-in-app', 'ui-agent-preset', 'directory-picker']
  if (mcpManagerPlugin) disabled.push('mcp-manager')
  return [...disabled.map(id => ({ id, disabled: true })),
    // DSH 浏览器模块扫描接受包根或文件路径。挂载原生 Node 客户端入口，让扫描找到所属包，同时隔离惰性 ClientHandle。
    { insert: [{ id: 'business-client-connection', name: '/opt/dsh/packages/client/connection/lib/client.node.js', isolate: { connection: true } }] },
    { insert: [{ id: 'business-runtime', name: runtimePlugin, inject: businessRuntimeInject, config }] },
    ...(config.feedbackMode ? [{ insert: [{ id: 'business-feedback', name: runtimePlugin.slice(0, runtimePlugin.lastIndexOf('/') + 1) + 'feedback/index.mjs' }] }] : []),
    ...(mcpManagerPlugin ? [{ insert: [{ id: 'business-mcp-manager', name: mcpManagerPlugin, inject: ['businessRuntime'], config: { ...mcpManagerConfig, assetRoot: config.assetRoot } }] }] : [])]
}
