import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { validateLfxFlow } from '../../packages/host/hep-mcp/contracts/lfx-bundle.ts'
import { assertSingleCompositionState, readCompositions, type Catalog, type CompositionConfig, type CompositionEntry } from '../../packages/host/hep-mcp/contracts/composition-catalog.ts'
import { validateCompositionContract } from '../../packages/host/hep-mcp/contracts/composition-contract.ts'
import { lfxBundleDependencies, loadFrozenLfxBundle } from '../../packages/host/hep-mcp/contracts/lfx-frozen-assets.ts'
import { lfxDigest } from '../../packages/host/hep-mcp/contracts/lfx-bundle-digest.ts'
import type { LfxBundle } from '../../packages/host/hep-mcp/contracts/composition-runtime.ts'
import { compositionCatalogPath, frozenBundlePath, frozenRetentionPath, frozenSourceLockPath, frozenVersionRefs, obsoleteFrozenCompositionObjects } from '../../packages/host/hep-mcp/contracts/lfx-source-lock.ts'
import { lfxCompositionId, lfxDraftFlowPath } from '../../packages/host/hep-mcp/contracts/lfx-python-path.ts'
import { readLfxPythonSources, validateLfxPythonBundle } from '../../packages/host/hep-mcp/contracts/lfx-python-assets.ts'
import type { Check, Context, Finding } from './types.mts'

const program = fileURLToPath(new URL('../../', import.meta.url))

function assertFrozenDependencies(bundle: LfxBundle, config: CompositionConfig, catalog: Catalog) {
  for (const ref of lfxBundleDependencies(bundle, config)) {
    const child = catalog.compositions.find(item => item.id === ref.compositionId)?.versions?.find(item => item.versionId === ref.versionId)
    if (!child) throw new Error('当前发布需要可核验的子编排固定版本')
    const embedded = bundle.children[`${ref.compositionId}:${ref.versionId}`]
    if (embedded && lfxDigest(embedded) !== child.config.flowDigest) throw new Error('冻结子编排与固定版本制品摘要不符')
  }
}

function assertMatchingPublishedSource(bundle: LfxBundle, workflow: string, read: Context['read']) {
  const directory = `mcp/compositions/${workflow}`
  const source = read(`${directory}/flow.json`)
  if (!source) return
  const flow = validateLfxFlow(JSON.parse(source.toString('utf8')))
  const { modules, resources } = readLfxPythonSources(flow, directory, read)
  if (!isDeepStrictEqual(flow, bundle.flow) || !isDeepStrictEqual(modules, bundle.modules)
    || !isDeepStrictEqual(resources ?? {}, bundle.resources ?? {})) {
    throw new Error('已发布编排的工作树源码与当前冻结包不一致，编辑前须下架转为草稿')
  }
}

function checkPublishedEntry(root: string, entry: CompositionEntry, catalog: Catalog, read: Context['read'], python: string | undefined): Finding[] {
  const path = `mcp/compositions/${entry.id}/composition.json`
  const findings: Finding[] = []
  try { assertSingleCompositionState(entry) }
  catch (error) { findings.push({ path, message: (error as Error).message }) }
  try {
    const config = entry.published
    if (config?.engine !== 'lfx') return findings
    if (!config.flowDigest) throw new Error('当前 LFX 发布缺少冻结摘要')
    const bundle = loadFrozenLfxBundle(root, config.workflow!, config.flowDigest, catalog)
    if (bundle.schemaVersion !== 2) throw new Error('当前发布制品必须冻结 Python 源码及输入输出合同')
    validateLfxPythonBundle(bundle, program, python)
    assertFrozenDependencies(bundle, config, catalog)
    assertMatchingPublishedSource(bundle, config.workflow!, read)
  } catch (error) {
    findings.push({ path, message: error instanceof Error ? error.message : String(error) })
  }
  return findings
}

