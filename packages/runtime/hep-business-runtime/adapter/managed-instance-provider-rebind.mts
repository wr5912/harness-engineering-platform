import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { closeSync, lstatSync, realpathSync, rmSync } from 'node:fs'
import { get } from 'node:http'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { openWorkspaceConfigLock, tryConfigLock } from '../../../host/hep-context/contracts/config-lock.ts'
import { writeMigrationFile } from '../../../host/hep-context/contracts/migration-file.ts'
import { profileFileStat, readProfileFile, sameProfileFile } from '../../../host/hep-context/contracts/profile-files.ts'
import { redactInstanceText } from '../../../host/hep-context/contracts/redaction.ts'
import { parseStrictJson } from '../../../host/hep-context/contracts/strict-json.ts'
import { InstanceRegistry, instanceBelongsToWorkspace } from './evaluation-workspace.mts'
import { composeProcessEnvironment } from '../../../host/hep-context/contracts/docker-process-environment.ts'
import { execute, verifyRuntimeDshVersion } from './instance-execution.mts'
import { managedInstanceCommandArgs, runManagedInstanceCli } from './managed-instance-cli.mts'
import { asciiConfirmationJson, orderedConfirmationJson } from './managed-instance-confirmation-json.mts'
import { acquireManagedInstanceMutationLock } from './managed-instance-host-lock.mts'
import { waitForManagedInstanceListener } from './managed-instance-listener.mts'
import { switchedSource } from './managed-instance-switch-input.mts'
import { observeSwitchedContainer, sameGeneration, startSwitchedInstance, switchHomeSnapshot, switchSessionActivity,
  type HomeSnapshot, type SwitchTarget } from './managed-instance-switch-runtime.mts'
import { managedInstanceDirectory, readManagedInstanceTarget, verifyManagedDockerRegistration } from './managed-instance-target.mts'
import { readDshSourceLock } from '../../../host/hep-context/contracts/source-lock.ts'

type Json = Record<string, any>
type Artifacts = { compose: string; patch: string }
type Rendered = Artifacts & { configurationDigest: string; providerConfigSha256?: string; previousRevision?: string }
type Generation = NonNullable<Awaited<ReturnType<typeof observeSwitchedContainer>>>
type Observation = Pick<Generation, 'id' | 'running' | 'startedAt' | 'image'>
type Bindings = Record<string, string | null>
export type RebindRequest = ({ kind: 'preview' } | { kind: 'apply'; expected: string }) & { bindings: Bindings; sdkRevision?: string }
  | { kind: 'recover' }
type Previous = { manifest: Json; artifacts: Artifacts; revision: string | null; home: HomeSnapshot }
type Verification = { gatewayStatus: number | null; assetDigest: string }
type RebindServices = {
  observe: () => Promise<Observation>
  checkIdle: () => Promise<void>
  snapshotHome: () => Promise<HomeSnapshot>
  checkImage: (id: string) => void
  render: (original: Artifacts, generation: string, bindings: Bindings) => Rendered
  boot: (manifest: Json, artifacts: Artifacts, revision: string | null, home: HomeSnapshot) => Promise<Verification>
}

const program = resolve(import.meta.dirname, '../../../..')
const command = 'provider-rebind'
const help = '用法：hep instance [--repo 数据根] provider-rebind <实例> --bindings JSON (--preview | --expected SHA256)；恢复使用 --recover'
const stateFile = 'provider-rebind.json'
const rollbackFile = '.provider-rebind-rollback.json'
const bindingKinds = new Set(['authentication', 'identityTrust', 'riskAssessment', 'accessAuthorization'])
const instanceName = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const sha256 = /^sha256:[a-f0-9]{64}$/
const recoverable = new Set(['switching', 'recovery_required'])
const artifactPaths = (directory: string) => ({ compose: join(directory, 'compose.yaml'), patch: join(directory, 'business.patch.yml') })

function providerBindings(value: string): Bindings {
  const fields = parseStrictJson(value, '业务实例提供方绑定')
  if (Object.entries(fields).some(([kind, id]) => !bindingKinds.has(kind) ||
    (id !== null && (typeof id !== 'string' || !instanceName.test(id))))) {
    throw new Error('业务实例提供方绑定无效')
  }
  return fields
}

