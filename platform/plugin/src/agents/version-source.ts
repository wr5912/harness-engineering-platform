import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseEnv } from 'node:util'
import { load } from 'js-yaml'
import { VERSION_ID } from '../version-id.ts'
import { parseHarnessRuntime, type HarnessRuntime } from '../models/harness-runtime.ts'

/** Web 任务目录由独立运行器装配，角色投影仍按能力拒绝未实现的组合。 */
export function assertStandaloneVersionSupported(source: { profile?: unknown; harness_runtime?: HarnessRuntime; harness_schema_version?: string }): void {
  if (source.harness_schema_version === '2.0') throw new Error('当前独立运行包尚未适配原生 DSH HOME v2')
  const runtime = source.harness_runtime
  if (source.profile !== 'sdk' && (runtime?.model_bindings || Object.keys(runtime?.role_instructions ?? {}).length)) {
    throw new Error('此版本包含角色模型绑定或角色指令，当前 Web 独立运行包尚未适配这些投影；请使用平台实例运行。')
  }
}

type MapValue = Record<string, any>

export function nativeHarnessBundle(profile: unknown): string {
  if (profile !== 'web' && profile !== 'sdk') throw new Error('原生 DSH HOME 须声明 web 或 sdk Profile')
  return `dsh/profiles/${profile}/harness-bundle`
}

/** 兼容无需 Harness 清单的旧制品源。 */
export function businessPluginDirectory(candidate: string): string {
  let text: string
  try { text = readFileSync(join(candidate, 'harness.yaml'), 'utf8') }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'dsh/managed'; throw error }
  const harness = load(text) as MapValue | undefined
  return harness?.schema_version === '2.0' ? `${nativeHarnessBundle(harness.loadable_assets?.profile)}/plugins` : 'dsh/managed'
}

export function assertVersionIdentity(id: string, change: MapValue) {
  const match = VERSION_ID.exec(id)
  if (!match || change?.agent_id !== match[1] || change.experiment_id !== id) throw new Error('change.yaml 与版本身份不一致')
  if (id.startsWith('VAR-') && (!change.compute_variant || typeof change.compute_variant !== 'object' || Array.isArray(change.compute_variant))) throw new Error('VAR 版本必须声明 compute_variant')
}

/** 保留实际装载登记，下一次装载选择业务仓资产。 */
export function instanceDesiredSource(root: string, manifest: MapValue): string {
  const source = manifest.source_id
  if (typeof source !== 'string' || !source.startsWith('experiment:')) return source
  const id = manifest.agent_id ?? /^experiment:(?:EXP|VAR)-(.+)-[0-9]{3}(?:-[mf]-r[0-9a-f]{12}|-r[0-9a-f]{12})?$/.exec(source)?.[1]
  if (typeof id !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id)) throw new Error('实例来源缺少业务智能体身份')
  return `business:${id}`
}

/** 从同一 Git 提交读取历史身份、装载声明及公开环境模板。 */
export function versionSource(root: string, id: string, commit: string): MapValue {
  if (!/^[a-f0-9]{40}$/i.test(commit)) throw new Error('旧版本须指定 40 位固定 Git 提交')
  if (!VERSION_ID.test(id)) throw new Error('旧版本 ID 格式无效')
  const object = spawnSync('git', ['cat-file', '-t', commit], { cwd: root, encoding: 'utf8' })
  if (object.status !== 0 || object.stdout.trim() !== 'commit') throw new Error('指定对象不是可读取的 Git 提交')
  const base = `evolution/experiments/${id}`
  const read = (path: string, optional = false): string | undefined => {
    const result = spawnSync('git', ['show', `${commit}:${path}`], { cwd: root, encoding: 'utf8', maxBuffer: 2 * 1024 * 1024 })
    if (result.status === 0) return result.stdout
    if (optional) return undefined
    throw new Error(`固定提交缺少版本文件：${path}`)
  }
  const change = load(read(`${base}/change.yaml`)!) as MapValue
  assertVersionIdentity(id, change)
  const text = read(`${base}/candidate/harness.yaml`, true)
  const harness = text ? load(text) as MapValue : undefined
  let legacy: MapValue | undefined
  if (!harness?.loadable_assets) {
    for (const path of ['config/sources.json', 'runtime/adapters/dsh-container/sources.json']) {
      const old = read(path, true)
      if (old) { legacy = JSON.parse(old).sources?.[id]; break }
    }
  }
  return harnessSource(change.agent_id, `${base}/candidate`, harness, read, text, legacy)
}

