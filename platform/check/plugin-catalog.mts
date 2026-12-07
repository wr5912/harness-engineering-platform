import { posix } from 'node:path'
import { parse } from 'yaml'
import type { Check, Context, Finding } from './types.mts'

interface Catalog {
  version: string
  packages: Record<string, string>
  nodes: { id: string; name: string; package: string; exportPath: string; source: string; output: string }[]
  candidates: { id: string; name: string; owner: string }[]
}
const catalogFile = 'platform/plugin/catalog.json'
const profiles = ['platform/profile/cordis.patch.yml', 'platform/plugin/cordis.patch.yml']
const sequence = (prefix: string, count: number) => Array.from({ length: count }, (_, index) => prefix + String(index + 1).padStart(2, '0'))
const expected = [...sequence('H', 23), ...sequence('C', 2), ...sequence('R', 3)]

type AddFinding = (path: string, message: string) => void
function activeHostPlugins(read: Context['read'], add: AddFinding) {
  const active = new Map<string, string[]>()
  for (const path of profiles) {
    try {
      const content = read(path)!.toString().replace(/\{\{[A-Z_]+\}\}/g, 'runtime-entry')
      const rows = parse(content, { logLevel: 'silent' })
      for (const row of rows) for (const entry of row.insert ?? []) {
        if (!entry.id?.startsWith('hep-')) continue
        active.set(entry.id, [...(active.get(entry.id) ?? []), entry.name])
      }
    } catch { add(path, '无法解析实际 Loader 配置') }
  }
  return active
}

function checkNode(n: Catalog['nodes'][number], directory: string, active: Map<string, string[]>, read: Context['read'], add: AddFinding) {
  if (!directory || !read(n.source)) { add(catalogFile, n.id + ' 的包或源码入口缺失'); return }
  try {
    const pkg = JSON.parse(read(directory + '/package.json')!.toString())
    const entry = pkg.exports[n.exportPath]
    if (pkg.name !== n.package || typeof entry !== 'string' || !entry.startsWith('./') || posix.join(directory, entry) !== n.output) add(directory + '/package.json', n.id + ' 的包名或公开导出与目录不一致')
  } catch { add(directory + '/package.json', n.id + ' 的包声明不可读') }
  if (n.id.startsWith('H')) {
    const specifier = n.package + (n.exportPath === '.' ? '' : n.exportPath.slice(1))
    const registered = active.get(n.name)
    if (registered?.length !== 1 || registered[0] !== specifier) add(profiles[0], n.id + ' 必须唯一装配公开入口 ' + specifier)
  }
}

/** 核对目标目录与真实声明；真实应用、卸载和业务结果由各宿主验收。 */
export function checkPluginCatalog(read: Context['read']): Finding[] {
  const issues: Finding[] = []
  const add = (path: string, message: string) => issues.push({ path, message })
  let catalog: Catalog
  try { catalog = JSON.parse(read(catalogFile)!.toString()) }
  catch { return [{ path: catalogFile, message: '插件目录缺失或无法解析' }] }
  if (catalog.version !== '4.1' || !Array.isArray(catalog.nodes) || !Array.isArray(catalog.candidates)
    || !catalog.packages || typeof catalog.packages !== 'object') return [{ path: catalogFile, message: '缺少 v4.1 节点、候选或包映射' }]
  const ids = new Set(catalog.nodes.map(n => n.id)), names = new Set(catalog.nodes.map(n => n.name))
  if (catalog.nodes.length !== expected.length || names.size !== expected.length || expected.some(id => !ids.has(id))) add(catalogFile, '正式目录须含 H01–H23、C01–C02 和 R01–R03，每个 ID 和名称唯一')
  const active = activeHostPlugins(read, add)
  const hosts = new Set(catalog.nodes.filter(n => n.id.startsWith('H')).map(n => n.name))
  for (const id of active.keys()) if (!hosts.has(id)) add(profiles[0], '管理 Profile 含未登记的节点 ' + id)
  for (const n of catalog.nodes) checkNode(n, catalog.packages[n.package], active, read, add)
  const candidate = catalog.candidates[0]
  if (catalog.candidates.length !== 1 || candidate?.id !== 'H24' || candidate.name !== 'hep-composition-runtime'
    || candidate.owner !== 'H03' || active.has(candidate.name) || names.has(candidate.name)) add(catalogFile, 'H24 应作为 H03 内部组合运行候选保留')
  return issues
}

export const pluginCatalogCheck: Check = {
  id: 'C-DOC-04', mode: 'block', scope: 'files', points: ['L', 'B'],
  run: ({ read }) => checkPluginCatalog(read),
}
