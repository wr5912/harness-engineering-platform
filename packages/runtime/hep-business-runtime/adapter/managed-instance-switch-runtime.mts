import { execFile } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { request as httpRequest, type IncomingMessage } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { json } from 'node:stream/consumers'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { managedPluginActivationStatus, managedRuntimeFileRoot } from './instance-assets.ts'
import { gatewayClientCa } from '../../../host/hep-business-control/contracts/gateway-https-control.ts'
import { gatewayInstanceAccessUrl, instanceAccessProtocol } from '../../../host/hep-business-control/contracts/gateway-https.ts'
import { effectiveBusinessAccess } from '../../../host/hep-instances/contracts/business-access.ts'
import { atomicWrite } from '../../../host/hep-assets/contracts/asset-files.ts'
import { redactInstanceText } from '../../../host/hep-context/contracts/redaction.ts'
import { InstanceRegistry, instanceFileText } from './evaluation-workspace.mts'
import { inspectAssets } from './instance-assets.mts'
import type { appliedFiles, sourceAssets } from './instance-assets.ts'
import { composeProcessEnvironment } from '../../../host/hep-context/contracts/docker-process-environment.ts'
import { fallbackOriginField, fallbackVolumeReference, legacyComposeFallbackOrigin, webComposeArgs, instanceComposeStartTimeoutMs } from './instance-compose.mts'
import { captureCompose } from './instance-execution.mts'
import { managedInstanceEnvironment } from './managed-instance-environment.mts'
import { ownedComposeRows, readManagedInstanceTarget } from './managed-instance-target.mts'
import { switchedSource } from './managed-instance-switch-input.mts'

type Json = Record<string, any>
export type SwitchTarget = Omit<ReturnType<typeof readManagedInstanceTarget>, 'manifest'> & { manifest: Json }
type Generation = { id: string; image: string; startedAt: string; running: boolean; mounts: Json[] }
export type HomeSnapshot = { path: string; uid: number; gid: number; mode: number }
const execDocker = promisify(execFile)
const require = createRequire(new URL('../../../tooling/hep-deploy/platform-support/plugin/package.json', import.meta.url))
const yaml = require('js-yaml')
const containerFormat = '{"ID":{{json .ID}},"ConfigFiles":{{json (.Label "com.docker.compose.project.config_files")}},"WorkingDir":{{json (.Label "com.docker.compose.project.working_dir")}}}'
const imageIdPattern = /^sha256:[0-9a-f]{64}$/

async function docker(args: string[], signal: AbortSignal, timeout = 5_000) {
  const { stdout } = await execDocker('docker', args, { signal, timeout, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, env: composeProcessEnvironment() })
  return stdout
}

function containerGeneration(value: Json, listedId: string): Generation {
  if (typeof value?.Id !== 'string' || !value.Id.startsWith(listedId) || !imageIdPattern.test(value.Image)
    || typeof value.State?.Running !== 'boolean' || typeof value.State?.StartedAt !== 'string') {
    throw new Error('Docker 实例运行代次无法核对')
  }
  return { id: value.Id, image: value.Image, startedAt: value.State.StartedAt, running: value.State.Running, mounts: value.Mounts ?? [] }
}

export async function observeSwitchedContainer(target: SwitchTarget, signal: AbortSignal, includeStopped = false): Promise<Generation | undefined> {
  const output = await docker(['ps', ...(includeStopped ? ['-a'] : []), '--filter', 'label=com.docker.compose.project=' + target.project,
    '--filter', 'label=com.docker.compose.service=dsh', '--format', containerFormat], signal)
  const rows: Json[] = output.split('\n').filter(line => line.trim()).map(line => JSON.parse(line))
  if (!rows.length) return undefined
  if (rows.length !== 1 || !ownedComposeRows(rows, target.file, target.dataRoot, target.legacyRoots)
    || typeof rows[0]?.ID !== 'string' || !/^[a-f0-9]{12,64}$/.test(rows[0].ID)) throw new Error('实例容器归属无法确认')
  const listedId = rows[0].ID
  const [container] = JSON.parse(await docker(['inspect', listedId], signal))
  return containerGeneration(container, listedId)
}

function mountedHome(container?: Generation) {
  return container?.mounts.find(mount => mount.Destination === '/var/lib/dsh')?.Source
}

