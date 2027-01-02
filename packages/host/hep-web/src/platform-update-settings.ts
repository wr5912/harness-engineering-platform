import { execFile as execute } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { isDeepStrictEqual, promisify } from 'node:util'
import type { ConnectionRpcHandler } from '@deepseek-ai/dsh-client-connection'
import { authenticatedPlatformUpdater } from '@harness-engineering-platform/hep-context/authenticated-peer'
import { contract, requirePlatformLayout } from '@harness-engineering-platform/hep-context/directory-layout'
import { insidePlatformAutostartService } from '@harness-engineering-platform/hep-context/platform-entry'
import { installedRuntimeImage } from '@harness-engineering-platform/hep-context/installed-workspace-identity'
import type { PlatformUpdateOptions, PlatformUpdateStatus } from '@harness-engineering-platform/hep-context/platform-rpc'
import { platformCatalogByteLimit, platformUpdateRequirements, verifyPlatformUpdateCatalog,
  type PlatformUpdateRelease } from '@harness-engineering-platform/hep-context/platform-update-catalog'
import { failure } from '@harness-engineering-platform/hep-context/rpc-result'
import { systemdUserEnvironment } from '@harness-engineering-platform/hep-context/runtime-environment'
import { programRoot } from '@harness-engineering-platform/hep-context/workspace'
import { receivePlatformUpdate, type UpdateUpload } from './platform-update-upload.ts'

type Peer = Parameters<ConnectionRpcHandler>[3]
type Command = 'prepare-platform-update' | 'apply-platform-update' | 'recover-platform-update' | 'platform-update-status'
type Media = { flag: '--bundle-url' | '--bundle'; value: string; catalogEntry?: PlatformUpdateRelease; close?(): void }
type Pending = { id: string; actor: string; media: Media }
type Receipt = { id: string; status: string; release?: { arch: string; manifestSha256: string;
  compatibility: Parameters<typeof platformUpdateRequirements>[0] & { programCommit: string };
  components: { program: { commit: string }; platformPlugins: { sha256: string } } };
  preview?: { program: { changes: string[]; conflicts: string[] }; managerHome: { changes: string[]; preserveLocal: string[] } };
  busy?: unknown[]; failure?: unknown; recoveryError?: unknown; cleanupError?: unknown }
type RunUpdate = (data: string, command: Command, args: string[]) => Promise<Receipt>
type Config = { key: string; online?: string; catalog?: string }

const execFile = promisify(execute)
const transactionPattern = new RegExp(`^${contract.segments.UUID}$`, 'u')

function fields(payload: unknown, allowed: string[]) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) || Object.keys(payload).some(key => !allowed.includes(key))) {
    throw new Error('平台更新请求包含无效参数')
  }
  return payload as Record<string, unknown>
}

function transactionId(id: unknown) {
  if (typeof id !== 'string' || !transactionPattern.test(id)) throw new Error('平台更新事务编号无效')
  return id
}

function protectedFile(path: string) {
  const info = lstatSync(path, { throwIfNoEntry: false })
  if (!info?.isFile() || realpathSync(path) !== path || info.mode & 0o022) throw new Error('平台更新配置和受信公钥须为受保护的实体文件')
  return info
}

function httpsSource(value: unknown, name: string) {
  if (typeof value !== 'string') throw new Error(`${name}须为 HTTPS 地址`)
  const url = new URL(value)
  if (url.protocol !== 'https:' || url.username || url.password || url.hash) throw new Error(`${name}须为 HTTPS 地址`)
  return url.href
}

function updateConfig(data: string): Config | undefined {
  const location = join(data, 'config/platform-update.json')
  if (!lstatSync(location, { throwIfNoEntry: false })) return
  if (protectedFile(location).size > 16 * 1024) throw new Error('平台更新配置文件过大')
  let value: unknown
  try { value = JSON.parse(readFileSync(location, 'utf8')) }
  catch { throw new Error('平台更新配置须为有效的 JSON 文件') }
  const { trustedKey, sourceUrl, catalogUrl } = fields(value, ['trustedKey', 'sourceUrl', 'catalogUrl'])
  if (typeof trustedKey !== 'string' || !trustedKey.trim()) throw new Error('请在平台更新配置中登记受信公钥')
  const key = resolve(data, 'config', trustedKey)
  protectedFile(key)
  if (sourceUrl !== undefined && catalogUrl !== undefined) throw new Error('请为此站点选择一个平台更新来源')
  if (catalogUrl !== undefined) return { key, catalog: httpsSource(catalogUrl, '平台版本目录') }
  return sourceUrl === undefined ? { key } : { key, online: httpsSource(sourceUrl, '平台更新的在线来源') }
}

function configured(data: string) {
  const config = updateConfig(data)
  if (!config) throw new Error('平台更新尚未登记受信公钥，请在部署主机配置')
  return config
}

