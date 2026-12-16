import { workspaceLocalPath } from '../paths.mts'
import { createWorkspaceOperation } from '../workspace-scratch.mts'
import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, closeSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, readlinkSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { decode, encode, McpConfigStore, mcpRuntimeCatalogPath, type McpConfiguration } from '../plugin/src/mcp/store.ts'
import { checkMcpGroupShape, checkMcpServerShape, isRecord, mcpServerFields, onlyFields } from '../plugin/src/mcp/configuration-shape.ts'
import { mcpRegistryEnabled } from '../store/mcp-credentials-projection.mts'
import migrationLayout from './mcp-migration-layout.json' with { type: 'json' }

const configPath = 'mcp/manager.json'
const legacyConfigPath = migrationLayout.previousManager
const { previous: activeSecret, older: oldSecret, alias, lockAlias: oldLockAlias } = migrationLayout.sidecars
const paths = Object.values(migrationLayout.sidecars)
const locks = [
  configPath + '.lock', 'mcp/.local/credentials/credentials.lock',
  '.local/credentials/mcp-manager/credentials.lock', 'config/mcp-manager.json.lock',
]
type Artifact = { path: string; bytes: Buffer } | { path: string; target: string }
type Plan = { root: string; credentialRoot: string; source: string; original: Buffer; canonical: unknown; sourceVersion: 1 | 2
  sourceDigest: string; retired: Artifact[]; rewrite: boolean }

type LegacyDocument = { schemaVersion: 1; servers: any[]; groups: any[] }
type LegacyCredentials = { schemaVersion: 1; sharedToken: string; servers: Record<string, {
  apiKey?: string; loginUsername?: string; loginPassword?: string; headers?: Record<string, string>
}> }

const legacyServerFields = new Set([...mcpServerFields, 'authType', 'authHeader', 'loginUrl', 'loginTokenPath'])
const headerFields = new Set(['name'])
const privateFields = new Set(['apiKey', 'loginUsername', 'loginPassword', 'headers'])
const credentialFields = ['apiKey', 'loginUsername', 'loginPassword'] as const

function checkLegacyDocument(document: any, secrets: any): asserts document is LegacyDocument {
  if (!isRecord(document) || !onlyFields(document, new Set(['schemaVersion', 'servers', 'groups']))
    || document.schemaVersion !== 1 || !Array.isArray(document.servers) || !Array.isArray(document.groups)
    || !isRecord(secrets) || secrets.schemaVersion !== 1 || typeof secrets.sharedToken !== 'string'
    || !onlyFields(secrets, new Set(['schemaVersion', 'sharedToken', 'servers']))
    || !isRecord(secrets.servers)) throw new Error('MCP 数据配置或本地凭据结构无效')
  for (const server of document.servers) {
    if (!isRecord(server) || !onlyFields(server, legacyServerFields)
      || server.headers !== undefined && (!Array.isArray(server.headers)
        || server.headers.some((header: unknown) => !isRecord(header) || !onlyFields(header, headerFields)
          || typeof header.name !== 'string'))) throw new Error('MCP 服务公开配置含无效字段或凭据')
    checkMcpServerShape(server)
  }
  checkMcpGroupShape(document.groups)
  for (const [id, value] of Object.entries(secrets.servers)) {
    if (!document.servers.some(server => server.id === id) || !isRecord(value) || !onlyFields(value, privateFields)
      || credentialFields.some(key => value[key] !== undefined && typeof value[key] !== 'string')
      || value.headers !== undefined && (!isRecord(value.headers)
        || Object.entries(value.headers).some(([name, item]) => typeof item !== 'string'
          || !document.servers.find((server: any) => server.id === id)?.headers?.some((header: { name: string }) => header.name === name)))) {
      throw new Error('MCP 本地凭据与服务配置不一致')
    }
  }
}

