import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { closeSync, existsSync, fchmodSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { prepareBusinessRuntimeFile } from '../business-control/secret-file.ts'
import { workspaceConfigPath } from '../workspace.ts'
import { checkMcpGroupShape, checkMcpServerShape, isRecord, mcpServerFields, onlyFields } from './configuration-shape.ts'
import { migrateServiceOrigins } from '../../../../plugins/mcp-manager/resource-address.ts'
import { mcpAuthorityProjectionPath, mcpRegistryEnabled, readMcpAuthorityProjection, writeMcpAuthorityProjection,
  type McpCredentialProjection } from '../../../store/mcp-credentials-projection.mts'

export type McpConfiguration = { servers: any[]; groups: any[]; sharedToken: string; sourceTokenDigests?: Record<string, string> }
export type McpConfigurationView = { revision: string; value: McpConfiguration; publicUrl?: string }

/** Runtime 只读取平台已有分组凭据，不把它投影进 Candidate。 */
export function readMcpSharedToken(assetRoot: string): string {
  if (mcpRegistryEnabled()) {
    const token = readMcpAuthorityProjection(assetRoot).sharedToken
    if (!token) throw new Error('MCP 分组凭据不可用')
    return token
  }
  const file = workspaceConfigPath(assetRoot, 'mcp-manager.json')
  const document = existsSync(file) ? readJson(file).value : undefined
  if (document && document.schemaVersion !== 2) throw new Error('MCP 分组凭据不可用；请先运行 hep mcp migrate')
  const token = document ? document.publicationAuth?.bearerToken : readMcpRuntimeCatalog(assetRoot)?.sharedToken
  if (typeof token !== 'string' || !token) throw new Error('MCP 分组凭据不可用')
  return token
}

function readJson(path: string): { raw: string; value: any } {
  let raw: string
  try { raw = readFileSync(path, 'utf8') }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error('MCP 数据配置或本地凭据不存在；请运行平台 prepare 初始化，旧配置使用 hep mcp migrate')
    throw error
  }
  try { return { raw, value: JSON.parse(raw) } }
  catch { throw new Error('MCP 数据配置或本地凭据 JSON 无效') }
}

export function mcpConfigurationSchemaVersion(assetRoot: string): unknown {
  return readJson(workspaceConfigPath(assetRoot, 'mcp-manager.json')).value?.schemaVersion
}

const authFields = ['authType', 'authHeader', 'apiKey', 'loginUrl', 'loginUsername', 'loginPassword', 'loginTokenPath'] as const
const canonicalServerFields = new Set([...mcpServerFields, 'auth'])
const headerNamePattern = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/
const tokenPathPattern = /^[A-Za-z_][\w-]*(?:\.[A-Za-z_][\w-]*)*$/

export function sourceTokenDigests(value: unknown, sharedToken: string, servers: any[]): Record<string, string> | undefined {
  if (value === undefined) return undefined
  const sharedDigest = createHash('sha256').update(sharedToken).digest('hex')
  if (!isRecord(value)) throw new Error('MCP 来源凭据摘要必须是按来源 ID 登记的对象')
  const digests = new Set([sharedDigest])
  const sourceIds = new Set(servers.filter(server => /^[a-zA-Z0-9_-]{1,32}$/.test(server.id)).map(server => server.id))
  for (const [id, digest] of Object.entries(value)) {
    if (!sourceIds.has(id) || typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest) || digests.has(digest)) {
      throw new Error('MCP 来源凭据摘要无效或重用')
    }
    digests.add(digest)
  }
  return Object.keys(value).length ? value : undefined
}