async function callDeployment(data: string, command: Command, args: string[]): Promise<Receipt> {
  const program = resolve(programRoot())
  const executable = process.env.HEP_NODE || process.env.HARNESS_NODE || process.execPath
  const deployment = join(program, 'packages/tooling/hep-deploy')
  const flags = [command, '--program-root', program, '--data-root', data, ...args]
  const options = { cwd: program, encoding: 'utf8' as const, maxBuffer: 8 * 1024 * 1024 }
  const onHost = command !== 'platform-update-status' && insidePlatformAutostartService(data)
  try {
    if (!onHost) {
      const { stdout } = await execFile(executable, [join(deployment, 'cli.mts'), ...flags], options)
      return JSON.parse(stdout)
    }
    const unit = 'hep-platform-update-controller-' + randomUUID() + '.service'
    const environment = systemdUserEnvironment()
    const pending = execFile('systemd-run', ['--user', '--quiet', '--wait', '--pipe', '--collect', '--no-ask-password',
      '--unit', unit, '--working-directory', program, '--', executable, join(deployment, 'platform-update-host.mts'), unit, ...flags],
    { ...options, env: environment })
    pending.child.stdin?.on('error', () => {})
    pending.child.stdin?.end(JSON.stringify(environment))
    const { stdout } = await pending
    return JSON.parse(stdout)
  } catch (error) {
    const result = error as { code?: unknown; stdout?: string; stderr?: string }
    if (command === 'prepare-platform-update' && result.code === 2 && result.stdout) return JSON.parse(result.stdout)
    const message = result.stderr?.split('\n').find(line => line.startsWith('dsh-deploy: '))
    throw new Error(message?.slice('dsh-deploy: '.length, 500) || (onHost
      ? '宿主平台更新命令未能完成，请核对 systemd 用户服务并查询事务状态' : '平台更新命令未能完成，请查询事务状态'))
  }
}

function view(receipt: Receipt, sourceReady: boolean): PlatformUpdateStatus {
  const { release, preview } = receipt
  const error = receipt.recoveryError ?? receipt.cleanupError ?? receipt.failure
  const message = error && typeof error === 'object' && 'message' in error ? error.message : error
  return { id: receipt.id, status: receipt.status, arch: release?.arch ?? '', from: release?.compatibility.programCommit ?? '',
    to: release?.components.program.commit ?? '', digest: release?.manifestSha256 ?? '',
    programChanges: preview?.program.changes.length ?? 0, managerChanges: preview?.managerHome.changes.length ?? 0,
    managerLocalOverrides: preview?.managerHome.preserveLocal.length ?? 0, conflicts: preview?.program.conflicts.slice(0, 20) ?? [],
    busy: receipt.busy?.length ?? 0, canApply: sourceReady && receipt.status === 'preflight-passed',
    canRecheck: sourceReady && ['deferred', 'conflict'].includes(receipt.status),
    ...(typeof message === 'string' ? { message: message.slice(0, 500) } : {}) }
}

function authorization(peer: Peer, signal = peer.signal) {
  const actor = authenticatedPlatformUpdater(peer)
  const verify = () => {
    signal.throwIfAborted()
    if (!actor || authenticatedPlatformUpdater(peer) !== actor) throw new Error('平台更新需要主管理员或本机已绑定的开发者直接登录')
  }
  if (!actor) throw new Error('平台更新需要主管理员或本机已绑定的开发者直接登录')
  return { actor, verify }
}

function updateOptions(data: string, uploadPath: string, payload: unknown): PlatformUpdateOptions {
  fields(payload, [])
  const config = updateConfig(data)
  return { offline: Boolean(config), online: Boolean(config?.online || config?.catalog), uploadPath,
    ...(config?.catalog && { releases: [] }) }
}

async function onlineReleases(config: Config, signal: AbortSignal) {
  if (!config.catalog) throw new Error('部署主机尚未配置签名版本目录')
  const program = resolve(programRoot())
  const runtime = installedRuntimeImage(program)
  const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(15_000)])
  const request = fetch(config.catalog, { redirect: 'error', signal: requestSignal })
  const installed = execFile('git', ['-C', program, 'rev-parse', 'HEAD'], { signal: requestSignal, timeout: 3000 })
  const [response, { stdout }] = await Promise.all([request, installed])
  if (!response.ok || !response.body) throw new Error('无法读取平台版本目录')
  const reader = response.body.getReader()
  const chunks: Buffer[] = []
  let bytes = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      bytes += value.byteLength
      if (bytes > platformCatalogByteLimit) throw new Error('平台版本目录超出大小限制')
      chunks.push(Buffer.from(value))
    }
  } finally { await reader.cancel().catch(() => {}) }
  const arch = process.arch === 'x64' ? 'amd64' : process.arch
  return verifyPlatformUpdateCatalog(Buffer.concat(chunks), readFileSync(config.key))
    .filter(entry => entry.arch === arch && entry.from === stdout.trim()
      && isDeepStrictEqual(entry.requirements.runtime, runtime))
}

