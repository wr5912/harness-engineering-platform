import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseEnv } from 'node:util'
import { load } from 'js-yaml'
import { VERSION_ID } from '../version-id.ts'
import { parseHarnessRuntime } from '../models/harness-runtime.ts'

/** 独立运行器尚未承接这些投影时，预览与打包明确保留能力边界。 */
export function assertStandaloneVersionSupported(source: { profile?: unknown; harness_runtime?: unknown }): void {
  if (source.profile !== 'sdk' && source.harness_runtime !== undefined) throw new Error('此版本包含角色模型绑定、角色指令或业务项目运行声明，当前 Web 独立运行包尚未适配这些投影；请使用平台实例运行。')
}

export { VERSION_ID } from '../version-id.ts'
type MapValue = Record<string, any>

function versionFile(root: string, path: string, commit?: string, optional = false): string | undefined {
    if (commit) {
      const result = spawnSync('git', ['show', `${commit}:${path}`], { cwd: root, encoding: 'utf8', maxBuffer: 2 * 1024 * 1024 })
      if (result.status === 0) return result.stdout
      if (optional) return undefined
      throw new Error(`固定提交缺少版本文件：${path}`)
    }
    let cursor = resolve(root)
    for (const part of path.split('/')) {
      cursor = join(cursor, part)
      if (existsSync(cursor) && lstatSync(cursor).isSymbolicLink()) throw new Error(`版本路径不能包含符号链接：${path}`)
    }
    if (optional && !existsSync(cursor)) return undefined
    if (!lstatSync(cursor).isFile() || lstatSync(cursor).size > 2 * 1024 * 1024) throw new Error(`版本文件不可读取：${path}`)
    return readFileSync(cursor, 'utf8')
}

export function versionIdentity(root: string, id: string, commit?: string): MapValue {
  const match = VERSION_ID.exec(id)
  if (!match || commit && !/^[a-f0-9]{40}$/i.test(commit)) throw new Error('版本或固定提交格式无效')
  const change = load(versionFile(root, `evolution/experiments/${id}/change.yaml`, commit)!) as MapValue
  assertVersionIdentity(id, change)
  return change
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

/** 普通派生与迁移共同保留固定父版的运行方式及装载入口。 */
export function inheritedLoadableAssets(source: MapValue, parentId: string): MapValue {
  return {
    workspace: 'dsh/workspace', preset_root: 'dsh/presets', managed_root: 'dsh/managed',
    ...(source.profile === 'sdk' ? { profile: 'sdk' } : {}),
    preset_id: String(source.preset).split('/')[0], preset_file: source.preset,
    profile_patch: `dsh/managed/${source.patch}`,
    ...(source.guard ? { guard: source.guard } : {}),
    ...(source.profile_manifest ? { profile_manifest: String(source.profile_manifest).slice(`evolution/experiments/${parentId}/candidate/`.length) } : {}),
  }
}

/** 只读选定版本；固定父版的所有信息均来自同一提交。 */
export function versionSource(root: string, id: string, commit?: string): MapValue {
  const change = versionIdentity(root, id, commit)
  if (!commit && (change.current_version_id || change.assets_retired)) throw new Error(`当前资产已迁移或清理，请使用固定来源 ${change.archived_ref}${change.current_version_id ? `；当前资产为 ${change.current_version_id}` : ''}`)
  const base = `evolution/experiments/${id}`
  const read = (path: string, optional = false) => versionFile(root, path, commit, optional)
  const text = read(`${base}/candidate/harness.yaml`, true)
  const harness = text ? load(text) as MapValue : undefined
  let legacy: MapValue | undefined
  if (commit && !harness?.loadable_assets) {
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
  const runtimeProfile = assets?.profile ?? legacy?.profile ?? 'web'
  if (runtimeProfile !== 'web' && runtimeProfile !== 'sdk') throw new Error('loadable_assets.profile 只支持 web 或 sdk')
  if (assets && (assets.workspace !== 'dsh/workspace' || assets.preset_root !== 'dsh/presets' || assets.managed_root !== 'dsh/managed')) throw new Error('装载目录必须位于 Candidate 的 dsh/workspace、dsh/presets 和 dsh/managed')
  const relative = (value: unknown): string => {
    if (typeof value !== 'string' || !value || value.startsWith('/') || value.includes('\\') || value.split('/').some(part => !part || part === '.' || part === '..')) throw new Error('装载入口必须是版本内的相对路径')
    return value
  }
  const presetId = assets?.preset_id
  if (assets && (typeof presetId !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(presetId))) throw new Error('preset_id 格式无效')
  const patch = assets ? relative(assets.profile_patch) : `dsh/managed/${relative(legacy!.patch)}`
  if (!patch.startsWith('dsh/managed/')) throw new Error('profile_patch 必须位于 dsh/managed')
  const names = harness?.credential_environment_keys ?? [...(legacy?.required_env_names ?? []), ...(legacy?.optional_env_names ?? [])]
  if (!Array.isArray(names) || names.some(name => typeof name !== 'string' || !/^[A-Z][A-Z0-9_]*$/.test(name))) throw new Error('credential_environment_keys 必须是环境变量名称列表')
  const environmentPath = `${base}/dsh/workspace/deployment.env.example`
  const environmentText = read(environmentPath, true)
  const defaults = environmentText === undefined ? {} : parseEnv(environmentText)
  for (const name of Object.keys(defaults)) {
    if (!/^[A-Z][A-Z0-9_]*$/.test(name)) throw new Error(`${environmentPath} 包含无效环境变量名：${name}；请使用大写字母、数字和下划线，且以字母开头`)
  }
  // 完整Candidate中约定位置的Profile也是该版本资产；旧声明未列出时仍须继承。
  // 固定提交经同一read读取，不能从当前工作树或另一份登记补齐。
  const conventionalProfile = `dsh/managed/${runtimeProfile}-profile.package.json`
  let profile: string | undefined
  if (assets && Object.hasOwn(assets, 'profile_manifest')) profile = relative(assets.profile_manifest)
  else if (legacy?.profile_manifest !== undefined) profile = relative(legacy.profile_manifest.replace(`${base}/`, ''))
  else if (assets && read(`${base}/${conventionalProfile}`, true) !== undefined) profile = conventionalProfile
  const runtime = text ? parseHarnessRuntime(text) : undefined
  return {
    agent_id: agentId, candidate_root: `${base}/dsh`, profile: runtimeProfile,
    ...(runtime ? { harness_runtime: runtime } : {}),
    patch: patch.slice('dsh/managed/'.length),
    preset: assets ? relative(assets.preset_file ?? `${presetId}/agent.cordis.yml`) : relative(legacy!.preset),
    guard: assets?.guard ? relative(assets.guard) : legacy?.guard ?? null,
    config_markers: ['/opt/dsh-presets'], required_env_names: [], optional_env_names: [...new Set([...names, ...Object.keys(defaults)])],
    environment_defaults: defaults,
    ...(profile ? { profile_manifest: `${base}/${relative(profile)}` } : {}),
  }
}

export function versionSources(root: string) {
  const directory = join(root, 'evolution/experiments')
  const sources: Record<string, MapValue> = {}, errors: Record<string, string> = {}
  if (existsSync(directory)) for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!VERSION_ID.test(entry.name)) continue
    try {
      const identity = versionIdentity(root, entry.name)
      if (identity.current_version_id || identity.assets_retired) continue
      sources[entry.name] = versionSource(root, entry.name)
    }
    catch (error) { errors[entry.name] = (error as Error).message }
  }
  return { sources, errors }
}
