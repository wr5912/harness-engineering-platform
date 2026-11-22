import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { isAbsolute, join } from 'node:path'
import { managerHome } from '../manager-home.mts'
import { workspaceLocalPath } from '../paths.mts'
import { prepareBusinessRuntimeFile } from '../plugin/src/business-control/secret-file.ts'
import { initializeBusinessGateway } from '../plugin/src/business-control/configuration.ts'
import { validatePlatformEntryUrl } from '../plugin/src/business-control/group-link.ts'

const yaml = createRequire(new URL('../plugin/package.json', import.meta.url))('yaml') as typeof import('../plugin/node_modules/yaml')

export interface PathMapping {
  from: string
  to: string
}

export interface RewriteReport {
  changed: string[]
  oldReferences: Array<{ file: string; pattern: string }>
}

function instanceFiles(dataRoot: string): string[] {
  const root = workspaceLocalPath(dataRoot, 'instances')
  if (!existsSync(root)) return []
  const files: string[] = []
  for (const name of readdirSync(root).sort()) {
    for (const file of ['instance.json', 'compose.yaml']) {
      const path = join(root, name, file)
      if (existsSync(path)) files.push(path)
    }
  }
  return files
}

export function knownPathFiles(dataRoot: string): string[] {
  const home = managerHome(dataRoot)
  const files = [
    join(dataRoot, 'workspace.json'),
    join(dataRoot, 'config', 'business-access.json'),
    join(dataRoot, 'config', 'repositories.json'),
    join(dataRoot, 'config', 'assistant-workspace.json'),
    join(dataRoot, 'locks', 'repositories.yaml'),
    join(home, 'storages/workspace.json'),
    join(home, 'profiles/harness-platform/cordis.patch.yml'),
    join(home, 'profiles/harness-platform/harness-platform.patch.yml'),
  ].filter(existsSync)
  return files.concat(instanceFiles(dataRoot))
}

function stripTrailingSlashes(path: string): string {
  let end = path.length
  while (end > 1 && path[end - 1] === '/') end--
  return path.slice(0, end)
}

function normalizeMapping(mapping: PathMapping): PathMapping {
  const from = stripTrailingSlashes(mapping.from)
  const to = stripTrailingSlashes(mapping.to)
  if (![from, to].every(path => isAbsolute(path) && path !== '/')) throw new Error('路径映射须使用绝对目录且不能映射根目录')
  return { from, to }
}

function isPathStart(value: string, index: number): boolean {
  return index === 0 || " \t\r\n=:'\"([{".includes(value[index - 1])
    || value.slice(index - 7, index) === 'file://'
    || value.slice(index - 2, index) === ':-'
}

function isPathEnd(value: string, index: number): boolean {
  const next = value[index]
  return next === undefined || !'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_.-'.includes(next)
}

function visitPaths(value: string, roots: string[], replace: (root: string) => string): string {
  let result = '', cursor = 0, start = value.indexOf('/')
  while (start >= 0) {
    const root = isPathStart(value, start) && roots.find(root => value.startsWith(root, start) && isPathEnd(value, start + root.length))
    if (root) {
      result += value.slice(cursor, start) + replace(root)
      cursor = start + root.length
    }
    start = value.indexOf('/', Math.max(cursor, start + 1))
  }
  return result + value.slice(cursor)
}

/** 只遍历配置值。保留注释、锚点、原生标签与其他配置字节。 */
function visitConfigPaths(file: string, source: string, roots: string[], replace: (root: string) => string): string {
  if (file.endsWith('.json')) {
    try { JSON.parse(source) } catch { throw new Error('路径映射输入 JSON 无效：' + file) }
  }
  const documents = yaml.parseAllDocuments(source, { prettyErrors: false })
  const edits: { start: number; end: number; value: string }[] = []
  for (const document of documents) {
    if (document.errors.length) throw new Error('路径映射输入 YAML 无效：' + file)
    yaml.visit(document, { Scalar(key, node) {
      if (key === 'key' || typeof node.value !== 'string' || !node.range) return
      const value = visitPaths(node.value, roots, replace)
      if (value === node.value) return
      const [start, end] = node.range
      const terminator = source[end - 1] === '\n' ? (source[end - 2] === '\r' ? '\r\n' : '\n') : ''
      edits.push({ start, end, value: JSON.stringify(value) + terminator })
    } })
  }
  if (!edits.length) return source
  let updated = '', offset = 0
  for (const edit of edits) {
    updated += source.slice(offset, edit.start) + edit.value
    offset = edit.end
  }
  return updated + source.slice(offset)
}

