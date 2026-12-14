import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { validateLfxFlow } from '../../packages/host/hep-mcp/contracts/lfx-bundle.ts'
import { currentCompositionVersion, readCompositions, type Catalog, type CompositionConfig, type CompositionEntry } from '../../packages/host/hep-mcp/contracts/composition-catalog.ts'
import { validateCompositionContract } from '../../packages/host/hep-mcp/contracts/composition-contract.ts'
import { lfxBundleDependencies, loadFrozenLfxBundle } from '../../packages/host/hep-mcp/contracts/lfx-frozen-assets.ts'
import { lfxDigest } from '../../packages/host/hep-mcp/contracts/lfx-bundle-digest.ts'
import type { LfxBundle } from '../../packages/host/hep-mcp/contracts/composition-runtime.ts'
import { compositionCatalogPath, frozenBundlePath, frozenSourceLockPath, frozenVersionRefs } from '../../packages/host/hep-mcp/contracts/lfx-source-lock.ts'
import { lfxDraftFlowPath } from '../../packages/host/hep-mcp/contracts/lfx-python-path.ts'
import { readLfxPythonSources, validateLfxPythonBundle } from '../../packages/host/hep-mcp/contracts/lfx-python-assets.ts'
import type { Check, Context, Finding } from './types.mts'

const program = fileURLToPath(new URL('../../', import.meta.url))

type Published = Map<string, ReturnType<typeof currentCompositionVersion>>

function assertCurrentDependencies(bundle: LfxBundle, config: CompositionConfig, published: Published) {
  for (const ref of lfxBundleDependencies(bundle, config)) {
    const child = published.get(ref.compositionId)
    if (child?.versionId !== ref.versionId) throw new Error('当前发布固定依赖必须指向子编排的当前发布')
    const embedded = bundle.children[`${ref.compositionId}:${ref.versionId}`]
    if (embedded && lfxDigest(embedded) !== child.config.flowDigest) throw new Error('冻结子编排与当前发布制品摘要不符')
  }
}

function checkPublishedEntry(root: string, entry: CompositionEntry, catalog: Catalog, published: Published,
  read: Context['read'], python: string | undefined): Finding[] {
  const path = `mcp/compositions/${entry.id}/composition.json`
  const findings: Finding[] = []
  try {
    const source = read(path)
    if (source && (JSON.parse(source.toString('utf8')).versions?.length ?? 0) > 1) {
      findings.push({ path, message: '编排只保留当前发布版本的登记' })
    }
    const config = entry.published
    if (config?.engine !== 'lfx') return findings
    if (!config.flowDigest) throw new Error('当前 LFX 发布缺少冻结摘要')
    const bundle = loadFrozenLfxBundle(root, config.workflow!, config.flowDigest, catalog)
    if (bundle.schemaVersion !== 2) throw new Error('当前发布制品必须冻结 Python 源码及输入输出合同')
    validateLfxPythonBundle(bundle, program, python)
    assertCurrentDependencies(bundle, config, published)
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
    const findings: Finding[] = [...files].filter(path => /^mcp\/compositions\/[^/]+\/versions\//.test(path) && !allowed.has(path)
      && lstatSync(join(root, path), { throwIfNoEntry: false }))
      .map(path => ({ path, message: '清理未被当前发布引用的 LFX 制品' }))
    const published = new Map(catalog.compositions.map(item => [item.id, currentCompositionVersion(item)]))
    return [...findings, ...catalog.compositions.flatMap(entry => checkPublishedEntry(root, entry, catalog, published, read, python))]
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
    return [...drafts, ...bindings, ...checkPublished(root, files, readSource, python)]
  },
}
