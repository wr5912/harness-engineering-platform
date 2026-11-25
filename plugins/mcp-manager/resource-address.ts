function httpAddress(value: string): { origin: string; suffix: string } | undefined {
  const match = /^(https?:)\/\/([^/?#]+)([/?#].*)?$/i.exec(value)
  if (!match) return
  try {
    const url = new URL(`${match[1]}//${match[2]}`)
    if (!url.username && !url.password) return { origin: url.origin, suffix: match[3] || '/' }
  } catch { /* 非 HTTP 地址保持原值。 */ }
}

/** 服务身份不包含部署地址，HTTP 资源合同保留路径和模板参数。 */
export function resourceAddressIdentity(value: string): string {
  return httpAddress(value)?.suffix ?? value
}

/** 只接受唯一的同路径候选，模板占位符及查询参数保持逐字一致。 */
export function matchResourceAddress(value: string, candidates: Set<string>, allowPath = false): string | undefined {
  if (candidates.has(value)) return value
  const suffix = httpAddress(value)?.suffix ?? (allowPath && /^\/(?!\/)/.test(value) ? value : undefined)
  if (!suffix) return
  const matches = [...candidates].filter(candidate => httpAddress(candidate)?.suffix === suffix
    || allowPath && candidate === suffix)
  return matches.length === 1 ? matches[0] : undefined
}

export function isOpenApiResourceSource(server: any): boolean {
  return Boolean(server?.specUrl || server?.platformSource?.kind === 'openapi')
}

export function resolveGroupResourceAddress(server: any, value: string, candidates: Set<string>): string | undefined {
  if (isOpenApiResourceSource(server)) return matchResourceAddress(value, candidates, true)
  return candidates.has(value) ? value : undefined
}

const parameterName = /^[A-Za-z0-9_.-]+$/

function openApiTemplateParts(value: string) {
  const address = httpAddress(value)
  const suffix = address?.suffix ?? value
  const query = /\{\?([^{}]+)\}$/.exec(suffix)
  const path = query ? suffix.slice(0, query.index) : suffix
  if (!/^\/(?!\/)(?:[^{}?#]|\{[A-Za-z0-9_.-]+\})*$/.test(path)) return
  const queryNames = query?.[1].split(',') ?? []
  const names = [...Array.from(path.matchAll(/\{([^{}]+)\}/g), match => match[1]), ...queryNames]
  if (!names.length || !names.every(name => parameterName.test(name)) || names.length !== new Set(names).size) return
  return { path, names, queryNames, suffix, origin: address?.origin }
}

type TemplateChange =
  | { state: 'unavailable' | 'ambiguous' }
  | { state: 'unchanged' | 'compatible' | 'changed'; item: any; publishedUri: string; names: string[];
      added: { name: string; required: boolean }[]; removed: string[] }

/** 仅供直连 OpenAPI 的已选 GET 模板使用。分组授权仍按原有地址合同校验。 */
export function inspectOpenApiTemplate(saved: string, catalog: any[]): TemplateChange {
  const previous = openApiTemplateParts(saved)
  if (!previous) return { state: 'unavailable' }
  const matches = catalog.flatMap(item => {
    const parts = typeof item.uriTemplate === 'string' && openApiTemplateParts(item.uriTemplate)
    return parts && parts.path === previous.path && item.httpOperation?.method?.toLowerCase() === 'get'
      ? [{ item, parts }] : []
  })
  const exact = matches.filter(({ parts }) => parts.suffix === previous.suffix)
  if (exact.length > 1 || !exact.length && matches.length > 1) return { state: 'ambiguous' }
  const match = exact[0] ?? matches[0]
  if (!match) return { state: 'unavailable' }
  const { item, parts } = match
  const { properties, required = [] } = item.inputSchema ?? {}
  if (!properties || !Array.isArray(required) || !parts.names.every(name => Object.hasOwn(properties, name))) return { state: 'unavailable' }
  const added = parts.queryNames.filter(name => !previous.queryNames.includes(name))
    .map(name => ({ name, required: required.includes(name) }))
  const removed = previous.queryNames.filter(name => !parts.queryNames.includes(name))
  return {
    state: exact.length ? 'unchanged' : removed.length || added.some(parameter => parameter.required) ? 'changed' : 'compatible',
    item, publishedUri: (parts.origin ?? '') + previous.suffix, names: previous.names, added, removed,
  }
}

/** 按字段值比较目录快照，忽略 JSON 对象的字段顺序和 required 的排列。 */
export function templateSchemaSignature(schema: unknown): string {
  return JSON.stringify(schema, (key, value) => {
    if (Array.isArray(value)) return key === 'required' ? [...value].sort() : value
    if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(name => [name, value[name]]))
    return value
  }) ?? ''
}

/** 保存连接地址时同步所有分组；不依赖旧地址仍然可访问。 */
export function migrateServiceOrigins(previous: { servers: any[] }, next: { servers: any[]; groups: any[] }): void {
  for (const server of next.servers) {
    const before = previous.servers.find(item => item.id === server.id)
    if (!before || Boolean(before.specUrl) !== Boolean(server.specUrl)) continue
    const oldAddress = httpAddress(before.specUrl || before.url || '')
    const newAddress = httpAddress(server.specUrl || server.url || '')
    if (!oldAddress || !newAddress || oldAddress.origin === newAddress.origin || oldAddress.suffix !== newAddress.suffix) continue
    for (const group of next.groups) for (const member of group.members ?? []) {
      if (member.serverId !== server.id) continue
      for (const field of ['resourceUris', 'resourceTemplates']) {
        if (!Array.isArray(member[field])) continue
        member[field] = [...new Set(member[field].map((value: string) => {
          const address = httpAddress(value)
          return address?.origin === oldAddress.origin ? newAddress.origin + address.suffix : value
        }))]
      }
    }
  }
}

export interface OpenApiResourceOptions {
  omittedQueryNames?: string[]
  uriArguments?: boolean
}
