import { lstatSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { platformGroupUrl } from '../../../host/hep-mcp/contracts/platform-links.ts'
import { runningPlatformEntry } from '../../../host/hep-context/contracts/platform-entry.ts'
import { bindPlatformGroupConnection, isPlatformGroupReference } from '../../../host/hep-mcp/contracts/connections.ts'
import { managedMcpDeclarations } from './managed-mcp-seed.mts'

type Yaml = typeof import('js-yaml')
type Server = { id: string; url?: string; enabled?: boolean }

export function webProfileSeedPath(profile: string, sourceProfileSeed?: string | null) {
  const directory = dirname(profile)
  if (sourceProfileSeed && dirname(sourceProfileSeed) !== directory) throw new Error('原生 Profile 种子须属于同一来源目录')
  return sourceProfileSeed ?? join(directory, 'web-profile.seed.patch.yml')
}

class Expression { text: string; constructor(text: string) { this.text = text } }

/** DSH 的 JS 标量在宿主侧只作数据传递。 */
export function nativePatchSchema(yaml: Yaml) {
  const options = {
    kind: 'scalar' as const,
    construct: (text: string | null) => new Expression(text ?? ''),
    predicate: (value: unknown) => value instanceof Expression,
    represent: (value: Expression) => value.text,
  }
  return yaml.DEFAULT_SCHEMA.extend(new yaml.Type('tag:yaml.org,2002:js', options))
}

export function projectNativeMcpServer(server: Server, assetRoot?: string): Server {
  if (!server || !isPlatformGroupReference(server)) return server
  if (assetRoot && runningPlatformEntry(assetRoot)) {
    return bindPlatformGroupConnection(server, id => platformGroupUrl(assetRoot, id))
  }
  const { url: _reference, ...settings } = server
  return { ...settings, enabled: false }
}

export function projectNativeMcpSeedText(source: string, assetRoot: string): string | undefined {
  const yaml: Yaml = createRequire(new URL('../../../tooling/hep-deploy/platform-support/plugin/package.json', import.meta.url))('js-yaml')
  const schema = nativePatchSchema(yaml)
  let rows: unknown
  try { rows = yaml.load(source, { schema }) }
  catch { return undefined }
  if (!Array.isArray(rows)) return undefined
  let changed = false
  for (const manager of managedMcpDeclarations(rows)) {
    const config = manager.config as { servers?: Server[] }
    if (!Array.isArray(config?.servers)) continue
    config.servers = config.servers.map(server => {
      const projected = projectNativeMcpServer(server, assetRoot)
      changed ||= projected !== server
      return projected
    })
  }
  if (!changed) return undefined
  const options = { schema, lineWidth: -1, noRefs: true }
  return yaml.dump(rows, options)
}

function projectNativeMcpSeed(source: string, assetRoot: string) {
  const status = lstatSync(source)
  if (!status.isFile() || status.size > 64 * 1024) return
  const result = projectNativeMcpSeedText(readFileSync(source, 'utf8'), assetRoot)
  if (result !== undefined && status.nlink !== 1) throw new Error('需要投影的 Web Profile 种子必须是单链接普通文件')
  return result
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { process.stdout.write(projectNativeMcpSeed(process.argv[2], process.argv[3]) ?? '') }
  catch (error) { console.error((error as Error).message); process.exitCode = 1 }
}