/** 业务仓主线和研究快照共用原生 Harness 装载声明。 */
export function harnessSource(agentId: string, base: string, harness: MapValue | undefined,
  read: (path: string, optional?: boolean) => string | undefined, text?: string, legacy?: MapValue): MapValue {
  const assets = harness?.loadable_assets
  if (!assets && !legacy) throw new Error('版本缺少 candidate/harness.yaml 装载声明')
  const native = harness?.schema_version === '2.0'
  const runtimeProfile = assets?.profile ?? legacy?.profile ?? 'web'
  if (runtimeProfile !== 'web' && runtimeProfile !== 'sdk') throw new Error('loadable_assets.profile 只支持 web 或 sdk')
  if (assets && !native && (assets.workspace !== 'dsh/workspace' || assets.preset_root !== 'dsh/presets' || assets.managed_root !== 'dsh/managed')) throw new Error('装载目录必须位于 Candidate 的 dsh/workspace、dsh/presets 和 dsh/managed')
  if (native && (assets.home !== 'dsh' || assets.profile !== runtimeProfile)) throw new Error('原生装载须声明 dsh HOME 和 Profile')
  const relative = (value: unknown): string => {
    if (typeof value !== 'string' || !value || value.startsWith('/') || value.includes('\\') || value.split('/').some(part => !part || part === '.' || part === '..')) throw new Error('装载入口必须是版本内的相对路径')
    return value
  }
  const presetId = assets?.preset_id
  if (assets && (typeof presetId !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(presetId))) throw new Error('preset_id 格式无效')
  const patch = native ? 'cordis.patch.yml' : assets ? relative(assets.profile_patch) : `dsh/managed/${relative(legacy!.patch)}`
  if (!native && !patch.startsWith('dsh/managed/')) throw new Error('profile_patch 必须位于 dsh/managed')
  const names = harness?.credential_environment_keys ?? [...(legacy?.required_env_names ?? []), ...(legacy?.optional_env_names ?? [])]
  if (!Array.isArray(names) || names.some(name => typeof name !== 'string' || !/^[A-Z][A-Z0-9_]*$/.test(name))) throw new Error('credential_environment_keys 必须是环境变量名称列表')
  const environmentPath = `${base}/${native ? '' : 'dsh/workspace/'}deployment.env.example`
  const environmentText = read(environmentPath, true)
  const defaults = environmentText === undefined ? {} : parseEnv(environmentText)
  for (const name of Object.keys(defaults)) {
    if (!/^[A-Z][A-Z0-9_]*$/.test(name)) throw new Error(`${environmentPath} 包含无效环境变量名：${name}；请使用大写字母、数字和下划线，且以字母开头`)
  }
  // 完整Candidate中约定位置的Profile也是该版本资产；旧声明未列出时仍须继承。
  // 固定提交经同一read读取，不能从当前工作树或另一份登记补齐。
  const conventionalProfile = `dsh/managed/${runtimeProfile}-profile.package.json`
  let profile: string | undefined
  if (native) profile = `dsh/profiles/${runtimeProfile}/package.json`
  else if (assets && Object.hasOwn(assets, 'profile_manifest')) profile = relative(assets.profile_manifest)
  else if (legacy?.profile_manifest !== undefined) profile = relative(legacy.profile_manifest.replace(`${base}/`, ''))
  else if (assets && read(`${base}/${conventionalProfile}`, true) !== undefined) profile = conventionalProfile
  const runtime = text ? parseHarnessRuntime(text) : undefined
  return {
    agent_id: agentId, candidate_root: `${base}/dsh`, profile: runtimeProfile,
    ...(runtime ? { harness_runtime: runtime } : {}),
    ...(native ? { harness_schema_version: '2.0' } : {}),
    patch: native ? patch : patch.slice('dsh/managed/'.length),
    preset: assets ? relative(assets.preset_file ?? `${presetId}/agent.cordis.yml`) : relative(legacy!.preset),
    guard: assets?.guard ? relative(assets.guard) : legacy?.guard ?? null,
    config_markers: [native ? `/var/lib/dsh/profiles/${runtimeProfile}/harness-bundle/presets` : '/opt/dsh-presets'],
    required_env_names: [], optional_env_names: [...new Set([...names, ...Object.keys(defaults)])],
    environment_defaults: defaults,
    ...(profile ? { profile_manifest: `${base}/${relative(profile)}` } : {}),
  }
}
