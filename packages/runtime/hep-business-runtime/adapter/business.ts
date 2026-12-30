import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, chownSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { BUSINESS_RUNTIME_STATE_DIRECTORY, BUSINESS_TRANSPORT_HEADER, BUSINESS_TRANSPORT_VERSION, isUnrestrictedBusinessAccess, type BusinessAccessProtocol, type BusinessGatewayConfig, type BusinessGatewayInstance, type InstanceProviderBindings, type OperationRule } from '../../../host/hep-business-control/contracts/contract.ts'
import { gatewayHttps, gatewayInstanceAccessUrl, validAccessProtocol } from '../../../host/hep-business-control/contracts/gateway-https.ts'
import { createBusinessRuntimePatch } from '../contracts/boot.ts'
import { businessProviderBindingDigest } from '../../../host/hep-business-control/contracts/configuration.ts'
import { platformGroupUrl } from '../../../host/hep-mcp/contracts/platform-links.ts'
import { businessGatewayEntry, effectiveBusinessAccess } from '@harness-engineering-platform/hep-instances/business-access'
import { platformEntryProjectionPath, preparePlatformEntryProjection } from '../../../host/hep-context/contracts/platform-entry.ts'
import { resolveBusinessInstance } from '../../../host/hep-instances/contracts/business-instance.ts'
import { preflightGatewayRegistration, updateGatewayRegistration } from '@harness-engineering-platform/hep-instances/gateway-registration'
import { postgresInstanceRegistry, readInstanceRegistration } from '../../../host/hep-persistence-postgres/contracts/instance-registration.ts'
import { defaultProgramRoot, platformServiceRoot } from '../../../host/hep-context/contracts/paths.ts'
import { writeMigrationFile } from '../../../host/hep-context/contracts/migration-file.ts'
import { withProfileLock } from '../../../host/hep-context/contracts/profile-files.ts'
import { bindPlatformGroupConnection, COMPOSITION_SERVICE_ID, isPlatformGroupReference, isPublishedCompositionGroup, isReservedCompositionToolName } from '../../../host/hep-mcp/contracts/connections.ts'
import { createCompositionReader, publishedCompositionReadBinding } from '../../../host/hep-mcp/contracts/composition-catalog.ts'
import { workspaceConfigPath } from '../../../host/hep-context/contracts/workspace.ts'
import { mcpRuntimeCatalogPath, readMcpRuntimeCatalog } from '../../../host/hep-mcp/contracts/runtime-catalog.ts'
import { parseLocalCapabilities, type LocalModelRoute } from '../../../host/hep-assets/contracts/local-capabilities.ts'
import { businessPluginDirectory, nativeHarnessHome } from '../../../host/hep-assets/contracts/harness-runtime-config.ts'
import { bindRuntimeBundle, businessRuntimeEntry, businessRuntimeManifest, verifiedRuntimeBundleRoot } from './runtime-bundle.mts'
import { isReplaceableMcpDeclaration, managedMcpDeclarations, sdkNativeMcpGroupDeclarations } from './managed-mcp-seed.mts'
import { scopedManagedMcpCatalog } from './managed-mcp-catalog.mts'
import { managedProjectionExcluded, managedPayloads, prepareManagedMount } from './managed-artifacts.mts'
import { resourceAddressIdentity } from '../../../host/hep-mcp/contracts/resource-address.ts'
import { readBoundedExisting } from './prepare-verification-home.mjs'
export { parseLocalCapabilities, type LocalModelRoute }

const programRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..')
const require = createRequire(join(programRoot, 'packages/tooling/hep-deploy/platform-support/plugin/package.json'))
const yaml = require('js-yaml') as { load(text: string, options?: unknown): any; dump(value: unknown, options?: unknown): string; Type: any; DEFAULT_SCHEMA: any }
// DSH 表达式只作为带标签的标量保留，装配连接时不求值。
const patchSchema = yaml.DEFAULT_SCHEMA.extend(new yaml.Type('tag:yaml.org,2002:js', {
  kind: 'scalar', construct: (value: string) => new String(value),
  predicate: (value: unknown) => value instanceof String, represent: (value: String) => String(value),
}))
const containerAssets = '/opt/harness-business-assets'
const containerPlugin = '/opt/harness-platform'
const containerSecret = '/opt/harness-business/shared-secret'
const containerPatch = '/opt/harness-business/business.patch.yml'
const businessHeartbeatIntervalMs = 5000

/** 创建实例时更新原生 Web Profile，保留已有 HOME 或来源种子中的其他设置。 */
export function initializeBusinessWebProfile(assetRoot: string, settings: string, profileManifest: string, uid: number, gid: number,
  seed = join(dirname(profileManifest), 'web-profile.seed.patch.yml')) {
  const previous = lstatSync(settings, { throwIfNoEntry: false })
  const source = previous ? settings : existsSync(seed) ? seed : join(import.meta.dirname, 'verification-home-controls/locked-user.patch.yml')
  const state = previous ?? lstatSync(source)
  if (!state.isFile() || state.nlink !== 1) throw new Error('业务实例 Web Profile 必须是普通文件')
  const original = readBoundedExisting(source, state)
  let rows: any[]
  try {
    rows = yaml.load(original.toString('utf8'), { schema: patchSchema })
  } catch {
    throw new Error('业务实例 Web Profile YAML 无效，无法初始化心跳')
  }
  if (!Array.isArray(rows) || rows.some(row => !row || typeof row !== 'object' || Array.isArray(row)
    || row.insert !== undefined && !Array.isArray(row.insert))) {
    throw new Error('业务实例 Web Profile 必须是原生 DSH Patch 列表')
  }
  // DSH 按顺序替换插件 config，更新最终配置并保留其中的其他字段。
  const gateway = rows.flatMap(row => row.insert ?? [row])
    .findLast(row => row?.id === 'typert-gateway' && row.config !== undefined)
  if (gateway) {
    if (!gateway.config || typeof gateway.config !== 'object' || Array.isArray(gateway.config) || gateway.config instanceof String) {
      throw new Error('业务实例 Web Profile 的 typert-gateway config 必须是映射')
    }
    if (previous && gateway.config.websocketHeartbeatIntervalMs === businessHeartbeatIntervalMs) return
    gateway.config.websocketHeartbeatIntervalMs = businessHeartbeatIntervalMs
  } else {
    rows.push({ id: 'typert-gateway', config: { websocketHeartbeatIntervalMs: businessHeartbeatIntervalMs } })
  }
  const content = yaml.dump(rows, { schema: patchSchema, lineWidth: -1 })
  if (Buffer.byteLength(content) > 64 * 1024) throw new Error('业务实例 Web Profile 超出 DSH HOME 文件大小限制')
  const mode = previous ? previous.mode & 0o777 : 0o600
  const owner = process.geteuid?.() === 0 ? { uid: previous?.uid ?? uid, gid: previous?.gid ?? gid } : undefined
  writeMigrationFile(assetRoot, settings, content, { mode, deferCollection: true }, !previous, target => {
    const current = lstatSync(target, { throwIfNoEntry: false })
    if (previous ? !current || current.nlink !== 1 || !readBoundedExisting(target, previous).equals(original) : current) {
      throw new Error('业务实例 Web Profile 在创建期间发生变化，请重试')
    }
  }, owner)
}