function mergeLegacyCredentials(document: LegacyDocument, secrets: LegacyCredentials): McpConfiguration {
  return { servers: document.servers.map(server => {
    const privateValue = secrets.servers[server.id] ?? {}
    return { ...server,
      ...Object.fromEntries(credentialFields.filter(key => Object.hasOwn(privateValue, key)).map(key => [key, privateValue[key]])),
      ...(server.headers !== undefined ? { headers: server.headers.map((header: { name: string }) => ({
        ...header, value: privateValue.headers?.[header.name] ?? '',
      })) } : {}),
    }
  }), groups: document.groups, sharedToken: secrets.sharedToken }
}

/** 仅由显式迁移读取旧公开配置及其所属凭据。 */
export function convertLegacyMcpDocument(document: unknown, credentials: unknown) {
  checkLegacyDocument(document, credentials)
  const canonical = encode(mergeLegacyCredentials(document, credentials as LegacyCredentials))
  decode(canonical)
  return canonical
}

function lstat(path: string) {
  try { return lstatSync(path) } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return undefined
  }
}

function entry(root: string, path: string): Artifact | undefined {
  const parts = path.split('/')
  for (let depth = 1; depth < parts.length; depth++) {
    const folder = join(root, ...parts.slice(0, depth)), state = lstat(folder)
    if (state && !state.isDirectory()) throw new Error(`MCP 路径必须为实体目录：${relative(root, folder)}`)
  }
  const absolute = join(root, path), state = lstat(absolute)
  if (!state) return
  if (state.isFile()) return { path, bytes: readFileSync(absolute) }
  if (state.isSymbolicLink() && (path === alias || path === oldLockAlias)) {
    const target = readlinkSync(absolute)
    const file = path === alias ? 'credentials.json' : 'credentials.lock'
    const allowed = ['mcp/.local/credentials', '.local/credentials/mcp-manager'].map(parent =>
      relative(dirname(absolute), join(root, parent, file)))
    if (allowed.includes(target)) return { path, target }
  }
  throw new Error(`MCP 迁移路径不是普通文件或已知兼容链接：${path}`)
}

function json(artifact: Artifact | undefined, label: string): any {
  try {
    if (!artifact || !('bytes' in artifact)) throw new Error('not a file')
    return JSON.parse(artifact.bytes.toString('utf8'))
  } catch { throw new Error(`MCP ${label}缺失或 JSON 无效`) }
}

/** 离线升级只按现行管理文件决定是否需要迁移。 */
export function hasCanonicalMcpSchema(dataRoot: string): boolean {
  const manager = entry(resolve(dataRoot), configPath)
  if (!manager) return false
  const version = json(manager, '配置')?.schemaVersion
  if (version !== 1 && version !== 2) throw new Error('MCP 配置版本不受迁移命令支持')
  return version === 2
}

function migrationSidecars(root: string, credentialRoot: string) {
  const sidecars = paths.flatMap(path => entry(credentialRoot, path) ?? [])
  const legacyLock = sidecars.some(item => item.path === oldLockAlias && 'bytes' in item)
  const saving = [root, credentialRoot].some(directory => locks.some(path => lstat(join(directory, path))))
  if (legacyLock || saving) throw new Error('MCP 数据正在保存，未迁移')
  return sidecars
}

