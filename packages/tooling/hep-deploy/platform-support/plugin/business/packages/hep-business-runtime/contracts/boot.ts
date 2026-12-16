import { createRequire } from 'node:module'
import type { InstanceBinding, InstanceProviderBindings } from '@harness-engineering-platform/hep-business-control/contract'
import type { ManagedBinding } from '../../hep-business-control-client/contracts/binding.ts'
export interface BusinessRuntimeConfig {
  assetRoot: string; stateRoot: string; sharedSecretFile?: string; coordinatorOrigin: string
  basePath?: string; workspacePath?: string; presetId?: string; localTools?: string[]; binding: InstanceBinding
  toolControl?: boolean
  nativeMcpGroupIds?: string[]
  compositionResultGroupIds?: string[]
  compositionMcpOnly?: true
  feedbackMode?: boolean
  providerBindingRevision?: string
  access?: { accessMode: 'anonymous' | 'authenticated'; identityMode: 'development' | 'published'; providerBindings?: InstanceProviderBindings }
}
export const businessRuntimeInject = ['webServer', 'remoteAccess', 'tools', 'approval', 'workspaceRegistry', 'fs', 'typert', 'sessions', 'workingDirectory']
export const businessRuntimePackages = {
  host: 'hep-business-runtime', control: 'hep-business-control-client', feedback: 'hep-business-feedback', client: 'hep-business-feedback-client',
} as const
export const nativeBusinessRuntimeEntry = `business/packages/${businessRuntimePackages.host}/lib/index.js`
export function expectedControlBinding(config: BusinessRuntimeConfig): ManagedBinding | undefined {
  if (!config.toolControl && !config.feedbackMode) return undefined
  const require = createRequire(import.meta.url)
  const { managedBinding } = require('../../hep-business-control-client/contracts/binding.ts') as
    typeof import('../../hep-business-control-client/contracts/binding.ts')
  return managedBinding(config.binding, config.providerBindingRevision ?? config.binding.runtimeGeneration,
    config.access?.providerBindings ?? {}, config.toolControl === true)
}
export function createBusinessRuntimePatch(config: BusinessRuntimeConfig, runtimePlugin: string, mcpManagerPlugin?: string, mcpManagerConfig: Record<string, unknown> = {}): unknown[] {
  const binding = expectedControlBinding(config)
  const nativeTail = `${businessRuntimePackages.host}/lib/index.js`
  const native = runtimePlugin.endsWith(`/packages/${nativeTail}`)
  const legacyTail = 'host/dist/runtime.js'
  const packageRoot = native ? runtimePlugin.slice(0, -nativeTail.length) : runtimePlugin.endsWith('/' + legacyTail)
    ? runtimePlugin.slice(0, -legacyTail.length) : runtimePlugin.slice(0, runtimePlugin.lastIndexOf('/') + 1)
  const entry = (role: 'control' | 'feedback' | 'client') => packageRoot + (native
    ? `${businessRuntimePackages[role]}/lib/index.js` : `${role}/dist/runtime.js`)
  const disabled = ['connection', 'authentication-token', 'open-in-app', 'ui-open-in-app', 'ui-agent-preset', 'directory-picker']
  if (mcpManagerPlugin) disabled.push('mcp-manager')
  if (config.compositionMcpOnly) disabled.push('mcp-resources')
  return [...disabled.map(id => ({ id, disabled: true })),
    // 原生连接包向浏览器公布同步配置。隔离其 Host 服务和 HTTP 监听域，业务连接拥有实际路由。
    { insert: [{ id: 'business-client-connection', name: '@deepseek-ai/dsh-client-connection',
      isolate: { connection: true, 'connection.authentication': true, webServer: true } }] },
    ...(binding ? [{ insert: [{ id: businessRuntimePackages.control, name: entry('control'), config: binding }] }] : []),
    { insert: [{ id: businessRuntimePackages.host, name: runtimePlugin, inject: businessRuntimeInject, config }] },
    ...(config.feedbackMode ? [{ insert: [{ id: businessRuntimePackages.feedback, name: entry('feedback') },
      ...(native ? [{ id: businessRuntimePackages.client, name: entry('client') }] : [])] }] : []),
    ...(mcpManagerPlugin ? [{ insert: [{ id: 'business-mcp-manager', name: mcpManagerPlugin, inject: ['businessRuntime'], config: { ...mcpManagerConfig, assetRoot: config.assetRoot } }] }] : [])]
}