function parseRequest(argv: string[]): { repo?: string; name: string; request: RebindRequest } | null {
  const { repo, args } = managedInstanceCommandArgs(argv, command, help)
  if (args.includes('-h') || args.includes('--help')) return null
  const { values, positionals: [name, ...extra] } = parseArgs({ args, allowPositionals: true, options: {
    bindings: { type: 'string' }, preview: { type: 'boolean' }, expected: { type: 'string' }, recover: { type: 'boolean' }, 'sdk-revision': { type: 'string' },
  } })
  if (!name || extra.length || !instanceName.test(name)) throw new Error(help)
  const sdkRevision = values['sdk-revision']
  if (sdkRevision !== undefined && !sha256.test(sdkRevision)) throw new Error(help)
  if (values.recover && !values.preview && values.expected === undefined && values.bindings === undefined && sdkRevision === undefined) {
    return { repo, name, request: { kind: 'recover' } }
  }
  if (values.recover || !values.bindings || Number(Boolean(values.preview)) + Number(values.expected !== undefined) !== 1) throw new Error(help)
  const bindings = providerBindings(values.bindings)
  if (values.preview) return { repo, name, request: { kind: 'preview', bindings, sdkRevision } }
  if (!sha256.test(values.expected!)) throw new Error('提供方绑定预览无效，请重新预览')
  return { repo, name, request: { kind: 'apply', expected: values.expected!, bindings, sdkRevision } }
}

function bindingState(path: string) {
  if (!profileFileStat(path)) return undefined
  const file = readProfileFile(path)
  if (!file) throw new Error('提供方绑定事务回执必须是普通文件')
  return parseStrictJson(file.bytes.toString('utf8'), '提供方绑定事务回执')
}

function readArtifact(path: string) {
  const file = readProfileFile(path)
  if (!file) throw new Error('实例启动文件必须是普通文件')
  return { ...file, text: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(file.bytes) }
}

function writeArtifact(dataRoot: string, path: string, text: string) {
  const { info } = readArtifact(path)
  writeMigrationFile(dataRoot, path, text, Number(info.mode & 0o7777n), false, () => {
    if (!sameProfileFile(profileFileStat(path), info)) throw new Error('实例启动文件已变化，请重新预览')
  }, { uid: Number(info.uid), gid: Number(info.gid) })
}

function writeState(target: SwitchTarget, name: string, state: Json) {
  writeMigrationFile(target.dataRoot, join(target.directory, name), JSON.stringify(state) + '\n')
}

function previewDigest(manifest: Json, observed: Observation, bindings: Bindings, config: string, artifacts: Artifacts) {
  const generation = { id: observed.id, started_at: observed.startedAt, running: observed.running }
  const previous = { compose: artifacts.compose.replace(/\r\n?/g, '\n'), patch: artifacts.patch.replace(/\r\n?/g, '\n') }
  const identity = asciiConfirmationJson([manifest, generation, bindings, config, previous])
  return 'sha256:' + createHash('sha256').update(identity).digest('hex')
}

function errorReceipt(receipt: Json, restored: boolean): never {
  throw new Error(JSON.stringify({ ...receipt, code: restored ? 'provider_binding_rolled_back' : 'provider_binding_recovery_required',
    message: restored ? '新绑定启动失败，已核验恢复原绑定。' : '原绑定尚未恢复，请核对实例入口并重试恢复。' }))
}

async function restore(target: SwitchTarget, receipt: Json, previous: Previous, services: RebindServices, error: unknown,
  explicit: boolean, signal: AbortSignal) {
  delete receipt.runtimeVerified
  Object.assign(receipt, { error: redactInstanceText(String(error instanceof Error ? error.message : error)), changed: false })
  try {
    signal.throwIfAborted()
    const verified = await services.boot(previous.manifest, previous.artifacts, previous.revision, previous.home)
    Object.assign(receipt, { status: 'rolled_back', rollbackVerified: true, revision: receipt.previousRevision, ...verified })
    writeState(target, stateFile, receipt)
    rmSync(join(target.directory, rollbackFile), { force: true })
  } catch (failure) {
    signal.throwIfAborted()
    Object.assign(receipt, { status: 'recovery_required', rollbackVerified: false, recoveryError: redactInstanceText(String(failure instanceof Error ? failure.message : failure)) })
    writeState(target, stateFile, receipt)
  }
  if (explicit && receipt.status === 'rolled_back') return receipt
  return errorReceipt(receipt, receipt.status === 'rolled_back')
}

