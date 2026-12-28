import { currentBusinessContext, getBusinessControl } from '@harness-engineering-platform/hep-business-control/runtime-control'
import { programRoot } from '@harness-engineering-platform/hep-context/workspace'
import { workspaceOwnsInstance } from '@harness-engineering-platform/hep-instances/registration-identity'
import { readInstanceRegistration } from '@harness-engineering-platform/hep-persistence-postgres/instance-registration'
import { inspectDraftBinding, saveDraftBinding } from '@harness-engineering-platform/hep-mcp/draft-bindings'
import { compositionVersionId, readCompositions } from '../contracts/composition-catalog.ts'
import { isReservedCompositionToolName } from '../contracts/connections.ts'
import { executeComposition, type McpRegistry } from './executor.ts'
import { executionContext, failure, resolvedVersion, resolveInRegistry, success } from './composition-resolution.ts'

type DraftState = { assetRoot: string; registry: McpRegistry; compositionsFile: string }

export async function bindCompositionDrafts({ assetRoot, registry, compositionsFile }: DraftState, payload: unknown) {
  const context = currentBusinessContext()
  if (context && !getBusinessControl(assetRoot).isManagement(context)) return failure('forbidden', '草稿联调绑定由平台管理助手维护')
  const request = payload as any, { catalog, revision } = readCompositions(compositionsFile)
  if (request.revision !== revision) throw new Error('编排目录已变化，请重新读取')
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(request.instanceName)) throw new Error('请选择实际联调实例')
  const manifest = await readInstanceRegistration(programRoot(), assetRoot, request.instanceName)
  if (!manifest || !workspaceOwnsInstance(assetRoot, manifest) || !manifest.business_control?.source_digest) throw new Error('实例缺少已核对的工作区及来源')
  if (!Array.isArray(request.compositionIds) || new Set(request.compositionIds).size !== request.compositionIds.length) throw new Error('请选择不重复的草稿 ID；空数组解除绑定')
  const candidates = await Promise.all((request.compositionIds as string[]).map(async id => {
    const draft = catalog.compositions.find(item => item.id === id)?.draft
    if (!draft || draft.engine !== 'lfx') throw new Error(`未装载 LFX 草稿：${id}`)
    const resolved = await resolveInRegistry(registry, assetRoot, draft, catalog, { candidate: true })
    const actual = await resolvedVersion(assetRoot, resolved, catalog)
    const reference = { id, definitionId: compositionVersionId(draft), versionId: compositionVersionId(resolved.config), implementationDigest: actual.implementationDigest }
    return { toolName: resolved.config.toolName, reference }
  }))
  const names = new Set(candidates.map(candidate => candidate.toolName))
  if (names.size !== candidates.length) throw new Error('联调草稿工具名称重复')
  if (catalog.compositions.some(item => item.published && names.has(item.published.toolName))) throw new Error('联调草稿工具名称与已发布工具冲突')
  if (readCompositions(compositionsFile).revision !== revision) return failure('conflict', '编排目录已变化，请重新读取并绑定')
  const binding = { instanceId: request.instanceName, sourceDigest: manifest.business_control.source_digest, compositions: candidates.map(candidate => candidate.reference) }
  saveDraftBinding(assetRoot, binding)
  return success(request.receipt === 'compact'
    ? { instanceId: binding.instanceId, sourceDigest: binding.sourceDigest, boundCount: binding.compositions.length }
    : binding)
}

export async function callBoundDraftComposition({ assetRoot, registry, compositionsFile }: DraftState, payload: unknown, signal: AbortSignal) {
  const request = payload as any
  const { catalog, revision } = readCompositions(compositionsFile)
  const binding = inspectDraftBinding(assetRoot, catalog)
  const selected = binding.compositions.find(item => item.config.toolName === request.toolName)
  if (!selected) return binding.error ? failure('conflict', binding.error) : failure('not_found', '该实例没有绑定此联调草稿')
  if (isReservedCompositionToolName(request.toolName)) return failure('not_found', '该实例没有绑定此联调草稿')
  const resolved = await resolveInRegistry(registry, assetRoot, selected.config, catalog, { candidate: true })
  if (compositionVersionId(resolved.config) !== selected.versionId) return failure('conflict', '联调草稿源码已变化，请重新绑定')
  if (request.draft && (request.compositionId !== selected.id || request.versionId !== selected.versionId
    || request.contractDigest !== resolved.contractDigest || request.expectedImplementationDigest !== selected.implementationDigest)) {
    return failure('conflict', '联调绑定已变化，请重新发现工具')
  }
  const actual = await resolvedVersion(assetRoot, resolved, catalog)
  if (actual.implementationDigest !== selected.implementationDigest) return failure('conflict', '联调实现或连接已变化，请重新绑定草稿')
  const stillBound = inspectDraftBinding(assetRoot, catalog).compositions.some(item => item.id === selected.id
    && item.versionId === selected.versionId && item.implementationDigest === selected.implementationDigest)
  if (readCompositions(compositionsFile).revision !== revision || !stillBound) return failure('conflict', '联调草稿或绑定已变化，请重新发现工具')
  return success(await executeComposition(resolved.registry, assetRoot, resolved.config, request.input ?? {}, signal, catalog, false, executionContext(request.execution), actual))
}
