import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { convertLegacyMcpDocument } from '../deploy/mcp-schema-migration.mts'
import { encode, type McpConfiguration } from '../plugin/src/mcp/store.ts'
import { setEnvironment } from '../env/config.mts'
import { temporaryDirectory } from './index.mts'

export function useFileMcpRegistries(test: Parameters<typeof temporaryDirectory>[0]): string {
  const program = temporaryDirectory(test, 'hep-mcp-program-')
  setEnvironment({ root: program, entries: ['HEP_INSTANCE_PG_ENABLED=false', 'HEP_MCP_PG_ENABLED=false'] })
  const previous = process.env.HEP_ROOT
  // 仅隔离存储配置；转译模块仍从实际程序的依赖目录解析 Zod。
  process.env.HEP_ROOT = program
  test.after(() => {
    if (previous === undefined) delete process.env.HEP_ROOT
    else process.env.HEP_ROOT = previous
  })
  return program
}

export function writeMcpFixture(file: string, value: McpConfiguration): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  writeFileSync(file, JSON.stringify(encode(value)), { mode: 0o600 })
}

export function writeConvertedMcpFixture(file: string, document: unknown, credentials: unknown): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  writeFileSync(file, JSON.stringify(convertLegacyMcpDocument(document, credentials)), { mode: 0o600 })
}
