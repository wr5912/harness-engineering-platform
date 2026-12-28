import { businessProviderBindingDigest } from '../contracts/configuration.ts'
import type { GatewayProviderRegistration, InstanceProviderBindings } from '../contracts/contract.ts'
import { providerKey } from '../contracts/provider-adapter.ts'
import type { createControlProviderRegistry } from './provider-registry.ts'
import { createSdkActionAuthority } from './sdk-action-policy.ts'
import { createSdkMachineIdentityAuthority } from './sdk-machine-identity.ts'

export { httpControlProvider, localControlProvider } from '../contracts/provider-factories.ts'
export { createControlProviderRegistry } from './provider-registry.ts'

type RegisteredProviders = Pick<ReturnType<typeof createControlProviderRegistry>, 'listProviders' | 'resolve'>
type SdkAuthorityDependencies = Pick<Parameters<typeof createSdkActionAuthority>[0], 'control' | 'read' | 'publications' | 'lifetime'> & {
  providers: RegisteredProviders
}

export function resolveRegisteredBindings(providers: RegisteredProviders, bindings: InstanceProviderBindings, mode: 'web' | 'sdk' | 'external',
  rows: GatewayProviderRegistration[]) {
  const digest = businessProviderBindingDigest(bindings, rows)
  const implementations = new Map(providers.listProviders().map(item => [item.key, item]))
  for (const row of rows.filter(item => bindings[item.kind] === item.id)) {
    const selected = implementations.get(providerKey(row.kind, row))
    if (!selected?.modes.includes(mode)) throw new Error('所选提供方未装载或不支持当前运行方式：' + row.id)
    providers.resolve(row.kind, row)
  }
  return digest
}

export function createSdkControlAuthority({ control, read, providers, publications, lifetime }: SdkAuthorityDependencies) {
  const owner = {
    read, config: () => control.config(), resolve: providers.resolve, lifetime,
    revision: (bindings: InstanceProviderBindings, rows: GatewayProviderRegistration[]) => resolveRegisteredBindings(providers, bindings, 'sdk', rows),
  }
  const identity = createSdkMachineIdentityAuthority(owner)
  const actions = createSdkActionAuthority({
    ...owner, control, verify: identity.verifySdkMachineIdentity, publications,
    supports(row, stage) {
      const selected = providers.listProviders().find(provider => provider.key === providerKey(row.kind, row))
      return Boolean(selected?.modes.includes('sdk') && selected.stages.includes(stage))
    },
  })
  return { ...identity, ...actions }
}
