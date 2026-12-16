import { managedRpc } from './managed-rpc.ts'
import { builtinProviderIds, type DispatchSdkPublishedRead, type GatewayProviderRegistration, type InstanceProviderBindings, type ListSdkPublishedTools,
  type ResolveSdkPublishedRead, type SdkMachineRegistration } from '../contracts/contract.ts'
import { createBusinessControlHandler } from '@harness-engineering-platform/hep-business-control/management'
import { getBusinessControl } from '@harness-engineering-platform/hep-business-control/runtime-control'
import { providerKey } from '../contracts/provider-adapter.ts'
import { httpControlProvider, localControlProvider } from '../contracts/provider-factories.ts'
import { createControlProviderRegistry } from './provider-registry.ts'
import { createSdkControlAuthority, resolveRegisteredBindings } from './sdk-authority.ts'
import type { RecoverGatewayInstances } from '../contracts/runtime-address.ts'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@harness-engineering-platform/hep-context'

export const name = 'hep-business-control'
export const inject = ['platformContext', 'platformInstanceDirectory']

const providerFactories = Object.freeze({ httpControlProvider, localControlProvider })

export type BusinessControlProviderService = Pick<ReturnType<typeof createPlatformBusinessControl>,
  'builtinProviderIds' | 'providerFactories' | 'registerIdentityProvider' | 'registerAssessmentProvider' | 'registerPolicyProvider'>

declare module '@deepseek-ai/cordis' {
  interface Context {
    platformBusinessControl: ReturnType<typeof createPlatformBusinessControl>
    platformMcpSdkRead: { resolve: ResolveSdkPublishedRead; dispatch?: DispatchSdkPublishedRead; list?: ListSdkPublishedTools }
    platformInstanceDirectory: { recover: RecoverGatewayInstances
      readSdkMachine?(instanceId: string, operationId: string): Promise<SdkMachineRegistration | undefined>
      readSdkRuntimeImage?(instanceId: string, operationId: string): Promise<string | undefined> }
  }
}

function createPlatformBusinessControl(ctx: Context) {
  const assetRoot = ctx.platformContext.dataRoot
  const authority = getBusinessControl(assetRoot)
  ctx.effect(() => authority.attachGatewayInstanceRecovery(ctx.platformInstanceDirectory.recover), '业务实例目录')
  const providers = createControlProviderRegistry(ctx)
  ctx.effect(() => authority.attachProviders(providers), '业务控制提供方目录')
  const registrations = (): GatewayProviderRegistration[] => (authority.config().gateway as { providerRegistrations?: GatewayProviderRegistration[] } | undefined)?.providerRegistrations ?? []
  const listServices = () => {
    const implementations = new Map(providers.listProviders().map(item => [item.key, item]))
    return registrations().map(item => {
      const key = providerKey(item.kind, item), implementation = implementations.get(key)
      return { id: item.id, kind: item.kind, name: item.name, description: item.description, available: !!implementation,
        providerPluginId: item.providerPluginId ?? implementation?.providerId,
        ...(item.providerMode === undefined ? {} : { providerMode: item.providerMode }), version: implementation?.version ?? item.implementationVersion,
        modes: implementation?.modes ?? [], stages: implementation?.stages ?? [] }
    })
  }
  const lifetime = new AbortController()
  ctx.effect(() => () => lifetime.abort(), 'SDK 机器身份服务')
  const sdkAuthority = createSdkControlAuthority({
    control: authority, providers, lifetime: lifetime.signal,
    read: async (instanceId, operationId) => ctx.get('platformInstanceDirectory')?.readSdkMachine?.(instanceId, operationId),
    publications: () => ctx.get('platformMcpSdkRead'),
  })
  return { ...providers, ...sdkAuthority, builtinProviderIds, providerFactories, authority, listServices,
    resolveBindings: (bindings: InstanceProviderBindings, mode: 'web' | 'sdk' | 'external') => resolveRegisteredBindings(providers, bindings, mode, registrations()),
    management: createBusinessControlHandler(assetRoot, authority, providers.resolve) }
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
