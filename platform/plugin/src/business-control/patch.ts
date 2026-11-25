import type { InstanceBinding, InstanceProviderBindings } from './contracts.ts'
export interface BusinessRuntimeConfig {
  assetRoot: string; stateRoot: string; sharedSecretFile?: string; coordinatorOrigin: string
  basePath?: string; workspacePath?: string; presetId?: string; localTools?: string[]; binding: InstanceBinding
  feedbackMode?: boolean
  access?: { accessMode: 'anonymous' | 'authenticated'; identityMode: 'development' | 'published'; providerBindings?: InstanceProviderBindings }
}
/** 独立业务 Profile 保留 HOME；原生工具启停由业务来源决定。 */
export function createBusinessRuntimePatch(config: BusinessRuntimeConfig, runtimePlugin: string, mcpManagerPlugin?: string, mcpManagerConfig: Record<string, unknown> = {}): unknown[] {
  const disabled = ['connection', 'open-in-app', 'ui-open-in-app', 'ui-agent-preset', 'directory-picker']
  if (mcpManagerPlugin) disabled.push('mcp-manager')
  return [...disabled.map(id => ({ id, disabled: true })),
    // 装载原生Node客户端面以保留真实浏览器模块；独立realm只容纳惰性ClientHandle，不创建默认owner Host。
    { insert: [{ id: 'business-client-connection', name: '@deepseek-ai/dsh-client-connection/client', isolate: { connection: true } }] },
    { insert: [{ id: 'business-runtime', name: runtimePlugin, inject: ['webServer', 'remoteAccess', 'tools', 'approval', 'workspaceRegistry'], config }] },
    ...(config.feedbackMode ? [{ insert: [{ id: 'business-feedback', name: runtimePlugin.slice(0, runtimePlugin.lastIndexOf('/') + 1) + 'feedback/index.mjs' }] }] : []),
    ...(mcpManagerPlugin ? [{ insert: [{ id: 'business-mcp-manager', name: mcpManagerPlugin, inject: ['businessRuntime'], config: { ...mcpManagerConfig, assetRoot: config.assetRoot } }] }] : [])]
}
