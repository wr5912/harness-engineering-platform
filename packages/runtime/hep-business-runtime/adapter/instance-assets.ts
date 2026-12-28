import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, posix, resolve } from 'node:path'
import { managedPublishedProfileRoot } from './profile-bundles.mts'

type RecordValue = Record<string, any>
export interface AssetFile { path: string; sha256: string }
export type AssetFileCache = Record<string, { stat: string; sha256: string }>
export function managedRuntimeFileRoot(directory: string, schemaVersion: unknown, profile: 'web' | 'sdk' = 'web') {
  return schemaVersion === '3.0' ? join(directory, 'dsh-home', 'profiles', profile) : directory
}

export const digest = (value: unknown) => `sha256:${createHash('sha256').update(JSON.stringify(value)).digest('hex')}`
/** 同一内容库供宿主绑定与实例装载证据回读；观察器只需 Node 内建模块。 */
export const runtimeBundleDirectory = '.hep/state/artifacts/managed-runtime'
const ignored = /^(?:\.git|\.cache|__pycache__|sessions?|cache|attachments?|runs|evaluation\.md|(?:notes?|remarks?|备注)(?:\.md|\.txt)?)$/i

const runtimeSourceContracts: Readonly<Record<string, { entry: string; path: string; packageLabel: string; contractLabel: string } | undefined>> = {
  'hep-business-runtime': {
    entry: './boot', path: 'contracts/boot.ts', packageLabel: '业务宿主 Runtime', contractLabel: '启动合同',
  },
  'hep-business-control-client': {
    entry: './binding', path: 'contracts/binding.ts', packageLabel: '业务控制 Runtime', contractLabel: '绑定合同',
  },
  'hep-business-feedback': {
    entry: './evidence', path: 'contracts/evidence.ts', packageLabel: '业务反馈 Runtime', contractLabel: '证据合同',
  },
}