export function switchHomeSnapshot(manifest: Json, container?: Generation): HomeSnapshot {
  const home = manifest.home_directory || mountedHome(container)
  if (typeof home !== 'string' || !statSync(home, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error('无法读取实例持久 HOME；未切换 Runtime')
  }
  const path = realpathSync(home)
  const owner = statSync(path)
  return { path, uid: owner.uid, gid: owner.gid, mode: owner.mode & 0o7777 }
}

export function verifySwitchHome(manifest: Json, before: HomeSnapshot, container: Generation) {
  const after = switchHomeSnapshot(manifest, container)
  const mounted = mountedHome(container)
  if (typeof mounted !== 'string' || realpathSync(mounted) !== before.path || after.path !== before.path
    || after.uid !== before.uid || after.gid !== before.gid || after.mode !== before.mode) {
    throw new Error('Runtime 切换后 HOME 路径、权限或属主发生变化')
  }
  return { verified: true, path: before.path, retention: 'same-home-binding' }
}

function switchSessionAddress(target: SwitchTarget) {
  const { manifest } = target
  let port = manifest.port
  const base = manifest.web_base_path ?? '/'
  if (manifest.business_control) {
    const { gateway } = effectiveBusinessAccess(target.dataRoot, JSON.parse(readFileSync(join(target.dataRoot, 'config/business-access.json'), 'utf8')))
    const route = gateway.instances.find((item: { instanceId: string }) => item.instanceId === target.name)
    if (instanceAccessProtocol(route, manifest.business_control) === 'https-only') {
      if (!route || route.agentId !== manifest.agent_id) throw new Error('缺少匹配的 HTTPS 实例登记')
      const url = new URL('api/session/list', gatewayInstanceAccessUrl(gateway, route))
      return { url, ca: gatewayClientCa(target.dataRoot, gateway.https) }
    }
    port = gateway.port
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535 || typeof base !== 'string' || !/^\/(?:[A-Za-z0-9_-]+\/)*$/.test(base)) {
    throw new Error('实例登记的回环入口无效')
  }
  return { url: new URL(`http://127.0.0.1:${port}${base}api/session/list`) }
}

async function switchSessionList(target: SwitchTarget, signal: AbortSignal) {
  const { url, ca } = switchSessionAddress(target)
  const request = url.protocol === 'https:' ? httpsRequest : httpRequest
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    const req = request(url, { method: 'POST', ca, signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
      headers: { 'Content-Type': 'application/json', Origin: url.origin } }, resolve)
    req.on('error', reject)
    req.end(JSON.stringify({ type: 'client-request', rpcId: 'runtime-image-preflight', method: 'session/list', payload: { args: { _request: {} } } }))
  })
  if (response.statusCode !== 200) {
    response.destroy()
    throw new Error('会话查询返回 HTTP ' + response.statusCode)
  }
  return (await json(response) as Json).result
}

export async function switchSessionActivity(target: SwitchTarget, signal: AbortSignal) {
  let items: Json[]
  try {
    const value = await switchSessionList(target, signal)
    items = value?.ok ? value.value?.items : undefined
    if (!Array.isArray(items) || items.some(item => typeof item?.running !== 'boolean')) throw new Error('原生会话状态不完整')
  } catch (error) {
    signal.throwIfAborted()
    return { warning: '本次未读取到会话运行状态：' + redactInstanceText((error as Error).message) }
  }
  const busy = items.filter(item => item.running).length
  if (busy) throw new Error(`实例仍有 ${busy} 个在途会话；请等待完成后切换 Runtime`)
  return { running_sessions: 0, sessions: items.length }
}

export function migrateSwitchFallbackVolume(target: SwitchTarget, previous: unknown) {
  if (typeof previous !== 'string' || !imageIdPattern.test(previous) || !existsSync(target.file)) return
  const compose = yaml.load(readFileSync(target.file, 'utf8'))
  if (compose?.name !== target.project || Object.hasOwn(compose, fallbackOriginField)) return
  const origin = legacyComposeFallbackOrigin(compose, target.project, previous)
  if (!origin) return
  const { volume } = origin
  const definition = compose.volumes[volume] ?? {}
  compose[fallbackOriginField] = origin
  compose.volumes[volume] = { ...definition, name: fallbackVolumeReference }
  const original = lstatSync(target.file)
  if (!original.isFile()) throw new Error('Compose 必须为已登记的实体文件')
  atomicWrite(target.dataRoot, target.file, yaml.dump(compose, { noRefs: true }), original.mode & 0o777)
}

