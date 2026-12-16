import { createHash } from 'node:crypto'
import { checkMcpGroupShape, checkMcpServerShape, isRecord, mcpServerFields, onlyFields, type McpConfiguration } from './configuration-shape.ts'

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
