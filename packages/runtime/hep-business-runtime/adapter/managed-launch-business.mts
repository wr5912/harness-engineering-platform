import { randomBytes } from 'node:crypto'
import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { bindBusinessCommandAuthority, businessStartupFailure, previewBusinessLaunch, type BusinessPreviewInput } from './business.ts'

type RecordedBusiness = {
  access_mode?: BusinessPreviewInput['accessMode']; identity_mode?: BusinessPreviewInput['identityMode']
  access_protocol?: BusinessPreviewInput['accessProtocol']
  feedback_mode?: boolean; provider_bindings?: BusinessPreviewInput['providerBindings'] | null
  runtime_bundle?: string; runtime_generation?: string; source_digest?: string
}
export type ManagedBusinessLaunch = {
  dataRoot: string; directory: string; businessFile: string; name: string; agentId: string
  recorded?: RecordedBusiness | null; accessMode?: BusinessPreviewInput['accessMode'] | null
  accessProtocol?: BusinessPreviewInput['accessProtocol'] | null
  identityMode?: BusinessPreviewInput['identityMode'] | null; feedbackMode?: boolean | null
  providerBindings?: BusinessPreviewInput['providerBindings'] | null; providerDigest?: string | null; runtimeBundle?: string | null
  sourcePaths: BusinessPreviewInput['sourcePaths']; profileManifest?: string; profileSeed?: string
  sourceCandidate?: string; sourceRef?: string; sourcePath?: string
}

const defaultProfile = fileURLToPath(new URL('./verification-home-controls/web-profile.package.json', import.meta.url))
class ManagedBusinessLaunchError extends Error {}

function hasNoStoredFiles(root: string, state = lstatSync(root, { throwIfNoEntry: false })) {
  if (!state?.isDirectory()) return state === undefined
  const pending = [root]
  while (pending.length) {
    const directory = pending.pop()!
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (!entry.isDirectory()) return false
      pending.push(join(directory, entry.name))
    }
  }
  return true
}

function checkRetainedHome(home: string, input: ManagedBusinessLaunch, registered: boolean, explicit: boolean, anonymous: boolean) {
  const { recorded, accessMode, identityMode } = input, state = lstatSync(home, { throwIfNoEntry: false })
  if (recorded) {
    if (registered || explicit) return
    if (!accessMode || !identityMode || !hasNoStoredFiles(home, state)) {
      throw new ManagedBusinessLaunchError('此未登记实例缺少原创建模式；保留 HOME，不能按默认访问方式或身份阶段恢复')
    }
  } else if (state && (!state.isDirectory() || !anonymous && readdirSync(home).length)) {
    throw new ManagedBusinessLaunchError('只有无需认证的实例可以复用保留的 HOME；需要认证的实例需要新的独立 HOME')
  }
}

function previewInput(input: ManagedBusinessLaunch, home: string, runtimeBundle: string | undefined, feedbackMode: boolean): BusinessPreviewInput {
  const { name, agentId, recorded, accessMode, accessProtocol, identityMode, providerDigest, sourceCandidate, sourceRef, sourcePath, sourcePaths } = input
  const startupModes = recorded && (Object.hasOwn(recorded, 'access_mode') || Object.hasOwn(recorded, 'identity_mode'))
    ? { access_mode: recorded.access_mode, access_protocol: recorded.access_protocol, identity_mode: recorded.identity_mode } : undefined
  const providerBindings = recorded && Object.hasOwn(recorded, 'provider_bindings') ? recorded.provider_bindings : input.providerBindings
  const freshHome = !recorded && !accessMode && (
    !lstatSync(home, { throwIfNoEntry: false }) || hasNoStoredFiles(input.directory)
  )
  return { name, agentId, feedbackMode, profileManifest: input.profileManifest === undefined ? defaultProfile : input.profileManifest,
    runtimeSettings: join(home, 'profiles/web/cordis.patch.yml'), profileSeed: input.profileSeed, sourcePaths,
    ...(runtimeBundle ? { runtimeBundle } : {}), ...(identityMode ? { identityMode } : {}), ...(accessMode ? { accessMode } : {}),
    ...(accessProtocol ? { accessProtocol } : {}),
    ...(freshHome ? { defaultAccessMode: 'anonymous' } : {}),
    ...(startupModes ? { startupModes } : {}), ...(providerBindings != null ? { providerBindings } : {}),
    ...(providerDigest ? { expectedProviderConfigSha256: providerDigest } : {}),
    ...(sourceCandidate ? { sourceCandidate, sourceRef, sourcePath } : {}) }
}

