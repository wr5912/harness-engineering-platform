import { programRoot } from '@harness-engineering-platform/hep-context/workspace'
import { writeWorkspaceFile } from '@harness-engineering-platform/hep-context/paths'
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { dataPath } from '@harness-engineering-platform/hep-assets/asset-files'
import { readCompositions, versionConfig, type Catalog, type CompositionConfig } from '../contracts/composition-catalog.ts'
import { lfxBundleDependencies, loadFrozenLfxBundle, loadLockedLfxBundle } from '../contracts/lfx-frozen-assets.ts'
import { frozenBundlePath } from '../contracts/lfx-source-lock.ts'
import { workflowSourceDirectory } from '../contracts/workflow-imports.ts'
import { decodeFrozenLfxBundle, flowChildren, validateLfxFlow } from '../contracts/lfx-bundle.ts'
import type { LfxBundle } from '../contracts/composition-runtime.ts'
import { lfxDigest } from '../contracts/lfx-bundle-digest.ts'
import { validateCompositionContract } from '../contracts/composition-contract.ts'
import { loadLfxPythonSources, validateLfxPythonBundle } from '../contracts/lfx-python-assets.ts'

export function lfxDependencies(root: string, config: CompositionConfig, bundle?: LfxBundle): { compositionId: string; versionId: string }[] {
  return config.engine === 'lfx' ? lfxBundleDependencies(bundle ?? loadLfxBundle(root, config.workflow!, config), config) : config.steps ?? []
}

export function loadLfxBundle(root: string, id: string, config: CompositionConfig, catalog?: Catalog): LfxBundle {
  return config.flowDigest ? loadFrozenLfxBundle(root, id, config.flowDigest, catalog) : loadDraftLfxBundle(root, id, config, catalog)
}

function loadDraftChildren(root: string, flow: LfxBundle['flow'], config: CompositionConfig, catalog?: Catalog) {
  const children: Record<string, LfxBundle> = {}
  const versions = catalog ?? readCompositions(join(root, 'mcp', 'compositions.json')).catalog
  for (const child of flowChildren(flow)) {
    const key = `${child.compositionId}:${child.versionId}`
    const definition = versionConfig(versions, child.compositionId, child.versionId)
    if (definition.engine !== 'lfx' || !definition.flowDigest) throw new Error('LFX 子编排需要已冻结的原生版本')
    if (Object.entries(definition.connections ?? {}).some(([alias, connection]) => config.connections?.[alias] !== connection)) throw new Error('父 LFX 编排必须包含子编排的相同连接绑定')
    children[key] = loadFrozenLfxBundle(root, definition.workflow!, definition.flowDigest, versions)
    assertPythonChildren(children[key])
  }
  return children
}

function assertPythonChildren(bundle: LfxBundle) {
  if (bundle.schemaVersion !== 2 || bundle.typescript !== undefined) throw new Error('固定 LFX 子编排须发布为 Python')
  validateLfxPythonBundle(bundle, programRoot())
  for (const child of Object.values(bundle.children)) assertPythonChildren(child)
}

export function loadDraftLfxBundle(root: string, id: string, config: CompositionConfig, catalog?: Catalog): LfxBundle {
  if (!/^[a-z0-9-]{1,80}$/.test(id)) throw new Error('LFX 编排身份无效')
  const data = join(root, 'mcp'), own = workflowSourceDirectory(data, id)
  const file = join(own, 'flow.json')
  if (!lstatSync(file).isFile() || realpathSync(file) !== file) throw new Error('LFX 草稿须为数据工作树中的实体文件')
  const flow = validateLfxFlow(JSON.parse(readFileSync(file, 'utf8')))
  const { modules, resources } = loadLfxPythonSources(flow, data, own)
  const contract = validateCompositionContract(flow.metadata?.hep?.contract)
  const children = loadDraftChildren(root, flow, config, catalog)
  const bundle: LfxBundle = { engine: 'lfx==1.13.1', schemaVersion: 2, contract, flow, modules, children, ...(resources && { resources }) }
  validateLfxPythonBundle(bundle, programRoot())
  return bundle
}

export function persistLfxBundle(root: string, id: string, bundle: LfxBundle, catalog?: Catalog) {
  const digest = lfxDigest(bundle)
  const ref = { id, flowDigest: digest }
  if (loadLockedLfxBundle(root, ref, catalog)) return digest
  const file = dataPath(root, frozenBundlePath(ref))
  if (!existsSync(file)) {
    mkdirSync(dirname(file), { recursive: true })
    writeWorkspaceFile(root, file, JSON.stringify(bundle) + '\n')
  }
  decodeFrozenLfxBundle(readFileSync(file), digest)
  return digest
}

export function freezeLfxBundle(root: string, id: string, config: CompositionConfig) {
  return persistLfxBundle(root, id, loadDraftLfxBundle(root, id, config))
}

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
