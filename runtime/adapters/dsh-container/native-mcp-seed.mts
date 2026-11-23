import { lstatSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { platformGroupUrl } from '../../../platform/plugin/src/business-control/group-link.ts'
import { bindPlatformGroupConnection, isPlatformGroupReference } from '../../../platform/plugin/src/mcp/connections.ts'
import { managedMcpDeclarations } from './managed-mcp-seed.mts'

type Yaml = typeof import('js-yaml')
type Server = { id: string; url?: string; enabled?: boolean }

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
  if (assetRoot) {
    try {
      return bindPlatformGroupConnection(server, id => platformGroupUrl(assetRoot, id))
    } catch (error) {
      if (!(error instanceof Error) || error.message !== '业务网关缺少平台管理入口') throw error
    }
  }
  const { url: _reference, ...settings } = server
  return { ...settings, enabled: false }
}

function projectNativeMcpSeed(source: string, assetRoot: string): string | undefined {
  const yaml: Yaml = createRequire(new URL('../../../platform/plugin/package.json', import.meta.url))('js-yaml')
  const schema = nativePatchSchema(yaml)
  const status = lstatSync(source)
  // 不投影的历史种子继续由原生 home-init 执行原有读取检查。
  if (!status.isFile() || status.size > 64 * 1024) return undefined
  let rows: unknown
  try { rows = yaml.load(readFileSync(source, 'utf8'), { schema }) }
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
  if (status.nlink !== 1) throw new Error('需要投影的 Web Profile 种子必须是单链接普通文件')
  const options = { schema, lineWidth: -1, noRefs: true }
  return yaml.dump(rows, options)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { process.stdout.write(projectNativeMcpSeed(process.argv[2], process.argv[3]) ?? '') }
  catch (error) { console.error((error as Error).message); process.exitCode = 1 }
}