/** 新路径的 v1 配置只关联同一布局的凭据。其他已知旧路径登记为待归档对象。 */
export function planMcpSchemaMigration(dataRoot: string, previousRoot = dataRoot): Plan {
  const root = resolve(dataRoot)
  const credentialRoot = resolve(previousRoot)
  const manager = entry(root, configPath)
  const legacy = manager ? undefined : entry(root, legacyConfigPath)
  const source = manager ?? legacy
  if (!source || !('bytes' in source)) throw new Error('MCP 配置缺失或 JSON 无效')
  const document = json(source, '配置')
  const sidecars = migrationSidecars(root, credentialRoot)
  // 全量更新从只读备份取凭据，迁移归档只移动新数据根里的文件。
  const retired = credentialRoot === root ? [...sidecars] : []
  const digest = createHash('sha256').update(source.bytes)
  if (document?.schemaVersion === 2) {
    decode(document)
    if (legacy) retired.unshift(legacy)
    return { root, credentialRoot, source: source.path, original: source.bytes, canonical: document, sourceVersion: 2, sourceDigest: digest.digest('hex'), retired, rewrite: Boolean(legacy) }
  }
  if (document?.schemaVersion !== 1) throw new Error('MCP 配置版本不受迁移命令支持')
  const archivedSidecars = sidecars.filter(item => (item.path === oldSecret || item.path === alias) && 'bytes' in item)
  if (legacy && archivedSidecars.length > 1 && !same(archivedSidecars[0], archivedSidecars[1])) {
    throw new Error('MCP 旧路径的两份凭据文件不同；请核对来源后迁移')
  }
  const sidecar = legacy ? archivedSidecars[0] : sidecars.find(item => item.path === activeSecret)
  const credentials = !sidecar && !sidecars.length
    ? { schemaVersion: 1, sharedToken: '', servers: {} }
    : json(sidecar, '当前布局凭据')
  if (sidecar && 'bytes' in sidecar) digest.update('\0').update(sidecar.bytes)
  if (legacy) retired.unshift(legacy)
  return { root, credentialRoot, source: source.path, original: source.bytes, retired, rewrite: true, sourceVersion: 1,
    canonical: convertLegacyMcpDocument(document, credentials), sourceDigest: digest.digest('hex') }
}

function same(left: Artifact | undefined, right: Artifact) {
  if (!left) return false
  return 'bytes' in left && 'bytes' in right ? left.bytes.equals(right.bytes)
    : 'target' in left && 'target' in right && left.target === right.target
}

function replace(root: string, path: string, payload: string | Buffer, mode = 0o600, create = false) {
  const staging = createWorkspaceOperation(root, 'mcp-migration', dirname(path))
  const temporary = join(staging, 'content')
  try {
    const fd = openSync(temporary, 'wx', mode)
    try { writeFileSync(fd, payload); fsyncSync(fd) } finally { closeSync(fd) }
    if (create) linkSync(temporary, path)
    else renameSync(temporary, path)
  } finally { rmSync(staging, { recursive: true, force: true }) }
}

function managerPayload(plan: Plan): Buffer {
  return plan.sourceVersion === 2 ? plan.original : Buffer.from(JSON.stringify(plan.canonical, null, 2) + '\n')
}

function publishManager(plan: Plan, manager: string, recovery: string) {
  if (plan.source === configPath) {
    const backup = join(recovery, configPath)
    mkdirSync(dirname(backup), { recursive: true, mode: 0o700 })
    writeFileSync(backup, plan.original, { flag: 'wx', mode: 0o600 })
    replace(plan.root, manager, managerPayload(plan))
  } else {
    mkdirSync(dirname(manager), { recursive: true, mode: 0o700 })
    replace(plan.root, manager, managerPayload(plan), 0o600, true)
  }
}

function lockLegacyManager(plan: Plan) {
  if (plan.source !== legacyConfigPath) return
  const path = join(plan.root, legacyConfigPath + '.lock')
  const fd = openSync(path, 'wx', 0o600)
  const release = () => { closeSync(fd); rmSync(path) }
  try {
    if (!readFileSync(join(plan.root, plan.source)).equals(plan.original)) throw new Error('MCP 迁移来源已变化，未覆盖并行修改')
    return release
  } catch (error) { release(); throw error }
}

function restoreManager(plan: Plan, manager: string, managerMode: number) {
  const current = entry(plan.root, configPath)
  if (!current || !('bytes' in current) || !current.bytes.equals(managerPayload(plan))) {
    throw new Error('新配置已被并行更新，未覆盖')
  }
  if (plan.source === configPath) replace(plan.root, manager, plan.original, managerMode)
  else rmSync(manager)
}

function archiveRetired(plan: Plan, recovery: string, moved: string[]) {
  for (const { path } of plan.retired) {
    const target = join(recovery, path)
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
    renameSync(join(plan.root, path), target)
    moved.push(path)
    if (lstatSync(target).isFile()) chmodSync(target, 0o600)
  }
}

