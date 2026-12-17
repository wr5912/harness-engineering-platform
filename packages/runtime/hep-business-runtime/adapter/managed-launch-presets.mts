import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { projectHarnessPresets } from '../../../host/hep-assets/contracts/harness-preset-projection.ts'
import { atomicWrite } from '../../../host/hep-assets/contracts/asset-files.ts'
import { managedRuntimeFileRoot } from './instance-assets.ts'
import type { JsonMap } from './run-record-files.mts'

export function prepareManagedLaunchPresets(program: string, dataRoot: string, contract: JsonMap, policy: JsonMap, directory: string, {
  persistRuntime = true,
}: { persistRuntime?: boolean } = {}) {
  const { harness_runtime: runtime, candidate_source_root: candidate } = contract
  if (!runtime) return
  const identity = createHash('sha256').update(readFileSync(join(candidate, 'harness.yaml'))).digest('hex')
  if (identity !== runtime.harness_sha256) throw new Error('Harness 运行声明已变化，请重新预览实例计划')
  if (persistRuntime && !lstatSync(join(program, 'packages/tooling/hep-deploy/platform-support/plugin/lib/model-binding-runtime.js'), { throwIfNoEntry: false })?.isFile()) {
    throw new Error('Harness 角色绑定插件尚未构建')
  }
  const generated = managedRuntimeFileRoot(directory, contract.harness_schema_version, contract.profile === 'sdk' ? 'sdk' : 'web')
  const presets = join(generated, 'runtime-presets')
  const state = lstatSync(presets, { throwIfNoEntry: false })
  if (state && !state.isDirectory()) throw new Error('Preset 运行投影必须是实体目录')
  if (state && !persistRuntime) throw new Error('Preset 投影目标已存在')
  const bindings = runtime.model_bindings && (policy.resolved_model_bindings
    ?? { ...runtime.model_bindings, ...(policy.default ? { main: policy.default } : {}) })
  const effective = { ...runtime, ...(bindings ? { model_bindings: bindings } : {}) }
  if (state) rmSync(presets, { recursive: true })
  projectHarnessPresets(candidate, presets, effective)
  if (persistRuntime) atomicWrite(dataRoot, join(generated, 'harness-runtime.json'), JSON.stringify(effective))
  return presets
}
