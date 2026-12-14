import type { ManagerServer, ResourceTemplate, TemplateChange } from './manager-types.ts'
import { inspectOpenApiTemplate, templateSchemaSignature } from '../../contracts/resource-address.ts'

function validateHttpUrl(value: string, label: string) {
  const url = new URL(value)
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash) throw new Error(`${label}须为 HTTP(S) URL`)
}

function validateConnection(server: ManagerServer) {
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(server.id)) return 'ID 须为 1–32 个字母、数字、下划线或连字符'
  if (!('specUrl' in server)) return server.enabled !== false && !server.url ? '请填写 MCP URL' : undefined
  if (!server.specUrl) return server.enabled !== false ? '请填写 OpenAPI 接口规范地址' : undefined
  validateHttpUrl(server.specUrl, 'OpenAPI 接口规范地址')
  if (server.authType === 'credential' && !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(server.authHeader ?? 'Authorization')) {
    throw new Error('凭据 Header 字段名无效')
  }
  if (server.authType !== 'login' || !server.loginUrl) return
  validateHttpUrl(server.loginUrl, '登录接口地址')
  if (server.loginTokenPath && !server.loginTokenPath.split('.').every(part => /^[A-Za-z_][\w-]*$/.test(part))) {
    throw new Error('凭据字段路径无效')
  }
}

export function incompleteService(servers: ManagerServer[]) {
  for (const [index, server] of servers.entries()) {
    const message = validateConnection(server)
    if (message) return { index, serverId: server.id, message: `第 ${index + 1} 项服务：${message}` }
  }
}

export async function verifyTemplateAdoptions(adoptions: TemplateChange[], connectionChanged: (serverId: string) => boolean,
  read: (serverId: string) => Promise<{ catalog: ResourceTemplate[] }>) {
  const changed = adoptions.find(update => connectionChanged(update.serverId))
  if (changed) throw new Error(`服务 ${changed.serverId} 的连接已有更改，请撤销模板采用后先保存连接，再重新检测。`)
  for (const serverId of new Set(adoptions.map(update => update.serverId))) {
    const { catalog } = await read(serverId)
    const stale = adoptions.filter(update => update.serverId === serverId).some(update => {
      const observed = inspectOpenApiTemplate(update.saved, catalog)
      return !('item' in observed) || observed.item.uriTemplate !== update.current
        || templateSchemaSignature(observed.item.inputSchema) !== update.schema
    })
    if (stale) throw new Error(`服务 ${serverId} 的目录已经变化，请重新检测接口更新并核对草稿。`)
  }
}
