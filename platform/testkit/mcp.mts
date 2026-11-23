import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { convertLegacyMcpDocument } from '../deploy/mcp-schema-migration.mts'
import { encode, type McpConfiguration } from '../plugin/src/mcp/store.ts'

export function writeMcpFixture(file: string, value: McpConfiguration): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  writeFileSync(file, JSON.stringify(encode(value)), { mode: 0o600 })
}

export function writeConvertedMcpFixture(file: string, document: unknown, credentials: unknown): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  writeFileSync(file, JSON.stringify(convertLegacyMcpDocument(document, credentials)), { mode: 0o600 })
}
