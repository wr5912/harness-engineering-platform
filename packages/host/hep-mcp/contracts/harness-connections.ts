import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DEFAULT_SCHEMA, Type, load, type Schema } from 'js-yaml'

export function harnessProfileSchema(mapExpression: (value: string | null) => unknown): Schema {
  return DEFAULT_SCHEMA.extend(new Type('tag:yaml.org,2002:js', { kind: 'scalar', construct: mapExpression }))
}

const schema = harnessProfileSchema(value => value)
const declarativeSchema = harnessProfileSchema(value => ({ __dshExpression: value }))

export function parseHarnessProfile(source: string): unknown {
  return load(source, { schema: declarativeSchema })
}

export function* harnessProfileRows(managed: string, profilePatch: string, schema: Schema): Generator<unknown[]> {
  for (const file of new Set(['web-profile.seed.patch.yml', profilePatch])) {
    const path = join(managed, file)
    if (!existsSync(path)) continue
    const rows = load(readFileSync(path, 'utf8'), { schema })
    if (Array.isArray(rows)) yield rows
  }
}

export function harnessMcpConnections(managed: string, profilePatch: string) {
  const config: any = { servers: [], groups: [] }
  function collect(rows: any[]) {
    for (const row of rows) {
      if (Array.isArray(row?.insert)) collect(row.insert)
      if (row?.id === 'mcp-session-manager' || /mcp-manager\.(?:m?js|ts)$/.test(row?.name || '')) Object.assign(config, row.config)
    }
  }
  for (const rows of harnessProfileRows(managed, profilePatch, schema)) collect(rows)
  config.servers = config.servers.map((server: any) => ({ enabled: true, tools: { mode: 'all', names: [] }, ...server }))
  return config as { servers: any[]; groups: any[]; sharedToken?: string }
}
