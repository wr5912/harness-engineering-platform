import { existsSync, realpathSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { checkMcpGroupShape, checkMcpServerShape, isRecord, mcpServerFields, onlyFields } from '../../host/hep-mcp/contracts/configuration-shape.ts'
import type { McpConfiguration } from '@harness-engineering-platform/hep-mcp/configuration-shape'
import { decode, encode } from '../../host/hep-mcp/contracts/configuration-codec.ts'

const { parseDocument, isMap, isSeq, isScalar, isAlias, visit } = createRequire(new URL('./platform-support/plugin/package.json', import.meta.url))('yaml') as typeof import('./platform-support/plugin/node_modules/yaml/dist/index.js')
const legacyId = 'mcp-session-manager'
const packageLib = 'node_modules/@harness-engineering-platform/harness-platform/lib'
const names = new Set(['mcp.js', 'mcp-manager.js', 'platform-mcp-manager.js'])
const serverFields = new Set<string>([...mcpServerFields.filter(field => field !== 'insecureSkipVerify'), 'apiKey', 'authType', 'authHeader', 'loginUrl', 'loginUsername', 'loginPassword', 'loginTokenPath'])
const configurationFields = new Set(['servers', 'groups', 'sharedToken'])

function checkOwner(profile: string, name: unknown) {
  if (name === undefined) throw Error('原生 MCP 插件缺少 name 身份')
  if (typeof name !== 'string') throw Error('原生 MCP 插件 name 必须是字符串')
  const target = join(profile, packageLib, 'mcp.js')
  if (name === pathToFileURL(target).href) return
  let source: string
  try {
    const url = new URL(name)
    if (url.protocol !== 'file:' || url.host || url.search || url.hash) throw Error()
    source = fileURLToPath(url)
    if (!names.has(basename(source)) || !dirname(source).endsWith('/profiles/harness-platform/' + packageLib)) throw Error()
  } catch { throw Error('原生 MCP 插件身份不属于已知平台 bundle') }
  if (existsSync(source) && (!existsSync(dirname(target)) || dirname(realpathSync(source)) !== realpathSync(dirname(target)))) {
    throw Error('原生 MCP 插件引用另一份程序；请核对迁移来源')
  }
}

function validateServer(server: unknown, seen: Set<string>) {
  if (!isRecord(server) || typeof server.id !== 'string' || !server.id || seen.has(server.id)) throw Error('原生 MCP 服务 ID 无效或重复')
  seen.add(server.id)
  if (!onlyFields(server, serverFields)) throw Error('原生 MCP 服务包含未知字段')
  if (typeof server.enabled !== 'boolean' || !isRecord(server.tools) || !['all', 'selected'].includes(server.tools.mode) ||
      !Array.isArray(server.tools.names) || !server.tools.names.every((name: unknown) => typeof name === 'string')) throw Error('原生 MCP 服务缺少已生效的 enabled/tools 字段')
  try { checkMcpServerShape(server) }
  catch (error) {
    if (error instanceof Error && error.message.includes('凭据参数')) throw Error('原生 MCP 服务地址含凭据')
    throw error
  }
  if (server.headers === undefined) return
  if (!Array.isArray(server.headers)) throw Error('原生 MCP Header 格式无效')
  const headers = new Set<string>()
  for (const item of server.headers) {
    if (!isRecord(item) || Object.keys(item).length !== 2 || typeof item.name !== 'string' || typeof item.value !== 'string' || headers.has(item.name.toLowerCase())) throw Error('原生 MCP Header 重复或格式无效')
    headers.add(item.name.toLowerCase())
  }
}

function canonicalConfig(config: unknown) {
  if (!isRecord(config) || !onlyFields(config, configurationFields)) throw Error('原生 MCP 配置包含未知字段或格式无效')
  const { servers = [], groups = [], sharedToken = '' } = config
  if (!Array.isArray(servers) || !Array.isArray(groups)) throw Error('原生 MCP 服务或分组格式无效')
  if (typeof sharedToken !== 'string' || (sharedToken && !/^[a-f0-9]{64}$/.test(sharedToken))) throw Error('原生 MCP 分组凭据格式无效')
  const ids = new Set<string>()
  for (const server of servers) validateServer(server, ids)
  checkMcpGroupShape(groups)
  for (const group of groups) if (group.members.some((m: Record<string, unknown>) => !Array.isArray(m.names))) throw Error('原生 MCP 分组成员缺少工具名单')
  const canonical = encode({ servers, groups, sharedToken } as McpConfiguration)
  decode(canonical)
  return canonical
}

function nativeMcpRows(source: string) {
  const doc = parseDocument(source, { uniqueKeys: false, prettyErrors: false, logLevel: 'silent' })
  if (doc.errors.length) throw Error('原生 MCP Patch YAML 格式无效')
  if (doc.contents && !isSeq(doc.contents)) throw Error('原生 MCP Patch 必须是 YAML 列表')
  const rows = (doc.contents?.items ?? []).flatMap(row => isMap(row) && row.items.some(pair =>
    isScalar(pair.key) && pair.key.value === 'id' && isScalar(pair.value) && pair.value.value === legacyId) ? [row] : [])
  return { doc, rows }
}

export function assertNativeMcpProfileMigrated(source: string) {
  if (nativeMcpRows(source).rows.length) throw Error('原生 Patch 仍含 MCP 配置；请先运行 hep mcp migrate。')
}

/** 仅读取旧管理行，保留相邻插件的注释、换行及原生 YAML 标签。 */
export function convertNativeMcpProfile(source: string, profile: string) {
  const { doc, rows } = nativeMcpRows(source)
  if (!rows.length) return
  if (rows.length > 1) throw Error('原生 MCP Patch 含多个 MCP 配置节点')
  const row = rows[0]!
  visit(row, (_, node) => {
    if (!node || typeof node !== 'object') return
    if (isAlias(node) || ('anchor' in node && node.anchor)) throw Error('原生 MCP 配置使用共享 YAML 引用')
    if ('tag' in node && typeof node.tag === 'string' && !node.tag.startsWith('tag:yaml.org,2002:')) throw Error('原生 MCP 配置含未知 YAML 标签')
    if (!isMap(node)) return
    const keys = node.items.map(pair => isScalar(pair.key) && typeof pair.key.value === 'string' ? pair.key.value : undefined)
    if (keys.includes(undefined) || new Set(keys).size !== keys.length) throw Error('原生 MCP 配置含重复或非标量 YAML 键')
  })
  checkOwner(profile, row.get('name'))
  const cfg = row.get('config', true)
  let config: unknown = {}
  if (cfg !== undefined) {
    if (!isMap(cfg)) throw Error('原生 MCP 配置格式无效')
    config = cfg.toJS(doc)
  }
  const start = source.lastIndexOf('\n', row.range![0] - 1) + 1
  if (!/^[ \t]*-[ \t]+$/.test(source.slice(start, row.range![0]))) throw Error('原生 MCP Patch 不是可独立迁移的列表节点')
  // range[1] 对块映射含末尾换行，对 flow 映射止于右括号。
  const stop = row.range![1]
  const afterLine = source.indexOf('\n', stop)
  const end = source[stop - 1] === '\n' ? stop : afterLine < 0 ? source.length : afterLine + 1
  return { canonical: canonicalConfig(config), replacement: source.slice(0, start) + source.slice(end) }
}
