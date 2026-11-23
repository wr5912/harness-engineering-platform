import { programRoot } from '../workspace.ts'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { buildSync } from 'esbuild'
import { businessModule, REPORT_ADVICE_IMPORT } from '../../../extensions/business-module.mts'
import { readCompositions, versionConfig, type Catalog, type CompositionConfig } from './compositions.ts'
import { atomicWrite, dataPath } from '../tasks/files.ts'
import { compositionCatalogPath, frozenBundlePath, frozenObjectStore, frozenStoredObject, installedFrozenSourceRefs, readFrozenObject, readFrozenSourceLock } from './lfx-source-lock.ts'

export type LfxBundle = { engine: 'lfx==1.13.1'; flow: any; modules: Record<string, string>; children: Record<string, LfxBundle>; typescript?: string }
export const lfxDigest = (bundle: LfxBundle) => createHash('sha256').update(JSON.stringify(bundle)).digest('hex')

/** 只验证序列化结构，不导入组件、不构造 Graph、不访问上游。 */
export function validateLfxFlow(flow: any) {
  if (!Array.isArray(flow?.data?.nodes) || !flow.data.nodes.length || !Array.isArray(flow.data.edges)) throw new Error('需要原生 Langflow nodes/edges')
  const ids = new Set<string>()
  for (const node of flow.data.nodes) {
    if (!node?.id || ids.has(node.id) || node.data?.id !== node.id || typeof node.data?.node?.template?.code?.value !== 'string') throw new Error('LFX 节点身份或组件代码无效')
    if (!Number.isFinite(node.position?.x) || !Number.isFinite(node.position?.y)) throw new Error('LFX 节点缺少画布位置')
    ids.add(node.id)
    if (node.data.type === 'HepBatch') {
      const template = node.data.node.template
      // 官方 ParameterHandler 跳过不可见常量，缺失时不能把静态结构当作可装载流程。
      for (const name of ['body', 'items_key', 'concurrency']) {
        if (name !== 'body' && template[name] === undefined) continue
        if (template[name]?.show !== true || template[name].value == null) throw new Error(`LFX 批量节点 ${node.id} 的 ${name} 需要 show:true 和实际值`)
      }
      validateLfxFlow(template.body.value)
    }
  }
  if (!flow.data.nodes.some((node: any) => node.data.node.is_output)) throw new Error('LFX 流程需要至少一个结果节点')
  for (const edge of flow.data.edges) {
    const source = flow.data.nodes.find((node: any) => node.id === edge.source), target = flow.data.nodes.find((node: any) => node.id === edge.target)
    const from = edge.data?.sourceHandle, to = edge.data?.targetHandle
    if (!source || !target || from?.id !== source.id || to?.id !== target.id
      || !source.data.node.outputs?.some((output: any) => output.name === from.name) || !target.data.node.template[to.fieldName]) throw new Error('LFX 边或端口引用无效')
  }
  return flow
}

function flowChildren(flow: any): { compositionId: string; versionId: string }[] {
  return flow.data.nodes.flatMap((node: any) => {
    const template = node.data.node.template
    if (node.data.type === 'HepBatch') return flowChildren(template.body.value)
    return node.data.type === 'HepChild' ? [{ compositionId: template.composition_id.value, versionId: template.version_id.value }] : []
  })
}

export function lfxDependencies(root: string, config: CompositionConfig) {
  return config.engine === 'lfx' ? [...flowChildren(loadLfxBundle(root, config.workflow!, config).flow), ...(config.options?.fixedDependencies ?? [])] : config.steps ?? []
}

export function decodeFrozenLfxBundle(bytes: Buffer, digest: string): LfxBundle {
  const bundle = JSON.parse(bytes.toString('utf8'))
  if (lfxDigest(bundle) !== digest) throw new Error('固定 LFX 流程内容与发布摘要不一致')
  validateLfxFlow(bundle.flow)
  return bundle
}

