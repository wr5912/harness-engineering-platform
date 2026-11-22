import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { closeSync, existsSync, fchmodSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { prepareBusinessRuntimeFile } from '../business-control/secret-file.ts'
import { mcpCredentialFile, mcpCredentialPaths } from './credential-path.ts'
import { workspaceConfigPath } from '../workspace.ts'
import { migrateServiceOrigins } from '../../../../plugins/mcp-manager/resource-address.ts'
import { mcpAuthorityProjectionPath, mcpRegistryEnabled, readMcpAuthorityProjection, writeMcpAuthorityProjection,
  type McpCredentialProjection } from '../../../store/mcp-credentials-projection.mts'

type Document = { schemaVersion: 1; servers: any[]; groups: any[] }
type Secrets = { schemaVersion: 1; sharedToken: string; servers: Record<string, {
  apiKey?: string; loginUsername?: string; loginPassword?: string; headers?: Record<string, string>
}> }
export type McpConfiguration = { servers: any[]; groups: any[]; sharedToken: string }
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
  const token = document?.schemaVersion === 2 ? document.publicationAuth?.bearerToken
    : !document && existsSync(mcpRuntimeCatalogPath(assetRoot)) ? readMcpRuntimeCatalog(assetRoot)?.sharedToken
    : readJson(mcpCredentialFile(assetRoot)).value?.sharedToken
  if (typeof token !== 'string' || !token) throw new Error('MCP 分组凭据不可用')
  return token
}

function readJson(path: string): { raw: string; value: any } {
  let raw: string
  try { raw = readFileSync(path, 'utf8') }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error('MCP 数据配置或本地凭据不存在；请运行平台 prepare 完成迁移')
    throw error
  }
  try { return { raw, value: JSON.parse(raw) } }
  catch { throw new Error('MCP 数据配置或本地凭据 JSON 无效') }
}

export function mcpConfigurationSchemaVersion(assetRoot: string): unknown {
  if (mcpRegistryEnabled()) return 2
  return readJson(workspaceConfigPath(assetRoot, 'mcp-manager.json')).value?.schemaVersion
}

function isRecord(value: unknown): value is Record<string, any> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

const serverFields = new Set(['id', 'serverName', 'description', 'enabled', 'specUrl', 'authType', 'authHeader',
  'insecureSkipVerify', 'loginUrl', 'loginTokenPath', 'url', 'headers', 'managementUrl', 'tools'])
const groupFields = new Set(['id', 'members'])
const memberFields = new Set(['serverId', 'names', 'resourceUris', 'resourceTemplates'])
const privateFields = new Set(['apiKey', 'loginUsername', 'loginPassword', 'headers'])
const credentialFields = ['apiKey', 'loginUsername', 'loginPassword'] as const
function onlyFields(value: Record<string, any>, fields: Set<string>): boolean {
  return Object.keys(value).every(key => fields.has(key))
}

