import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { pathToFileURL } from 'node:url'
import { DEFAULT_SCHEMA, Type, dump, load } from 'js-yaml'
import { assertCandidatePath } from './candidate-path.ts'
import { nativeHarnessBundle, nativeHarnessHome, readHarnessDeclaration, type HarnessModelSelection, type HarnessRuntime } from './harness-runtime-config.ts'

const CANDIDATE_MOUNT = '/opt/harness-candidate'
const MODEL_BINDING_CONTAINER = '/opt/harness-model-runtime/model-binding-runtime.mjs'
const presetSchema = DEFAULT_SCHEMA.extend(new Type('tag:yaml.org,2002:js', {
  kind: 'scalar', construct: (value: string | null) => new String(value ?? ''),
  predicate: (value: unknown) => value instanceof String, represent: (value: String) => String(value),
} as any))

function assertPlainTree(root: string): void {
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const file = join(root, entry.name)
    if (entry.isSymbolicLink() || !entry.isDirectory() && !entry.isFile()) throw new Error('运行投影不接受符号链接或特殊文件')
    if (entry.isDirectory()) assertPlainTree(file)
  }
}

export function projectHarnessPresets(candidate: string, destination: string, runtime: HarnessRuntime,
  modelBindingPath = MODEL_BINDING_CONTAINER): void {
  const harness = readHarnessDeclaration(readFileSync(assertCandidatePath(candidate, 'harness.yaml'), 'utf8'))
  const home = nativeHarnessHome(harness.schema_version)
  if (!home || harness.loadable_assets?.home !== home) throw new Error('Preset 投影要求使用 dsh-home 的 Harness v3')
  const presetsRoot = nativeHarnessBundle(harness.loadable_assets.profile, home) + '/presets'
  const source = assertCandidatePath(candidate, presetsRoot, true)
  assertPlainTree(source)
  if (existsSync(destination)) throw new Error('Preset 投影目标已存在')
  cpSync(source, destination, { recursive: true })
  const allBindings: Record<string, HarnessModelSelection> = runtime.model_bindings ? { [runtime.main_preset]: runtime.model_bindings.main, ...runtime.model_bindings.presets } : {}
  for (const [id, file] of Object.entries(runtime.preset_files)) {
    if (!file.startsWith(presetsRoot + '/')) throw new Error('Preset 路径必须位于已声明的来源目录')
    assertCandidatePath(candidate, file)
    const target = join(destination, relative(presetsRoot, file)), rows = load(readFileSync(target, 'utf8'), { schema: presetSchema })
    if (!Array.isArray(rows)) throw new Error(`Preset 配置必须是插件列表：${id}`)
    const projectRows = (plugins: any[]): any[] => plugins.map(value => {
      if (!value || typeof value !== 'object' || value.disabled === true) return value
      const config = value.config
      if (value.group === true && Array.isArray(config)) return { ...value, config: projectRows(config) }
      if (config?.harnessModelRole !== undefined) {
        const role = config.harnessModelRole
        if (typeof value.name !== 'string' || !/^(?:file:\/\/)?\/var\/lib\/dsh\/profiles\/(?:web|sdk)\/harness-bundle\/plugins\/[a-zA-Z0-9_./-]+\.mjs$/.test(value.name)
          || value.name.split('/').includes('..') || typeof role !== 'string' || !Object.hasOwn(allBindings, role)) throw new Error('Managed 委派插件必须引用已声明的 harnessModelRole')
        if (config.agentPreset !== undefined && config.agentPreset !== role) throw new Error('委派 Preset 与 harnessModelRole 不一致')
        const options = config.agentOptions ?? {}
        if (!options || typeof options !== 'object' || Array.isArray(options)
          || ['provider', 'model', 'reasoningEffort'].some(key => Object.hasOwn(options, key))) throw new Error('委派模型只在 harness.yaml 的 model_bindings 中维护')
        return { ...value, config: { ...config, agentPreset: role, agentOptions: { ...options, ...allBindings[role] } } }
      }
      const delegate = value.name === '@deepseek-ai/dsh-tool-subagent' || typeof value.name === 'string' && /\/tool-subagent\/(?:lib\/)?index\.(?:js|mjs|ts)$/.test(value.name)
      if (delegate && config?.agentPreset && allBindings[config.agentPreset]) {
        const { reasoningEffort: _oldEffort, ...options } = config.agentOptions ?? {}
        return { ...value, config: { ...config, agentOptions: { ...options, ...allBindings[config.agentPreset] }, modelSelectionSettings: false } }
      }
      if (delegate && Array.isArray(config?.allowedAgentPresets) && config.allowedAgentPresets.some((preset: string) => allBindings[preset])) {
        throw new Error('绑定不同模型的委派请生成每个角色独立的固定 agentPreset 工具')
      }
      return value
    })
    const projected = projectRows(rows)
    const role = runtime.role_instructions[id], selection = allBindings[id]
    if (role || selection) {
      if (projected.some(value => value?.id === 'harness-model-binding')) throw new Error('来源 Preset 不应维护生成的 harness-model-binding 投影')
      const roleText = role ? readFileSync(assertCandidatePath(candidate, role), 'utf8') : undefined
      projected.push({ id: 'harness-model-binding', name: pathToFileURL(modelBindingPath).href, config: {
        presetId: id, ...(selection ? { selection } : {}), ...(role ? { roleFile: `${CANDIDATE_MOUNT}/${role}`,
          roleSha256: createHash('sha256').update(roleText!).digest('hex') } : {}),
      } })
    }
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, dump(projected, { schema: presetSchema, noRefs: true, lineWidth: -1 } as any))
  }
}
