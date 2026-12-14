import { readFileSync } from 'node:fs'

export function readJson(path: string): { raw: string; value: any } {
  let raw: string
  try { raw = readFileSync(path, 'utf8') }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error('MCP 数据配置或本地凭据不存在；请运行平台 prepare 初始化，旧配置使用 hep mcp migrate')
    throw error
  }
  try { return { raw, value: JSON.parse(raw) } }
  catch { throw new Error('MCP 数据配置或本地凭据 JSON 无效') }
}