async function onlineMedia(config: Config, target: unknown, signal: AbortSignal): Promise<Media> {
  if (config.catalog) {
    const entry = (await onlineReleases(config, signal)).find(item => item.to === target)
    if (!entry) throw new Error('所选版本不再适用于当前安装，请重新检查')
    return { flag: '--bundle-url', value: new URL(entry.media, config.catalog).href, catalogEntry: entry }
  }
  if (!config.online || target !== undefined) throw new Error('部署主机尚未配置所选在线更新来源')
  return { flag: '--bundle-url', value: config.online }
}

function checkCatalogEntry(entry: PlatformUpdateRelease, release: Receipt['release']) {
  if (release?.manifestSha256 !== entry.manifestSha256 || release.arch !== entry.arch
    || release.compatibility.programCommit !== entry.from || release.components.program.commit !== entry.to
    || !isDeepStrictEqual(entry.requirements,
      platformUpdateRequirements(release.compatibility, release.components.platformPlugins?.sha256))) {
    throw new Error('取得的升级包与签名版本目录记录不同')
  }
}

function updateArguments(data: string, id: string, media?: Media) {
  const args = ['--transaction-id', id]
  if (media) args.push(media.flag, media.value, '--trusted-key', configured(data).key)
  return args
}

export function createPlatformUpdateSettings(data: string, uploadPath: string, run: RunUpdate = callDeployment) {
  let pending: Pending | undefined
  let active = false
  let disposed = false
  const dropPending = () => {
    const previous = pending
    pending = undefined
    previous?.media.close?.()
  }
  const exclusive = async <T>(action: () => Promise<T>) => {
    if (active || disposed) throw new Error('已有平台更新请求正在处理，请稍后再试')
    active = true
    try { return await action() }
    finally { active = false; if (disposed) dropPending() }
  }
  const invoke = (command: Command, id: string, media?: Media) => run(data, command, updateArguments(data, id, media))
  const prepare = async (candidate: Pending, verify: () => void) => {
    verify()
    const receipt = await invoke('prepare-platform-update', candidate.id, candidate.media)
    verify()
    if (candidate.media.catalogEntry) checkCatalogEntry(candidate.media.catalogEntry, receipt.release)
    if (pending !== candidate) dropPending()
    pending = candidate
    return view(receipt, true)
  }
  const selected = (id: string, actor: string) => {
    if (pending?.id !== id || pending.actor !== actor) throw new Error('请先核对同一制品的更新预检')
    return pending
  }
  async function request(endpoint: string, payload: unknown, peer: Peer, signal: AbortSignal) {
    const { actor, verify } = authorization(peer, AbortSignal.any([peer.signal, signal]))
    verify()
    if (endpoint === 'options') return updateOptions(data, uploadPath, payload)
    if (endpoint === 'versions') {
      fields(payload, [])
      const releases = await onlineReleases(configured(data), AbortSignal.any([peer.signal, signal]))
      return releases.map(({ version, arch, to }) => ({ version, arch, to }))
    }
    if (endpoint === 'prepare-online') return exclusive(async () => {
      const { id, target } = fields(payload, ['id', 'target'])
      const media = await onlineMedia(configured(data), target, AbortSignal.any([peer.signal, signal]))
      return prepare({ id: id === undefined ? randomUUID() : transactionId(id), actor, media }, verify)
    })
    const input = fields(payload, endpoint === 'apply' || endpoint === 'recover' ? ['id', 'confirm'] : ['id'])
    const id = transactionId(input.id)
    if (endpoint === 'status') return view(await invoke('platform-update-status', id), pending?.id === id && pending.actor === actor)
    return exclusive(async () => {
      verify()
      if (endpoint === 'recheck') return prepare(selected(id, actor), verify)
      if (input.confirm !== true) throw new Error('请在核对影响后明确确认本次操作')
      if (endpoint === 'recover') return view(await invoke('recover-platform-update', id), false)
      const receipt = await invoke('apply-platform-update', id, selected(id, actor).media)
      dropPending()
      return view(receipt, false)
    })
  }

  const handle: ConnectionRpcHandler = async (endpoint, payload, signal, peer) => {
    if (!authenticatedPlatformUpdater(peer)) return failure('forbidden', '平台更新需要主管理员或本机已绑定的开发者直接登录')
    if (!['options', 'versions', 'prepare-online', 'recheck', 'status', 'apply', 'recover'].includes(endpoint)) return failure('not_found', '未知的平台更新操作')
    try { return { ok: true, value: await request(endpoint, payload, peer, signal) } }
    catch (error) { return failure('platform_update_failed', error instanceof Error ? error.message : '平台更新操作失败') }
  }
  async function upload(input: UpdateUpload, peer: Peer, id?: string) {
    const { actor, verify } = authorization(peer)
    const updateId = id === undefined ? randomUUID() : transactionId(id)
    return exclusive(async () => {
      verify()
      configured(data)
      const program = resolve(programRoot())
      requirePlatformLayout(program, data)
      const media = await receivePlatformUpdate(program, input, peer.signal)
      try { return await prepare({ id: updateId, actor, media }, verify) }
      catch (error) { media.close(); throw error }
    })
  }
  return { handle, upload, dispose() { disposed = true; if (!active) dropPending() } }
}
