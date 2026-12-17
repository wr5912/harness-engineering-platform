import { randomUUID } from 'node:crypto'
import { chownSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { SdkMachineEvidence, SdkMachineRegistration } from '@harness-engineering-platform/hep-business-control/contract'
import { createSdkPtcAvailability, createSdkPtcWorkerAuthority, openSdkControlChannel, startIsolatedPtcWorker } from '@harness-engineering-platform/hep-sdk/control-channel'
import { readProfileFile } from '@harness-engineering-platform/hep-context/profile-files'
import { parseStrictJson, readStrictJson } from '@harness-engineering-platform/hep-context/strict-json'
import { allocateCommandScratch } from '../../../tooling/hep-deploy/layout/temporary-gc.mts'
import type { ComposeTarget } from './instance-execution.mts'
import sourceLock from './source.lock.json' with { type: 'json' }
import { harnessWorkspacePath, projectWorkspacePath } from './instance-compose.mts'
import { allocateStandaloneTaskTemporary } from './standalone/temporary.mts'
import type { SdkControlConnection } from './sdk-control-client.mts'
import { projectSdkControl } from './sdk-control-profile.mts'
import { standaloneCompose, standaloneHome, standaloneHostHome, type StandaloneLaunch } from './standalone-compose.mts'
import { standaloneSdkControlPackage } from './standalone-sdk-adapter.mts'
import { openStandaloneSdkAuthority } from './standalone-sdk-authority.mts'
import { runStandaloneSdkExecution } from './standalone-sdk-execution.mts'
import { getVerifiedStandaloneSdkRegistration, type StandaloneSdkRegistration } from './standalone-sdk-registration.mts'

function localDshManifest(root: string) {
  const path = join(root, 'runtime.json')
  const declared = lstatSync(path, { throwIfNoEntry: false })
  if (!declared?.isFile() || declared.size > 8192) throw new Error('独立 SDK 控制宿主需要 0600 的 runtime.json')
  const saved = readProfileFile(path)
  if (!saved || realpathSync(path) !== path || saved.info.uid !== BigInt(process.geteuid?.() ?? -1)
    || saved.info.nlink !== 1n || (saved.info.mode & 0o7777n) !== 0o600n || saved.bytes.length > 8192) {
    throw new Error('独立 SDK 控制宿主需要 0600 的 runtime.json')
  }
  const settings = parseStrictJson(saved.bytes.toString('utf8'), 'runtime.json')
  const { dshManifest } = settings
  if (Object.keys(settings).length !== 1 || typeof dshManifest !== 'string' || !isAbsolute(dshManifest)
    || realpathSync(dshManifest) !== dshManifest || !lstatSync(dshManifest).isFile()) {
    throw new Error('独立 SDK 控制宿主缺少实体 DSH 清单')
  }
  const manifest = readStrictJson(dshManifest, 256 * 1024)
  if (manifest.name !== '@deepseek-ai/dsh' || manifest.version !== sourceLock.cli_version) {
    throw new Error('独立 SDK 控制宿主的 DSH 版本与锁定版本不符')
  }
  return dshManifest
}

function writeRuntimeFile(path: string, bytes: Buffer | string, launch: StandaloneLaunch) {
  writeFileSync(path, bytes, { flag: 'wx', mode: 0o600 })
  if (process.geteuid?.() === 0) chownSync(path, launch.uid, launch.gid)
}

function writeControlledLaunch(launch: StandaloneLaunch, directory: string, connection: SdkControlConnection,
  controlRoot: string, text: string, nativeTools: boolean) {
  const workspace = launch.nativeHome?.home === 'dsh-home' ? projectWorkspacePath : harnessWorkspacePath
  const projection = projectSdkControl({ ...connection, controlRoot }, directory, {
    workspace, runtimeKind: 'standalone-dsh', nativeTools,
  })
  const disabled = ['standalone-agent', 'standalone-mcp-server', 'standalone-connection', 'standalone-settings', 'mcp-client']
  writeRuntimeFile(projection.patchSource, JSON.stringify([...disabled.map(id => ({ id, disabled: true })), ...projection.patch]), launch)
  const generated = join(standaloneHostHome(launch), 'standalone')
  const selection = readStrictJson(join(generated, 'sdk-options.json'), 8192)
  if (typeof selection.provider !== 'string' || !selection.provider || typeof selection.model !== 'string' || !selection.model
    || typeof selection.reasoningEffort !== 'string' || !selection.reasoningEffort) throw new Error('独立 SDK 本次模型配置无效')
  const runtimePatchSource = join(directory, 'standalone-runtime.patch.yml')
  const runtimePatchFile = '/opt/harness-sdk/standalone-runtime.patch.yml'
  const patch = readProfileFile(join(generated, 'runtime.patch.yml'))
  if (!patch) throw new Error('独立 SDK 缺少本次原生 Profile 投影')
  writeRuntimeFile(runtimePatchSource, patch.bytes, launch)
  projection.mounts.push({ source: runtimePatchSource, target: runtimePatchFile })
  const options = join(directory, 'options.json'), input = join(directory, 'input.json'), file = join(directory, 'compose.yaml')
  writeRuntimeFile(options, JSON.stringify({
    profile: 'sdk', dshBin: '/opt/dsh/apps/cli/lib/bin.js', dshHome: standaloneHome, cwd: workspace,
    provider: selection.provider, model: selection.model, reasoningEffort: selection.reasoningEffort,
    patches: [runtimePatchFile, projection.patchFile], moduleLinksPath: '/opt/node_modules', control: projection.control,
  }), launch)
  writeRuntimeFile(input, JSON.stringify({ input: text }), launch)
  writeFileSync(file, JSON.stringify(standaloneCompose(launch, { options, input, projection })), { flag: 'wx', mode: 0o600 })
  return file
}

async function openStandaloneSdkOperation(directory: string, launch: StandaloneLaunch, registration: SdkMachineRegistration,
  { authority, authorizeSdkPtcRoot, checkSdkPtcEligibility }: Awaited<ReturnType<typeof openStandaloneSdkAuthority>>, input: string,
  signal: AbortSignal, supportsPtc: boolean) {
  const { scope, subjectId, providers, expectedProviderBindingRevision } = registration
  const { agentId, instanceId, operationId } = scope
  const revision = await authority.prepare({ agentId, instanceId, subjectId, providers })
  if (revision !== expectedProviderBindingRevision) throw new Error('独立 SDK 绑定的本地提供方修订已变化')
  await authority.issue(instanceId, operationId, signal)
  const expectedScope = { ...scope, providerBindingRevision: revision }
  let prepared: { image: string; target: ComposeTarget } | undefined
  async function readImage(evidence: SdkMachineEvidence, active: AbortSignal) {
    active.throwIfAborted()
    if (!prepared || launch.image !== prepared.image || evidence.externalSubject !== subjectId
      || !isDeepStrictEqual(evidence.scope, expectedScope)
      || !isDeepStrictEqual(await authority.read(instanceId, operationId), registration)) return
    active.throwIfAborted()
    return prepared.image
  }
  const authorizePtcWorker = createSdkPtcWorkerAuthority({
    readImage,
    authorize: authorizeSdkPtcRoot,
    start(imageId, programDigest, active) {
      if (prepared?.image !== imageId) throw new Error('独立 SDK 尚未核实本次 Runtime 镜像')
      return startIsolatedPtcWorker(imageId, programDigest, active, sourceLock.cli_version, prepared.target.environment)
    },
  })
  const ptcAvailability = supportsPtc ? createSdkPtcAvailability({ readImage, eligible: checkSdkPtcEligibility }) : undefined
  const channel = await openSdkControlChannel({ receiptDirectory: directory, temporaryDirectory: directory },
    registration, { ...authority, authorizePtcWorker, ptcAvailability }, input,
    { uid: launch.uid, gid: launch.gid })
  return { channel, expectedScope, markPrepared(target: ComposeTarget) { prepared = { image: launch.image, target } } }
}

function standaloneControlScratch(launch: StandaloneLaunch) {
  if (launch.nativeHome?.home === 'dsh-home') return allocateCommandScratch(launch.root, launch.root, 'standalone')
  const area = join(launch.root, 'state/.tmp/work')
  for (const path of [join(launch.root, 'state/.tmp'), area]) {
    if (!lstatSync(path, { throwIfNoEntry: false })) mkdirSync(path, { mode: 0o700 })
    if (!lstatSync(path).isDirectory() || realpathSync(path) !== path) throw new Error('独立 SDK 暂存路径须为实体目录')
  }
  const path = mkdtempSync(join(area, 'operation-sdk-'))
  return { path, close: () => rmSync(path, { recursive: true, force: true }) }
}

function standaloneMachineRegistration(enrollment: StandaloneSdkRegistration, operationId: string): SdkMachineRegistration {
  return {
    scope: {
      workspaceId: enrollment.workspaceId, agentId: enrollment.agentId, instanceId: enrollment.instanceId,
      runtimeInstanceId: enrollment.installationId, runtimeKind: 'standalone-dsh',
      runtimeGeneration: operationId, operationId, sourceRef: 'git:' + enrollment.commit, sourceDigest: 'sha256:' + enrollment.harnessSha256,
    },
    subjectId: enrollment.subjectId, providers: enrollment.providers,
    expectedProviderBindingRevision: enrollment.providerBindingRevision, nativeMcpGroupIds: enrollment.nativeMcpGroupIds,
  }
}

export async function runStandaloneControlledSdk(launch: StandaloneLaunch, enrollment: StandaloneSdkRegistration,
  request: { input: string; session_id?: string },
  host: { prepare(): Promise<unknown>; target(file: string): ComposeTarget }) {
  if (launch.writable || request.session_id !== undefined || !enrollment.providers.accessAuthorization) {
    throw new Error('独立受控 SDK 当前只支持固定只读工作区、已绑定文本策略和新会话')
  }
  const controlRoot = standaloneSdkControlPackage(launch.root, enrollment.sdkAdapter)
  if (!controlRoot) throw new Error('独立 SDK 适配器缺少随包冻结的 R02 控制运行包')
  const assetRoot = join(launch.root, 'state/sdk-control')
  const runtimeEntry = localDshManifest(assetRoot)
  const stateRoot = join(assetRoot, 'state')
  if (!lstatSync(stateRoot, { throwIfNoEntry: false })) mkdirSync(stateRoot, { mode: 0o700 })
  const operationId = randomUUID()
  const hostTemporary = standaloneControlScratch(launch), directory = hostTemporary.path
  const registration = standaloneMachineRegistration(enrollment, operationId)
  const currentEnrollment = () => getVerifiedStandaloneSdkRegistration(launch.root, {
    agentId: enrollment.agentId, profile: launch.profile, effectiveHarness: launch.harness, sdkAdapterPath: launch.sdkAdapterPath,
    image: launch.image, uid: launch.uid, gid: launch.gid,
  })
  const lifetime = new AbortController()
  let exitCode: number | undefined
  const cancel = (code: number) => { exitCode ??= code; lifetime.abort() }
  const interrupt = () => cancel(130)
  const terminate = () => cancel(143)
  process.on('SIGINT', interrupt)
  process.on('SIGTERM', terminate)
  let owner: Awaited<ReturnType<typeof openStandaloneSdkAuthority>> | undefined
  let channel: Awaited<ReturnType<typeof openSdkControlChannel>> | undefined
  let temporary: ReturnType<typeof allocateStandaloneTaskTemporary> | undefined
  try {
    const hasGroups = enrollment.nativeMcpGroupIds.length !== 0
    const publication = hasGroups
      ? (await import('./standalone-sdk-publication.mts')).openStandaloneSdkPublication(assetRoot, enrollment.nativeMcpGroupIds,
        lifetime.signal, enrollment.workspaceId)
      : undefined
    owner = await openStandaloneSdkAuthority({
      assetRoot, stateRoot, runtimeEntry, credentialFile: join(assetRoot, '.credentials.yaml'),
      lifetime: lifetime.signal, riskAssessment: !!enrollment.providers.riskAssessment, publication,
      async read(instanceId, operation) {
        if (instanceId === registration.scope.instanceId && operation === operationId && isDeepStrictEqual(currentEnrollment(), enrollment)) return registration
      },
    })
    const operation = await openStandaloneSdkOperation(directory, launch, registration, owner, request.input, lifetime.signal,
      enrollment.sdkAdapter.schemaVersion >= 7)
    channel = operation.channel
    lifetime.signal.throwIfAborted()
    await host.prepare()
    lifetime.signal.throwIfAborted()
    if (!isDeepStrictEqual(currentEnrollment(), enrollment)) throw new Error('独立 SDK 安装身份在准备期间发生变化')

    if (launch.nativeHome?.home === 'dsh-home') {
      temporary = allocateStandaloneTaskTemporary(launch, process.pid)
    }
    const descriptor = readStrictJson(channel.controlFile, 8192)
    const connection = { operationId, socketPath: descriptor.socketPath, capabilityFile: descriptor.capabilityFile }
    const file = writeControlledLaunch({ ...launch, taskTemporaryDirectory: temporary?.path }, directory, connection, controlRoot, request.input, hasGroups)
    const target = host.target(file)
    operation.markPrepared(target)
    process.removeListener('SIGINT', interrupt)
    process.removeListener('SIGTERM', terminate)
    if (exitCode !== undefined) return exitCode
    return await runStandaloneSdkExecution(target, operation.expectedScope, connection)
  } catch (error) {
    if (exitCode !== undefined) return exitCode
    throw error
  } finally {
    process.removeListener('SIGINT', interrupt)
    process.removeListener('SIGTERM', terminate)
    try {
      await channel?.dispose()
    } finally {
      try { await owner?.close() }
      finally {
        try { hostTemporary.close() }
        finally { temporary?.close() }
      }
    }
  }
}
