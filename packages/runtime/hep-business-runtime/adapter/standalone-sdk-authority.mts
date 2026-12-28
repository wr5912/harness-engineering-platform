import { lstatSync, realpathSync } from 'node:fs'
import { isAbsolute, join, relative, sep } from 'node:path'
import { builtinProviderIds, controlProviderSelection, type BusinessProviderKind, type DispatchSdkPublishedRead,
  type ListSdkPublishedTools, type ProviderConfig, type ResolveSdkPublishedRead, type SdkMachineRegistration } from '@harness-engineering-platform/hep-business-control/contract'
import { configureBusinessControlStateRoot } from '@harness-engineering-platform/hep-business-control/runtime-control'
import { createControlProviderRegistry, createSdkControlAuthority, httpControlProvider, localControlProvider } from '@harness-engineering-platform/hep-business-control/sdk-authority'
import { sdkToolAuthority, type SdkControlAuthority } from '@harness-engineering-platform/hep-sdk/control-channel'
import { runtimeModule } from '@harness-engineering-platform/hep-context/dsh-runtime'
import * as assessmentPlugin from '@harness-engineering-platform/hep-assessment-provider'
import * as identityPlugin from '@harness-engineering-platform/hep-identity-provider'
import * as policyPlugin from '@harness-engineering-platform/hep-policy-provider'

export type StandaloneSdkPublication = Readonly<{
  resolve: ResolveSdkPublishedRead
  list: ListSdkPublishedTools
  dispatch: DispatchSdkPublishedRead
}>

type StandaloneSdkAuthorityOptions = {
  assetRoot: string
  stateRoot: string
  credentialFile: string
  runtimeEntry: string
  riskAssessment?: boolean
  read(instanceId: string, operationId: string): Promise<SdkMachineRegistration | undefined>
  lifetime: AbortSignal
  publication?: StandaloneSdkPublication
}

function privatePath(path: string, kind: 'directory' | 'file', root?: string) {
  const suffix = root && relative(root, path)
  if (!isAbsolute(path) || root && (!suffix || suffix === '..' || suffix.startsWith('..' + sep) || isAbsolute(suffix))) {
    throw new Error('独立 SDK 控制文件须位于独立宿主目录内')
  }
  const stat = lstatSync(path, { bigint: true })
  if (realpathSync(path) !== path || stat.uid !== BigInt(process.geteuid?.() ?? -1) || (stat.mode & 0o077n) !== 0n
    || (kind === 'directory' ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1n)) {
    throw new Error('独立 SDK 控制文件或目录须由当前宿主用户私有保存')
  }
  return stat
}

export async function openStandaloneSdkAuthority({ assetRoot, stateRoot, credentialFile, runtimeEntry, read, lifetime,
  riskAssessment, publication }: StandaloneSdkAuthorityOptions) {
  lifetime.throwIfAborted()
  if (!isAbsolute(runtimeEntry)) throw new Error('独立 SDK 控制服务缺少锁定 DSH 入口')
  privatePath(assetRoot, 'directory')
  privatePath(stateRoot, 'directory', assetRoot)
  const stateFile = join(stateRoot, 'state.json')
  if (lstatSync(stateFile, { throwIfNoEntry: false })) privatePath(stateFile, 'file', stateRoot)
  const configFile = join(assetRoot, 'config', 'business-access.json')
  privatePath(configFile, 'file', assetRoot)
  const credentials = privatePath(credentialFile, 'file', assetRoot)
  const [{ Context }, { default: LocalCredentialProvider }, { createLaunchEnvironmentSnapshot }] = await Promise.all([
    runtimeModule<typeof import('@deepseek-ai/cordis')>('@deepseek-ai/cordis', runtimeEntry),
    runtimeModule('@deepseek-ai/dsh-credentials-local', runtimeEntry),
    runtimeModule('@deepseek-ai/dsh-launch-environment', runtimeEntry),
  ])
  lifetime.throwIfAborted()
  const ctx = new Context(), owned = new AbortController()
  const active = AbortSignal.any([lifetime, owned.signal])
  let disposal: Promise<void> | undefined
  const close = () => {
    owned.abort()
    lifetime.removeEventListener('abort', stop)
    return disposal ??= Promise.resolve().then(() => ctx.fiber.dispose())
  }
  const stop = () => { void close().catch(() => {}) }
  lifetime.addEventListener('abort', stop, { once: true })
  try {
    ctx.provide('launchEnvironment', createLaunchEnvironmentSnapshot([]))
    await ctx.plugin(LocalCredentialProvider, { path: credentialFile, watch: false }).await()
    active.throwIfAborted()
    const registry = createControlProviderRegistry(ctx)
    ctx.provide('platformBusinessControl', { ...registry, builtinProviderIds, providerFactories: { httpControlProvider, localControlProvider } })
    await ctx.plugin(identityPlugin).await()
    await ctx.plugin(policyPlugin).await()
    if (riskAssessment) await ctx.plugin(assessmentPlugin).await()
    active.throwIfAborted()
    const control = configureBusinessControlStateRoot(assetRoot, stateRoot)
    const current: StandaloneSdkAuthorityOptions['read'] = async (instanceId, operationId) => {
      active.throwIfAborted()
      privatePath(configFile, 'file', assetRoot)
      const stat = privatePath(credentialFile, 'file', assetRoot)
      if (stat.dev !== credentials.dev || stat.ino !== credentials.ino || stat.ctimeNs !== credentials.ctimeNs) return
      const registration = await read(instanceId, operationId)
      active.throwIfAborted()
      if (!registration?.providers.accessAuthorization || registration.nativeMcpGroupIds?.length && !publication) return
      return registration
    }
    const service = createSdkControlAuthority({
      control, read: current, publications: () => publication, lifetime: active,
      providers: {
        listProviders: registry.listProviders,
        resolve<K extends BusinessProviderKind>(kind: K, config: ProviderConfig) {
          if (controlProviderSelection(config, kind).mode !== 'local') throw new Error('独立离线 SDK 仅使用本地控制提供方')
          return registry.resolve(kind, config)
        },
      },
    })
    const authority: SdkControlAuthority & Required<Pick<SdkControlAuthority, 'prepare' | 'authorizeMessage'>> = {
      read: current, prepare: service.prepareSdkMachineBinding, issue: service.issueSdkMachineIdentity,
      verify: service.verifySdkMachineIdentity, authorizeMessage: service.authorizeSdkMessage, lifetime: active,
      ...(publication && { listTools: service.listSdkToolCatalogue, authorizeTool: sdkToolAuthority(() => publication, () => service) }),
    }
    return { authority, authorizeSdkPtcRoot: service.authorizeSdkPtcRoot, checkSdkPtcEligibility: service.checkSdkPtcEligibility, close }
  } catch (error) {
    await close()
    throw error
  }
}