/** 实际启动时准备私有挂载；只处理 Runtime 直接读取的配置，不改动 Harness 或其他数据。 */
export function prepareRuntimeConfiguration(assetRoot: string, sitesFile: string, uid: number, gid: number, business: boolean) {
  const projection = mcpRuntimeCatalogPath(assetRoot)
  if (business) preparePlatformEntryProjection(assetRoot)
  const projected = existsSync(projection)
  const directories = business ? [join(assetRoot, 'config'), ...(projected ? [dirname(projection)] : [])].filter(existsSync) : []
  const files = [sitesFile, ...(business ? [join(assetRoot, 'config/business-access.json'), ...(projected ? [projection] : [])].filter(existsSync) : [])]
  for (const path of [...directories, ...new Set(files)]) {
    try {
      if (process.geteuid?.() === 0) chownSync(path, uid, gid)
      // 目录保留原权限；容器用户成为属主后可遍历原有 0700 目录。
      if (!directories.includes(path)) chmodSync(path, 0o600)
    } catch (error) {
      const reason = (error as NodeJS.ErrnoException).code ?? 'UNKNOWN'
      throw new Error(`Runtime 配置权限准备失败：${path}；目标用户 ${uid}:${gid}；${reason}`)
    }
  }
  return { uid, gid, directories, files: [...new Set(files)] }
}

/** 显式重载时只同步来源的连接列表，不覆盖其他原生运行设置。 */
export function syncSourceMcp({ asset_root: assetRoot, native_home }: Record<string, any>, settings: string,
  expected?: { before_digest: string; after_digest: string }) {
  const seed = native_home?.profile_seed
  if (typeof assetRoot !== 'string' || typeof seed !== 'string') throw new Error('当前业务来源缺少原生 Web Profile 配置')
  for (const file of [settings, seed]) {
    const state = lstatSync(file, { throwIfNoEntry: false })
    if (!state?.isFile() || state.isSymbolicLink()) throw new Error('原生 MCP 设置与来源必须是普通文件')
  }
  const original = readFileSync(settings, 'utf8')
  const digest = (text: string) => `sha256:${createHash('sha256').update(text).digest('hex')}`
  const beforeDigest = digest(original)
  if (expected && expected.before_digest !== beforeDigest) throw new Error('MCP 运行设置已变化，请重新预览重载')
  const readManager = (text: string) => {
    let rows: unknown
    try { rows = yaml.load(text, { schema: patchSchema }) }
    catch { throw new Error('原生 Web Profile 的 MCP 配置无法解析') }
    if (!Array.isArray(rows)) throw new Error('MCP 配置种子无效')
    const managers = rows.flatMap(item => [item, ...(item?.insert ?? [])])
      .filter(item => item?.id === 'mcp-session-manager' || typeof item?.name === 'string' && /(?:^|\/)mcp-manager\/index\.(?:mjs|js|ts)$/.test(item.name))
    if (managers.length !== 1 || !Array.isArray(managers[0]?.config?.servers)) throw new Error('MCP manager 声明冲突或缺少连接列表')
    const servers = managers[0].config.servers
    if (servers.some((server: any) => typeof server?.id !== 'string' || !server.id) || new Set(servers.map((server: any) => server.id)).size !== servers.length) throw new Error('MCP 连接身份无效或重复')
    return { rows, manager: managers[0] }
  }
  const current = readManager(original), desired = readManager(readFileSync(seed, 'utf8'))
  const previousIds = current.manager.config.servers.map((server: any) => server.id)
  const changed = JSON.stringify(current.manager.config.servers) !== JSON.stringify(desired.manager.config.servers)
  current.manager.config.servers = desired.manager.config.servers
  const content = changed ? yaml.dump(current.rows, { schema: patchSchema, lineWidth: -1 }) : original
  const afterDigest = digest(content)
  if (expected && expected.after_digest !== afterDigest) throw new Error('MCP 来源配置已变化，请重新预览重载')
  if (expected && changed) {
    withProfileLock(dirname(settings), ownsLock => {
      const state = lstatSync(settings)
      const owner = process.geteuid?.() === 0 ? { uid: state.uid, gid: state.gid } : undefined
      writeMigrationFile(assetRoot, settings, content, { mode: state.mode & 0o777, deferCollection: true }, false, target => {
        const current = lstatSync(target)
        if (!ownsLock() || !current.isFile() || current.dev !== state.dev || current.ino !== state.ino || readFileSync(target, 'utf8') !== original) {
          throw new Error('MCP 运行设置已变化，请重新预览重载')
        }
      }, owner)
    })
  }
  return { changed, applied: Boolean(expected), before_digest: beforeDigest, after_digest: afterDigest, previous_server_ids: previousIds,
    server_ids: desired.manager.config.servers.map((server: any) => server.id) }
}

export interface BusinessLaunchConfig {
  assetRoot: string; sharedSecretFile?: string; coordinatorOrigin: string; pluginRoot?: string
}
export interface BusinessRenderInput {
  name: string; agentId: string; workspaceId: string; sourceDigest: string; runtimeGeneration?: string
  identityMode?: 'development' | 'published'
  accessMode?: 'anonymous' | 'authenticated'
  accessProtocol?: BusinessAccessProtocol
  providerBindings?: InstanceProviderBindings; expectedProviderConfigSha256?: string
  feedbackMode?: boolean; runtimeBundle?: string; materializeRuntimeBundle?: boolean; expectedRuntimeBundle?: string
  port: number; compose: string; profileManifest: string; basePath: string; presetId?: string; workspacePath?: string; runtimeSettings?: string; managedPatch?: string
  sourcePaths?: { managed?: string }; profileSeed?: string; harnessSchemaVersion?: string
}

interface BusinessTarget {
  runtimeBundle?: string
  agentId: string; name: string; identityMode?: 'development' | 'published'; accessMode?: 'anonymous' | 'authenticated'; providerBindings?: InstanceProviderBindings; expectedProviderConfigSha256?: string
  accessProtocol?: BusinessAccessProtocol
  defaultAccessMode?: 'anonymous'
  startupModes?: { identity_mode?: 'development' | 'published'; access_mode?: 'anonymous' | 'authenticated'; access_protocol?: BusinessAccessProtocol }
}

type BusinessSourcePaths = { workspace?: string; presets?: string; managed?: string; optionalManaged?: true }
type BusinessSource = BusinessSourcePaths & { presets: string }
export type BusinessPreviewInput = BusinessTarget & {
  sourcePaths: BusinessSource; profileManifest: string; profileSeed?: string; runtimeSettings?: string; feedbackMode?: boolean
  sourceCandidate?: string; sourceRef?: string; sourcePath?: string
}

/** 原生 Harness 的任务种子和自定义插件按各自合同装载。 */
export function businessSourcePaths({ workspace, presets, managed, harness_schema_version }: Record<string, any>): BusinessSource {
  const paths: BusinessSource = { presets, managed }
  if (harness_schema_version !== '3.0' || lstatSync(workspace, { throwIfNoEntry: false })) paths.workspace = workspace
  if (nativeHarnessHome(harness_schema_version)) paths.optionalManaged = true
  return paths
}

export function readLocalCapabilities(managed: string): { localTools: string[]; localModelRoutes: LocalModelRoute[] } {
  const path = join(managed, 'role-tool-matrix.yaml')
  if (!existsSync(path)) return { localTools: [], localModelRoutes: [] }
  const state = lstatSync(path)
  if (!state.isFile() || state.size > 64 * 1024) throw new Error('业务本地能力声明必须是受控普通文件')
  return parseLocalCapabilities(readFileSync(path, 'utf8'))
}