function lockedLfxBundle(root: string, ref: { id: string; flowDigest: string }, catalog?: Catalog): LfxBundle | undefined {
  const lock = readFrozenSourceLock(root, ref, catalog)
  if (!lock) return undefined
  const object = frozenStoredObject(frozenObjectStore(root), lock.asset)
  return decodeFrozenLfxBundle(readFrozenObject(object, lock.asset), ref.flowDigest)
}

/** 核对恢复或现行工作区里的全部锁，包含退为历史版本的制品。 */
export function verifyFrozenLfxSources(root: string): number {
  const refs = installedFrozenSourceRefs(root)
  if (!refs.length) return 0
  const { catalog } = readCompositions(dataPath(root, compositionCatalogPath))
  for (const ref of refs) {
    if (!lockedLfxBundle(root, ref, catalog)) throw new Error(`核验期间冻结组合源制品锁消失：${ref.id}`)
  }
  return refs.length
}

export function loadLfxBundle(root: string, id: string, config: CompositionConfig, catalog?: Catalog, ancestors = new Set<string>()): LfxBundle {
  if (!/^[a-z0-9-]{1,80}$/.test(id)) throw new Error('LFX 编排身份无效')
  const base = join(root, 'mcp', 'compositions', id)
  if (config.flowDigest) {
    const ref = { id, flowDigest: config.flowDigest }
    return lockedLfxBundle(root, ref, catalog) ?? decodeFrozenLfxBundle(readFileSync(dataPath(root, frozenBundlePath(ref))), ref.flowDigest)
  }
  const flow = validateLfxFlow(JSON.parse(readFileSync(join(base, 'flow.json'), 'utf8')))
  const own = realpathSync(base), framework = join(programRoot(), 'platform/mcp/security-operations/src')
  const shared = existsSync(framework) ? realpathSync(framework) : framework
  const contracts = join(programRoot(), 'platform/plugin/src/mcp')
  const within = (directory: string, path: string) => { const name = relative(directory, path); return name !== '..' && !name.startsWith('../') && !name.startsWith('..\\') }
  let typescript: string | undefined
  if (flow.metadata?.hep?.typescript !== undefined) {
    const entry = flow.metadata.hep.typescript
    if (typeof entry !== 'string' || !entry.endsWith('.ts')) throw new Error('LFX TypeScript 入口无效')
    const source = realpathSync(resolve(base, entry))
    if (!within(own, source)) throw new Error('LFX TypeScript 入口必须属于本编排')
    // 只静态编译，不导入业务模块；发布包保存实际执行的完整依赖字节。
    let advice: ReturnType<typeof businessModule> | undefined
    let unavailable: unknown
    try { advice = businessModule(root, REPORT_ADVICE_IMPORT) } catch (error) { unavailable = error }
    const compiled = buildSync({ absWorkingDir: join(root, 'mcp'), entryPoints: [source], bundle: true, write: false, format: 'esm', platform: 'node', target: 'node24', metafile: true, logLevel: 'silent',
      alias: { '@harness-platform/security-operations': shared, '@harness-platform/mcp': contracts, '@mcp/inspection': join(shared, 'inspection/index.ts'),
        ...(advice ? { [REPORT_ADVICE_IMPORT]: advice.file } : {}) },
      // 同步编译将未登记的能力保留到 metafile，只有实际引用它的编排才拒绝发布。
      external: advice ? [] : [REPORT_ADVICE_IMPORT] })
    if (!advice && Object.values(compiled.metafile!.outputs).some(output => output.imports.some(item => item.path === REPORT_ADVICE_IMPORT))) {
      throw unavailable
    }
    for (const path of Object.keys(compiled.metafile!.inputs)) {
      const actual = realpathSync(resolve(root, 'mcp', path))
      if (actual !== advice?.file && !within(own, actual) && !within(shared, actual) && !within(contracts, actual)) {
        throw new Error('LFX TypeScript 依赖超出本编排或平台 MCP 框架，业务模块只允许已登记业务导出')
      }
    }
    typescript = compiled.outputFiles![0].text
  }
  const modules: Record<string, string> = {}
  for (const [name, path] of Object.entries(flow.metadata?.hep?.modules ?? {})) {
    if (!/^[a-z][a-z0-9_]*$/.test(name) || typeof path !== 'string') throw new Error('LFX 模块引用无效')
    const prefix = '@harness-platform/security-operations/'
    const source = realpathSync(path.startsWith(prefix) ? resolve(shared, path.slice(prefix.length)) : resolve(root, 'mcp', path))
    if (!within(own, source) && !within(shared, source)) throw new Error('LFX 模块只能来自本编排或平台 MCP 框架')
    modules[name] = readFileSync(source, 'utf8')
  }
  const children: Record<string, LfxBundle> = {}
  const versions = catalog ?? readCompositions(join(root, 'mcp', 'compositions.json')).catalog
  for (const child of flowChildren(flow)) {
    const key = `${child.compositionId}:${child.versionId}`
    if (ancestors.has(key)) throw new Error('LFX 固定子编排存在循环引用')
    const definition = versionConfig(versions, child.compositionId, child.versionId)
    if (definition.engine !== 'lfx' || !definition.flowDigest) throw new Error('LFX 子编排需要已冻结的原生版本')
    if (Object.entries(definition.connections ?? {}).some(([alias, connection]) => config.connections?.[alias] !== connection)) throw new Error('父 LFX 编排必须包含子编排的相同连接绑定')
    children[key] = loadLfxBundle(root, child.compositionId, definition, versions, new Set([...ancestors, key]))
  }
  return { engine: 'lfx==1.13.1', flow, modules, children, ...(typescript === undefined ? {} : { typescript }) }
}

