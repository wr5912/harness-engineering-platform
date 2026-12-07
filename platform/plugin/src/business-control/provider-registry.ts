import type { Context } from '@deepseek-ai/cordis'
import type { AccessAuthorizationPlugin, BusinessProviderKind, ProviderConfig, RiskAssessmentPlugin, UserAuthenticationPlugin, UserIdentityTrustPlugin } from './contracts.ts'

export interface ControlAdapters {
  authentication: UserAuthenticationPlugin
  identityTrust: UserIdentityTrustPlugin
  riskAssessment: RiskAssessmentPlugin
  accessAuthorization: AccessAuthorizationPlugin
}
export type ControlAdapterFactory<K extends BusinessProviderKind> = (config: ProviderConfig) => ControlAdapters[K]
export interface ControlProvider<K extends BusinessProviderKind> {
  providerId: string
  version: string
  modes: readonly ('web' | 'sdk' | 'external')[]
  stages: readonly ('login' | 'operation' | 'input' | 'publish')[]
  configuration: (value: ProviderConfig) => void
  create: ControlAdapterFactory<K>
}
export interface ControlAdapterResolver {
  resolve<K extends BusinessProviderKind>(kind: K, config: ProviderConfig): ControlAdapters[K]
}
type BoundAdapters = {
  [K in BusinessProviderKind]: (adapter: ControlAdapters[K], active: () => boolean) => ControlAdapters[K]
}

function scopedCall<Input, Result>(active: () => boolean, call: (input: Input, signal: AbortSignal) => Promise<Result>) {
  return async (input: Input, signal: AbortSignal) => {
    if (!active()) throw new Error('控制提供方已卸载，请重新解析当前绑定')
    signal.throwIfAborted()
    return call(input, signal)
  }
}

const boundAdapters: BoundAdapters = {
  authentication: (adapter, active) => ({ authenticate: scopedCall(active, adapter.authenticate.bind(adapter)) }),
  identityTrust: (adapter, active) => ({ resolve: scopedCall(active, adapter.resolve.bind(adapter)) }),
  riskAssessment: (adapter, active) => ({ assess: scopedCall(active, adapter.assess.bind(adapter)) }),
  accessAuthorization: (adapter, active) => ({ decide: scopedCall(active, adapter.decide.bind(adapter)) }),
}

export const httpProviderIds = { authentication: 'hep-identity-http', identityTrust: 'hep-identity-http', riskAssessment: 'hep-assessment-http', accessAuthorization: 'hep-policy-http' } as const

/** 旧登记的 endpoint 明确表示 HTTP；已指定实现的登记必须按原版本解析。 */
export function providerKey(kind: BusinessProviderKind, config: ProviderConfig) {
  return [kind, config.providerPluginId ?? httpProviderIds[kind], config.implementationVersion ?? '1.0.0'].join('/')
}

export function createControlProviderRegistry(host: Context) {
  const scope = Symbol('业务控制目录')
  const entries = new Map<string, ControlProvider<BusinessProviderKind>>()
  function register<K extends BusinessProviderKind>(owner: Context, kind: K, provider: ControlProvider<K>) {
    if (owner.root !== host.root || owner.get('platformBusinessControl')?.scope !== scope || !/^hep-[a-z][a-z0-9-]*$/.test(provider.providerId)
      || !/^\d+\.\d+\.\d+$/.test(provider.version) || !provider.modes.length || !provider.stages.length
      || !provider.modes.every(value => ['web', 'sdk', 'external'].includes(value))
      || !provider.stages.every(value => ['login', 'input', 'operation', 'publish'].includes(value))
      || typeof provider.configuration !== 'function' || typeof provider.create !== 'function') throw new Error('控制提供方身份、作用域或合同无效')
    const key = [kind, provider.providerId, provider.version].join('/')
    if (entries.has(key)) throw new Error('控制提供方的 kind、标识与版本已登记')
    const saved = Object.freeze({ ...provider, modes: Object.freeze([...provider.modes]), stages: Object.freeze([...provider.stages]) })
    entries.set(key, saved)
    const dispose = () => { if (entries.get(key) === saved) entries.delete(key) }
    owner.effect(() => dispose, '撤销本插件的控制提供方登记')
    return dispose
  }
  return {
    scope,
    registerIdentityProvider: <K extends 'authentication' | 'identityTrust'>(owner: Context, kind: K, provider: ControlProvider<K>) => register(owner, kind, provider),
    registerAssessmentProvider: (owner: Context, provider: ControlProvider<'riskAssessment'>) => register(owner, 'riskAssessment', provider),
    registerPolicyProvider: (owner: Context, provider: ControlProvider<'accessAuthorization'>) => register(owner, 'accessAuthorization', provider),
    listProviders: () => [...entries].map(([key, value]) => ({ key, providerId: value.providerId, version: value.version, modes: [...value.modes], stages: [...value.stages] })),
    resolve<K extends BusinessProviderKind>(kind: K, config: ProviderConfig): ControlAdapters[K] {
      const key = providerKey(kind, config)
      const provider = entries.get(key)
      if (!provider) throw new Error('所选控制提供方或指定版本尚未装载')
      provider.configuration(config)
      // key 上的 kind 与登记时工厂的返回类型相同。
      const adapter = provider.create(config) as ControlAdapters[K]
      return boundAdapters[kind](adapter, () => entries.get(key) === provider)
    },
  }
}