function checkPublished(root: string, files: Set<string>, read: Context['read'], python: string | undefined): Finding[] {
  if (!files.has(compositionCatalogPath)) return []
  try {
    const { catalog } = readCompositions(join(root, compositionCatalogPath))
    const versions = frozenVersionRefs(catalog)
    const allowed = new Set(versions.flatMap(ref => [frozenBundlePath(ref), frozenSourceLockPath(ref)]))
    const currentFlows = new Set(catalog.compositions.flatMap(entry => [entry.draft, entry.published].flatMap(config =>
      config?.engine === 'lfx' && config.workflow ? [`mcp/compositions/${config.workflow}/flow.json`] : [])))
    const findings: Finding[] = [...files].filter(path => /^mcp\/compositions\/[^/]+\/versions\//.test(path) && !allowed.has(path)
      && lstatSync(join(root, path), { throwIfNoEntry: false }))
      .map(path => ({ path, message: '编排仅保留当前发布制品，须清理历史包和来源锁' }))
    for (const path of files) {
      if (lfxDraftFlowPath.test(path) && !currentFlows.has(path) && read(path)) findings.push({ path, message: '流程源码须归属已登记的当前草稿或当前发布' })
    }
    if (files.has(frozenRetentionPath)) findings.push({ path: frozenRetentionPath, message: '编排禁止保留历史制品留存清单' })
    for (const path of obsoleteFrozenCompositionObjects(root, catalog)) findings.push({ path, message: '外置编排制品已无当前发布引用' })
    return [...findings, ...catalog.compositions.flatMap(entry => checkPublishedEntry(root, entry, catalog, read, python))]
  } catch (error) {
    return [{ path: compositionCatalogPath, message: error instanceof Error ? error.message : String(error) }]
  }
}

function checkDraftBinding(path: string, read: Context['read']): Finding[] {
  const source = read(path)
  if (!source) return []
  try {
    const { compositions } = JSON.parse(source.toString('utf8'))
    if (!Array.isArray(compositions) || compositions.some(item => !item || Object.hasOwn(item, 'config'))) {
      return [{ path, message: '联调绑定只登记当前草稿摘要，清理保存的草稿副本' }]
    }
    return []
  } catch {
    return [{ path, message: '联调绑定不是有效的 JSON 登记' }]
  }
}

export const lfxPythonCheck: Check = {
  id: 'C-LFX-01', scope: 'files', mode: 'block', points: ['L'],
  run({ root, allFiles, read }) {
    const files = new Set(allFiles)
    const readSource = (path: string) => files.has(path) ? read(path) : undefined
    const python = process.env.HEP_LFX_PYTHON ?? process.env.HEP_PYTHON
    const compositionPaths = new Map<string, string>()
    for (const path of allFiles) {
      const id = /^mcp\/compositions\/([^/]+)\//.exec(path)?.[1]
      if (id && !lfxCompositionId.test(id) && !compositionPaths.has(id)) compositionPaths.set(id, path)
    }
    const invalidPaths = [...compositionPaths.values()].map(path => ({ path, message: 'LFX 编排目录身份无效' }))
    const drafts = allFiles.flatMap(path => {
      const composition = lfxDraftFlowPath.exec(path)?.[1]
      if (!composition) return []
      const source = read(path)
      if (!source) return lstatSync(join(root, path), { throwIfNoEntry: false })
        ? [{ path, message: 'LFX 草稿须为数据工作树中的实体文件' }] : []
      try {
        const flow = validateLfxFlow(JSON.parse(source.toString('utf8')))
        const bundle = readLfxPythonSources(flow, composition, readSource)
        validateCompositionContract(flow.metadata?.hep?.contract)
        validateLfxPythonBundle(bundle, program, python)
        return []
      } catch (error) {
        return [{ path, message: error instanceof Error ? error.message : String(error) }]
      }
    })
    const bindings = allFiles.filter(path => /^mcp\/tests\/bindings\/[^/]+\.json$/.test(path)).flatMap(path => checkDraftBinding(path, readSource))
    return [...invalidPaths, ...drafts, ...bindings, ...checkPublished(root, files, readSource, python)]
  },
}