export function writeSwitchedRegistration(registry: InstanceRegistry, directory: string, manifest: Json) {
  if (registry.postgres) registry.write(directory, manifest)
  else atomicWrite(registry.data, join(directory, 'instance.json'), instanceFileText(manifest))
}

function inspected(operation: 'source', target: SwitchTarget, contract: Json): ReturnType<typeof sourceAssets>
function inspected(operation: 'applied', target: SwitchTarget, contract: Json): ReturnType<typeof appliedFiles>
function inspected(operation: 'source' | 'applied', target: SwitchTarget, contract: Json) {
  try { return inspectAssets({ directory: target.directory, manifest: target.manifest, contract: { ...contract } }, operation) }
  catch (error) { throw new Error(`无法核对实例装载闭包；请检查来源和只读挂载，未认定资产已生效（${operation}：${redactInstanceText((error as Error).message).slice(0, 400)}）`) }
}

export function prepareManagedAssetExpectation(target: SwitchTarget, contract: Json) {
  const { manifest } = target
  const source = inspected('source', target, contract)
  const expected = { nonce: randomBytes(16).toString('hex'), source_id: manifest.source_id, digest: source.digest,
    preset_id: manifest.session_preset, files: inspected('applied', target, contract), source_files: source.files,
    configuration_digest: source.configuration_digest,
    ...(manifest.native_home ? { native_bundle: manifest.native_home.bundle } : {}),
    ...(manifest.published_plugin_profile ? { plugin_profile: manifest.published_plugin_profile.observation } : {}),
    ...(manifest.optional_managed_plugins?.length ? { optional_plugins: manifest.optional_managed_plugins } : {}) }
  const path = join(managedRuntimeFileRoot(target.directory, contract.harness_schema_version ?? manifest.harness_schema_version), 'asset-load')
  if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error('资产装载目录必须为已登记的实体目录')
  mkdirSync(path, { recursive: true })
  chmodSync(path, 0o755)
  atomicWrite(target.dataRoot, join(path, 'expected.json'), JSON.stringify(expected), 0o644)
  return expected
}

export class RequiredManagedAssetLoadError extends Error {}

type AssetIdentity = Pick<ReturnType<typeof prepareManagedAssetExpectation>, 'nonce' | 'source_id' | 'digest' | 'preset_id'>

function matchingAssetReceipt(receipt: Json | undefined, expected: AssetIdentity) {
  if (!receipt || receipt.nonce !== expected.nonce) return
  if (receipt.ok === false) {
    const message = '目标实例本地资产装载失败：' + redactInstanceText(String(receipt.error ?? '未提供失败原因'))
    if (receipt.required_plugin_failed === true) throw new RequiredManagedAssetLoadError(message)
    throw new Error(message)
  }
  if (receipt.ok === true && receipt.source_id === expected.source_id && receipt.digest === expected.digest && receipt.preset_id === expected.preset_id) return receipt
}

export async function readAssetReceipt(container: Pick<Generation, 'id' | 'startedAt'>, expected: AssetIdentity, signal: AbortSignal) {
  for (let index = 0; index < 40; index++) {
    let receipt: Json | undefined
    try { receipt = JSON.parse(await docker(['exec', container.id, 'cat', '/tmp/hep-asset-load.json'], signal, 2_000)) }
    catch { signal.throwIfAborted() }
    const confirmed = matchingAssetReceipt(receipt, expected)
    if (confirmed) {
      if (typeof confirmed.loaded_at !== 'string' || !(Date.parse(confirmed.loaded_at) >= Date.parse(container.startedAt))) {
        throw new Error('目标实例加载回执时间与当前运行代次不符')
      }
      return confirmed
    }
    await delay(250, undefined, { signal })
  }
  throw new Error('目标实例尚未返回本次进程的加载回执；结果未知，请查看日志并重新预览，不自动重试')
}

export async function sameGeneration(target: SwitchTarget, running: Generation, signal: AbortSignal) {
  const current = await observeSwitchedContainer(target, signal)
  if (!current?.running || current.id !== running.id || current.startedAt !== running.startedAt || current.image !== running.image) {
    throw new Error('实际加载回执属于前一运行代次，当前代次尚未核验；已保留当前服务，请刷新实例状态')
  }
}

