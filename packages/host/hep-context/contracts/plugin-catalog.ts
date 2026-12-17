import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { programFile, programPackageExports } from './program-io.ts'

type NodeEntry = {
  id: string
  name: string
  package: string
  source: string
  output: string
  privateNodeEntries?: string[]
  ownership?: { retiredSources?: string[]; retiredAggregateExports?: Record<string, string>; retiredAggregateArtifacts?: string[] }
}
type Catalog = { nodes: NodeEntry[]; legacyNodes?: string[]; packages: Record<string, string> }
type PackageManifest = { version: string; dependencies?: Record<string, string>; peerDependencies?: Record<string, string>;
  devDependencies?: Record<string, string>; exports?: Record<string, unknown>; compatibilitySources?: unknown }

const scope = '@harness-engineering-platform/'
const runtimeExportConditions = new Set(['default', 'import', 'node', 'node-addons', 'module-sync'])
const catalogOwner = 'packages/host/hep-context'
const catalogExport = './plugin-catalog-data'
const catalogTarget = './resources/plugin-catalog.json'
export const historicalPluginCatalogPath = 'packages/tooling/hep-deploy/platform-support/plugin/catalog.json'
export const pluginCatalogSourcePath = catalogOwner + catalogTarget.slice(1)

export function programPluginCatalogFile(root: string) {
  const declaration = programPackageExports(root, catalogOwner, '插件目录')?.[catalogExport]
  const current = programFile(root, pluginCatalogSourcePath, '插件目录')
  if (declaration === undefined) {
    if (current) throw new Error(`插件目录公开入口未声明：${catalogExport}`)
    return programFile(root, historicalPluginCatalogPath, '历史插件目录')
  }
  if (declaration !== catalogTarget) throw new Error(`插件目录公开入口声明无效：${catalogExport}`)
  if (!current) throw new Error(`插件目录公开入口缺失：${pluginCatalogSourcePath}`)
  return current
}

export function readOptionalProgramPluginCatalog(root: string) {
  const file = programPluginCatalogFile(root)
  return file ? JSON.parse(readFileSync(file, 'utf8')) as Catalog : undefined
}

export function readProgramPluginCatalog(root: string) {
  const catalog = readOptionalProgramPluginCatalog(root)
  if (!catalog) throw new Error(`缺少插件目录：${root}`)
  return catalog
}

export const readProgramPackageManifest = (root: string) => JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as PackageManifest

function packageDirectory(node: NodeEntry) {
  const group = node.id.startsWith('C') ? 'client' : node.id.startsWith('R') ? 'runtime' : Number(node.id.slice(1)) <= 17 ? 'host' : 'provider'
  return `packages/${group}/${node.name}`
}

const stageArtifact = (output: string) => ({ output, stagedOutput: `native-${output}` })

export function isNativeSourceContract(key: string, target: unknown): target is string {
  return /^\.\/[a-z][a-z0-9-]*$/.test(key) && target === `./contracts/${key.slice(2)}.ts`
}

export function nativeRuntimeExportPath(value: unknown): string | undefined {
  if (typeof value === 'string') return value
  if (!value || typeof value !== 'object' || Array.isArray(value)) return
  const conditions = Object.entries(value).filter(([condition]) => condition !== 'types')
  const target: unknown = conditions[0]?.[1]
  if (typeof target === 'string' && conditions.every(([condition, path]) => runtimeExportConditions.has(condition) && path === target)) {
    return target
  }
}

function publicNodeEntries(node: NodeEntry, exports: Record<string, unknown>, directory: string) {
  return Object.entries(exports).flatMap(([key, value]) => {
    const target = nativeRuntimeExportPath(value)
    if (!target) throw new Error(`独立插件 ${node.id} 的公开出口 ${key} 必须指向单一运行制品`)
    if (key === './client') return []
    const file = /^\.\/lib\/([a-z0-9-]+)\.js$/.exec(target)?.[1]
    if (!file) return []
    const binding = exports['./binding']
    const source = node.id === 'R02' && key === './contracts' && isNativeSourceContract('./binding', binding)
      ? directory + binding.slice(1) : `${directory}/src/${file}.ts`
    return [{ key, source, ...stageArtifact(directory + target.slice(1)) }]
  })
}

export function isNativeManagementNode(id: string) {
  return id.startsWith('H') || id === 'C01'
}