export function rewriteKnownPaths(dataRoot: string, mappings: PathMapping[]): RewriteReport {
  const normalized = mappings.map(normalizeMapping).sort((a, b) => b.from.length - a.from.length)
  const replacements = new Map<string, string>()
  for (const mapping of normalized) {
    if (replacements.has(mapping.from) && replacements.get(mapping.from) !== mapping.to) throw new Error('同一路径不能映射到不同目标')
    replacements.set(mapping.from, mapping.to)
  }
  const report: RewriteReport = { changed: [], oldReferences: [] }
  if (!replacements.size) return report
  const entries = new Map<string, string>()
  const roots = [...replacements.keys()]
  for (const file of knownPathFiles(dataRoot)) {
    const original = readFileSync(file, 'utf8')
    const updated = visitConfigPaths(file, original, roots, root => replacements.get(root)!)
    if (updated !== original) entries.set(file, updated)
  }
  for (const [file, updated] of entries) {
    writeFileSync(file, updated, { encoding: 'utf8', mode: 0o600 })
    report.changed.push(file)
  }
  report.oldReferences = scanKnownOldPaths(dataRoot, normalized.filter(mapping => mapping.from !== mapping.to).map(mapping => mapping.from), normalized.map(mapping => mapping.to))
  return report
}

export function scanKnownOldPaths(dataRoot: string, patterns: string[], allowedTargets: string[] = []): Array<{ file: string; pattern: string }> {
  const found: Array<{ file: string; pattern: string }> = []
  const allowed = new Set(allowedTargets.filter(Boolean)), old = new Set(patterns.filter(Boolean))
  const values = [...new Set([...allowed, ...old])].sort((a, b) => b.length - a.length)
  if (!values.length) return found
  for (const file of knownPathFiles(dataRoot)) {
    const text = readFileSync(file, 'utf8')
    const matches = new Set<string>()
    visitConfigPaths(file, text, values, root => {
      if (!allowed.has(root) && old.has(root)) matches.add(root)
      return root
    })
    for (const pattern of matches) found.push({ file, pattern })
  }
  return found
}

export function rewriteDeploymentAddress(dataRoot: string, host: string, port: number, gatewayPort?: number, publicUrl?: string): boolean {
  const file = join(dataRoot, 'config', 'business-access.json')
  const sites = join(dataRoot, 'config/sites.json')
  const base = existsSync(sites) ? JSON.parse(readFileSync(sites, 'utf8')).platform : '/hep/'
  const previous = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : undefined
  const management = new URL(publicUrl ? validatePlatformEntryUrl(dataRoot, publicUrl) : previous?.gateway?.managementUrl ?? `http://${host}:${port}${base}`)
  if (publicUrl && new URL(publicUrl).hash) throw new Error('--public-url 不能包含片段')
  if (!publicUrl) { management.hostname = host; management.port = String(port) }
  initializeBusinessGateway(dataRoot, management.href, host, gatewayPort, publicUrl ? 'explicit' : undefined)
  const access = JSON.parse(readFileSync(file, 'utf8'))
  const gateway = access.gateway
  gateway.host = host
  if (gatewayPort !== undefined) gateway.port = gatewayPort
  if (gateway.publicOrigin) {
    const origin = new URL(gateway.publicOrigin)
    origin.hostname = management.hostname
    if (gatewayPort !== undefined) origin.port = String(gatewayPort)
    gateway.publicOrigin = origin.origin
  }
  if (gateway.managementUrl) {
    gateway.managementUrl = management.href
  }
  writeFileSync(file, `${JSON.stringify(access, null, 2)}\n`, { mode: 0o600 })
  prepareBusinessRuntimeFile(file)
  return true
}