export function encode(value: McpConfiguration) {
  const servers = value.servers.map(server => {
    const { authType, authHeader, apiKey, loginUrl, loginUsername, loginPassword, loginTokenPath, ...configuration } = server
    if (authFields.some(key => server[key] !== undefined && typeof server[key] !== 'string')) {
      throw new Error('MCP 授权字段必须是字符串')
    }
    if (!Object.hasOwn(configuration, 'specUrl') && (authType || apiKey || loginUrl || loginUsername || loginPassword)) {
      throw new Error('现成 MCP 连接的授权须使用请求 Header')
    }
    let auth
    switch (authType) {
      case 'credential':
        auth = { type: 'header', name: authHeader || 'Authorization', value: apiKey ?? '' }
        break
      case 'login':
        auth = { type: 'passwordToken', tokenEndpoint: loginUrl ?? '', username: loginUsername ?? '',
          password: loginPassword ?? '', tokenResponsePath: loginTokenPath || 'token' }
        break
      case undefined:
      case '':
        auth = apiKey ? { type: 'openapiSecurity', credential: apiKey } : { type: 'none' }
        break
      default:
        throw new Error('MCP 授权方式无效')
    }
    return { ...configuration, auth }
  })
  return { schemaVersion: 2, servers, groups: value.groups, publicationAuth: { bearerToken: value.sharedToken } }
}

function decodeAuth(auth: any): Record<string, string> {
  if (!isRecord(auth)) throw new Error('MCP 授权配置无效')
  const matches = (...fields: string[]) => onlyFields(auth, new Set(['type', ...fields]))
    && fields.every(field => typeof auth[field] === 'string')
  if (auth.type === 'none' && matches()) return {}
  if (auth.type === 'header' && matches('name', 'value') && headerNamePattern.test(auth.name) && !/[\r\n]/.test(auth.value)) {
    return { authType: 'credential', authHeader: auth.name, apiKey: auth.value }
  }
  if (auth.type === 'passwordToken' && matches('tokenEndpoint', 'username', 'password', 'tokenResponsePath')
    && tokenPathPattern.test(auth.tokenResponsePath)) {
    return { authType: 'login', loginUrl: auth.tokenEndpoint, loginUsername: auth.username, loginPassword: auth.password,
      loginTokenPath: auth.tokenResponsePath }
  }
  if (auth.type === 'openapiSecurity' && matches('credential')) return { apiKey: auth.credential }
  throw new Error('MCP 授权配置无效')
}

export function decode(document: any): McpConfiguration {
  if (!isRecord(document) || !onlyFields(document, new Set(['schemaVersion', 'servers', 'groups', 'publicationAuth']))
    || document.schemaVersion !== 2 || !Array.isArray(document.servers) || !Array.isArray(document.groups)
    || !isRecord(document.publicationAuth) || !onlyFields(document.publicationAuth, new Set(['bearerToken']))
    || typeof document.publicationAuth.bearerToken !== 'string') throw new Error('MCP 配置结构无效')
  const servers: Record<string, any>[] = document.servers.map(server => {
    if (!isRecord(server) || !onlyFields(server, canonicalServerFields)) throw new Error('MCP 服务配置含无效字段')
    const { auth, headers, ...configuration } = server
    const credentials = decodeAuth(auth)
    if (!Object.hasOwn(configuration, 'specUrl') && auth.type !== 'none') throw new Error('现成 MCP 连接的授权须使用请求 Header')
    const names = new Set<string>(auth.type === 'header' ? [auth.name.toLowerCase()] : [])
    if (headers !== undefined && (!Array.isArray(headers) || headers.some(header => {
      if (!isRecord(header) || !onlyFields(header, new Set(['name', 'value']))
        || typeof header.name !== 'string' || !headerNamePattern.test(header.name)
        || typeof header.value !== 'string' || /[\r\n]/.test(header.value)) return true
      const name = header.name.toLowerCase()
      if (names.has(name)) return true
      names.add(name)
      return false
    }))) throw new Error('MCP Header 无效或重复')
    return { ...configuration, ...credentials, ...(headers === undefined ? {} : { headers }) }
  })
  for (const server of servers) checkMcpServerShape(server)
  checkMcpGroupShape(document.groups)
  return { servers, groups: document.groups, sharedToken: document.publicationAuth.bearerToken }
}