function isPrivateNodeEntryName(name: unknown): name is string {
  return typeof name === 'string' && /^[a-z][a-z0-9-]*$/.test(name) && name !== 'index' && name !== 'client'
}

export function isPrivateNodeRegistration(id: string, names: unknown): names is string[] {
  return (isNativeManagementNode(id) || id === 'R03') && Array.isArray(names)
    && new Set(names).size === names.length && names.every(isPrivateNodeEntryName)
}

function privateNodeEntries(node: NodeEntry, directory: string, exports: Record<string, unknown>) {
  const names = node.privateNodeEntries
  if (names === undefined) return []
  const publicTargets = Object.values(exports).map(nativeRuntimeExportPath)
  if (!isPrivateNodeRegistration(node.id, names) || names.some(name => publicTargets.includes(`./lib/${name}.js`))) {
    throw new Error(`独立插件的私有 Node 制品无效：${node.id}`)
  }
  return names.map(name => ({ source: `${directory}/src/${name}.ts`, ...stageArtifact(`${directory}/lib/${name}.js`) }))
}

export function programToolPackages(programRoot: string) {
  const plan = readProgramPluginCatalog(programRoot)
  const plugins = new Set(plan.nodes.map(node => node.package))
  return Object.entries(plan.packages ?? {}).filter(([name]) => name !== scope + 'harness-platform' && !plugins.has(name))
    .map(([name, directory]) => ({ package: name, directory }))
}

export function isProgramToolSourceExport(key: string, target: unknown): target is string {
  const path = /^\.\/(?:[a-z0-9-]+\/)*[a-z0-9-]+$/
  return path.test(key) && typeof target === 'string' && target.endsWith('.mts') && path.test(target.slice(0, -4))
}

export function selectedNativePlugins(programRoot: string, select: (node: NodeEntry) => boolean) {
  const plan = readProgramPluginCatalog(programRoot)
  return plan.nodes.filter(node => select(node) && node.package === scope + node.name && !plan.legacyNodes?.includes(node.id)).map(node => {
    const directory = packageDirectory(node)
    const client = node.id.startsWith('C')
    const nodeSource = directory + '/src/index.ts'
    const nodeOutput = directory + '/lib/index.js'
    const source = client ? directory + '/src/client.tsx' : nodeSource
    const output = client ? directory + '/lib/client.js' : nodeOutput
    if (!/^[HCR]\d{2}$/.test(node.id) || !/^hep-[a-z0-9-]+$/.test(node.name) || plan.packages[node.package] !== directory
      || node.source !== source || node.output !== output) throw new Error(`独立插件目录无效：${node.id}`)
    const root = join(programRoot, directory)
    const exports = node.id.startsWith('R') || existsSync(join(root, 'package.json')) ? readProgramPackageManifest(root).exports ?? {} : {}
    const entries = publicNodeEntries(node, exports, directory)
    const privateEntries = privateNodeEntries(node, directory, exports)
    const sourceContracts = Object.entries(exports).flatMap(([key, target]) =>
      isNativeSourceContract(key, target) ? [{ key, source: directory + target.slice(1) }] : [])
    const artifacts = [...new Set([nodeOutput, output, ...[...entries, ...privateEntries].map(config => config.output)])].map(stageArtifact)
    return { ...node, directory, nodeSource, nodeOutput, ...stageArtifact(output), artifacts, entries, privateEntries, sourceContracts }
  })
}

export function nativePlugins(programRoot: string) {
  return selectedNativePlugins(programRoot, () => true)
}

export function nativeManagementPackages(programRoot: string) {
  return selectedNativePlugins(programRoot, node => isNativeManagementNode(node.id))
}

type SupportForward = { from: string; exports: string[] }
type PlatformSupportSource = { specifier: string; entry: string } & (
  { source: string; forward?: never } | { source?: never; forward: Array<SupportForward & { source: string }> }
)

function supportEntryName(output: unknown) {
  return typeof output === 'string' ? /^\.\/lib\/(support-[a-z0-9-]+)\.js$/.exec(output)?.[1] : undefined
}

export function supportExportedName(declaration: string) {
  return declaration.split(' as ').at(-1)!
}