function restoreArchived(root: string, recovery: string, moved: string[], restoreConfig?: () => void, restoreCatalog?: () => void) {
  const failures: unknown[] = []
  const restore = (run: () => void) => { try { run() } catch (failure) { failures.push(failure) } }
  if (restoreConfig) restore(restoreConfig)
  const retainCanonical = failures.length > 0
  for (const path of moved.reverse()) {
    if (path === legacyConfigPath && retainCanonical) continue
    restore(() => renameSync(join(recovery, path), join(root, path)))
  }
  if (restoreCatalog) restore(restoreCatalog)
  return failures
}

function archivePlan(plan: Plan, programRoot?: string) {
  const recovery = workspaceLocalPath(plan.root, 'mcp-migrations', randomUUID())
  mkdirSync(recovery, { recursive: true, mode: 0o700 })
  const manager = join(plan.root, configPath)
  const managerMode = lstatSync(join(plan.root, plan.source)).mode & 0o777
  const runtime = mcpRuntimeCatalogPath(plan.root)
  const runtimeState = entry(plan.root, relative(plan.root, runtime))
  const runtimeBytes = runtimeState && 'bytes' in runtimeState ? runtimeState.bytes : undefined
  const moved: string[] = []
  let published = false
  let runtimeWritten = false
  try {
    if (plan.rewrite) {
      publishManager(plan, manager, recovery)
      published = true
    }
    archiveRetired(plan, recovery, moved)
    // PG 接管时由独立登记流程刷新投影，升级前的文件不会生成另一份授权。
    if (!mcpRegistryEnabled(programRoot)) new McpConfigStore(plan.root, () => {}, programRoot).prepareRuntimeCatalog()
    runtimeWritten = true
    writeFileSync(join(recovery, 'receipt.json'), JSON.stringify({ status: 'applied',
      paths: [...(published ? [configPath] : []), ...moved] }, null, 2) + '\n', { mode: 0o600 })
    return recovery
  } catch (error) {
    const config = published ? () => restoreManager(plan, manager, managerMode) : undefined
    const catalog = runtimeWritten ? () => {
      if (runtimeBytes) replace(plan.root, runtime, runtimeBytes)
      else rmSync(runtime, { force: true })
    } : undefined
    const failures = restoreArchived(plan.root, recovery, moved, config, catalog)
    if (failures.length) throw new AggregateError(failures, `MCP 迁移回滚未完成，请核对恢复目录：${recovery}`, { cause: error })
    throw error
  }
}

export function applyMcpSchemaMigration(plan: Plan, programRoot?: string) {
  if (!plan.rewrite && !plan.retired.length) return
  const lock = workspaceLocalPath(plan.root, 'mcp-migration.lock')
  mkdirSync(dirname(lock), { recursive: true, mode: 0o700 })
  mkdirSync(lock, { mode: 0o700 })
  let releaseLegacy: (() => void) | undefined
  try {
    const current = planMcpSchemaMigration(plan.root, plan.credentialRoot)
    if (current.source !== plan.source || current.sourceDigest !== plan.sourceDigest || current.retired.length !== plan.retired.length
        || plan.retired.some(item => !same(current.retired.find(candidate => candidate.path === item.path), item))) {
      throw new Error('MCP 迁移来源已变化，未覆盖并行修改')
    }
    releaseLegacy = lockLegacyManager(plan)
    return archivePlan(plan, programRoot)
  } finally {
    try { releaseLegacy?.() } finally { rmSync(lock, { recursive: true, force: true }) }
  }
}

export function mcpSchemaMigrationPaths(plan: Plan) {
  return [...(plan.rewrite ? [configPath] : []), ...plan.retired.map(item => item.path)]
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    if (process.argv[2] !== '--convert-home') throw new Error()
    // 内部转换结果只返回给读取 stdin/stdout 的迁移父进程。
    const { publicConfiguration, credentials } = JSON.parse(readFileSync(0, 'utf8'))
    process.stdout.write(JSON.stringify(convertLegacyMcpDocument(publicConfiguration, credentials)))
  } catch {
    process.stderr.write('原生 MCP 配置无法转换；保留原配置。\n')
    process.exitCode = 1
  }
}
