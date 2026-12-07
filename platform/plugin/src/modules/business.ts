import { businessProviderBindingDigest } from '../business-control/configuration.ts'
import type { GatewayProviderRegistration, InstanceProviderBindings } from '../business-control/contracts.ts'
import { providerKey } from '../business-control/provider-registry.ts'
import type { Context } from '@deepseek-ai/cordis'
import { createBusinessControlHandler } from '../business-control/management.ts'
import { getBusinessControl } from '../business-control/core.ts'
import { createControlProviderRegistry } from '../business-control/provider-registry.ts'
import type {} from '../plugins/context.ts'
import { managedRpc } from './rpc.ts'

export const name = 'hep-business-control'
export const inject = ['platformContext']

declare module '@deepseek-ai/cordis' {
  interface Context { platformBusinessControl: ReturnType<typeof createPlatformBusinessControl> }
}

function createPlatformBusinessControl(ctx: Context) {
  const assetRoot = ctx.platformContext.dataRoot
  const authority = getBusinessControl(assetRoot)
  const providers = createControlProviderRegistry(ctx)
  ctx.effect(() => authority.attachProviders(providers), '业务控制提供方目录')
  const registrations = (): GatewayProviderRegistration[] => (authority.config().gateway as { providerRegistrations?: GatewayProviderRegistration[] } | undefined)?.providerRegistrations ?? []
  const listServices = () => {
    const implementations = new Map(providers.listProviders().map(item => [item.key, item]))
    return registrations().map(item => {
      const key = providerKey(item.kind, item), implementation = implementations.get(key)
      return { id: item.id, kind: item.kind, name: item.name, description: item.description, available: !!implementation,
        providerPluginId: implementation?.providerId ?? item.providerPluginId, version: implementation?.version ?? item.implementationVersion,
        modes: implementation?.modes ?? [], stages: implementation?.stages ?? [] }
    })
  }
  const resolveBindings = (bindings: InstanceProviderBindings, mode: 'web' | 'sdk' | 'external') => {
    const rows = registrations(), digest = businessProviderBindingDigest(bindings, rows)
    const implementations = new Map(providers.listProviders().map(item => [item.key, item]))
    for (const row of rows.filter(item => bindings[item.kind] === item.id)) {
      const selected = implementations.get(providerKey(row.kind, row))
      if (!selected?.modes.includes(mode)) throw new Error('所选提供方未装载或不支持当前运行方式：' + row.id)
      providers.resolve(row.kind, row)
    }
    return digest
  }
  return { ...providers, authority, listServices, resolveBindings, management: createBusinessControlHandler(assetRoot, authority, providers.resolve) }
}

export function apply(ctx: Context) {
  const control = createPlatformBusinessControl(ctx)
  ctx.provide('platformBusinessControl', control)
  ctx.inject(['platformWeb'], child => {
    const { assetRoot, notify } = child.platformWeb
    child.platformWeb.register(child, 'control', managedRpc(assetRoot, notify, 'mcp', (endpoint, payload, signal, peer) =>
      control.management(endpoint.slice('control/'.length), payload, signal, peer)))
  })
}
