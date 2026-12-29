import { createRequire } from 'node:module'

const { parseDocument, isMap, isSeq, isScalar } = createRequire(new URL('./platform-support/plugin/package.json', import.meta.url))('yaml') as typeof import('./platform-support/plugin/node_modules/yaml/dist/index.js')

export function assertCurrentNativeMcpProfile(source: string) {
  const doc = parseDocument(source, { prettyErrors: false, logLevel: 'silent' })
  if (doc.errors.length) throw Error('原生 MCP Patch YAML 格式无效')
  if (doc.contents && !isSeq(doc.contents)) throw Error('原生 MCP Patch 必须是 YAML 列表')
  const hasRetiredConfig = doc.contents?.items.some(row => isMap(row) && row.items.some(pair =>
    isScalar(pair.key) && pair.key.value === 'id' && isScalar(pair.value) && pair.value.value === 'mcp-session-manager'))
  if (hasRetiredConfig) throw Error('原生 Patch 仍含旧 MCP 配置。请保全原文件并使用当前 MCP 配置。')
}