async function recover(target: SwitchTarget, receipt: Json, services: RebindServices, signal: AbortSignal) {
  const previous = bindingState(join(target.directory, rollbackFile)) as Previous | undefined
  const { manifest } = target, original = previous?.manifest
  if (!original || receipt.instanceId !== manifest.instance_id || original.instance_id !== manifest.instance_id
    || original.agent_id !== manifest.agent_id || original.name !== target.name || original.source_id !== manifest.source_id
    || original.image_id !== manifest.image_id || original.port !== manifest.port || !instanceBelongsToWorkspace(target.dataRoot, original)
    || typeof previous?.artifacts?.compose !== 'string' || typeof previous.artifacts.patch !== 'string' || !previous.home) {
    throw new Error('待恢复回执与当前实例登记不一致')
  }
  services.checkImage(original.image_id)
  return restore(target, receipt, previous, services, new Error('恢复中断的提供方绑定'), true, signal)
}

async function apply(target: SwitchTarget, receipt: Json, rendered: Rendered, original: Artifacts, generation: string,
  services: RebindServices, signal: AbortSignal) {
  const { manifest, directory } = target
  services.checkImage(manifest.image_id)
  await services.checkIdle()
  const home = await services.snapshotHome()
  const paths = artifactPaths(directory)
  if (readArtifact(paths.compose).text !== original.compose || readArtifact(paths.patch).text !== original.patch) {
    throw new Error('实例启动文件已变化，请重新预览')
  }
  signal.throwIfAborted()
  const business = { ...manifest.business_control, runtime_generation: generation, provider_bindings: receipt.bindings }
  delete business.provider_config_sha256
  if (rendered.providerConfigSha256) business.provider_config_sha256 = rendered.providerConfigSha256
  const previous = { manifest, artifacts: original, revision: rendered.previousRevision ?? null, home }
  Object.assign(receipt, { status: 'switching', revision: generation, startedAt: new Date().toISOString() })
  writeState(target, rollbackFile, previous)
  writeState(target, stateFile, receipt)
  try {
    const verified = await services.boot({ ...manifest, business_control: business }, rendered, generation, home)
    Object.assign(receipt, { status: 'updated', runtimeVerified: true, completedAt: new Date().toISOString(), ...verified })
    writeState(target, stateFile, receipt)
  } catch (error) {
    return restore(target, receipt, previous, services, error, false, signal)
  }
  rmSync(join(directory, rollbackFile), { force: true })
  return receipt
}

export async function runProviderRebindTransaction(target: SwitchTarget, request: RebindRequest, services: RebindServices, signal: AbortSignal) {
  const { manifest, directory, name } = target, business = manifest.business_control
  if (manifest.profile !== 'web' || !business?.runtime_generation || !sha256.test(manifest.image_id ?? '')) {
    throw new Error('业务实例缺少已登记的 Web Runtime、运行代次或 Image ID')
  }
  const interrupted = bindingState(join(directory, stateFile))
  if (interrupted && recoverable.has(interrupted.status)) {
    if (request.kind === 'recover') return recover(target, interrupted, services, signal)
    throw new Error(JSON.stringify({ code: 'provider_binding_recovery_required', message: '上次提供方绑定未完成，请恢复原绑定。',
      previousRevision: interrupted.previousRevision }))
  }
  if (request.kind === 'recover') throw new Error('没有待恢复的提供方绑定')
  const observed = await services.observe()
  if (!observed.running || observed.image !== manifest.image_id || manifest.route_ready !== true) {
    throw new Error('提供方改绑需要已经就绪且镜像登记一致的业务实例')
  }
  const paths = artifactPaths(directory)
  const original = { compose: readArtifact(paths.compose).text, patch: readArtifact(paths.patch).text }
  const generation = randomBytes(16).toString('hex'), { bindings } = request
  const rendered = services.render(original, generation, bindings), providerDigest = rendered.providerConfigSha256
  const digest = previewDigest(manifest, observed, bindings, rendered.configurationDigest, original)
  const changed = orderedConfirmationJson(bindings, false) !== orderedConfirmationJson(business.provider_bindings ?? null, false)
    || providerDigest !== (business.provider_config_sha256 ?? undefined)
  const receipt = { name, instanceId: manifest.instance_id, agentId: manifest.agent_id, previousBindings: business.provider_bindings ?? null,
    bindings, digest, changed, sourceDigest: business.source_digest ?? null, imageId: manifest.image_id,
    previousRevision: business.runtime_generation, providerConfigSha256: providerDigest ?? null,
    accessMode: business.access_mode, identityMode: business.identity_mode, accessProtocol: business.access_protocol }
  if (request.kind === 'preview') return { ...receipt, status: 'preview' }
  if (!sha256.test(request.expected) || !timingSafeEqual(Buffer.from(request.expected), Buffer.from(digest))) {
    throw new Error('提供方绑定预览已失效，请重新预览；本次未执行')
  }
  if (!changed) return { ...receipt, status: 'unchanged', revision: business.runtime_generation }
  return apply(target, receipt, rendered, original, generation, services, signal)
}

