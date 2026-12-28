import { createRequire } from 'node:module'
import type { Node, Pair, Scalar, YAMLMap } from '../../../tooling/hep-deploy/platform-support/plugin/node_modules/yaml/dist/index.js'

const { Document, isAlias, isMap, isNode, isScalar, isSeq, parseDocument, visit } =
  createRequire(new URL('../../../tooling/hep-deploy/platform-support/plugin/package.json', import.meta.url))('yaml') as typeof import('../../../tooling/hep-deploy/platform-support/plugin/node_modules/yaml/dist/index.js')

export const legacyMcpEntry = 'file:///opt/dsh-managed/mcp-manager/index.mjs'
export const nativeMcpEntry = 'file:///opt/harness-native-mcp/index.mjs'
const retiredFields = new Set(['specUrl', 'insecureSkipVerify', 'apiKey', 'authType', 'authHeader', 'loginUrl',
  'loginUsername', 'loginPassword', 'loginTokenPath', 'url', 'headers', 'managementUrl'])
const connectionFields = new Set(['url', 'headers'])
const sourceIdPattern = /^[A-Za-z0-9_-]{1,32}$/
const headerToken = /^[!#$%&'*+.^_|~0-9A-Za-z`-]+$/
type Edit = { start: number; end: number; text: string }
type Source = YAMLMap<unknown, unknown>

function parsePatch(text: string) {
  const document = parseDocument(text, { version: '1.1', uniqueKeys: false, keepSourceTokens: true, prettyErrors: false, logLevel: 'error' })
  if (document.errors.length) throw new Error('原生 MCP HOME 配置无法解析，已保留当前实例')
  visit(document, (_, node) => {
    if (isAlias(node) && !node.resolve(document)) throw new Error('原生 MCP 配置包含未解析的 YAML 别名')
  })
  return document
}

function scalarSource(node: unknown) {
  return isScalar(node) ? node.source : undefined
}

function stringValue(node: unknown) {
  return isScalar(node) && typeof node.value === 'string' && (!node.tag || node.tag === 'tag:yaml.org,2002:str') ? node.value : undefined
}

function fields(node: unknown) {
  const result = new Map<string, Pair>()
  if (!isMap(node)) return result
  for (const pair of node.items) {
    const key = scalarSource(pair.key)
    if (key === undefined || result.has(key)) throw new Error('原生 MCP 配置包含非字面字段或重复字段')
    result.set(key, pair)
  }
  return result
}

function patchRows(document: ReturnType<typeof parsePatch>) {
  if (!isSeq(document.contents)) return []
  return document.contents.items.flatMap(root => {
    if (!isMap(root)) return [root]
    const inserts = root.items.filter(pair => scalarSource(pair.key) === 'insert').flatMap(({ value }) => isSeq(value) ? value.items : [])
    return [root, ...inserts]
  })
}

function moduleSlot(text: string) {
  const slots = patchRows(parsePatch(text)).flatMap(row => {
    const data = fields(row), pluginId = data.get('id')?.value, name = data.get('name')?.value
    return isMap(row) && scalarSource(pluginId) === 'mcp-session-manager' && isScalar(name) ? [{ row, name }] : []
  })
  if (slots.length !== 1) throw new Error('原生 MCP 配置须有一处完整的 mcp-session-manager 模块声明')
  return slots[0]
}

function servers(row: Source) {
  const entries = fields(fields(row).get('config')?.value).get('servers')
  const known = new Map<string, Source>()
  if (!entries) return known
  const list = entries.value
  if (!isSeq(list) || !list.range) throw new Error('原生 MCP 配置缺少有效的连接列表')
  for (const entry of list.items) {
    const id = scalarSource(fields(entry).get('id')?.value)
    if (!isMap(entry) || !entry.range || !id || !sourceIdPattern.test(id) || known.has(id)
      || entry.range[0] < list.range[0] || entry.range[1] > list.range[1]) {
      throw new Error('原生 MCP 配置的来源 ID 重复、无效或依赖列表外的 YAML 别名')
    }
    known.set(id, entry)
  }
  return known
}

function hasSpec(source: Source) {
  const spec = fields(source).get('specUrl')
  if (!spec || isScalar(spec.value) && spec.value.value === null) return false
  const value = stringValue(spec.value)
  if (value === undefined) throw new Error('旧 OpenAPI 来源须声明字面规范地址')
  return Boolean(value)
}

function httpAddress(node: unknown) {
  const text = stringValue(node)
  const authority = text && /^https?:\/\/([^/?#]+)/i.exec(text)?.[1]
  if (!text || !authority || authority.includes('@')) return
  const parsed = URL.parse(text)
  return parsed?.hostname && !parsed.hash && !parsed.username && !parsed.password ? parsed : undefined
}

function verifyRawSource(source: Source) {
  const keys = fields(source)
  if (!httpAddress(keys.get('specUrl')?.value)) throw new Error('保留的 OpenAPI 来源规范地址无效')
  for (const key of ['url', 'managementUrl', 'headers']) {
    const field = keys.get(key)
    if (!field || isScalar(field.value) && field.value.value === null) continue
    const empty = key === 'headers' ? isSeq(field.value) && field.value.items.length === 0 : scalarSource(field.value) === ''
    if (!empty) throw new Error('保留的 OpenAPI 来源包含混用的 MCP 连接')
  }
}

function verifyHeaders(node: unknown) {
  if (!isSeq(node)) throw new Error('固定来源 seed 的 MCP 请求 Header 无效')
  const names = new Set<string>()
  for (const row of node.items) {
    const entry = fields(row), name = stringValue(entry.get('name')?.value), value = stringValue(entry.get('value')?.value)
    const normalized = name?.toLowerCase()
    if (entry.size !== 2 || !name || !headerToken.test(name) || names.has(normalized!) || value === undefined || /[\r\n]/.test(value)) {
      throw new Error('固定来源 seed 的 MCP 请求 Header 无效')
    }
    names.add(normalized!)
  }
}

function writeFlow(source: Source) {
  const document = new Document()
  document.contents = source
  visit(document, (_, node) => {
    if (!isNode(node)) return
    if (isAlias(node) || 'anchor' in node && node.anchor) throw new Error('MCP 连接涉及共享 YAML 配置，无法只替换本连接')
    delete node.comment
    delete node.commentBefore
    delete node.spaceBefore
    if (isScalar(node) && node.type === 'PLAIN' && typeof node.value === 'string' && /[?:,\[\]{}]/.test(node.value)) {
      node.type = 'QUOTE_SINGLE'
    }
  })
  return document.toString({ collectionStyle: 'flow', flowCollectionPadding: false, lineWidth: 0 }).trimEnd()
}

function replaceConnection(old: Source, desired: Source) {
  const replacement = fields(desired)
  const address = httpAddress(replacement.get('url')?.value)
  if (!address || address.search || [...replacement.keys()].some(key => retiredFields.has(key) && !connectionFields.has(key))) {
    throw new Error('固定来源 seed 缺少明确匹配的普通 MCP 连接')
  }
  if (replacement.has('headers')) verifyHeaders(replacement.get('headers')!.value)
  const result = old.clone() as Source
  result.items = result.items.filter(pair => !retiredFields.has(scalarSource(pair.key)!))
  const incoming = (desired.clone() as Source).items.filter(pair => connectionFields.has(scalarSource(pair.key)!))
  result.items.push(...incoming)
  return writeFlow(result)
}

function nodeRange(node: Pick<Node, 'range'>) {
  if (!node.range) throw new Error('原生 MCP 配置缺少可核对的文件范围')
  return node.range
}

function moduleEdit(text: string, row: Source, module: Scalar): Edit {
  const [start, end] = nodeRange(module), [rangeStart, rangeEnd] = nodeRange(row)
  const raw = text.slice(start, end)
  if (scalarSource(module) !== legacyMcpEntry || module.anchor || module.tag || start < rangeStart || end > rangeEnd
    || ![legacyMcpEntry, "'" + legacyMcpEntry + "'", '"' + legacyMcpEntry + '"'].includes(raw)) {
    throw new Error('原生 MCP 槽位的模块名不是可安全替换的字面路径')
  }
  return { start, end, text: raw.replace(legacyMcpEntry, nativeMcpEntry) }
}

function connectionEdits(source: string, row: Source, raw: [string, Source][], desired: Map<string, Source>) {
  const edits: Edit[] = [], retained: string[] = []
  const [rowStart, rowEnd] = nodeRange(row)
  for (const [id, entry] of raw) {
    const [start, end] = nodeRange(entry), text = source.slice(start, end).trimEnd()
    if (!text || start < rowStart || start + text.length > rowEnd) throw new Error('旧 OpenAPI 连接不是可安全替换的字面配置')
    const target = desired.get(id)!
    if (hasSpec(target)) {
      verifyRawSource(entry)
      verifyRawSource(target)
      retained.push(id)
    } else edits.push({ start, end: start + text.length, text: replaceConnection(entry, target) })
  }
  return { edits, retained }
}

export function planNativeMcpPatch(source: string, fixedSeed: () => string) {
  const { row, name } = moduleSlot(source), edit = moduleEdit(source, row, name)
  const raw = [...servers(row)].filter(([, connection]) => hasSpec(connection))
  if (!raw.length) return { text: source.slice(0, edit.start) + edit.text + source.slice(edit.end), sourceIds: [], retained: [] }
  const target = moduleSlot(fixedSeed()), desired = servers(target.row)
  if (scalarSource(target.name) !== nativeMcpEntry || raw.some(([id]) => !desired.has(id))) {
    throw new Error('固定来源 seed 须声明同 ID OpenAPI 来源或 MCP 替代连接')
  }
  const { edits, retained } = connectionEdits(source, row, raw, desired)
  let text = source, boundary = text.length
  for (const change of [edit, ...edits].sort((a, b) => b.start - a.start)) {
    if (change.end > boundary) throw new Error('原生 MCP 配置的修改范围重叠')
    text = text.slice(0, change.start) + change.text + text.slice(change.end)
    boundary = change.start
  }
  const installed = [...servers(moduleSlot(text).row)].filter(([, connection]) => hasSpec(connection)).map(([id]) => id)
  if (installed.length !== retained.length || installed.some(id => !retained.includes(id))) {
    throw new Error('切换后的 OpenAPI 来源与预览范围不一致')
  }
  return { text, sourceIds: raw.map(([id]) => id).sort(), retained: retained.sort() }
}
