import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { workspaceLocalPath } from '../../../packages/host/hep-context/contracts/paths.ts'
import { businessSourceIdentity } from './evaluation-workspace.mts'
import { runCancellableProcess } from './scenario-analysis-process.mts'

type RecordValue = Record<string, any>
export type AssetCandidate = {
  entry: RecordValue; manifest: RecordValue; directory: string; generation: unknown
}

export function unknownAssetStatus(manifest: RecordValue) {
  const { source_files: _files, ...receipt } = manifest.asset_load || {}
  return {
    status: 'unknown', current_digest: null, checked_at: new Date().toISOString(), changed_files: [],
    loaded: Object.keys(manifest.asset_load || {}).length ? receipt : null, last_attempt: manifest.asset_reload_attempt ?? null,
    reason: '来源或运行代次无法核对，尚未核验',
  }
}

async function assetContract(dataRoot: string, manifest: RecordValue) {
  const { resolveSource } = await import('./source-contract.mts')
  const source = manifest.source_id as string
  const ref = manifest.source_ref as string | undefined
  const [, variant] = businessSourceIdentity(source)
  const selector = ref && !variant ? source.split('@', 1)[0] + '@' + ref.slice('git:'.length) : source
  const contract = resolveSource(selector, { repo: dataRoot, sourceRef: ref })
  if (ref) contract.source_id = source
  const projected = contract.model_policy?.asset_dependencies
  const pointer = workspaceLocalPath(dataRoot, 'asset-dependencies', source, 'current.json')
  if (contract.harness_runtime || existsSync(pointer) || projected || contract.asset_dependencies) {
    const [{ resolvePreparedAssetDependencies }, { assertRuntimeCandidateOrigin }] = await Promise.all([
      import('@harness-engineering-platform/hep-engineering/asset-dependencies'),
      import('../../../packages/host/hep-assets/contracts/harness-runtime.ts'),
    ])
    const dependencies = resolvePreparedAssetDependencies(dataRoot, source, { runtime: true }, {
      path: dirname(contract.candidate_root),
      assertOrigin: assertRuntimeCandidateOrigin,
    })
    if (dependencies.status !== 'ready' || dependencies.mounts.length || Object.keys(dependencies.environment).length) {
      throw new Error('业务来源的标准 Runtime 依赖核对失败')
    }
    if (projected != null && JSON.stringify(projected) !== JSON.stringify(dependencies)) throw new Error('业务依赖准备回执已变化')
    contract.asset_dependencies = dependencies
  }
  delete contract.runtime_environment_values
  return contract
}

export async function applyManagedAssetStatuses(dataRoot: string, candidates: AssetCandidate[], signal: AbortSignal) {
  const ready = []
  for (const item of candidates) {
    signal.throwIfAborted()
    try {
      const contract = await assetContract(dataRoot, item.manifest)
      ready.push({ item, input: { contract, manifest: item.manifest, directory: item.directory, generation: item.generation ?? null, state: 'running' } })
    } catch { /* 来源不可核对时保留该条未知状态。 */ }
  }
  if (!ready.length) return
  try {
    const result = await runCancellableProcess([process.execPath, join(import.meta.dirname, 'instance-assets.mts'), 'statuses'], {
      timeout: 60, signal, inputText: JSON.stringify(ready.map(row => row.input)),
    })
    if (result.returncode !== 0) return
    const statuses = JSON.parse(result.stdout)
    if (!Array.isArray(statuses) || statuses.length !== ready.length) return
    ready.forEach(({ item }, index) => {
      const value = statuses[index]
      if (value && typeof value === 'object' && !Array.isArray(value)) item.entry.asset_status = value
    })
  } catch {
    signal.throwIfAborted()
  }
}