function runtimeHeaders(port: number, path: string, signal: AbortSignal) {
  return new Promise<{ version: string | null; revision: string | null }>((accept, reject) => {
    get({ hostname: '127.0.0.1', port, path, agent: false, signal }, response => {
      const headers = response.headers
      const single = (value: string | string[] | undefined) => typeof value === 'string' ? value : null
      response.destroy()
      accept({ version: single(headers['x-harness-business-transport-version']), revision: single(headers['x-harness-provider-binding-revision']) })
    }).on('error', reject)
  })
}

async function verifyRuntimeRevision(manifest: Json, revision: string | null, signal: AbortSignal) {
  const path = manifest.web_base_path ?? '/', port = manifest.port
  if (!Number.isInteger(port) || port < 1 || port > 65535 || typeof path !== 'string' || !/^\/(?:[a-zA-Z0-9_-]+\/)*$/.test(path)) {
    throw new Error('实例登记的回环入口无效')
  }
  const deadline = performance.now() + 30_000
  while (performance.now() < deadline) {
    try {
      const value = await runtimeHeaders(port, path, AbortSignal.any([signal, AbortSignal.timeout(2_000)]))
      if (value.version === '3' && value.revision === revision) return
    } catch { signal.throwIfAborted() }
    await delay(250, undefined, { signal })
  }
  throw new Error('业务 Runtime 未回执目标提供方绑定修订')
}