function previewLaunchFile(file: string, requested: BusinessPreviewInput) {
  try {
    const configFile = realpathSync(file)
    return { configFile, launch: previewBusinessLaunch(configFile, requested) }
  } catch (error) { throw new ManagedBusinessLaunchError(businessStartupFailure(error)) }
}

function checkLaunchIdentity(input: ManagedBusinessLaunch, requested: BusinessPreviewInput, launch: ReturnType<typeof previewBusinessLaunch>, home: string) {
  const { recorded } = input
  if (launch.assetRoot !== input.dataRoot) throw new ManagedBusinessLaunchError('业务启动配置的数据根必须与当前 --repo 一致')
  const development = input.identityMode ? input.identityMode === 'development' : launch.development
  const anonymous = input.accessMode ? input.accessMode === 'anonymous' : launch.accessMode === 'anonymous'
  if (requested.feedbackMode && !development) throw new ManagedBusinessLaunchError('评测反馈模式仅用于开发调试实例')
  checkRetainedHome(home, input, launch.registered, requested.startupModes !== undefined, anonymous)
  if (recorded && recorded.source_digest !== launch.sourceDigest && !(development || anonymous)) {
    throw new ManagedBusinessLaunchError('业务来源资产与实例固定摘要不一致；保留旧实例及 Session，请以新实例名创建新版本')
  }
  if (recorded && !recorded.runtime_generation) throw new ManagedBusinessLaunchError('既有业务实例缺少 Runtime 代次；请核对原实例登记')
}

export function prepareManagedBusinessLaunch(input: ManagedBusinessLaunch) {
  const { recorded, providerDigest } = input, home = join(input.directory, 'dsh-home')
  const runtimeBundle = input.runtimeBundle || recorded?.runtime_bundle, feedbackMode = input.feedbackMode === true || recorded?.feedback_mode === true
  const requested = previewInput(input, home, runtimeBundle, feedbackMode)
  const { configFile, launch } = previewLaunchFile(input.businessFile, requested)
  checkLaunchIdentity(input, requested, launch, home)
  return { config_file: configFile, source_digest: launch.sourceDigest,
    ...(runtimeBundle ? { runtime_bundle: runtimeBundle } : {}),
    ...(launch.runtimeBundleSha256 ? { expected_runtime_bundle: launch.runtimeBundleSha256 } : {}),
    runtime_generation: recorded?.runtime_generation ?? randomBytes(16).toString('hex'),
    identity_mode: launch.development ? 'development' : 'published', access_mode: launch.accessMode, access_protocol: launch.accessProtocol,
    ...(feedbackMode ? { feedback_mode: true } : {}),
    ...(launch.providerBindings != null ? { provider_bindings: launch.providerBindings } : {}),
    ...(launch.providerConfigSha256 ? { provider_config_sha256: launch.providerConfigSha256 } : {}),
    ...(providerDigest ? { expected_provider_config_sha256: providerDigest } : {}) }
}

if (import.meta.main) {
  try {
    bindBusinessCommandAuthority()
    const input = JSON.parse(readFileSync(0, 'utf8'))
    console.log(JSON.stringify(prepareManagedBusinessLaunch(input)))
  } catch (error) {
    const message = error instanceof ManagedBusinessLaunchError ? error.message : businessStartupFailure(error)
    console.error('BUSINESS_STARTUP_ERROR:' + message)
    process.exitCode = 1
  }
}
