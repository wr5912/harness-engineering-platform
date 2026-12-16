import { isAbsolute, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import type { Context as DshContext } from '@deepseek-ai/cordis'
import type { managedBinding, standaloneBinding } from '@harness-engineering-platform/hep-business-control-client/binding'
import type { createControlClient } from '@harness-engineering-platform/hep-business-control-client/core'
import type { bindPtcRootRegistry, installDispatchControl } from '@harness-engineering-platform/hep-business-control-client/dsh-adapter'
import { acknowledgeSdkControl, bootstrapSdkControl } from './sdk-control-client.mts'
import type { SdkControlProfile } from './sdk-control-profile.mts'
import { installSdkNativeTools } from './sdk-native-tools.mts'
import { installSdkTextModelGuard, type SdkNativeModelGate } from './sdk-text-model-guard.mts'

export const name = 'harness-sdk-business-control'
export const inject = ['tools', 'llm']

type Context = Parameters<typeof installDispatchControl>[0] & {
  tools: Pick<DshContext['tools'], 'setRoot'>
  effect(register: () => () => void | Promise<void>): unknown
  provide(key: 'sdkBusinessControlReady', value: { bindingDigest: string }): void
}

function modelGate(current: () => Awaited<ReturnType<typeof installSdkNativeTools>> | undefined): SdkNativeModelGate {
  const requireGate = () => {
    const live = current()
    if (!live) throw new Error('SDK 原生工具尚未完成启动')
    return live.model
  }
  return {
    isLoopRequest: request => requireGate().isLoopRequest(request),
    createAssembler: () => requireGate().createAssembler(),
    toolSchemas: sessionId => requireGate().toolSchemas(sessionId),
    acceptCalls: (sessionId, calls) => requireGate().acceptCalls(sessionId, calls),
    toolResult: (sessionId, callId) => requireGate().toolResult(sessionId, callId),
  }
}

export async function apply(ctx: Context, config: SdkControlProfile) {
  if (typeof config?.controlRoot !== 'string' || !isAbsolute(config.controlRoot)) throw new Error('SDK 受控运行时入口无效')
  const lifetime = new AbortController()
  let client: ReturnType<typeof createControlClient> | undefined, removeDispatch: (() => void) | undefined
  let removeRoot: (() => unknown) | undefined
  let native: Awaited<ReturnType<typeof installSdkNativeTools>> | undefined
  let acknowledged: Awaited<ReturnType<typeof acknowledgeSdkControl>> | undefined
  const nativeMode = config.nativeTools === true
  const removeModelGuard = installSdkTextModelGuard(ctx, config, () => acknowledged, lifetime.signal, config.workspace,
    modelGate(() => native), () => native?.modelMode() ?? (nativeMode ? 'native' : 'text'))
  const removeToolGuard = ctx.tools.guard(() => native ? undefined : 'SDK 受控文本调用不支持工具')
  ctx.effect(() => async () => {
    lifetime.abort()
    const mounted = native
    native = undefined
    client?.dispose()
    client = undefined
    removeDispatch?.()
    removeModelGuard()
    removeToolGuard()
    removeRoot?.()
    await mounted?.dispose()
  })
  if (!nativeMode) {
    removeRoot = ctx.tools.setRoot({
      register() { throw new Error('SDK 受控文本调用不支持工具') },
      include() { return () => {} },
      get() { return undefined },
      getAll() { return [] },
    })
  }
  const entry = (name: string) => pathToFileURL(join(config.controlRoot, 'lib', `${name}.js`)).href
  const [contracts, core, dispatch] = await Promise.all([
    import(entry('contracts')) as Promise<{ managedBinding: typeof managedBinding; standaloneBinding?: typeof standaloneBinding }>,
    import(entry('core')) as Promise<{ createControlClient: typeof createControlClient }>,
    import(entry('dsh-adapter')) as Promise<{ installDispatchControl: typeof installDispatchControl; bindPtcRootRegistry?: typeof bindPtcRootRegistry }>,
  ])
  const { scope, subject, expiresAt, providers, ptcAvailable } = await bootstrapSdkControl(config, lifetime.signal)
  lifetime.signal.throwIfAborted()
  if (scope.runtimeKind !== config.runtimeKind) throw new Error('SDK 控制通道的部署角色与启动声明不符')
  const factory = scope.runtimeKind === 'standalone-dsh' ? contracts.standaloneBinding : contracts.managedBinding
  if (!factory) throw new Error('SDK 控制运行包未声明当前部署角色')
  const binding = factory(scope, scope.providerBindingRevision, providers, true)
  const bindPtc = ptcAvailable && dispatch.bindPtcRootRegistry
  removeDispatch = dispatch.installDispatchControl(ctx, {
    binding,
    currentClient: () => client,
    subject: () => ({ subject, scope: binding.bindingDigest, restrictionVersion: 0, expiresAt }),
    inspect: async (exec, signal) => {
      if (!native) throw new Error('SDK 受控文本调用不支持工具')
      native.inspect(exec, signal)
    },
    ...(bindPtc && { ptcRoot: {
      witness: exec => native?.ptcRoot.witness(exec),
      async authorize(exec, action) {
        if (!native) throw new Error('SDK PTC 当前会话未装载')
        return native.ptcRoot.authorize(exec, action)
      },
    } }),
  })
  client = core.createControlClient(binding)
  const receipt = await acknowledgeSdkControl(config, scope, binding.bindingDigest, lifetime.signal)
  lifetime.signal.throwIfAborted()
  if (Date.now() >= expiresAt || !isDeepStrictEqual(receipt.scope, scope) || receipt.bindingDigest !== binding.bindingDigest) {
    throw new Error('SDK 控制通道回执与当前 R02 绑定不一致')
  }
  if (nativeMode || bindPtc) native = await installSdkNativeTools(ctx as Parameters<typeof installSdkNativeTools>[0], config, receipt, lifetime.signal,
    { publishedTools: nativeMode, bindPtc })
  acknowledged = receipt
  ctx.provide('sdkBusinessControlReady', Object.freeze({ bindingDigest: binding.bindingDigest }))
}
