import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { McpConfiguration } from '@harness-engineering-platform/hep-mcp/configuration-shape'
import { decode, encode } from '../../packages/host/hep-mcp/contracts/configuration-codec.ts'
import { setEnvironment } from '../../packages/host/hep-context/contracts/environment.ts'
import { temporaryDirectory } from './testkit.mts'
import { checkMcpGroupShape, checkMcpServerShape, isRecord, mcpServerFields, onlyFields } from '../../packages/host/hep-mcp/contracts/configuration-shape.ts'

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

type LegacyDocument = { schemaVersion: 1; servers: any[]; groups: any[] }
type LegacyCredentials = { schemaVersion: 1; sharedToken: string; servers: Record<string, {
  apiKey?: string; loginUsername?: string; loginPassword?: string; headers?: Record<string, string>
}> }

const legacyServerFields = new Set([...mcpServerFields, 'authType', 'authHeader', 'loginUrl', 'loginTokenPath'])
const headerFields = new Set(['name'])
const privateFields = new Set(['apiKey', 'loginUsername', 'loginPassword', 'headers'])
const credentialFields = ['apiKey', 'loginUsername', 'loginPassword'] as const

function checkLegacyDocument(document: any, secrets: any): asserts document is LegacyDocument {
  if (!isRecord(document) || !onlyFields(document, new Set(['schemaVersion', 'servers', 'groups']))
    || document.schemaVersion !== 1 || !Array.isArray(document.servers) || !Array.isArray(document.groups)
    || !isRecord(secrets) || secrets.schemaVersion !== 1 || typeof secrets.sharedToken !== 'string'
    || !onlyFields(secrets, new Set(['schemaVersion', 'sharedToken', 'servers']))
    || !isRecord(secrets.servers)) throw new Error('MCP 数据配置或本地凭据结构无效')
  for (const server of document.servers) {
    if (!isRecord(server) || !onlyFields(server, legacyServerFields)
      || server.headers !== undefined && (!Array.isArray(server.headers)
        || server.headers.some((header: unknown) => !isRecord(header) || !onlyFields(header, headerFields)
          || typeof header.name !== 'string'))) throw new Error('MCP 服务公开配置含无效字段或凭据')
    checkMcpServerShape(server)
  }
  checkMcpGroupShape(document.groups)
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

function mergeLegacyCredentials(document: LegacyDocument, secrets: LegacyCredentials): McpConfiguration {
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

/** 为固定测试数据合成当前配置。 */
function convertLegacyMcpDocument(document: unknown, credentials: unknown) {
  checkLegacyDocument(document, credentials)
  const canonical = encode(mergeLegacyCredentials(document, credentials as LegacyCredentials))
  decode(canonical)
  return canonical
}

export function writeConvertedMcpFixture(file: string, document: unknown, credentials: unknown): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  writeFileSync(file, JSON.stringify(convertLegacyMcpDocument(document, credentials)), { mode: 0o600 })
}