function readSupportForward(key: string, declaration: unknown): SupportForward {
  const item = declaration as { from?: unknown; exports?: unknown } | undefined
  const from = item?.from
  const exports = item?.exports
  if (typeof from !== 'string' || !/^@harness-engineering-platform\/hep-[a-z0-9-]+\/[a-z][a-z0-9-]*$/.test(from)
    || !Array.isArray(exports) || !exports.length || !exports.every(name =>
      typeof name === 'string' && /^[A-Za-z_$][\w$]*(?: as [A-Za-z_$][\w$]*)?$/.test(name))) {
    throw new Error(`聚合兼容源码声明无效：${key}`)
  }
  return { from, exports }
}

function readSupportForwards(manifest: PackageManifest) {
  const value = manifest.compatibilitySources
  if (value === undefined) return new Map<string, SupportForward[]>()
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('聚合兼容源码声明必须为对象')
  return new Map(Object.entries(value).map(([key, declaration]) => {
    const groups = Array.isArray(declaration) ? declaration : [declaration]
    if (!supportEntryName(manifest.exports?.[key]) || !groups.length) throw new Error(`聚合兼容源码声明无效：${key}`)
    const forwards = groups.map(group => readSupportForward(key, group))
    const names = forwards.flatMap(group => group.exports.map(supportExportedName))
    if (new Set(names).size !== names.length || new Set(forwards.map(group => group.from)).size !== forwards.length) {
      throw new Error(`聚合兼容源码声明无效：${key}`)
    }
    return [key, forwards]
  }))
}

function supportOwnerSources(programRoot: string, forwards: Iterable<SupportForward>) {
  const declarations = [...forwards]
  if (!declarations.length) return new Map<string, string>()
  const packageNames = new Set(declarations.map(({ from }) => from.slice(0, from.lastIndexOf('/'))))
  const owners = selectedNativePlugins(programRoot, ({ package: name }) => packageNames.has(name))
  return new Map(owners.flatMap(owner => [...owner.entries, ...owner.sourceContracts]
    .filter(({ key }) => key !== '.').map(({ key, source }) => [owner.package + key.slice(1), source])))
}

export function platformSupportSources(programRoot: string) {
  const root = join(programRoot, 'packages/tooling/hep-deploy/platform-support/plugin')
  const manifest = readProgramPackageManifest(root)
  const forwards = readSupportForwards(manifest)
  const sources = supportOwnerSources(programRoot, [...forwards.values()].flat())
  return Object.entries(manifest.exports ?? {}).flatMap(([key, output]): PlatformSupportSource[] => {
    const entry = supportEntryName(output)
    if (!entry) return []
    const specifier = scope + 'harness-platform' + key.slice(1)
    const groups = forwards.get(key)
    if (!groups) return [{ specifier, entry, source: join(root, 'src/support', entry.slice('support-'.length) + '.ts') }]
    const forward = groups.map(group => {
      const ownerSource = sources.get(group.from)
      const source = ownerSource && programFile(programRoot, ownerSource, '聚合兼容源码')
      if (!source) throw new Error(`聚合兼容制品缺少所属包的公开源码：${group.from}`)
      return { ...group, source }
    })
    return [{ specifier, entry, forward }]
  })
}

export function platformPluginTypeSources(programRoot: string) {
  const sources = nativePlugins(programRoot).flatMap(node => [
    [node.package, [join(programRoot, node.nodeSource)]],
    ...[...node.entries, ...node.sourceContracts].filter(entry => entry.key !== '.')
      .map(entry => [node.package + entry.key.slice(1), [join(programRoot, entry.source)]]),
  ])
  const tools = programToolPackages(programRoot).flatMap(tool => Object.entries(readProgramPackageManifest(join(programRoot, tool.directory)).exports ?? {})
    .flatMap(([key, target]) => isProgramToolSourceExport(key, target)
      ? [[tool.package + key.slice(1), [join(programRoot, tool.directory, target)]]] : []))
  const aggregate = join(programRoot, 'packages/tooling/hep-deploy/platform-support/plugin')
  const contracts = Object.entries(readProgramPackageManifest(aggregate).exports ?? {}).flatMap(([key, target]) =>
    isNativeSourceContract(key, target) ? [[scope + 'harness-platform' + key.slice(1), [join(aggregate, target)]]] : [])
  const compatibilitySources = platformSupportSources(programRoot).flatMap(entry => entry.source ? [[entry.specifier, [entry.source]]] : [])
  return Object.fromEntries([...sources, ...tools, ...contracts, ...compatibilitySources])
}
