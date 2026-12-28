import { validateCompositionContract } from './composition-contract.ts'
import type { LfxBundle } from './composition-runtime.ts'
import { lfxDigest } from './lfx-bundle-digest.ts'

export function validateLfxFlow(flow: any) {
  if (!Array.isArray(flow?.data?.nodes) || !flow.data.nodes.length || !Array.isArray(flow.data.edges)) throw new Error('需要原生 Langflow nodes/edges')
  const ids = new Set<string>()
  for (const node of flow.data.nodes) {
    if (!node?.id || ids.has(node.id) || node.data?.id !== node.id || typeof node.data?.node?.template?.code?.value !== 'string') throw new Error('LFX 节点身份或组件代码无效')
    if (!Number.isFinite(node.position?.x) || !Number.isFinite(node.position?.y)) throw new Error('LFX 节点缺少画布位置')
    ids.add(node.id)
    if (node.data.type === 'HepBatch') {
      const template = node.data.node.template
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

export function flowChildren(flow: any): { compositionId: string; versionId: string }[] {
  return flow.data.nodes.flatMap((node: any) => {
    const template = node.data.node.template
    if (node.data.type === 'HepBatch') return flowChildren(template.body.value)
    return node.data.type === 'HepChild' ? [{ compositionId: template.composition_id.value, versionId: template.version_id.value }] : []
  })
}

function validateBundle(bundle: LfxBundle): void {
  const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
  if (bundle?.engine !== 'lfx==1.13.1' || !record(bundle.modules) || !record(bundle.children)
    || Object.values(bundle.modules).some(source => typeof source !== 'string')
    || (bundle.resources !== undefined && (!record(bundle.resources) || Object.values(bundle.resources).some(source => typeof source !== 'string')))
    || (bundle.typescript !== undefined && typeof bundle.typescript !== 'string')
    || (bundle.schemaVersion !== undefined && bundle.schemaVersion !== 2)
    || (bundle.schemaVersion === undefined && bundle.contract !== undefined)) throw new Error('固定 LFX 制品格式或引擎无效')
  if (bundle.schemaVersion === 2) validateCompositionContract(bundle.contract)
  validateLfxFlow(bundle.flow)
  const expected = new Set(flowChildren(bundle.flow).map(child => `${child.compositionId}:${child.versionId}`))
  const children = Object.entries(bundle.children)
  if (children.length !== expected.size || children.some(([key]) => !expected.has(key))) throw new Error('固定 LFX 子编排内容不完整或身份不符')
  for (const [, child] of children) validateBundle(child)
}

export function decodeFrozenLfxBundle(bytes: Buffer, digest: string): LfxBundle {
  const bundle = JSON.parse(bytes.toString('utf8'))
  if (lfxDigest(bundle) !== digest) throw new Error('固定 LFX 流程内容与发布摘要不一致')
  validateBundle(bundle)
  return bundle
}
