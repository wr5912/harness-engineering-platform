import { Context } from '@deepseek-ai/cordis'
import { providerKey, type ControlAdapters, type ControlProvider } from '../contracts/provider-adapter.ts'
import type { BusinessProviderKind, ProviderConfig, TrustResult } from '../contracts/contract.ts'
type BoundAdapters = {
  [K in BusinessProviderKind]: (adapter: ControlAdapters[K], active: () => boolean) => ControlAdapters[K]
}

function scopedCall<Input, Result>(active: () => boolean, call: (input: Input, signal: AbortSignal) => Promise<Result>, revoked?: Result) {
  return async (input: Input, signal: AbortSignal) => {
    if (!active()) throw new Error('控制提供方已卸载，请重新解析当前绑定')
    signal.throwIfAborted()
    const pending = call(input, signal)
    if (revoked === undefined) return pending
    const result = await pending
    signal.throwIfAborted()
    return active() ? result : revoked
  }
}

const authenticationUnavailable = { kind: 'unavailable', reason: 'authentication_unavailable' } as const
const identityUnavailable: TrustResult = { kind: 'unknown', reason: 'identity_unavailable' }
const boundAdapters: BoundAdapters = {
  authentication: (adapter, active) => ({ authenticate: scopedCall(active, adapter.authenticate.bind(adapter), authenticationUnavailable),
    ...(adapter.authenticateSdkFixture ? { authenticateSdkFixture: scopedCall(active, adapter.authenticateSdkFixture.bind(adapter), authenticationUnavailable) } : {}),
    ...(adapter.issueSdkMachine ? { issueSdkMachine: scopedCall(active, adapter.issueSdkMachine.bind(adapter), authenticationUnavailable) } : {}) }),
  identityTrust: (adapter, active) => ({ resolve: scopedCall(active, adapter.resolve.bind(adapter), identityUnavailable),
    ...(adapter.resolveSdkFixture ? { resolveSdkFixture: scopedCall(active, adapter.resolveSdkFixture.bind(adapter), identityUnavailable) } : {}),
    ...(adapter.trustSdkMachine ? { trustSdkMachine: scopedCall(active, adapter.trustSdkMachine.bind(adapter), identityUnavailable) } : {}) }),
  riskAssessment: (adapter, active) => ({ assess: scopedCall(active, adapter.assess.bind(adapter)) }),
  accessAuthorization: (adapter, active) => ({ decide: scopedCall(active, adapter.decide.bind(adapter)) }),
}

export function createControlProviderRegistry(host: Context) {
  const scope = Symbol('业务控制目录')
  const entries = new Map<string, ControlProvider<BusinessProviderKind>>()
  function register<K extends BusinessProviderKind>(owner: Context, kind: K, provider: ControlProvider<K>) {
    if (owner[Context.root] !== host[Context.root] || owner.get('platformBusinessControl')?.scope !== scope || !/^hep-[a-z][a-z0-9-]*$/.test(provider.providerId)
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
      const adapter = provider.create(config) as ControlAdapters[K]
      return boundAdapters[kind](adapter, () => entries.get(key) === provider)
    },
  }
}