export function mcpRuntimeCatalogPath(assetRoot: string): string {
  return join(assetRoot, 'mcp/.local/runtime/manager.json')
}

export function readMcpRuntimeCatalog(assetRoot: string): McpConfiguration | undefined {
  const path = mcpRuntimeCatalogPath(assetRoot)
  if (!existsSync(path)) return undefined
  const { value } = readJson(path)
  if (value?.schemaVersion !== 'runtime' || !Array.isArray(value.servers) || !Array.isArray(value.groups)
    || typeof value.publicationAuth?.bearerToken !== 'string') {
    throw new Error('业务 MCP 目录格式无效')
  }
  return { servers: value.servers, groups: value.groups, sharedToken: value.publicationAuth.bearerToken }
}

function atomicReplace(path: string, content: string, mode: number, business = false, beforePublish?: () => void): void {
  mkdirSync(dirname(path), { recursive: true })
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`
  const file = openSync(temporary, 'wx', mode)
  try {
    try { writeFileSync(file, content); fchmodSync(file, mode); fsyncSync(file) }
    finally { closeSync(file) }
    if (business) prepareBusinessRuntimeFile(temporary)
    beforePublish?.()
    renameSync(temporary, path)
  }
  finally { if (existsSync(temporary)) unlinkSync(temporary) }
}

/** 工作区 MCP 配置的唯一可写入口。 */
export class McpConfigStore {
  private readonly assetRoot: string
  private readonly validate: (value: McpConfiguration) => void
  private readonly authority: boolean
  constructor(assetRoot: string, validate: (value: McpConfiguration) => void, program?: string) {
    this.assetRoot = assetRoot
    this.validate = validate
    this.authority = mcpRegistryEnabled(program)
  }
  private get configFile(): string { return workspaceConfigPath(this.assetRoot, 'mcp-manager.json') }
  private get lockFile(): string { return this.configFile + '.lock' }
  private readView(): McpConfigurationView {
    const { raw, value: document } = readJson(this.configFile)
    if (document?.schemaVersion !== 2) throw new Error('MCP 配置须为 v2；请先运行 hep mcp migrate')
    const value = decode(document)
    this.validate(value)
    return { revision: createHash('sha256').update(raw).digest('hex'), value }
  }
  view(): McpConfigurationView {
    if (this.authority) {
      const { value: document } = readJson(this.configFile)
      if (document?.schemaVersion !== 2) throw new Error('MCP 配置须为 v2；请先运行 hep mcp migrate')
      const projected = readMcpAuthorityProjection(this.assetRoot)
      const { groups } = document
      if (!Array.isArray(groups)) throw new Error('MCP 分组定义必须是数组')
      const value = { servers: projected.servers, sharedToken: projected.sharedToken, groups,
        ...(projected.sourceTokenDigests ? { sourceTokenDigests: projected.sourceTokenDigests } : {}) }
      this.validate(value)
      return { value, revision: createHash('sha256').update(projected.revision).update(JSON.stringify(groups)).digest('hex') }
    }
    return this.readView()
  }
  prepareRuntimeCatalog(): void
  prepareRuntimeCatalog(prepare: (publish: () => void) => Promise<void>): Promise<void>
  prepareRuntimeCatalog(prepare?: (publish: () => void) => Promise<void>): void | Promise<void> {
    const publish = () => this.writeRuntimeCatalog(this.view().value)
    if (!prepare) return this.withLock(publish)
    // 首次建档、数据库读取、发布及失败恢复共用管理接口的写锁。
    const release = this.acquireLock(join(this.assetRoot, 'mcp', 'manager.json.lock'))
    return Promise.resolve().then(() => prepare(publish)).finally(release)
  }
  private writeRuntimeCatalog(value: McpConfiguration, commit?: () => void): void {
    const path = mcpRuntimeCatalogPath(this.assetRoot)
    const servers = value.servers.map(({ id, enabled, tools, specUrl, url }) => ({ id, enabled, tools, specUrl, url }))
    const projected = { schemaVersion: 'runtime', servers, groups: value.groups,
      ...(this.authority ? { authority: 'postgres' } : {}),
      publicationAuth: { bearerToken: value.sharedToken } }
    // 业务 Runtime 只消费投影。上游凭据或来源授权变化不重写这份目录。
    const revision = createHash('sha256').update(JSON.stringify(projected)).digest('hex')
    const content = JSON.stringify({ ...projected, revision }) + '\n'
    if (!existsSync(path) || readFileSync(path, 'utf8') !== content) atomicReplace(path, content, 0o600, true, commit)
    else commit?.()
  }
  /** 平台拥有的分组接入凭据在首次使用时准备；业务 Runtime 只读，不承担初始化。 */
  ensureGroupToken(): McpConfigurationView {
    const current = this.view()
    if (current.value.sharedToken) return current
    return this.mutate([{ op: 'set', path: ['sharedToken'], value: randomBytes(32).toString('hex') }], current.revision)
  }
  mutate(ops: any[], revision: string): McpConfigurationView {
    if (!Array.isArray(ops) || typeof revision !== 'string') throw new Error('MCP 保存需要原始版本和修改操作')
    if (this.authority) throw new Error('PostgreSQL MCP 配置须通过管理服务提交')
    return this.withLock(() => this.mutateLocked(ops, revision))
  }
  async save(ops: any[], revision: string, saveRegistry?: (revision: string, value: McpConfiguration) => Promise<McpCredentialProjection>) {
    if (!this.authority) return this.mutate(ops, revision)
    if (!Array.isArray(ops) || typeof revision !== 'string') throw new Error('MCP 保存需要原始版本和修改操作')
    if (!saveRegistry) throw new Error('PostgreSQL MCP 配置须通过管理服务提交')
    const release = this.acquireLock()
    try {
      if (!lstatSync(this.configFile).isFile()) throw new Error('MCP 分组定义必须是实体文件')
      const document = readJson(this.configFile)
      const projection = readMcpAuthorityProjection(this.assetRoot)
      const current = this.view()
      const next = this.nextConfiguration(current, ops, revision)
      let result: McpCredentialProjection
      try { result = await saveRegistry(projection.revision, next) }
      catch (error) {
        if ((error as { code?: string }).code === 'mcp_commit_unknown') this.invalidateAuthorityProjection()
        throw error
      }
      try {
        if (JSON.stringify(current.value.groups) !== JSON.stringify(next.groups)) {
          if (readFileSync(this.configFile, 'utf8') !== document.raw) throw new Error('MCP 分组定义已从 Git 变更')
          atomicReplace(this.configFile, JSON.stringify({ ...document.value, groups: next.groups }, null, 2) + '\n', 0o600, true)
        }
        writeMcpAuthorityProjection(this.assetRoot, result)
        this.writeRuntimeCatalog(this.view().value)
      } catch {
        this.invalidateAuthorityProjection()
        throw new Error('PostgreSQL MCP 登记已保存，投影需要刷新，请核对分组定义后重试')
      }
      return this.view()
    } finally { release() }
  }
  private invalidateAuthorityProjection() {
    try { unlinkSync(mcpAuthorityProjectionPath(this.assetRoot)) }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  }
  private acquireLock(lockFile = this.lockFile) {
    let lock: number
    try { lock = openSync(lockFile, 'wx', 0o600) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('MCP 配置正在保存或保存锁未释放，请稍后重试')
      throw error
    }
    return () => { closeSync(lock); unlinkSync(lockFile) }
  }
  private withLock<T>(run: () => T): T {
    const release = this.acquireLock()
    try { return run() } finally { release() }
  }
  private mutateLocked(ops: any[], revision: string): McpConfigurationView {
    if (!lstatSync(this.configFile).isFile()) throw new Error('MCP 配置必须是实体文件')
    const current = this.readView()
    const value = this.nextConfiguration(current, ops, revision)
    const content = JSON.stringify(encode(value), null, 2) + '\n'
    const raw = readFileSync(this.configFile, 'utf8')
    let committed = false
    try {
      this.writeRuntimeCatalog(value, () => {
        atomicReplace(this.configFile, content, 0o600, true)
        committed = true
      })
    } catch (error) {
      if (committed) atomicReplace(this.configFile, raw, 0o600, true)
      throw error
    }
    return this.readView()
  }
  private nextConfiguration(current: McpConfigurationView, ops: any[], revision: string) {
    if (current.revision !== revision) throw new Error('MCP 配置已变化；请刷新后重试')
    const next = structuredClone(current.value) as Record<string, any>
    const editable = ['servers', 'groups', 'sharedToken']
    if (this.authority) {
      editable.push('sourceTokenDigests')
      next.sourceTokenDigests ??= {}
    }
    let deletedGroup: string | undefined
    for (const op of ops) {
      const path = op?.path
      if (!Array.isArray(path) || !path.length || !editable.includes(path[0])
        || path.some((part: unknown) => !/^(?!__proto__$|constructor$|prototype$)[A-Za-z0-9_-]+$/.test(String(part)))) {
        throw new Error('MCP 修改路径或操作无效')
      }
      if (op.op === 'deleteGroup') {
        if (ops.length !== 1 || path[0] !== 'groups' || path.length !== 2
          || typeof path[1] !== 'string' || !current.value.groups.some(group => group.id === path[1])) {
          throw new Error('删除分组须单独指定已保存的分组 ID')
        }
        deletedGroup = path[1]
        next.groups = current.value.groups.filter(group => group.id !== deletedGroup)
        continue
      }
      if (!['set', 'unset'].includes(op.op)) throw new Error('MCP 修改路径或操作无效')
      if (path[0] === 'groups' && path.length === 3 && path[2] === 'id'
        && current.value.groups[Number(path[1])]
        && (op.op !== 'set' || op.value !== current.value.groups[Number(path[1])].id)) {
        throw new Error('已保存的分组 ID 不能修改；请单独删除原分组后新建')
      }
      let parent: any = next
      for (const part of path.slice(0, -1)) {
        if (parent === null || typeof parent !== 'object' || !Object.hasOwn(parent, part)) throw new Error('MCP 修改路径不存在')
        parent = parent[part]
      }
      const key = path.at(-1)
      if (parent === null || typeof parent !== 'object' || Array.isArray(parent) && !/^\d+$/.test(String(key))) {
        throw new Error('MCP 修改路径无效')
      }
      if (op.op === 'set') parent[key] = structuredClone(op.value)
      else if (Array.isArray(parent)) parent.splice(Number(key), 1)
      else delete parent[key]
    }
    if (!Array.isArray(next.servers) || !Array.isArray(next.groups) || typeof next.sharedToken !== 'string') {
      throw new Error('MCP 配置字段无效')
    }
    const nextIds = new Set(next.groups.map(group => group?.id))
    if (current.value.groups.some(group => group.id !== deletedGroup && !nextIds.has(group.id))) {
      throw new Error('已保存的分组 ID 固定。删除分组须使用独立的删除操作')
    }
    if (next.groups.length && !next.sharedToken) next.sharedToken = randomBytes(32).toString('hex')
    this.validate(next as McpConfiguration)
    migrateServiceOrigins(current.value, next as McpConfiguration)
    const value = decode(encode(next as McpConfiguration))
    const knownIds = new Set(value.servers.map(server => server.id))
    if (isRecord(next.sourceTokenDigests)) {
      for (const id of Object.keys(current.value.sourceTokenDigests ?? {})) {
        if (!knownIds.has(id) && next.sourceTokenDigests[id] === current.value.sourceTokenDigests?.[id]) delete next.sourceTokenDigests[id]
      }
    }
    const digests = sourceTokenDigests(next.sourceTokenDigests, value.sharedToken, value.servers)
    return { ...value, ...(digests ? { sourceTokenDigests: digests } : {}) }
  }
}