export function runtimePackageSourceContract(name: string, manifest: string) {
  const contract = runtimeSourceContracts[name]
  if (!contract) return
  const { entry, path, packageLabel, contractLabel } = contract
  const { files, exports } = JSON.parse(readFileSync(manifest, 'utf8'))
  const listed = Array.isArray(files) && files.includes('contracts')
  const target = exports?.[entry]
  if (!listed && target === undefined) return
  if (!listed || target !== './' + path) throw new Error(`${packageLabel} ${contractLabel}声明无效`)
  const root = dirname(manifest)
  if (!lstatSync(join(root, dirname(path)), { throwIfNoEntry: false })?.isDirectory()
    || !lstatSync(join(root, path), { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`${packageLabel} 缺少${contractLabel} ${path}`)
  }
  return path
}

/** 只读装载闭包；不读取 HOME、会话、评测或备注。路径使用容器命名，避免宿主路径成为版本身份。 */
function filesAt(host: string, target: string, files: AssetFile[], cache?: AssetFileCache, ancestors = new Set<string>(), excluded: readonly string[] = [], replaced?: ReadonlySet<string>): void {
  if (replaced?.has(target)) return
  const actual = realpathSync(host), info = statSync(actual, { bigint: true })
  if (info.isDirectory()) {
    if (ancestors.has(actual)) return
    const parents = new Set(ancestors).add(actual)
    for (const name of readdirSync(actual).sort()) if (!ignored.test(name) && !excluded.includes(name)) filesAt(join(actual, name), posix.join(target, name), files, cache, parents, excluded, replaced)
  } else if (info.isFile()) {
    const signature = [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':')
    const cached = cache?.[actual]
    const sha256 = cached?.stat === signature && /^[a-f0-9]{64}$/.test(cached.sha256) ? cached.sha256
      : createHash('sha256').update(readFileSync(actual)).digest('hex')
    if (cache) cache[actual] = { stat: signature, sha256 }
    files.push({ path: target, sha256 })
  } else throw new Error('装载资产不是普通文件或目录')
}

function businessRuntimeFiles(manifest: RecordValue, plugin: string, files: AssetFile[], directory?: string, cache?: AssetFileCache) {
  const bound = manifest.business_control.runtime_bundle
  if (bound !== undefined && (typeof bound !== 'string' || !/^[a-f0-9]{64}$/.test(bound))) throw new Error('实例登记的 Runtime 包摘要无效')
  const business = bound ? join(manifest.asset_root, runtimeBundleDirectory, bound) : JSON.parse(readFileSync(manifest.business_control.launch_config_file, 'utf8')).pluginRoot ?? plugin
  const patchFile = directory && join(directory, 'business.patch.yml')
  const patch = patchFile && existsSync(patchFile) ? readFileSync(patchFile, 'utf8') : ''
  if (!patch) return
  const nativeHost = '/opt/harness-platform/business/packages/hep-business-runtime/lib/index.js'
  const legacyRuntime = '/opt/harness-platform/business/runtime.js'
  const legacyPackages = ['host', 'control', 'feedback']
  if (!bound && (!patch.includes(nativeHost) || patch.includes(legacyRuntime)
    || legacyPackages.some(name => patch.includes(`/opt/harness-platform/business/${name}/dist/runtime.js`)))) {
    throw new Error('当前业务 Runtime 装载需要独立包入口')
  }
  if (patch.includes(legacyRuntime)) {
    for (const file of ['business/package.json', 'business/runtime.js', 'lib/business-runtime.js']) filesAt(join(business, file), `/opt/harness-platform/${file}`, files, cache)
  }
  if (patch.includes('/opt/harness-platform/business/mcp-manager.js')) {
    for (const file of ['business/mcp-manager.js', 'lib/mcp-manager.js']) filesAt(join(business, file), `/opt/harness-platform/${file}`, files, cache)
  }
  for (const name of legacyPackages) {
    const target = `/opt/harness-platform/business/${name}`
    if (!patch.includes(target + '/dist/runtime.js')) continue
    const source = join(business, 'business', name)
    filesAt(join(source, 'package.json'), target + '/package.json', files, cache)
    filesAt(join(source, 'dist'), target + '/dist', files, cache)
  }
  for (const name of ['hep-business-runtime', 'hep-business-control-client', 'hep-business-feedback', 'hep-business-feedback-client']) {
    const relative = `business/packages/${name}`
    const target = `/opt/harness-platform/${relative}`
    if (!patch.includes(target + '/lib/index.js')) continue
    const source = join(business, relative)
    const manifestPath = join(source, 'package.json')
    filesAt(manifestPath, target + '/package.json', files, cache)
    filesAt(join(source, 'lib'), target + '/lib', files, cache)
    const contract = runtimePackageSourceContract(name, manifestPath)
    if (contract) filesAt(join(source, contract), target + '/' + contract, files, cache)
  }
}

function hostNativeMcpFiles(adapter: string, plugin: string, files: AssetFile[], cache?: AssetFileCache) {
  const declaration = resolve(adapter, '../../../host/hep-mcp/contracts/native-manager-artifact.ts')
  const artifact: typeof import('../../../host/hep-mcp/contracts/native-manager-artifact.ts') =
    createRequire(declaration)(declaration)
  const directory = join(plugin, artifact.nativeMcpArtifactDirectory)
  for (const file of artifact.nativeMcpArtifactFiles) {
    const host = join(directory, file)
    if (!lstatSync(host, { throwIfNoEntry: false })?.isFile()) throw new Error(`原生 MCP 装载制品缺失：${host}`)
  }
  filesAt(directory, '/opt/harness-native-mcp', files, cache)
}

function publishedProfileFiles(manifest: RecordValue, files: AssetFile[], cache?: AssetFileCache) {
  const { generation, packages, observation } = manifest.published_plugin_profile
  if (!/^[a-f0-9]{64}$/u.test(generation) || observation?.generation !== generation || !Array.isArray(packages)) {
    throw new Error('托管发布插件的装载登记无效')
  }
  const modules = join(manifest.asset_root, managedPublishedProfileRoot, generation, 'node_modules')
  const guest = '/var/lib/dsh/profiles/web/node_modules'
  for (const name of packages) {
    if (typeof name !== 'string' || !/^@[a-z0-9-]+\/[a-z0-9-]+$/u.test(name)) throw new Error('托管发布插件的包名无效')
    filesAt(join(modules, name), `${guest}/${name}`, files, cache)
  }
}

function profileFiles(contract: RecordValue, manifest: RecordValue, projected: boolean, files: AssetFile[], cache?: AssetFileCache) {
  const path = projected ? manifest.web_profile_runtime_manifest ?? manifest.web_profile_manifest : contract.profile_manifest
  if (path) filesAt(path, '/var/lib/dsh/profiles/web/package.json', files, cache)
  if (projected && manifest.published_plugin_profile) publishedProfileFiles(manifest, files, cache)
}

function runtimeFiles(contract: RecordValue, manifest: RecordValue, projected: boolean, directory?: string, cache?: AssetFileCache): AssetFile[] {
  const files: AssetFile[] = [], mounts = manifest.mounts ?? {}
  const native = projected ? manifest.native_home : contract.native_home
  if (native) {
    const overlay = projected ? undefined : contract.managed_overlay
    // 模型投影只计入实际装载清单，来源摘要始终读取 Profile 中的原始 Preset。
    const nativeMounts = native.mounts.filter((mount: { source: string }) => projected || mount.source !== contract.runtime_presets_host)
    for (const mount of nativeMounts) {
      const replacements = new Set<string>(nativeMounts.filter((other: { target: string }) => other.target.startsWith(mount.target + '/'))
        .map((other: { target: string }) => other.target))
      for (const file of overlay?.files ?? []) replacements.add(file.path)
      filesAt(mount.source, mount.target, files, cache, undefined, overlay?.excluded, replacements)
    }
    if (overlay) files.push(...overlay.files)
    if (!projected) filesAt(native.profile_seed, '/var/lib/dsh/profiles/web/cordis.patch.yml', files, cache)
  } else {
    const workspace = projected ? mounts.workspace : contract.workspace
    if (workspace) {
      for (const name of ['AGENTS.md', '.agents/skills']) {
        if (existsSync(join(workspace, name))) filesAt(join(workspace, name), `/work/harness/workspace/${name}`, files, cache)
      }
    }
    for (const [key, target] of [['presets', '/opt/dsh-presets'], ['managed', '/opt/dsh-managed']] as const) {
      const host = projected ? mounts[key] : contract[key]
      if (!host) throw new Error('实例缺少装载资产路径')
      const overlay = key === 'managed' && !projected ? contract.managed_overlay : undefined
      const replacements = overlay && new Set<string>(overlay.files.map((file: AssetFile) => file.path))
      filesAt(host, target, files, cache, undefined, overlay?.excluded, replacements)
      if (overlay) files.push(...overlay.files)
    }
  }
  for (const mount of (projected ? manifest.asset_dependencies : contract.asset_dependencies)?.mounts ?? []) filesAt(mount.source, mount.target, files, cache)
  if (mounts.plugin_node_modules) filesAt(mounts.plugin_node_modules, '/opt/node_modules', files, cache)
  const runtime = contract.harness_runtime
  for (const file of Object.values(runtime?.role_instructions ?? {}) as string[]) {
    filesAt(join(contract.candidate_source_root, file), `/opt/harness-candidate/${file}`, files, cache)
  }
  profileFiles(contract, manifest, projected, files, cache)
  // 与现有 Compose 的只读适配挂载一致；不扫描整个程序仓库或业务数据目录。
  const adapter = manifest.adapter_root
  if (adapter) {
    const plugin = resolve(adapter, '../../../tooling/hep-deploy/platform-support/plugin')
    for (const file of ['runtime-compat', 'runtime-model.patch.yml', 'instance-load-observer.ts', 'profile-bundles.mts', 'profile-bundle-load.mts', 'instance-assets.ts', 'instance-load.patch.yml',
      'verification-home-controls/web-base-path.patch.yml', 'verification-home-controls/locked-user.patch.yml',
      'verification-home-controls/locked-global.AGENTS.md', 'verification-home-controls/locked-bootstrap.env',
      'verification-home-controls/module-deny',
      ...(manifest.published_plugin_profile ? ['standalone/plugin-observation.mts'] : []),
      ...(manifest.lan_access ? ['verification-home-controls/lan-listen.patch.yml'] : []),
      ...(manifest.unsafe_no_auth ? ['verification-home-controls/web-unsafe-no-auth.patch.yml'] : []),
      ...(manifest.skip_testing_notice ? ['verification-home-controls/web-skip-testing-notice.patch.yml'] : []),
      ...(contract.source_kind === 'business' ? ['business-web-defaults'] : []),
      ...(manifest.web_profile_manifest !== contract.profile_manifest ? ['schedule-compat'] : [])]) {
      filesAt(join(adapter, file), `/opt/dsh-adapter/${file}`, files, cache)
    }
    if (manifest.evaluation_patch?.startsWith('/opt/dsh-adapter/')) {
      const relative = manifest.evaluation_patch.slice('/opt/dsh-adapter/'.length)
      filesAt(join(adapter, relative), manifest.evaluation_patch, files, cache)
      if (relative === 'evaluation-registry.patch.yml') {
        const wait = join(plugin, 'lib/evaluation-wait.mjs')
        if (!existsSync(wait)) throw new Error('评测等待制品尚未准备；请运行 packages/tooling/hep-deploy/platform-support/hep platform prepare：packages/tooling/hep-deploy/platform-support/plugin/lib/evaluation-wait.mjs')
        filesAt(wait, '/opt/harness-evaluation/evaluation-wait.mjs', files, cache)
        for (const file of ['evaluation-presets', 'evaluation-judge-guard.mjs', 'scenario-analysis-guard.mjs']) filesAt(join(adapter, file), `/opt/dsh-adapter/${file}`, files, cache)
      }
    }
    if (manifest.model_policy) filesAt(join(plugin, 'lib/model-runtime.js'), '/opt/harness-model-runtime/model-runtime.mjs', files, cache)
    if (manifest.native_mcp) hostNativeMcpFiles(adapter, plugin, files, cache)
    if (contract.harness_runtime) filesAt(join(plugin, 'lib/model-binding-runtime.js'), '/opt/harness-model-runtime/model-binding-runtime.mjs', files, cache)
    if (manifest.business_control) businessRuntimeFiles(manifest, plugin, files, directory, cache)
  }
  // 受管业务 Web 入口由实例身份派生，平台站点切换通过独立运行记录生效。
  if (manifest.sites_config_file && !manifest.business_control) filesAt(manifest.sites_config_file, '/opt/harness-config/sites.json', files, cache)
  if (manifest.web_adapter_root) for (const file of ['container-webserver.mjs', 'container-web-app.mjs']) filesAt(join(manifest.web_adapter_root, 'lib', file), `/opt/dsh-web/lib/${file}`, files, cache)
  return files.sort((a, b) => a.path.localeCompare(b.path))
}

function configuration(contract: RecordValue, manifest: RecordValue) {
  const { harness_sha256: _sourceText, ...runtime } = contract.harness_runtime ?? {}
  return {
    source_id: contract.source_id ?? manifest.source_id, source_ref: manifest.source_ref ?? null,
    image: manifest.image_build_fingerprint ?? manifest.image_id ?? contract.image?.build_fingerprint,
    runtime, patch: contract.patch, preset: manifest.target_preset, mode: manifest.mode,
    port: manifest.port, model: manifest.model_policy ? {
      default: manifest.model_policy.default, resolved_model_bindings: manifest.model_policy.resolved_model_bindings,
      credential_env_names: manifest.model_policy.credential_env_names,
    } : null,
    trusted_host: manifest.trusted_host ?? null, web_base_path: manifest.web_base_path,
    ...(manifest.published_plugin_profile ? { plugin_generation: manifest.published_plugin_profile.generation } : {}),
    business: manifest.business_control ? {
      runtime_generation: manifest.business_control.runtime_generation,
      ...(manifest.business_control.runtime_bundle ? { runtime_bundle: manifest.business_control.runtime_bundle } : {}),
      access_mode: manifest.business_control.access_mode, identity_mode: manifest.business_control.identity_mode,
      ...(manifest.business_control.access_protocol === 'https-only' ? { access_protocol: 'https-only' } : {}),
    } : null,
  }
}

function runtimeConfiguration(directory?: string, cache?: AssetFileCache): AssetFile[] {
  const files: AssetFile[] = []
  if (directory) for (const [name, target] of [['model.patch.yml', '/opt/harness-model-runtime/model.patch.yml'],
    ['business.patch.yml', '/opt/harness-business/business.patch.yml'],
    ['mcp.fixture.patch.yml', '/opt/harness-evaluation/mcp.fixture.patch.yml']] as const) {
    if (existsSync(join(directory, name))) filesAt(join(directory, name), target, files, cache)
  }
  return files
}

export function sourceAssets(contract: RecordValue, manifest: RecordValue, directory?: string, cache?: AssetFileCache, includeRuntimeConfiguration = true) {
  if (manifest.profile === 'sdk' || manifest.mounts?.analysis_workspace) throw new Error('此实例没有可重载的 Web Harness 装载闭包')
  const files = runtimeFiles(contract, manifest, false, directory, cache)
  if (includeRuntimeConfiguration) files.push(...runtimeConfiguration(directory, cache))
  return { digest: digest({ configuration: configuration(contract, manifest), files }), files, configuration_digest: digest(configuration(contract, manifest)) }
}

export function appliedFiles(contract: RecordValue, manifest: RecordValue, directory: string): AssetFile[] {
  const files = runtimeFiles(contract, manifest, true, directory)
  files.push(...runtimeConfiguration(directory))
  if (manifest.runtime_managed_patch_host) filesAt(manifest.runtime_managed_patch_host, '/opt/dsh-profile-compat/managed.patch.yml', files)
  return files.sort((a, b) => a.path.localeCompare(b.path))
}

export function generationDigest(manifest: RecordValue, generation: unknown): string {
  const { asset_load: _receipt, asset_reload_attempt: _attempt, ...recorded } = manifest
  return digest({ manifest: recorded, generation })
}

export function managedPluginActivationStatus(manifest: RecordValue, state: string, verifiedGeneration: boolean) {
  const selected = manifest.published_plugin_profile
  if (!selected) return {}
  let status = 'unverified'
  if (['stopped', 'offline', 'exited'].includes(state)) status = 'pending_activation'
  if (verifiedGeneration) status = 'active'
  return { plugin_profile: { status, release: selected.release, generation: selected.generation, roots: selected.observation.roots } }
}

export function assetStatus(contract: RecordValue, manifest: RecordValue, generation: RecordValue | null, state: string, directory?: string, cache?: AssetFileCache) {
  const current = sourceAssets(contract, manifest, directory, cache), loaded = manifest.asset_load ?? null
  const verifiedGeneration = state === 'running' && generation?.running === true && loaded?.verification === 'runtime-observer'
    && loaded.ok === true && typeof loaded.loaded_at === 'string' && Number.isInteger(loaded.pid)
    && loaded.source_id === manifest.source_id && loaded.preset_id === manifest.session_preset
    && /^sha256:[a-f0-9]{64}$/.test(loaded.digest) && /^sha256:[a-f0-9]{64}$/.test(loaded.files_digest)
    && loaded.container_id === generation.id && loaded.started_at === generation.started_at
    && loaded.plugin_generation === manifest.published_plugin_profile?.generation
  const status = !verifiedGeneration ? 'unknown' : current.digest === loaded.digest ? 'current' : 'pending_reload'
  const changed_files: { path: string; change: 'added' | 'modified' | 'removed' }[] = []
  if (loaded?.source_files) {
    const previous = new Map<string, string>(loaded.source_files.map((file: AssetFile) => [file.path, file.sha256]))
    for (const file of current.files) {
      if (previous.get(file.path) !== file.sha256) changed_files.push({ path: file.path, change: previous.has(file.path) ? 'modified' : 'added' })
      previous.delete(file.path)
    }
    for (const path of previous.keys()) changed_files.push({ path, change: 'removed' })
    if (loaded.configuration_digest !== current.configuration_digest) changed_files.push({ path: '运行配置', change: 'modified' })
  }
  // 逐文件清单留在实例登记中用于差异核对，状态查询只传回执摘要。
  const { source_files: _sourceFiles, ...receipt } = loaded ?? {}
  return { status, checked_at: new Date().toISOString(), changed_files, current_digest: current.digest, loaded: loaded ? receipt : null, last_attempt: manifest.asset_reload_attempt ?? null,
    ...managedPluginActivationStatus(manifest, state, verifiedGeneration),
    generation_digest: generation ? generationDigest(manifest, generation) : null,
    reason: verifiedGeneration ? status === 'current' ? '运行代次与加载回执一致' : loaded.source_files ? '资产已变化需重载，变化项相对最后实际加载回执' : '资产已变化需重载；旧回执未记录逐项清单' : '当前运行代次缺少实际加载回执，尚未核验' }
}

export function evaluationInstance(contract: RecordValue, manifest: RecordValue, generation: RecordValue, directory: string, model?: RecordValue) {
  if (manifest.source_id !== contract.source_id || manifest.agent_id !== contract.agent_id
    || (manifest.source_ref ?? null) !== (contract.source_ref ?? null)
    || manifest.session_preset !== contract.preset_id || manifest.target_preset !== contract.preset_id) {
    throw new Error('指定实例的来源或角色与评测不一致')
  }
  if (manifest.profile !== 'web' || !manifest.evaluation_patch || !manifest.business_control) {
    throw new Error('指定实例需要 Web 评测支持及已登记的业务网关')
  }
  if (model && JSON.stringify(Object.entries(manifest.model_policy?.default ?? {}).sort()) !== JSON.stringify(Object.entries(model).sort())) {
    throw new Error('指定实例的模型与本次评测选择不一致，请先更新实例模型')
  }
  const status = assetStatus(contract, manifest, generation, generation.running ? 'running' : 'stopped', directory)
  if (status.status !== 'current') throw new Error(`指定实例实际装载尚未匹配来源：${status.status}；请先核对并重载`)
  return { instance_name: manifest.name, instance_owned: false, asset_status: status }
}

export function verifyFiles(files: AssetFile[]): void {
  for (const file of files) {
    if (!file.path.startsWith('/') || createHash('sha256').update(readFileSync(file.path)).digest('hex') !== file.sha256) {
      throw new Error(`实际挂载内容与装载计划不一致：${file.path}`)
    }
  }
}