function operations(programRoot: string, target: SwitchTarget, registry: InstanceRegistry, signal: AbortSignal): RebindServices {
  const { manifest, dataRoot, directory, name } = target
  let observed: Generation | undefined
  return {
    async observe() {
      observed = await observeSwitchedContainer(target, signal)
      if (!observed) throw new Error('无法确认目标实例的运行代次；未执行改绑')
      return observed
    },
    async checkIdle() { await switchSessionActivity(target, signal) },
    async snapshotHome() {
      if (!observed) throw new Error('实例运行代次尚未核验')
      await sameGeneration(target, observed, signal)
      return switchHomeSnapshot(manifest, observed)
    },
    checkImage(id) { verifyRuntimeDshVersion(id, String(readDshSourceLock(programRoot).cli_version), composeProcessEnvironment(), 'cli') },
    render(artifacts, generation, bindings) {
      const business = manifest.business_control
      const input = { ...artifacts, agentId: manifest.agent_id, name, previousGeneration: business.runtime_generation, generation,
        providerBindings: bindings, sourceDigest: business.source_digest, workspaceId: manifest.workspace_id, identityMode: business.identity_mode,
        accessMode: business.access_mode, accessProtocol: business.access_protocol,
        startupModes: { identity_mode: business.identity_mode, access_mode: business.access_mode, access_protocol: business.access_protocol } }
      const { stdout } = execute(process.execPath, [join(import.meta.dirname, 'business.ts'), '--provider-rebind',
        join(dataRoot, 'config/business-access.json')], { input: JSON.stringify(input), stage: '提供方绑定合同' })
      const rendered = parseStrictJson(stdout, '提供方绑定合同输出')
      if (typeof rendered.compose !== 'string' || typeof rendered.patch !== 'string' || typeof rendered.configurationDigest !== 'string') {
        throw new Error('提供方绑定合同输出不完整')
      }
      return rendered as Rendered
    },
    async boot(value, artifacts, revision, home) {
      await verifyManagedDockerRegistration(target, signal)
      const previous = await observeSwitchedContainer(target, signal, true)
      const pending: Json = { ...value, status: 'creating', route_ready: false }
      const verified = await startSwitchedInstance(programRoot, { ...target, manifest: pending }, registry,
        () => switchedSource(dataRoot, pending), home, {}, signal, {
        prepare() {
          const paths = artifactPaths(directory)
          writeArtifact(dataRoot, paths.compose, artifacts.compose)
          writeArtifact(dataRoot, paths.patch, artifacts.patch)
        },
        async ready() {
          const actual = await waitForManagedInstanceListener({ ...target, manifest: pending }, pending.port, previous?.id ?? '', signal)
          await verifyRuntimeRevision(pending, revision, signal)
          await sameGeneration(target, actual, signal)
          return actual
        },
      })
      const assets = verified.asset_status
      if (assets.status !== 'current' || !('current_digest' in assets) || !assets.current_digest) {
        throw new Error('实例装载期间来源发生变化，提供方绑定未确认')
      }
      const generation = pending.business_control.runtime_generation
      registry.confirm(directory, 'running', generation)
      try {
        const { stdout } = execute(process.execPath, [join(import.meta.dirname, 'business.ts'), '--check-entry',
          dataRoot, pending.agent_id, name], { stage: '业务网关入口检查' })
        const gateway = parseStrictJson(stdout, '业务网关入口回执')
        if (gateway.ready !== true) throw new Error(gateway.detail ?? '业务网关未确认实例入口就绪')
        return { gatewayStatus: Number.isInteger(gateway.httpStatus) ? gateway.httpStatus : null, assetDigest: assets.current_digest }
      } catch (error) {
        registry.confirm(directory, 'creating', generation)
        throw error
      }
    },
  }
}

async function providerRebind(programRoot: string, dataRoot: string, name: string, request: RebindRequest, signal: AbortSignal) {
  const registry = new InstanceRegistry(programRoot, dataRoot)
  const preview = request.kind === 'preview'
  const release = preview ? undefined
    : await acquireManagedInstanceMutationLock(dataRoot, managedInstanceDirectory(dataRoot, name), 120_000, signal)
  try {
    const lock = openWorkspaceConfigLock(dataRoot, 'business-access.json')
    try {
      if (!tryConfigLock(lock, preview)) throw new Error('业务访问配置正在更新，请稍后重新预览')
      const target: SwitchTarget = readManagedInstanceTarget(programRoot, dataRoot, name, signal)
      if (realpathSync(target.directory) !== target.directory || !lstatSync(target.directory).isDirectory()
        || profileFileStat(join(dirname(target.directory), '.deleting-' + name + '.json'))) {
        throw new Error('实例目录归属不明或有未完成的删除；未改绑')
      }
      if (target.manifest.profile === 'sdk') {
        const { runSdkProviderRebind } = await import('./managed-sdk-provider-rebind.mts')
        return await runSdkProviderRebind(target, registry, request, signal)
      }
      if (request.kind !== 'recover' && request.sdkRevision !== undefined) throw new Error('实例 Profile 已变化，请重新预览')
      if (!registry.postgres) throw new Error('修改存量实例提供方绑定需要 PostgreSQL 实例登记')
      await verifyManagedDockerRegistration(target, signal)
      return await runProviderRebindTransaction(target, request, operations(programRoot, target, registry, signal), signal)
    } finally { closeSync(lock) }
  } finally { release?.() }
}

if (import.meta.main) await runManagedInstanceCli({
  help, parse: parseRequest,
  execute: async (dataRoot, { name, request }, signal) => JSON.stringify(await providerRebind(program, dataRoot, name, request, signal)),
})
