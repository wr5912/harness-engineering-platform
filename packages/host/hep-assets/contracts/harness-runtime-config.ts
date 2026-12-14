import { load } from 'js-yaml'
import { sha256 } from './asset-files.ts'
import { harnessRelativePath as path } from './candidate-path.ts'

export type HarnessModelSelection = { provider: string; model: string; reasoningEffort?: string }
export interface HarnessRuntime {
  harness_sha256: string
  main_preset: string
  preset_files: Record<string, string>
  model_bindings?: { main: HarnessModelSelection; presets: Record<string, HarnessModelSelection> }
  project_workspace?: { path: string }
  role_instructions: Record<string, string>
}
const ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/+@-]{0,255}$/

function object(value: unknown): Record<string, any> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Harness 运行声明必须是对象')
  return value as Record<string, any>
}
function model(value: unknown): HarnessModelSelection {
  const selected = object(value)
  if (Object.keys(selected).some(key => !['provider', 'model', 'reasoningEffort'].includes(key))
    || typeof selected.provider !== 'string' || !MODEL.test(selected.provider) || typeof selected.model !== 'string' || !MODEL.test(selected.model)
    || selected.reasoningEffort !== undefined && (typeof selected.reasoningEffort !== 'string' || !selected.reasoningEffort || selected.reasoningEffort.length > 128)) {
    throw new Error('model_bindings 必须声明原生 provider、model 和可选 reasoningEffort')
  }
  return { provider: selected.provider, model: selected.model,
    ...(selected.reasoningEffort === undefined ? {} : { reasoningEffort: selected.reasoningEffort }) }
}

export function parseHarnessRuntime(text: string): HarnessRuntime | undefined {
  const harness = object(load(text))
  if (harness.model_bindings === undefined && harness.project_workspace === undefined && harness.role_instructions === undefined) return undefined
  const assets = object(harness.loadable_assets), main = assets.preset_id
  if (typeof main !== 'string' || !ID.test(main)) throw new Error('Harness 主 Preset ID 无效')
  const runtime: HarnessRuntime = { harness_sha256: sha256(text), main_preset: main,
    preset_files: { [main]: path(`dsh/presets/${assets.preset_file ?? `${main}/agent.cordis.yml`}`) }, role_instructions: {} }
  if (harness.model_bindings !== undefined) {
    const bindings = object(harness.model_bindings)
    if (Object.keys(bindings).some(key => !['main', 'presets'].includes(key))) throw new Error('model_bindings 只支持 main 与 presets')
    const presets: Record<string, HarnessModelSelection> = {}
    for (const [id, value] of Object.entries(bindings.presets === undefined ? {} : object(bindings.presets))) {
      if (!ID.test(id) || id === main) throw new Error('子 Preset 绑定 ID 无效，主模型只在 main 维护')
      presets[id] = model(value)
      runtime.preset_files[id] = `dsh/presets/${id}/agent.cordis.yml`
    }
    runtime.model_bindings = { main: model(bindings.main), presets }
  }
  if (harness.project_workspace !== undefined) {
    const workspace = object(harness.project_workspace)
    if (Object.keys(workspace).some(key => key !== 'path')) throw new Error('project_workspace 只支持 Candidate 内的 path')
    runtime.project_workspace = { path: path(workspace.path) }
  }
  for (const [id, file] of Object.entries(harness.role_instructions === undefined ? {} : object(harness.role_instructions))) {
    if (!ID.test(id)) throw new Error('角色指令的 Preset ID 无效')
    runtime.role_instructions[id] = path(file)
    runtime.preset_files[id] ??= `dsh/presets/${id}/agent.cordis.yml`
  }
  return runtime
}