function checkDocument(document: any, secrets: any): asserts document is Document {
  if (!isRecord(document) || !onlyFields(document, new Set(['schemaVersion', 'servers', 'groups']))
    || document.schemaVersion !== 1 || !Array.isArray(document.servers) || !Array.isArray(document.groups)
    || !isRecord(secrets) || secrets.schemaVersion !== 1 || typeof secrets.sharedToken !== 'string'
    || !onlyFields(secrets, new Set(['schemaVersion', 'sharedToken', 'servers']))
    || !isRecord(secrets.servers)) throw new Error('MCP 数据配置或本地凭据结构无效')
  for (const server of document.servers) {
    if (!isRecord(server) || !onlyFields(server, serverFields) || typeof server.id !== 'string'
      || server.insecureSkipVerify !== undefined && typeof server.insecureSkipVerify !== 'boolean'
      || server.tools !== undefined && (!isRecord(server.tools) || !onlyFields(server.tools, new Set(['mode', 'names'])))
      || server.headers !== undefined && (!Array.isArray(server.headers)
        || server.headers.some((header: unknown) => !isRecord(header) || !onlyFields(header, new Set(['name']))
          || typeof header.name !== 'string'))) throw new Error('MCP 服务公开配置含无效字段或凭据')
    for (const field of ['specUrl', 'loginUrl', 'url', 'managementUrl']) {
      if (!server[field]) continue
      let url: URL
      try { url = new URL(server[field]) } catch { throw new Error('MCP 服务地址无效') }
      if (url.username || url.password || [...url.searchParams.keys()].some(key => /token|secret|passw(?:or)?d|credential|auth|signature|api[-_]?key/i.test(key))) {
        throw new Error('MCP 服务地址包含凭据参数；请改用受控凭据字段')
      }
    }
  }
  for (const group of document.groups) {
    if (!isRecord(group) || !onlyFields(group, groupFields) || typeof group.id !== 'string'
      || !Array.isArray(group.members) || group.members.some((member: unknown) => !isRecord(member)
        || !onlyFields(member, memberFields))) throw new Error('MCP 分组公开配置含无效字段')
  }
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

function merge(document: Document, secrets: Secrets): McpConfiguration {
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

const authFields = ['authType', 'authHeader', 'apiKey', 'loginUrl', 'loginUsername', 'loginPassword', 'loginTokenPath'] as const
const canonicalServerFields = new Set([...serverFields].filter(field => !authFields.some(key => key === field)).concat('auth'))
const headerNamePattern = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/
const tokenPathPattern = /^[A-Za-z_][\w-]*(?:\.[A-Za-z_][\w-]*)*$/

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
  const sharedToken = document.publicationAuth.bearerToken
  // Reuse the existing URL, tool and group shape checks for both disk schemas.
  checkDocument({ schemaVersion: 1, servers: servers.map(server => {
    const { apiKey, loginUsername, loginPassword, headers, ...fields } = server
    return { ...fields, ...(headers === undefined ? {} : { headers: headers.map(({ name }: { name: string }) => ({ name })) }) }
  }), groups: document.groups }, { schemaVersion: 1, sharedToken, servers: {} })
  return { servers, groups: document.groups, sharedToken }
}

/** 仅供离线迁移读取旧的公开配置与其所属凭据。 */
export function convertLegacyMcpDocument(document: unknown, credentials: unknown) {
  checkDocument(document, credentials)
  const canonical = encode(merge(document, credentials as Secrets))
  decode(canonical)
  return canonical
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
  constructor(assetRoot: string, validate: (value: McpConfiguration) => void, source: 'legacy' | 'configured' = 'configured') {
    this.assetRoot = assetRoot
    this.validate = validate
    this.authority = source === 'configured' && mcpRegistryEnabled()
  }
  private readonly authority: boolean
  private get configFile(): string { return workspaceConfigPath(this.assetRoot, 'mcp-manager.json') }
  private get secretFile(): string { return mcpCredentialFile(this.assetRoot) }
  private get lockFile(): string { return this.configFile + '.lock' }
  private get legacyLockFile(): string {
    const paths = mcpCredentialPaths(this.assetRoot)
    return this.secretFile === paths.legacyFile ? paths.legacyLock : paths.lock
  }
  private readView(document = readJson(this.configFile), legacy?: ReturnType<typeof readJson>): McpConfigurationView {
    const revision = createHash('sha256').update(document.raw)
    let value
    if (document.value?.schemaVersion === 2) {
      value = decode(document.value)
    } else {
      const credentials = legacy ?? readJson(this.secretFile)
      checkDocument(document.value, credentials.value)
      value = merge(document.value, credentials.value as Secrets)
      revision.update('\0').update(credentials.raw)
    }
    this.validate(value)
    return { revision: revision.digest('hex'), value }
  }
  view(): McpConfigurationView {
    if (this.authority) {
      const projected = readMcpAuthorityProjection(this.assetRoot)
      const groups = readJson(this.configFile).value.groups
      if (!Array.isArray(groups)) throw new Error('MCP 分组定义必须是数组')
      const value = { servers: projected.servers, sharedToken: projected.sharedToken, groups }
      this.validate(value)
      return { value, revision: createHash('sha256').update(projected.revision).update(JSON.stringify(groups)).digest('hex') }
    }
    const pause = new Int32Array(new SharedArrayBuffer(4))
    for (let attempt = 0; attempt < 5; attempt++) {
      const document = readJson(this.configFile)
      if (document.value?.schemaVersion === 2) return this.readView(document)
      const lock = this.legacyLockFile
      if (!existsSync(lock) && !existsSync(this.lockFile)) {
        const credentials = readJson(this.secretFile)
        if (!existsSync(lock) && !existsSync(this.lockFile) && document.raw === readFileSync(this.configFile, 'utf8')
          && credentials.raw === readFileSync(this.secretFile, 'utf8')) return this.readView(document, credentials)
      }
      Atomics.wait(pause, 0, 0, 10)
    }
    throw new Error('MCP 配置正在保存或保存锁未释放，请稍后重试')
  }
  prepareRuntimeCatalog(): void {
    this.withLock(() => this.writeRuntimeCatalog(this.authority ? this.view().value : this.readView().value))
  }
  private writeRuntimeCatalog(value: McpConfiguration, commit?: () => void): void {
    const path = mcpRuntimeCatalogPath(this.assetRoot)
    const servers = value.servers.map(({ id, enabled, tools, specUrl, url }) => ({ id, enabled, tools, specUrl, url }))
    const content = JSON.stringify({ schemaVersion: 'runtime', servers, groups: value.groups,
      ...(this.authority ? { authority: 'postgres' } : {}),
      publicationAuth: { bearerToken: value.sharedToken } }) + '\n'
    if (!existsSync(path) || readFileSync(path, 'utf8') !== content) atomicReplace(path, content, 0o600, true, commit)
    else commit?.()
  }
  migrate(): McpConfigurationView {
    const current = this.view()
    if (this.authority || readJson(this.configFile).value.schemaVersion === 2) return current
    return this.mutate([], current.revision)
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
      const next = decode(this.nextConfiguration(current, ops, revision))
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
        this.writeRuntimeCatalog({ ...next, servers: result.servers, sharedToken: result.sharedToken })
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
  private acquireLock() {
    const lockFile = this.lockFile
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
    const document = readJson(this.configFile)
    if (document.value.schemaVersion !== 1) return this.apply(ops, revision, document)
    const path = this.legacyLockFile
    let lock: number
    try { lock = openSync(path, 'wx', 0o600) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('MCP 旧配置正在保存，请稍后重试')
      throw error
    }
    try { return this.apply(ops, revision, document, readJson(this.secretFile)) }
    finally { closeSync(lock); unlinkSync(path) }
  }
  private apply(ops: any[], revision: string, document: ReturnType<typeof readJson>, credentials?: ReturnType<typeof readJson>): McpConfigurationView {
    const current = this.readView(document, credentials)
    const canonical = this.nextConfiguration(current, ops, revision)
    const value = decode(canonical)
    if (credentials) {
      const directory = join(this.assetRoot, 'mcp/.local/migration-originals')
      mkdirSync(directory, { recursive: true, mode: 0o700 })
      if (!lstatSync(directory).isDirectory()) throw new Error('MCP 迁移备份目录必须是实体目录')
      atomicReplace(join(directory, current.revision + '.json'), JSON.stringify({
        manager: document.value, credentials: credentials.value,
      }) + '\n', 0o600)
    }
    // 先完成运行视图准备，再发布配置版本。
    this.writeRuntimeCatalog(value, () =>
      atomicReplace(this.configFile, JSON.stringify(canonical, null, 2) + '\n', 0o600, true))
    return this.readView()
  }
  private nextConfiguration(current: McpConfigurationView, ops: any[], revision: string) {
    if (current.revision !== revision) throw new Error('MCP 配置已变化；请刷新后重试')
    const next = structuredClone(current.value) as Record<string, any>
    for (const op of ops) {
      const path = op?.path
      if (!Array.isArray(path) || !path.length || !['servers', 'groups', 'sharedToken'].includes(path[0])
        || path.some((part: unknown) => !/^(?!__proto__$|constructor$|prototype$)[A-Za-z0-9_-]+$/.test(String(part)))
        || !['set', 'unset'].includes(op.op)) throw new Error('MCP 修改路径或操作无效')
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
    if (next.groups.length && !next.sharedToken) next.sharedToken = randomBytes(32).toString('hex')
    this.validate(next as McpConfiguration)
    migrateServiceOrigins(current.value, next as McpConfiguration)
    return encode(next as McpConfiguration)
  }
}
