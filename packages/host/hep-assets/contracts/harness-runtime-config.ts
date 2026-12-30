import { readFileSync } from 'node:fs'
import { join } from 'node:path'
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

export function readHarnessDeclaration(text: string): Record<string, any> {
  return object(load(text))
}

export function nativeHarnessBundle(profile: unknown, home: unknown = 'dsh-home'): string {
  if (profile !== 'web' && profile !== 'sdk') throw Error('原生 DSH HOME Profile 必须是 web 或 sdk')
  if (home !== 'dsh-home') throw Error('原生 DSH HOME 应使用 dsh-home')
  return `${home}/profiles/${profile}/harness-bundle`
}

export function nativeHarnessHome(version: unknown) {
  if (version === '3.0') return 'dsh-home'
}

/** 检查实际装载的业务目录。Profile 的原生依赖由锁定的 DSH 安装解析。 */
export function runtimeDependencyRoots(schemaVersion: unknown, profile: unknown, project?: string): string[] {
  const home = nativeHarnessHome(schemaVersion)
  if (!home) throw Error('依赖检查要求使用 dsh-home 的 Harness v3')
  const roots = [nativeHarnessBundle(profile, home), `${home}/skills`, `${home}/references`]
  if (project && !roots.some(root => project === root || project.startsWith(root + '/'))) roots.push(project)
  return roots
}

export function businessPluginDirectory(candidate: string, read?: (path: string) => Buffer | undefined): string {
  const declaration = read ? read('harness.yaml')?.toString('utf8') : readFileSync(join(candidate, 'harness.yaml'), 'utf8')
  if (declaration === undefined) throw new Error('检查快照缺少 Harness 声明')
  const harness = readHarnessDeclaration(declaration)
  if (!nativeHarnessHome(harness.schema_version) || harness.loadable_assets?.home !== 'dsh-home') throw Error('业务插件要求使用 dsh-home 的 Harness v3')
  return `${nativeHarnessBundle(harness.loadable_assets.profile, harness.loadable_assets.home)}/plugins`
}

export function requiredBusinessPlugin(manifest: Record<string, unknown>, file: string) {
  if (!Object.hasOwn(manifest, 'hep')) return true
  const options = manifest.hep
  if (!options || typeof options !== 'object' || Array.isArray(options)) throw new Error(`插件 ${file} 的 hep 配置须为对象`)
  const required = Object.hasOwn(options, 'required') ? (options as Record<string, unknown>).required : true
  if (typeof required !== 'boolean') throw new Error(`插件 ${file} 的 hep.required 须为布尔值`)
  return required
}

function readHarnessModelBindings(input: unknown, main: string) {
  const bindings = object(input)
  if (Object.keys(bindings).some(key => !['main', 'presets'].includes(key))) throw new Error('model_bindings 只支持 main 与 presets')
  const presets: Record<string, HarnessModelSelection> = {}
  for (const [id, value] of Object.entries(bindings.presets === undefined ? {} : object(bindings.presets))) {
    if (!ID.test(id) || id === main) throw new Error('子 Preset 绑定 ID 无效，主模型只在 main 维护')
    presets[id] = model(value)
  }
  return { main: model(bindings.main), presets }
}

export function parseHarnessRuntime(text: string): HarnessRuntime | undefined {
  const harness = readHarnessDeclaration(text)
  if (harness.model_bindings === undefined && harness.project_workspace === undefined && harness.role_instructions === undefined) return undefined
  const assets = object(harness.loadable_assets), main = assets.preset_id
  if (typeof main !== 'string' || !ID.test(main)) throw new Error('Harness 主 Preset ID 无效')
  const presetsRoot = `${nativeHarnessBundle(assets.profile, assets.home)}/presets`
  const runtime: HarnessRuntime = { harness_sha256: sha256(text), main_preset: main,
    preset_files: { [main]: path(`${presetsRoot}/${assets.preset_file ?? `${main}/agent.cordis.yml`}`) }, role_instructions: {} }
  if (harness.model_bindings !== undefined) {
    runtime.model_bindings = readHarnessModelBindings(harness.model_bindings, main)
    for (const id of Object.keys(runtime.model_bindings.presets)) {
      runtime.preset_files[id] = `${presetsRoot}/${id}/agent.cordis.yml`
    }
  }
  if (harness.project_workspace !== undefined) {
    const workspace = object(harness.project_workspace)
    if (Object.keys(workspace).some(key => key !== 'path')) throw new Error('project_workspace 只支持 Candidate 内的 path')
    runtime.project_workspace = { path: path(workspace.path) }
  }
  for (const [id, file] of Object.entries(harness.role_instructions === undefined ? {} : object(harness.role_instructions))) {
    if (!ID.test(id)) throw new Error('角色指令的 Preset ID 无效')
    runtime.role_instructions[id] = path(file)
    runtime.preset_files[id] ??= `${presetsRoot}/${id}/agent.cordis.yml`
  }
  return runtime
}