export function freezeLfxBundle(root: string, id: string, config: CompositionConfig) {
  const bundle = loadLfxBundle(root, id, { ...config, flowDigest: undefined }), digest = lfxDigest(bundle)
  const ref = { id, flowDigest: digest }
  if (lockedLfxBundle(root, ref)) return digest
  const file = dataPath(root, frozenBundlePath(ref))
  if (existsSync(file)) {
    if (lfxDigest(JSON.parse(readFileSync(file, 'utf8'))) !== digest) throw new Error('固定 LFX 发布目录已损坏')
  } else atomicWrite(file, JSON.stringify(bundle) + '\n')
  return digest
}

/** 兼容既有详情面板的只读视图，原生 flow 同时原样返回；此视图从不持久化或执行。 */
export function lfxCanvas(flow: any): any {
  return { native: flow, nodes: flow.data.nodes.map((node: any) => {
    const template = node.data.node.template
    return { id: node.id, title: node.data.node.display_name, description: node.data.node.description,
      kind: node.data.node.metadata?.kind, role: node.data.type === 'HepInput' ? 'input' : node.data.node.is_output === true ? 'output' : undefined, position: node.position,
      ...(node.data.type === 'HepChild' ? { compositionId: template.composition_id.value, versionId: template.version_id.value } : {}),
      ...(node.data.type === 'HepBatch' ? { subgraph: lfxCanvas(template.body.value) } : {}) }
  }), edges: flow.data.edges.map((edge: any) => {
    const node = flow.data.nodes.find((node: any) => node.id === edge.source)?.data.node
    const port = edge.data.sourceHandle.name, label = node?.outputs.find((output: any) => output.name === port)?.display_name
    const fallback = node?.metadata?.kind === 'condition' && (!label || node.outputs.filter((output: any) => output.display_name === label).length > 1)
    return { ...edge, conditional: port !== 'result', label: fallback && (port === 'go' || port === 'stop') ? port === 'go' ? '继续' : '返回' : label }
  }) }
}