/** 固定实际装载资产的内容身份；依赖按其锁文件纳入，安装缓存不回流资产。 */
export function businessSourceDigest({ optionalManaged, ...paths }: BusinessSourcePaths, managedOverlay = new Map<string, { sourcePath: string }>()): string {
  const hash = createHash('sha256')
  function visit(root: string, relative: string, overlay?: typeof managedOverlay, optionalDirectory = false): void {
    const absolute = overlay?.get(relative)?.sourcePath ?? join(root, relative), state = lstatSync(absolute, { throwIfNoEntry: false })
    if (state?.isSymbolicLink()) throw new Error('业务资产中存在未固定的符号链接')
    if (state?.isFile() && !optionalDirectory) {
      hash.update(relative).update('\0').update(readFileSync(absolute)).update('\0')
      return
    }
    if (state && !state.isDirectory()) throw new Error(optionalDirectory ? '业务插件资产必须是普通目录' : '业务资产类型不支持')
    const names = new Set(state ? readdirSync(absolute) : []), prefix = relative ? relative + '/' : ''
    for (const path of overlay?.keys() ?? []) {
      if (path.startsWith(prefix)) names.add(path.slice(prefix.length).split('/', 1)[0]!)
    }
    if (!state && !names.size && !optionalDirectory) throw new Error('业务资产缺失')
    const selected = [...names].filter(name => !managedProjectionExcluded.includes(name)).sort()
    for (const name of selected) visit(root, join(relative, name), overlay)
  }
  for (const [kind, root] of Object.entries(paths).sort()) {
    hash.update(kind).update('\0')
    visit(root, '', kind === 'managed' ? managedOverlay : undefined, kind === 'managed' && optionalManaged === true)
  }
  return `sha256:${hash.digest('hex')}`
}

