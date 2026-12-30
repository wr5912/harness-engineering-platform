import { existsSync } from 'node:fs'
import { dirname } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { workspaceLocalPath } from '../../../host/hep-context/contracts/paths.ts'
import { resolvePreparedAssetDependencies } from '@harness-engineering-platform/hep-engineering/asset-dependencies'
import { assertRuntimeCandidateOrigin } from '../../../host/hep-assets/contracts/harness-runtime.ts'
import { redactText } from '../../../host/hep-context/contracts/redaction.ts'
import type { JsonMap } from './run-record-files.mts'

export function launchAssetDependencies(repo: string, contract: JsonMap, imageId?: string | null) {
  const identity = contract.dependency_source_id ?? contract.source_id
  const source = typeof identity === 'string' ? identity : ''
  const candidate = contract.candidate_source_root || (contract.candidate_root ? dirname(contract.candidate_root) : undefined)
  const pointer = source && workspaceLocalPath(repo, 'asset-dependencies', source, 'current.json')
  const projected = contract.model_policy?.asset_dependencies
  if (!(imageId && candidate) && !contract.harness_runtime && !(pointer && existsSync(pointer)) && projected == null && !contract.asset_dependencies) return
  if (!source.startsWith('business:')) throw new Error('启动依赖校验需要当前业务来源身份')
  const selected = candidate ? { path: candidate, assertOrigin: assertRuntimeCandidateOrigin } : undefined
  const dependencies = resolvePreparedAssetDependencies(repo, source, { runtime: true, image_id: imageId ?? undefined }, selected)
  if (dependencies.status !== 'ready') {
    const reason = dependencies.reasons.join('；') || '依赖状态不是 ready'
    throw new Error(`业务来源 ${source} 的标准 Runtime 依赖核对失败：${redactText(reason)}`)
  }
  if (projected != null && !isDeepStrictEqual(projected, dependencies)) throw new Error('业务依赖准备回执已变化，请重新预览实例或评测')
  if (dependencies.mounts.length || Object.keys(dependencies.environment).length) {
    throw new Error('业务依赖必须由标准 Runtime 镜像提供，不支持宿主依赖挂载或环境覆盖')
  }
  return dependencies
}
