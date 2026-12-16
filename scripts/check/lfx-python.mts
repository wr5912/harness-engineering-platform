import { lstatSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { validateLfxFlow } from '../../packages/host/hep-mcp/contracts/lfx-bundle.ts'
import { readCompositions, type Catalog, type CompositionConfig, type CompositionEntry } from '../../packages/host/hep-mcp/contracts/composition-catalog.ts'
import { validateCompositionContract } from '../../packages/host/hep-mcp/contracts/composition-contract.ts'
import { lfxBundleDependencies, loadFrozenLfxBundle } from '../../packages/host/hep-mcp/contracts/lfx-frozen-assets.ts'
import { lfxDigest } from '../../packages/host/hep-mcp/contracts/lfx-bundle-digest.ts'
import type { LfxBundle } from '../../packages/host/hep-mcp/contracts/composition-runtime.ts'
import { compositionCatalogPath, frozenBundlePath, frozenSourceLockPath, frozenVersionRefs } from '../../packages/host/hep-mcp/contracts/lfx-source-lock.ts'
import { lfxDraftFlowPath } from '../../packages/host/hep-mcp/contracts/lfx-python-path.ts'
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

function checkPublishedEntry(root: string, entry: CompositionEntry, catalog: Catalog, python: string | undefined): Finding[] {
  const path = `mcp/compositions/${entry.id}/composition.json`
  const findings: Finding[] = []
  try {
    const config = entry.published
    if (config?.engine !== 'lfx') return findings
    if (!config.flowDigest) throw new Error('当前 LFX 发布缺少冻结摘要')
    const bundle = loadFrozenLfxBundle(root, config.workflow!, config.flowDigest, catalog)
    if (bundle.schemaVersion !== 2) throw new Error('当前发布制品必须冻结 Python 源码及输入输出合同')
    validateLfxPythonBundle(bundle, program, python)
    assertFrozenDependencies(bundle, config, catalog)
  } catch (error) {
    findings.push({ path, message: error instanceof Error ? error.message : String(error) })
  }
  return findings
}

const retentionPath = 'mcp/frozen-retention.json'
const frozenFile = /^mcp\/compositions\/[a-z0-9-]+\/versions\/[0-9a-f]{64}\/(?:bundle\.json|source\.lock\.json)$/

function retainedFrozenFiles(files: Set<string>, read: Context['read'], git: Context['git']) {
  if (!files.has(retentionPath)) return []
  const receipt = JSON.parse(read(retentionPath)?.toString('utf8') ?? '')
  if (receipt?.schemaVersion !== 1 || !/^[0-9a-f]{40}$/.test(receipt.sourceCommit ?? '') || !Array.isArray(receipt.files)) {
    throw new Error('历史留存制品清单无效')
  }
  git(['merge-base', '--is-ancestor', receipt.sourceCommit, 'HEAD'])
  const original = new Map(git(['ls-tree', '-r', '-z', receipt.sourceCommit, '--', 'mcp/compositions'])
    .split('\0').filter(Boolean).map(row => {
      const [metadata, path] = row.split('\t')
      return [path, metadata?.split(' ')[2]]
    }))
  const retained = new Set<string>()
  for (const item of receipt.files) {
    const path = item?.path
    if (typeof path !== 'string' || !frozenFile.test(path) || !files.has(path) || retained.has(path)
      || !/^[0-9a-f]{64}$/.test(item.sha256 ?? '')) throw new Error('历史留存制品的路径或摘要无效')
    const bytes = read(path)
    if (!bytes || createHash('sha256').update(bytes).digest('hex') !== item.sha256
      || createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex') !== original.get(path)) {
      throw new Error('历史留存制品与固定来源不一致：' + path)
    }
    retained.add(path)
  }
  return retained
}

function checkPublished(root: string, files: Set<string>, read: Context['read'], git: Context['git'], python: string | undefined): Finding[] {
  if (!files.has(compositionCatalogPath)) return []
  try {
    const { catalog } = readCompositions(join(root, compositionCatalogPath))
    const versions = frozenVersionRefs(catalog)
    const allowed = new Set(versions.flatMap(ref => [frozenBundlePath(ref), frozenSourceLockPath(ref)]))
    for (const path of retainedFrozenFiles(files, read, git)) allowed.add(path)
    const findings: Finding[] = [...files].filter(path => /^mcp\/compositions\/[^/]+\/versions\//.test(path) && !allowed.has(path)
      && lstatSync(join(root, path), { throwIfNoEntry: false }))
      .map(path => ({ path, message: 'LFX 制品缺少固定版本来源登记，须核对历史引用' }))
    return [...findings, ...catalog.compositions.flatMap(entry => checkPublishedEntry(root, entry, catalog, python))]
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
  run({ root, allFiles, read, git }) {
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
    return [...drafts, ...bindings, ...checkPublished(root, files, read, git, python)]
  },
}
