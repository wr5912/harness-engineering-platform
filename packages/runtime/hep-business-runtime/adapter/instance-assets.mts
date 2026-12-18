import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { writeMigrationFile } from '../../../host/hep-context/contracts/migration-file.ts'
import { managedRuntimeFileRoot, appliedFiles, assetStatus, evaluationInstance, sourceAssets, type AssetFileCache } from './instance-assets.ts'
import { managedSourceOverlay } from './managed-artifacts.mts'

export function inspectAssets(input: any, operation: string) {
  const cache: AssetFileCache = Object.create(null)
  const cachePath = input.cache !== false && input.directory && join(managedRuntimeFileRoot(input.directory, input.manifest?.harness_schema_version), 'asset-file-cache.json')
  if (operation === 'status' && cachePath) {
    try { Object.assign(cache, JSON.parse(readFileSync(cachePath, 'utf8'))) } catch {}
  }
  const { candidate_source_root: candidate, asset_root: dataRoot, managed, native_home: nativeHome } = input.contract
  if (operation !== 'applied' && candidate && dataRoot && managed && !input.manifest.mounts?.analysis_workspace) {
    input.contract.managed_overlay = managedSourceOverlay(candidate, dataRoot, managed, input.contract.source_ref, input.contract.source_path,
      nativeHome ? nativeHome.bundle + '/plugins' : undefined)
  }
  const value = operation === 'evaluation' ? evaluationInstance(input.contract, input.manifest, input.generation, input.directory, input.model)
    : operation === 'applied' ? appliedFiles(input.contract, input.manifest, input.directory)
    : operation === 'source' ? sourceAssets(input.contract, input.manifest, input.directory, undefined, input.includeRuntimeConfiguration !== false)
    : assetStatus(input.contract, input.manifest, input.generation, input.state, input.directory, cachePath ? cache : undefined)
  if (operation === 'status' && cachePath && dataRoot) {
    try {
      writeMigrationFile(dataRoot, cachePath, JSON.stringify(cache), { deferCollection: true })
    } catch { /* 派生缓存不可写时不影响状态核对。 */ }
  }
  return value
}

if (import.meta.main) try {
  const input = JSON.parse(readFileSync(0, 'utf8'))
  const operation = process.argv[2]!
  const result = operation === 'statuses' ? input.map((item: unknown) => {
    try { return inspectAssets(item, 'status') }
    catch { return null }
  }) : inspectAssets(input, operation)
  process.stdout.write(JSON.stringify(result))
} catch (error) {
  process.stderr.write(`资产装载核对失败：${(error as Error).message}\n`)
  process.exitCode = 1
}