/** 启动配置只定位程序、事实源和受信通道，不复制授权规则或连接清单。 */
export function readBusinessLaunchConfig(file: string, target?: BusinessTarget): BusinessLaunchConfig {
  const saved = effectiveBusinessAccess(dirname(dirname(file)), JSON.parse(readFileSync(file, 'utf8'))) as BusinessLaunchConfig & { gateway?: { publicOrigin?: string; sharedSecretFile?: string } }
  // 平台以业务访问配置作为唯一可编辑来源；历史独立 launch 文件仍可用于既有实例。
  const assetRoot = dirname(dirname(file)), secretFile = saved.gateway?.sharedSecretFile
  const config: BusinessLaunchConfig = saved.gateway ? {
    assetRoot,
    sharedSecretFile: typeof secretFile === 'string' && !isAbsolute(secretFile) ? resolve(assetRoot, secretFile) : secretFile!,
    coordinatorOrigin: saved.gateway.publicOrigin!, pluginRoot: join(programRoot, 'packages/tooling/hep-deploy/platform-support/plugin'),
  } : saved
  for (const key of ['assetRoot'] as const) {
    const path = config[key]
    if (typeof path !== 'string' || !isAbsolute(path) || !existsSync(path) || realpathSync(path) !== path) throw new Error(`业务启动配置的 ${key} 必须是已存在的规范化绝对路径`)
  }
  if (!statSync(config.assetRoot).isDirectory()) throw new Error('业务数据根或共享密钥文件无效')
  const access = readRuntimeBusinessAccess(config.assetRoot)
  if (access.schemaVersion !== 1 || typeof access.enabled !== 'boolean') throw new Error('业务访问配置无效')
  const modes = businessLaunchModes(access, target)
  const unrestricted = isUnrestrictedBusinessAccess(modes)
  if (!access.enabled && (!unrestricted || modes.accessMode !== 'anonymous')) throw new Error('业务访问配置尚未启用')
  if (!unrestricted) validateSigningKey(config)
  const origin = new URL(config.coordinatorOrigin)
  if (!['http:', 'https:'].includes(origin.protocol) || origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash) throw new Error('协调器必须使用不含路径和凭据的 HTTP 来源地址')
  if (['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname)) throw new Error('bridge 容器不能使用宿主回环地址访问协调器；请配置可达宿主地址')
  const pluginRoot = config.pluginRoot ?? join(programRoot, 'packages/tooling/hep-deploy/platform-support/plugin')
  if (!isAbsolute(pluginRoot) || !existsSync(pluginRoot) || !statSync(pluginRoot).isDirectory() || realpathSync(pluginRoot) !== pluginRoot) throw new Error('业务插件根路径无效')
  const fixed = verifiedRuntimeBundleRoot(config.assetRoot, target?.runtimeBundle)
  businessRuntimeEntry(fixed ?? pluginRoot, fixed ? 'fixed' : 'current')
  return { ...config, pluginRoot }
}

function plannedBusinessSource(config: BusinessLaunchConfig, input?: Partial<BusinessPreviewInput>) {
  const overlay = input?.sourceCandidate && join(input.sourceCandidate, businessPluginDirectory(input.sourceCandidate)) === input.sourcePaths?.managed
    ? managedPayloads(input.sourceCandidate, config.assetRoot, input.sourceRef, input.sourcePath) : undefined
  return input?.sourcePaths ? businessSourceDigest(input.sourcePaths, overlay) : undefined
}

function previewBusinessConfig(config: BusinessLaunchConfig, input?: Partial<BusinessPreviewInput> & { previewRuntimeBundle?: boolean }) {
  const modes = businessLaunchModes(readRuntimeBusinessAccess(config.assetRoot), input)
  const sourceDigest = plannedBusinessSource(config, input)
  const runtimeBundle = input?.previewRuntimeBundle ? bindRuntimeBundle(config.assetRoot, config.pluginRoot!, {
    control: !isUnrestrictedBusinessAccess(modes) || modes.accessMode === 'authenticated' || input.feedbackMode === true,
    feedback: input.feedbackMode === true,
    mcp: Boolean(readManager(input.runtimeSettings) ?? readManager(input.profileSeed ?? join(dirname(input.profileManifest!), 'web-profile.seed.patch.yml'))),
  }, input.runtimeBundle) : undefined
  return { valid: true, assetRoot: config.assetRoot, pluginRoot: config.pluginRoot, ...modes,
    ...(sourceDigest ? { sourceDigest } : {}), ...(runtimeBundle ? { runtimeBundleSha256: runtimeBundle.sha256 } : {}) }
}

export function previewBusinessLaunch(file: string, input: BusinessPreviewInput) {
  return previewBusinessConfig(readBusinessLaunchConfig(file, input), { ...input, previewRuntimeBundle: true })
}

export function bindBusinessCommandAuthority() {
  if (!process.env.HARNESS_PLATFORM_SERVICE_ROOT) return
  const authority = platformServiceRoot()
  Object.assign(process.env, { HEP_ROOT: authority, HARNESS_PROGRAM_ROOT: authority })
}

export async function registerStartedBusinessInstance(program: string, assetRoot: string, instanceId: string, previousDigest?: string, signal?: AbortSignal) {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(instanceId)) throw new Error('业务实例名称无效')
  const manifest = await readInstanceRegistration(program, assetRoot, instanceId)
  if (!manifest) throw new Error('未找到业务实例登记')
  const control = manifest.business_control
  const registration = { agentId: manifest.agent_id, instanceId, sourceId: manifest.source_id,
    sourceDigest: control?.source_digest, accessMode: control?.access_mode, accessProtocol: control?.access_protocol, identityMode: control?.identity_mode,
    ...(control?.provider_bindings ? { providerBindings: control.provider_bindings } : {}) }
  await resolveBusinessInstance(assetRoot, registration)
  await updateGatewayRegistration(assetRoot, registration, false, previousDigest, undefined, signal)
  return businessGatewayEntry(assetRoot, registration.agentId, instanceId)
}

const identityModes = new Set<unknown>(['development', 'published'])
const accessModes = new Set<unknown>(['anonymous', 'authenticated'])

function assertLaunchMode(previous: string | undefined, desired: string | undefined, options: Set<unknown>, error: string) {
  if ([previous, desired].some(mode => mode !== undefined && !options.has(mode)) || previous && desired && previous !== desired) {
    throw new Error(error)
  }
}

function launchAccessProtocol(gateway?: Partial<BusinessGatewayConfig>, selected?: BusinessGatewayInstance, target?: Partial<BusinessTarget>) {
  const saved = (selected || target?.startupModes) ? selected?.accessProtocol ?? target?.startupModes?.access_protocol ?? 'http' : undefined
  const protocol = saved ?? target?.accessProtocol ?? 'http'
  if (!validAccessProtocol(protocol) || target?.accessProtocol && protocol !== target.accessProtocol) {
    throw new Error('既有业务实例不能切换访问协议')
  }
  if (protocol === 'https-only' && !gatewayHttps(gateway?.https)) throw new Error('业务网关未配置固定 IP 和 HTTPS 签发方式')
  return protocol
}

function businessLaunchModes(access: any, target?: Partial<BusinessTarget>) {
  const selected = access.gateway?.instances?.find((item: any) => item.agentId === target?.agentId && item.instanceId === target?.name)
  if (!selected && target?.startupModes && (!identityModes.has(target.startupModes.identity_mode)
    || !accessModes.has(target.startupModes.access_mode))) throw new Error('业务实例创建模式快照无效')
  // 网关是当前事实源；首次启动尚未登记时，沿用持久化的创建选择。
  const previous = selected ? { identityMode: selected.identityMode ?? 'published', accessMode: selected.accessMode ?? 'authenticated' }
    : target?.startupModes ? { identityMode: target.startupModes.identity_mode, accessMode: target.startupModes.access_mode } : undefined
  assertLaunchMode(previous?.identityMode, target?.identityMode, identityModes, '业务实例身份模式无效')
  assertLaunchMode(previous?.accessMode, target?.accessMode, accessModes, '业务实例访问方式无效')
  const identityMode = previous?.identityMode ?? target?.identityMode ?? 'published'
  const accessMode = previous?.accessMode ?? target?.accessMode ?? target?.defaultAccessMode ?? 'authenticated'
  const accessProtocol = launchAccessProtocol(access.gateway, selected, target)
  const providerBindings: InstanceProviderBindings | undefined = target?.providerBindings ?? selected?.providerBindings
  const providerDigest = providerBindings && businessProviderBindingDigest(providerBindings, access.gateway?.providerRegistrations)
  if (target?.expectedProviderConfigSha256 && target.expectedProviderConfigSha256 !== providerDigest) throw new Error('提供方绑定或配置与预览不一致，请重新预览；本次未执行')
  if (providerDigest && !access.enabled) throw new Error('业务访问配置尚未启用')
  if (accessMode === 'anonymous' && (providerBindings?.authentication || providerBindings?.identityTrust)) throw new Error('请先选择需要登录的访问方式，再绑定登录认证或身份信任提供方')
  return { registered: Boolean(selected), development: identityMode === 'development', identityMode, accessMode, accessProtocol,
    ...(providerBindings ? { providerBindings } : {}), ...(providerDigest ? { providerConfigSha256: providerDigest } : {}) }
}

function readRuntimeBusinessAccess(assetRoot: string) {
  const config = JSON.parse(readFileSync(join(assetRoot, 'config/business-access.json'), 'utf8'))
  return postgresInstanceRegistry(defaultProgramRoot()) ? effectiveBusinessAccess(assetRoot, config) : config
}

/** 只修改受控启动文件中的提供方绑定、运行代次和启动认证挂载。 */
export function rebindBusinessRuntime(config: BusinessLaunchConfig, input: BusinessTarget & {
  compose: string; patch: string; previousGeneration: string; generation: string; sourceDigest: string; workspaceId: string
}) {
  const access = readRuntimeBusinessAccess(config.assetRoot)
  const modes = businessLaunchModes(access, input)
  const compose = yaml.load(input.compose) as { services?: { dsh?: { volumes?: Array<{ target?: string }> } } }
  const patch = yaml.load(input.patch, { schema: patchSchema })
  const volumes = compose?.services?.dsh?.volumes
  const runtime = Array.isArray(patch) ? patch.flatMap(row => Array.isArray(row?.insert) ? row.insert : []).filter(row => ['hep-business-runtime', 'business-runtime'].includes(row?.id)) : []
  const settings = runtime[0]?.config
  if (!Array.isArray(volumes) || runtime.length !== 1 || settings?.binding?.agentId !== input.agentId
    || settings?.binding?.instanceId !== input.name || settings?.binding?.runtimeGeneration !== input.previousGeneration
    || settings?.binding?.sourceDigest !== input.sourceDigest || settings?.binding?.workspaceId !== input.workspaceId
    || !volumes.some(volume => volume?.target === containerPatch) || !input.providerBindings) throw new Error('实例现有启动合同与登记不一致')
  const unrestricted = isUnrestrictedBusinessAccess(modes)
  const previousRevision = settings.providerBindingRevision
  settings.access = { accessMode: modes.accessMode, identityMode: modes.identityMode, providerBindings: input.providerBindings }
  settings.binding.runtimeGeneration = input.generation
  settings.providerBindingRevision = input.generation
  const nextVolumes: unknown[] = volumes.filter(volume => volume?.target !== containerSecret)
  if (unrestricted) delete settings.sharedSecretFile
  else {
    validateSigningKey(config)
    settings.sharedSecretFile = containerSecret
    nextVolumes.push({ type: 'bind', source: config.sharedSecretFile!, target: containerSecret, read_only: true })
  }
  return { compose: yaml.dump({ ...compose, services: { ...compose.services, dsh: { ...compose.services?.dsh, volumes: nextVolumes } } }, { lineWidth: -1, noRefs: true }),
    patch: yaml.dump(patch, { schema: patchSchema, lineWidth: -1, noRefs: true }),
    providerConfigSha256: modes.providerConfigSha256, previousRevision,
    configurationDigest: createHash('sha256').update(JSON.stringify([modes.providerConfigSha256, access.enabled, config.coordinatorOrigin,
      config.sharedSecretFile, access.authentication, access.identityTrust])).digest('hex') }
}

function validateSigningKey(config: BusinessLaunchConfig): void {
  const path = config.sharedSecretFile
  if (typeof path !== 'string' || !isAbsolute(path) || !existsSync(path) || realpathSync(path) !== path) throw new Error('业务启动配置的 sharedSecretFile 必须是已存在的规范化绝对路径')
  if (!statSync(path).isFile() || statSync(path).size < 32) throw new Error('业务数据根或共享密钥文件无效')
}

function readManager(path?: string) {
  if (!path || !existsSync(path)) return undefined
  const entries = yaml.load(readFileSync(path, 'utf8'), { schema: patchSchema }) ?? []
  if (!Array.isArray(entries) || entries.some(item => item?.insert !== undefined && !Array.isArray(item.insert))) throw new Error('业务来源 MCP 配置种子无效')
  const managers: any[] = managedMcpDeclarations(entries)
  if (managers.length > 1 || managers.length === 1 && !isReplaceableMcpDeclaration(managers[0])) {
    throw new Error('业务来源 MCP manager 声明冲突或配置无效')
  }
  return managers[0]
}

function nativeReadRule(rules: readonly OperationRule[], serverId: string, operationId: string, method: string) {
  if (isReservedCompositionToolName(operationId)) return
  const applicable = rules.filter(rule => rule.serverId === serverId && rule.operationId === operationId)
  const rule = applicable[0]
  return applicable.length === 1 && rule?.kind === 'read' && !rule.confirmation && rule.method === method ? rule : undefined
}

function nativeReadGroup(catalog: NonNullable<ReturnType<typeof readMcpRuntimeCatalog>>, id: string,
  rules: readonly OperationRule[], directSources: ReadonlySet<string>, readCompositions: ReturnType<typeof createCompositionReader>): boolean {
  const group = catalog.groups.find(group => group.id === id)
  const members = group?.members
  if (isPublishedCompositionGroup(group) && members?.length === 1 && !directSources.has(COMPOSITION_SERVICE_ID)) {
    const [member] = members
    if (!member.names.length || member.resourceUris?.length || member.resourceTemplates?.length) return false
    try {
      const { byName } = readCompositions()
      return member.names.every((name: string) => {
        const entry = byName.get(name)
        const binding = publishedCompositionReadBinding(entry)
        const proof = entry?.versions?.find(version => version.versionId === binding?.versionId)?.readProof
        return !!proof && !!nativeReadRule(rules, COMPOSITION_SERVICE_ID, name, 'TOOLS/CALL') && proof.leaves.every(leaf => {
          const rule = nativeReadRule(rules, leaf.serverId, leaf.operationId, 'GET')
          return rule?.target === leaf.target && JSON.stringify([...new Set(rule.queryParameters ?? [])].sort()) === JSON.stringify(leaf.queryParameters)
        })
      })
    } catch { return false }
  }
  return Array.isArray(members) && members.length > 0 && members.every(member => {
    const server = catalog.servers.find(server => server.id === member.serverId && server.enabled !== false)
    if (!server || server.id === COMPOSITION_SERVICE_ID || directSources.has(server.id)
      || member.resourceUris?.length || member.resourceTemplates?.length || !member.names?.length) return false
    return member.names.every((name: string) => !!nativeReadRule(rules, member.serverId, name, server.specUrl ? 'GET' : 'TOOLS/CALL'))
  })
}

export function sdkNativeMcpGroupIds(assetRoot: string, profileSeed: string | undefined): string[] {
  const config = readManager(profileSeed)?.config
  if (config === undefined) return []
  const ids = sdkNativeMcpGroupDeclarations(config)
  if (!ids.length) return []
  const catalog = readMcpRuntimeCatalog(assetRoot), access = readRuntimeBusinessAccess(assetRoot)
  const directSources = new Set<string>(config.servers.filter((server: any) => server?.enabled !== false && server && !isPlatformGroupReference(server))
    .map((server: any) => server.id))
  for (const group of config.groups ?? []) for (const member of group.members ?? []) directSources.add(member.serverId)
  const compositions = createCompositionReader(workspaceConfigPath(assetRoot, 'mcp-compositions.json'))
  for (const id of ids) {
    if (!access.enabled || !catalog || !nativeReadGroup(catalog, id, access.operations ?? [], directSources, compositions)) {
      throw new Error('SDK 来源的 MCP 发布组未登记为完整原生只读组：' + id)
    }
  }
  return ids
}

function selectNativeMcpPilot(input: {
  catalog: ReturnType<typeof readMcpRuntimeCatalog>; assetRoot: string; hostPackage: string; rules: readonly OperationRule[]
  declaredServers: any[]; retainedServers: any[]; groups: any[]; connectionEntries: any[]
  bindGroup(server: any): { url: string } | undefined
}) {
  const { catalog, assetRoot, hostPackage, rules, declaredServers, retainedServers, groups, connectionEntries, bindGroup } = input
  if (!catalog || !declaredServers.some(server => server.nativeBusiness === true)
    || !existsSync(hostPackage) || JSON.parse(readFileSync(hostPackage, 'utf8')).hepNativeBusinessMcp !== 1) return []
  const directSources = new Set([...declaredServers, ...retainedServers]
    .filter(server => !bindGroup(server)).map(server => server.id))
  for (const group of groups) for (const member of group.members) directSources.add(member.serverId)
  const explicitRefs = [...JSON.stringify(connectionEntries.map(item => item.config))
    .matchAll(/\/mcp\/(groups|servers)\/([A-Za-z0-9_-]{1,32})(?:\/v2)?(?=["/?#\s])/g)]
  for (const [, kind, id] of explicitRefs) if (kind === 'servers') directSources.add(id)
  const rawGroups = new Set(explicitRefs.filter(([, kind]) => kind === 'groups').map(([, , id]) => id))
  const wholeGroup = (server: any) => server.enabled !== false && (server.tools?.mode ?? 'all') === 'all'
    && (server.serverName === undefined || server.serverName === server.id) && bindGroup(server)?.url.endsWith('/v2')
  const readCompositions = createCompositionReader(workspaceConfigPath(assetRoot, 'mcp-compositions.json'))
  return [...new Set<string>(declaredServers.filter(server => {
    const retained = retainedServers.find(item => item.id === server.id)
    return server.nativeBusiness === true && wholeGroup(server) && (!retained || wholeGroup(retained))
      && !rawGroups.has(server.id) && nativeReadGroup(catalog, server.id, rules, directSources, readCompositions)
  }).map(server => server.id))]
}

type BusinessModes = ReturnType<typeof businessLaunchModes>

function businessMcpLaunch(config: BusinessLaunchConfig, input: BusinessRenderInput, modes: BusinessModes, operations: OperationRule[]) {
  // HOME 可能只有原生个性化设置。没有运行时覆写的 MCP 声明继续从固定来源装配。
  const sourceManager = readManager(input.profileSeed ?? join(dirname(input.profileManifest), 'web-profile.seed.patch.yml'))
  const manager = readManager(input.runtimeSettings) ?? sourceManager
  const retainedGroups = manager?.config.groups ?? []
  const declaredGroups = sourceManager?.config?.groups ?? []
  if (!Array.isArray(retainedGroups) || !Array.isArray(declaredGroups)) throw new Error('业务来源 MCP 配置种子无效')
  const projection = mcpRuntimeCatalogPath(config.assetRoot)
  const projected = existsSync(projection)
  const catalog = projected ? readMcpRuntimeCatalog(config.assetRoot) : undefined
  const openApiIds = new Set(catalog?.servers.filter(server => server.specUrl).map(server => server.id))
  const publishedGroupIds = new Set(catalog?.groups.map(group => group.id))
  const groups: { id: string; members: { serverId: string }[] }[] = retainedGroups.map((group: any) => {
    const declared = declaredGroups.find((item: any) => item.id === group.id)
    return { ...group, members: group.members.map((member: any) => {
      if (!openApiIds.has(member.serverId)) return member
      const source = declared?.members.find((item: any) => item.serverId === member.serverId)
      const next = { ...member }
      for (const field of ['resourceUris', 'resourceTemplates']) if (Array.isArray(member[field])) {
        next[field] = [...new Set(member[field].map((uri: string) => {
          const identity = resourceAddressIdentity(uri)
          return /^\/(?!\/)/.test(identity) && source?.[field]?.includes(identity) ? identity : uri
        }))]
      }
      return next
    }) }
  })
  groups.push(...declaredGroups.filter((group: any) => !retainedGroups.some((current: any) => current.id === group.id)))
  const declaredServers: any[] = sourceManager?.config.servers ?? []
  const retainedServers: any[] = manager?.config.servers ?? []
  const declaredServerIds = new Set(declaredServers.map(server => server.id))
  const retainedServerIds = new Set(retainedServers.map(server => server.id))
  const bindGroup = (server: any) => bindPlatformGroupConnection(server, id => platformGroupUrl(config.assetRoot, id))
  const pluginRoot = config.pluginRoot ?? join(programRoot, 'packages/tooling/hep-deploy/platform-support/plugin')
  const managedEntries = input.managedPatch ? yaml.load(readFileSync(input.managedPatch, 'utf8'), { schema: patchSchema }) : []
  if (!Array.isArray(managedEntries)) throw new Error('业务来源配置 Patch 无效')
  const connectionEntries = managedEntries.flatMap(item => [item, ...(item?.insert ?? [])])
    .filter(item => item?.id && item.config && item.id !== manager?.id)
  const fixed = verifiedRuntimeBundleRoot(config.assetRoot, input.runtimeBundle)
  const bundleRoot = fixed ?? pluginRoot
  const runtimeEntry = businessRuntimeEntry(bundleRoot, fixed ? 'fixed' : 'current')
  const nativeMcpGroupIds = modes.accessMode === 'authenticated' && modes.identityMode === 'published'
    ? selectNativeMcpPilot({ catalog, assetRoot: config.assetRoot, hostPackage: join(bundleRoot, businessRuntimeManifest(runtimeEntry)), rules: operations,
      declaredServers, retainedServers, groups, connectionEntries, bindGroup }) : []
  const nativeGroups = new Set(nativeMcpGroupIds)
  const missingGroups = declaredServers.filter(server => publishedGroupIds.has(server.id) && !retainedServerIds.has(server.id) && bindGroup(server))
  const managerConfig = manager && {
    servers: [...retainedServers, ...missingGroups].flatMap(server => {
      if (nativeGroups.has(server.id)) return []
      const group = bindGroup(server)
      if (group && catalog && !declaredServerIds.has(server.id) && !publishedGroupIds.has(server.id)) return []
      const selected = { id: server.id, enabled: server.enabled, tools: server.tools ?? { mode: 'all', names: [] } }
      if (group) return [{ ...selected, url: group.url }]
      return [typeof server.serverName === 'string' && server.serverName
        ? { ...selected, serverName: server.serverName } : selected]
    }),
    groups,
  }
  const enabledConnections: { id: string; url?: string }[] = managerConfig?.servers.filter((server: { enabled?: boolean }) => server.enabled !== false) ?? []
  const needsCompatibilityManager = !!managerConfig && (!nativeMcpGroupIds.length || enabledConnections.length > 0 || groups.length > 0)
  const pinnedManagerArtifact = !!input.runtimeBundle && input.runtimeBundle !== 'current' && existsSync(join(bundleRoot, 'business/mcp-manager.js'))
  const compositionResultGroupIds = catalog?.groups.filter(group => group.members.some((member: { serverId: string }) => member.serverId === COMPOSITION_SERVICE_ID)
    && (nativeGroups.has(group.id) || enabledConnections.some(server => server.id === group.id && 'url' in server))).map(group => group.id) ?? []
  const compositionMcpOnly = nativeMcpGroupIds.length + enabledConnections.length > 0
    && nativeMcpGroupIds.every(id => isPublishedCompositionGroup(catalog?.groups.find(group => group.id === id)))
    && enabledConnections.every(server => 'url' in server && isPublishedCompositionGroup(catalog?.groups.find(group => group.id === server.id)))
    && groups.every(group => isPublishedCompositionGroup(catalog?.groups.find(saved => saved.id === group.id)))
  return { manager, managerConfig, groups, catalog, projection, projected, pluginRoot, runtimeEntry, connectionEntries,
    nativeMcpGroupIds, enabledConnections, pinnedManagerArtifact, needsCompatibilityManager, compositionResultGroupIds, compositionMcpOnly }
}

function prepareBusinessNetwork(compose: any, service: any, input: BusinessRenderInput, businessBasePath: string) {
  delete service.network_mode
  service.networks = ['business']
  service.ports = [`127.0.0.1:${input.port}:${input.port}`]
  service.healthcheck = { ...service.healthcheck,
    test: ['CMD', 'node', '/opt/dsh-adapter/instance-healthcheck.mts', String(input.port), businessBasePath,
      BUSINESS_TRANSPORT_HEADER, BUSINESS_TRANSPORT_VERSION] }
  service.extra_hosts = [...new Set([...(service.extra_hosts ?? []), 'host.docker.internal:host-gateway'])]
  const workspaceLabels = Object.fromEntries(['io.hep.workspace', 'io.hep.instance']
    .filter(key => typeof service.labels?.[key] === 'string').map(key => [key, service.labels[key]]))
  compose.networks = { ...(compose.networks ?? {}), business: { driver: 'bridge',
    ...(Object.keys(workspaceLabels).length ? { labels: workspaceLabels } : {}) } }
  const command = service.command as string[]
  const host = command.indexOf('--host'), tail = command.indexOf('--no-open')
  if (host < 0 || tail < 0 || command.includes('/opt/dsh-adapter/verification-home-controls/web-unsafe-no-auth.patch.yml')) throw new Error('业务 Runtime 必须关闭免认证并保留明确监听配置')
  // CLI 禁止 wildcard；受管 WebServer 只在本实例 bridge 内监听全部接口。
  command[host + 1] = '127.0.0.1'
  command.splice(tail, 0, '--patch', containerPatch)
  service.environment.push(`HARNESS_ASSET_ROOT=${containerAssets}`)
  service.environment.push(`HARNESS_BUSINESS_AGENT_ID=${input.agentId}`)
  service.environment.push(`HARNESS_BUSINESS_INSTANCE_ID=${input.name}`)
}

function mountBusinessRuntime(service: any, config: BusinessLaunchConfig, input: BusinessRenderInput,
  mcp: ReturnType<typeof businessMcpLaunch>, unrestricted: boolean, toolControl: boolean) {
  const { manager, catalog, projection, projected, groups, pluginRoot, nativeMcpGroupIds, enabledConnections,
    needsCompatibilityManager, pinnedManagerArtifact } = mcp
  const configDirectory = join(config.assetRoot, 'config')
  const managementMcpFile = join(configDirectory, 'mcp-manager.json')
  const usesMcp = unrestricted || Boolean(manager)
  const scoped = input.harnessSchemaVersion === '3.0'
  const catalogBinding = scoped && usesMcp && catalog ? scopedManagedMcpCatalog({
    program: programRoot, dataRoot: config.assetRoot, name: input.name, catalog, unrestricted,
    selected: [...nativeMcpGroupIds, ...enabledConnections.map(server => server.id),
      ...groups.flatMap(group => group.members.map((member: { serverId: string }) => member.serverId))],
    materialize: input.materializeRuntimeBundle === true,
  }) : undefined
  // 管理面完整配置留在宿主，容器只读取已准备的运行投影。
  const configMounts = scoped || existsSync(managementMcpFile)
    ? ['business-access.json', 'sites.json'].filter(name => existsSync(join(configDirectory, name))).map(name => ({
      type: 'bind', source: join(configDirectory, name), target: `${containerAssets}/config/${name}`, read_only: true,
    }))
    : [{ type: 'bind', source: configDirectory, target: `${containerAssets}/config`, read_only: true }]
  if (!lstatSync(configDirectory).isDirectory() || (manager && !projected)
    || (usesMcp && projected && (!lstatSync(dirname(projection)).isDirectory() || !lstatSync(projection).isFile()))) {
    throw new Error('业务 Runtime 配置或 MCP 运行投影尚未准备；请运行平台 prepare')
  }
  const bundle = bindRuntimeBundle(config.assetRoot, pluginRoot, {
    control: toolControl || input.feedbackMode === true, feedback: input.feedbackMode === true,
    mcp: needsCompatibilityManager || pinnedManagerArtifact,
  }, input.runtimeBundle, input.materializeRuntimeBundle === true, input.expectedRuntimeBundle)
  service.volumes.push(
    { type: 'bind', source: bundle.root, target: containerPlugin, read_only: true, bind: { create_host_path: false } },
    ...configMounts,
    { type: 'bind', source: dirname(platformEntryProjectionPath(config.assetRoot)),
      target: dirname(platformEntryProjectionPath(containerAssets)), read_only: true, bind: { create_host_path: false } },
    ...(catalogBinding ? [{ type: 'bind', source: catalogBinding.path, target: mcpRuntimeCatalogPath(containerAssets),
      read_only: true, bind: { create_host_path: false } }]
      : !scoped && usesMcp && projected ? [{ type: 'bind', source: dirname(projection),
        target: dirname(mcpRuntimeCatalogPath(containerAssets)), read_only: true }] : []),
    ...(!unrestricted ? [{ type: 'bind', source: config.sharedSecretFile!, target: containerSecret, read_only: true }] : []),
    { type: 'bind', source: '${DSH_BUSINESS_PATCH_HOST:?业务控制 Patch 由启动器注入}', target: containerPatch, read_only: true },
  )
  return { catalogBinding, bundle }
}

// 平台分组连接随部署入口装配；固定 Candidate 及其摘要保持原样。
function projectBusinessMcpLinks(assetRoot: string, value: any): any {
  if (typeof value === 'string') {
    const match = /^https?:\/\/[^/]+\/.*mcp\/groups\/([A-Za-z0-9_-]{1,32})\/v2$/.exec(value)
    return match ? platformGroupUrl(assetRoot, match[1]!) : value
  }
  if (Array.isArray(value)) return value.map(item => projectBusinessMcpLinks(assetRoot, item))
  if (value instanceof String) return value
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, projectBusinessMcpLinks(assetRoot, item)]))
  return value
}

function businessWebUrl(config: BusinessLaunchConfig, input: BusinessRenderInput, gateway: Partial<BusinessGatewayConfig> | undefined,
  protocol: BusinessAccessProtocol, basePath: string) {
  if (protocol === 'http') return new URL(basePath, config.coordinatorOrigin).href
  return gatewayInstanceAccessUrl({ ...gateway, publicOrigin: config.coordinatorOrigin },
    { agentId: input.agentId, instanceId: input.name, accessProtocol: protocol })
}

function businessRuntimeSettings(config: BusinessLaunchConfig, input: BusinessRenderInput, modes: BusinessModes,
  mcp: ReturnType<typeof businessMcpLaunch>, capabilities: ReturnType<typeof readLocalCapabilities>, unrestricted: boolean,
  runtimeGeneration: string, businessBasePath: string) {
  const { nativeMcpGroupIds, compositionResultGroupIds, compositionMcpOnly } = mcp
  return {
    assetRoot: containerAssets, stateRoot: '/var/lib/dsh/' + BUSINESS_RUNTIME_STATE_DIRECTORY, ...(!unrestricted ? { sharedSecretFile: containerSecret } : {}),
    coordinatorOrigin: config.coordinatorOrigin, basePath: businessBasePath,
    workspacePath: input.workspacePath ?? '/work/harness/workspace', presetId: input.presetId ?? input.agentId,
    localTools: capabilities.localTools,
    ...(nativeMcpGroupIds.length ? { nativeMcpGroupIds } : {}),
    ...(compositionResultGroupIds.length ? { compositionResultGroupIds } : {}),
    ...(compositionMcpOnly ? { compositionMcpOnly: true as const } : {}),
    ...(!unrestricted || modes.accessMode === 'authenticated' ? { toolControl: true } : {}),
    ...(input.feedbackMode ? { feedbackMode: true } : {}),
    ...(modes.providerBindings !== undefined ? { providerBindingRevision: runtimeGeneration } : {}),
    // Runtime 启动时直接装载本代次的接入方式，避免依赖宿主登记的写入时序。
    access: {
      accessMode: modes.accessMode, identityMode: modes.identityMode,
      ...(modes.providerBindings !== undefined ? { providerBindings: modes.providerBindings } : {}),
    },
    binding: { workspaceId: input.workspaceId, agentId: input.agentId, instanceId: input.name,
      runtimeGeneration, sourceDigest: input.sourceDigest },
  }
}

/** 预览只计算装配；启动时在实例登记前固定所选包。 */
export function renderBusinessInstance(config: BusinessLaunchConfig, input: BusinessRenderInput) {
  if (!/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(input.name) || !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(input.agentId)
    || !input.sourceDigest || !input.workspaceId
    || !Number.isInteger(input.port) || input.port < 1 || input.port > 65535) throw new Error('业务实例登记参数无效')
  const access = readRuntimeBusinessAccess(config.assetRoot)
  const modes = businessLaunchModes(access, input)
  if (input.feedbackMode && !modes.development) throw new Error('评测反馈模式仅用于开发调试实例')
  const unrestricted = isUnrestrictedBusinessAccess(modes)
  if (!unrestricted) validateSigningKey(config)
  const compose = yaml.load(input.compose)
  const service = compose?.services?.dsh
  if (!service || service.network_mode !== 'host') throw new Error('业务 Compose 缺少受控 dsh 网络入口')
  const mcp = businessMcpLaunch(config, input, modes, access.operations ?? [])
  const { manager, managerConfig, connectionEntries, runtimeEntry, needsCompatibilityManager, nativeMcpGroupIds } = mcp
  const capabilities = readLocalCapabilities(input.sourcePaths?.managed ?? dirname(input.profileManifest))
  const runtimeGeneration = input.runtimeGeneration ?? randomUUID()
  const businessBasePath = `/agents/${input.agentId}/instances/${input.name}/`
  const runtimeConfig = businessRuntimeSettings(config, input, modes, mcp, capabilities, unrestricted, runtimeGeneration, businessBasePath)
  const connectionPatches = connectionEntries.flatMap(item => {
    const projected = projectBusinessMcpLinks(config.assetRoot, item.config)
    return JSON.stringify(projected) === JSON.stringify(item.config) ? [] : [{ id: item.id, config: projected }]
  })
  const patch = [
    { id: 'webserver', config: { host: '0.0.0.0', port: input.port, compression: 'gzip', compressionLevel: 1, compressionThresholdBytes: 1024 } },
    ...connectionPatches,
    { id: 'web-runtime', config: { publicUrl: businessWebUrl(config, input, access.gateway, modes.accessProtocol, businessBasePath) } },
    ...(manager ? [{ id: manager.id, disabled: true }] : []),
    ...createBusinessRuntimePatch(runtimeConfig, `${containerPlugin}/${runtimeEntry}`,
      needsCompatibilityManager ? `${containerPlugin}/business/mcp-manager.js` : undefined, managerConfig),
  ]
  prepareBusinessNetwork(compose, service, input, businessBasePath)
  const { catalogBinding, bundle } = mountBusinessRuntime(service, config, input, mcp, unrestricted, runtimeConfig.toolControl === true)
  return { compose: yaml.dump(compose, { lineWidth: -1, noRefs: true }), patch: yaml.dump(patch, { lineWidth: -1, noRefs: true, schema: patchSchema }),
    registration: { runtime_generation: runtimeGeneration, runtime_bundle: bundle.sha256, source_digest: input.sourceDigest,
      access_mode: modes.accessMode, identity_mode: modes.identityMode, access_protocol: modes.accessProtocol,
      ...(catalogBinding ? { mcp_config_revision: catalogBinding.revision } : {}),
      ...(nativeMcpGroupIds.length ? { native_mcp_group_ids: nativeMcpGroupIds } : {}),
      ...(input.feedbackMode ? { feedback_mode: true } : {}),
      ...(input.providerBindings ?? modes.providerBindings ? { provider_bindings: input.providerBindings ?? modes.providerBindings } : {}),
      ...(modes.providerConfigSha256 ? { provider_config_sha256: modes.providerConfigSha256 } : {}),
      origin: `http://127.0.0.1:${input.port}`, scheduling_supported: true },
    runtimeConfig, localModelRoutes: capabilities.localModelRoutes }
}

const businessStartupErrors = new Set([
  'MCP 设置必须是普通文件', 'MCP 运行设置已变化，请重新预览重载', 'MCP 配置种子无效',
  'MCP manager 声明冲突或缺少连接列表', 'MCP 连接身份无效或重复',
  '业务数据根或共享密钥文件无效', '业务访问配置尚未启用', '协调器必须使用不含路径和凭据的 HTTP 来源地址',
  '业务实例身份模式无效',
  '评测反馈模式仅用于开发调试实例',
  '实例 Runtime 包与预览不一致，请重新预览', '已固定的实例 Runtime 包丢失或摘要改变', '实例 Runtime 包文件或摘要不符',
  '业务实例访问方式无效',
  '业务实例提供方绑定无效', '提供方绑定或配置与预览不一致，请重新预览；本次未执行',
  '实例现有启动合同与登记不一致',
  '请先选择需要登录的访问方式，再绑定登录认证或身份信任提供方',
  '业务实例创建模式快照无效',
  'bridge 容器不能使用宿主回环地址访问协调器；请配置可达宿主地址', '业务插件根路径无效',
  '业务 Runtime 插件尚未构建', '业务 MCP manager 插件尚未构建', '业务来源 MCP 配置种子无效',
  '业务 Runtime 配置或 MCP 专用凭据目录尚未准备；请运行平台 prepare',
  '业务来源 MCP manager 声明冲突或配置无效', '业务来源配置 Patch 无效', '业务本地能力声明必须是受控普通文件',
  '业务本地能力声明无效', '业务资产在计划后已改变', '业务实例登记参数无效',
  '业务 Compose 缺少受控 dsh 网络入口', '业务 Runtime 必须关闭免认证并保留明确监听配置',
  '业务启动配置的 assetRoot 必须是已存在的规范化绝对路径',
  '业务启动配置的 sharedSecretFile 必须是已存在的规范化绝对路径',
  '实例未向业务网关开放', '业务网关公开来源无效', '业务实例名称无效', '业务实例归属不匹配',
  '实例没有已核对的业务接入登记', '业务实例来源与网关登记不一致', '业务实例接入地址无效',
  '业务 Runtime 必须使用本机或私网地址', '业务实例 Web 基址与实例入口不一致',
  '业务网关中同名实例的来源、访问方式或实例阶段不一致，拒绝覆盖',
  '业务网关尚未配置，无法创建受控实例',
  '业务网关登记配置无效，拒绝删除受控实例',
  '受控实例来源登记不完整，拒绝删除；请先核对实例与网关配置',
  '实例名必须是小写 kebab-case',
  '业务网关配置持续被占用或保存锁未释放；请稍后重试并核对配置锁',
])

export function businessStartupFailure(error: unknown, command?: string) {
  if (error instanceof Error && (businessStartupErrors.has(error.message) || command === '--prepare-mounts' || command === '--prepare-managed')) return error.message
  if (command === '--entry' || command === '--check-entry') return '业务网页入口配置或实例登记读取失败，请核对当前数据工作区与网关登记'
  return '业务启动配置或来源文件解析失败'
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv[2] === '--prepare-managed') {
      const { candidate, dryRun, sourceRef, sourcePath } = JSON.parse(readFileSync(0, 'utf8'))
      console.log(JSON.stringify(prepareManagedMount(candidate, resolve(process.argv[3]!), dryRun === true, sourceRef, sourcePath)))
      process.exit(0)
    }
    if (process.argv[2] === '--prepare-mounts') {
      const input = JSON.parse(readFileSync(0, 'utf8'))
      console.log(JSON.stringify(prepareRuntimeConfiguration(resolve(process.argv[3]!), input.sitesFile, input.uid, input.gid, input.business)))
      process.exit(0)
    }
    if (process.argv[2] === '--initialize-web-profile') {
      const input = JSON.parse(readFileSync(0, 'utf8'))
      initializeBusinessWebProfile(input.assetRoot, input.settings, input.profileManifest, input.uid, input.gid, input.seed)
      console.log('{}')
      process.exit(0)
    }
    if (process.argv[2] === '--capabilities') {
      console.log(JSON.stringify(readLocalCapabilities(resolve(process.argv[3]!))))
      process.exit(0)
    }
    // 此独立进程后续读取受管配置和登记；插件路径仍由本模块的位置决定。
    bindBusinessCommandAuthority()
    if (process.argv[2] === '--preflight-registration') {
      const input = JSON.parse(readFileSync(0, 'utf8'))
      await preflightGatewayRegistration(resolve(process.argv[3]!), input.registration, false, input.previousSourceDigest)
      console.log(JSON.stringify({ valid: true }))
      process.exit(0)
    }
    if (process.argv[2] === '--register') {
      const assetRoot = resolve(process.argv[3]!), instanceId = process.argv[4]!
      console.log(JSON.stringify({ url: await registerStartedBusinessInstance(defaultProgramRoot(), assetRoot, instanceId, process.argv[5]) }))
      process.exit(0)
    }
    if (process.argv[2] === '--entry') {
      const assetRoot = resolve(process.argv[3]!), agentId = process.argv[4]!, instanceId = process.argv[5]!
      const url = await businessGatewayEntry(assetRoot, agentId, instanceId)
      const access = effectiveBusinessAccess(assetRoot, JSON.parse(readFileSync(join(assetRoot, 'config/business-access.json'), 'utf8')))
      const selected = access.gateway.instances.find((item: { agentId: string; instanceId: string }) => item.agentId === agentId && item.instanceId === instanceId)
      console.log(JSON.stringify({ url, accessMode: selected?.accessMode === 'anonymous' ? 'anonymous' : 'authenticated' }))
      process.exit(0)
    }
    if (process.argv[2] === '--check-entry') {
      const { checkBusinessGatewayEntry } = await import('../../../host/hep-gateway/contracts/entry.ts')
      console.log(JSON.stringify(await checkBusinessGatewayEntry(resolve(process.argv[3]!), process.argv[4]!, process.argv[5]!)))
      process.exit(0)
    }
    if (process.argv[2] === '--provider-rebind') {
      const input = JSON.parse(readFileSync(0, 'utf8'))
      const config = readBusinessLaunchConfig(resolve(process.argv[3]!), input)
      console.log(JSON.stringify(rebindBusinessRuntime(config, input)))
      process.exit(0)
    }
    const text = readFileSync(0, 'utf8').trim(), input = text ? JSON.parse(text) : undefined
    const config = readBusinessLaunchConfig(resolve(process.argv[2]!), input)
    const preview = previewBusinessConfig(config, input)
    if (input?.compose && input?.sourcePaths && preview.sourceDigest !== input.sourceDigest) throw new Error('业务资产在计划后已改变')
    console.log(JSON.stringify(input?.compose ? renderBusinessInstance(config, input) : preview))
  } catch (error) {
    console.error(`BUSINESS_STARTUP_ERROR:${businessStartupFailure(error, process.argv[2])}`)
    process.exitCode = 1
  }
}