export async function verifyManagedAssetReceipt(target: SwitchTarget, registry: InstanceRegistry, contract: Json, container: Generation,
  expected: ReturnType<typeof prepareManagedAssetExpectation>, signal: AbortSignal) {
  const receipt = await readAssetReceipt(container, expected, signal)
  const digest = 'sha256:' + createHash('sha256').update(JSON.stringify(expected.files)).digest('hex')
  if (receipt.files_digest !== digest || !receipt.loaded_at || !receipt.pid || receipt.plugin_generation !== expected.plugin_profile?.generation) {
    throw new Error('目标实例加载回执不完整，尚未核验')
  }
  await sameGeneration(target, container, signal)
  const source = inspected('source', target, switchedSource(target.dataRoot, target.manifest))
  const files = inspected('applied', target, contract)
  const current = source.digest === expected.digest && JSON.stringify(files) === JSON.stringify(expected.files)
  const loaded = { ...receipt, source_files: expected.source_files, configuration_digest: expected.configuration_digest,
    verification: 'runtime-observer', container_id: container.id, started_at: container.startedAt }
  const message = current ? '实际加载已核验' : '实际加载快照已核验；当前来源已有后续变化，可按需重载'
  writeSwitchedRegistration(registry, target.directory, { ...target.manifest, asset_load: loaded,
    asset_reload_attempt: { status: 'verified', at: receipt.loaded_at, message } })
  if (!current) console.error('dsh-dev warning: ' + message)
  return { status: current ? 'current' : 'pending_reload', current_digest: source.digest, loaded,
    ...managedPluginActivationStatus(target.manifest, 'running', true) }
}

async function waitForSwitchContainer(target: SwitchTarget, signal: AbortSignal) {
  const deadline = performance.now() + 20_000
  while (performance.now() < deadline) {
    const running = await observeSwitchedContainer(target, signal)
    if (running?.running && running.image === target.manifest.image_id) return running
    if (running?.running) break
    await delay(250, undefined, { signal })
  }
  throw new Error('Runtime 镜像切换后未核对到运行中的目标 Image ID')
}

export async function startSwitchedInstance(program: string, target: SwitchTarget, registry: InstanceRegistry, source: Json | (() => Json),
  home: HomeSnapshot, values: NodeJS.ProcessEnv, signal: AbortSignal, steps?: {
    prepare?: () => void; ready?: () => Promise<Generation>
  }) {
  const { manifest, directory, file, project } = target
  signal.throwIfAborted()
  writeSwitchedRegistration(registry, directory, manifest)
  steps?.prepare?.()
  const contract = typeof source === 'function' ? source() : source
  const expected = manifest.mounts?.analysis_workspace ? undefined : prepareManagedAssetExpectation(target, contract)
  const environment = managedInstanceEnvironment(program, { ...target, manifest: { ...manifest, home_directory: manifest.home_directory || home.path } })
  if (!manifest.runtime_environment_secret) {
    for (const [key, value] of Object.entries(values)) if (key !== 'DSH_FALLBACK_VOLUME') environment[key] = value
  }
  const compose = { directory, file, project, environment }
  try {
    await captureCompose(compose, ['config', '--quiet'], { timeout: 120_000, signal })
    await captureCompose(compose, webComposeArgs({ replace: true, recreateDependencies: false }), { timeout: instanceComposeStartTimeoutMs, signal })
  }
  catch (error) {
    signal.throwIfAborted()
    const failure = error as { code?: number; stderr?: string; stdout?: string; message?: string }
    let detail = failure.stderr || failure.stdout || failure.message || ''
    for (const value of Object.values(values)) if (value) detail = detail.replaceAll(value, '[REDACTED]')
    throw new Error(`重建运行容器失败（退出码 ${failure.code ?? 1}）：${redactInstanceText(detail).trim().slice(-2000)}`)
  }
  const container = await (steps?.ready?.() ?? waitForSwitchContainer(target, signal))
  const status = expected ? await verifyManagedAssetReceipt(target, registry, contract, container, expected, signal)
    : { status: 'not_applicable', reason: 'analysis-workspace' }
  return { image_verified: true, dsh_running: true, asset_status: status, home: verifySwitchHome(manifest, home, container) }
}
