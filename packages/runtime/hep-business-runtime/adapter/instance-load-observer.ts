import { readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { digest, verifyFiles } from './instance-assets.ts'
import { managedProfileBundles } from './profile-bundles.mts'
import { verifyManagedProfileBundles, verifyStartedProfileBundles } from './profile-bundle-load.mts'
import type { PluginObservation } from './standalone/plugin-observation.mts'

export const name = 'harness-instance-load-observer'
export const inject = ['agentPresets']

type StartedProfile = { startedBundles: readonly string[]; installAnchor: string; dir: string }
type LoaderEntry = {
  options?: { name?: unknown }; parent?: { tree?: { ctx?: { baseUrl?: string } } }
  disabled: boolean; fiber?: { state: number }
}
const profileManifest = '/var/lib/dsh/profiles/web/package.json'

type OptionalPlugin = { id: string; path: string; reason?: string }
type PresetInspection = {
  inspectCompositions(): { id: string; leakedServices: readonly string[] }[]
  resolve(id: string): Promise<{ broken?: string }>
}
const active = 2, failed = 3, disposed = 4

function pluginSettlement(pluginRoot: string, optional: OptionalPlugin[], failRequired: (error: string) => void) {
  return (path: string, state: number | undefined, loading: boolean, unavailable: Map<string, string>, bundle?: string) => {
    if (!path || state === active) return true
    const plugin = bundle ? undefined : optional.find(item => path === item.path || path.startsWith(item.path + '/'))
    if (state !== failed && !((state === undefined || state === disposed) && !loading)) return false
    if (plugin) {
      if (!unavailable.has(plugin.id)) unavailable.set(plugin.id, 'Cordis 插件装载失败，请查看实例日志')
      return true
    }
    if (!bundle && !path.startsWith(pluginRoot)) return false
    failRequired(`${bundle ? `必要 Profile Bundle ${bundle}` : `必要插件 ${path}`} 装载失败，请查看实例日志`)
    return false
  }
}

async function publishedEntryMonitor(ctx: any, plan: PluginObservation, fail: (message: string) => void) {
  const { inspectPublishedPluginProfile, verifyActivatedEntries } = await import('./standalone/plugin-observation.mts')
  const required = await inspectPublishedPluginProfile(plan)
  return () => {
    try { return verifyActivatedEntries(ctx, plan, required) }
    catch (error) { fail((error as Error).message); return false }
  }
}

async function verifyProfileBundleLoad(nativeBundle: string | undefined, pluginRoot: string, readProfile: () => StartedProfile | undefined) {
  const names = managedProfileBundles(JSON.parse(readFileSync(profileManifest, 'utf8')))
  if (!names.length && !nativeBundle) return []
  const profile = readProfile()
  if (!profile) throw new Error('必要 Profile Bundle 缺少 DSH 启动记录')
  verifyStartedProfileBundles(names, profile.startedBundles)
  const boot = await import(createRequire('/opt/dsh/apps/cli/package.json').resolve('@deepseek-ai/dsh-app-boot'))
  const resolveBundle = (name: string) => boot.resolveBundleDir('dsh', name, profile.installAnchor, profile.dir)
  if (nativeBundle) {
    const manifest = JSON.parse(readFileSync(join(nativeBundle, 'package.json'), 'utf8'))
    verifyStartedProfileBundles([manifest.name], profile.startedBundles)
    if (realpathSync(resolveBundle(manifest.name)) !== nativeBundle) {
      throw new Error(`必要 Profile Bundle ${manifest.name} 未从实例 HOME 装载`)
    }
  }
  const parent = pathToFileURL(profileManifest).href
  return verifyManagedProfileBundles(profileManifest, names, {
    managedDirectory: pluginRoot.slice(0, -1), resolveEntry: name => boot.resolvePluginResource(name, parent), resolveBundle,
  })
}

function localPath(name: string, base = 'file:///') {
  return name.startsWith('/') ? name : name.startsWith('file:') || name.startsWith('.') ? fileURLToPath(new URL(name, base)) : ''
}

function activeHostBundles(entries: Iterable<LoaderEntry>, required: ReturnType<typeof verifyManagedProfileBundles>,
  watched: (path: string) => boolean, settled: (path: string, state?: number, bundle?: string) => boolean,
  failRequired: (message: string) => void) {
  const active = new Set<string>()
  for (const entry of entries) {
    const specifier = entry.options?.name
    if (typeof specifier !== 'string') continue
    const path = localPath(specifier, entry.parent?.tree?.ctx?.baseUrl)
    const bundle = required.find(item => specifier === item.name || specifier.startsWith(item.name + '/')
      || path.startsWith(item.directory + '/'))
    if (bundle) {
      if (entry.disabled) {
        failRequired(`必要 Profile Bundle ${bundle.name} 已被停用，请查看实例日志`)
        return
      }
      if (!settled(path || bundle.entry, entry.fiber?.state, bundle.name)) return
      active.add(bundle.name)
    } else if (!entry.disabled && watched(path) && !settled(path, entry.fiber?.state)) return
  }
  return active
}

async function presetIsMounted(registry: PresetInspection, id: string, loading: boolean, failRequired: (message: string) => void) {
  const mounted = () => registry.inspectCompositions().some(item => item.id === id)
  if (mounted()) return true
  if (loading) return false
  const { broken } = await registry.resolve(id)
  if (mounted()) return true
  if (broken) failRequired(`必要 Preset ${id} 装载失败：${broken}`)
  return false
}

function verifyPresetIsolation(registry: PresetInspection, requiredId: string, failRequired: (message: string) => void) {
  const compositions = registry.inspectCompositions()
  for (const { id, leakedServices } of compositions) {
    if (!Array.isArray(leakedServices)) {
      failRequired(`Preset ${id} 缺少 DSH 服务隔离诊断`)
      return false
    }
    if (leakedServices.length) {
      failRequired(`Preset ${id} 向宿主注册了未隔离的服务：${leakedServices.join(', ')}`)
      return false
    }
  }
  return compositions.some(item => item.id === requiredId)
}

export function apply(ctx: any) {
  const expected = JSON.parse(readFileSync('/opt/harness-asset-load/expected.json', 'utf8'))
  const optional = (expected.optional_plugins ?? []) as OptionalPlugin[]
  const report = (value: object) => writeFileSync('/tmp/hep-asset-load.json', JSON.stringify({
    ...value, nonce: expected.nonce, pid: process.pid,
  }), { mode: 0o600 })
  const verifyMountedFiles = () => {
    try { verifyFiles(expected.files) }
    catch (error) {
      report({ ok: false, error: error instanceof Error ? error.message : String(error) })
      throw error
    }
  }
  verifyMountedFiles()
  let checking = false, completed = false
  const failRequired = (error: string) => {
    report({ ok: false, required_plugin_failed: true, error })
    completed = true
  }
  const pluginRoot = expected.native_bundle ? expected.native_bundle + '/plugins/' : '/opt/dsh-managed/'
  const bundles = verifyProfileBundleLoad(expected.native_bundle, pluginRoot, () => ctx.get('profileContext')).catch((error: Error) => {
    failRequired(error.message)
    return []
  })
  const selection: PluginObservation | undefined = expected.plugin_profile
  const published = selection && publishedEntryMonitor(ctx, selection, failRequired).catch((error: Error) => {
    failRequired(error.message)
    return undefined
  })
  const watched = (path: string) => path.startsWith(pluginRoot)
    || Boolean(path && expected.files.some((file: { path: string }) => file.path === path || file.path.startsWith(`${path}/`)))
  const settled = pluginSettlement(pluginRoot, optional, failRequired)
  const check = async () => {
    if (checking || completed) return
    checking = true
    try {
      const required = await bundles
      const checkPublished = await published
      if (completed || checkPublished && !checkPublished()) return
      const loading = Boolean(ctx.loader.getTasks().length)
      const unavailable = new Map(optional.filter(plugin => plugin.reason).map(plugin => [plugin.id, plugin.reason!]))
      const activeBundles = activeHostBundles(ctx.loader.entries(), required, watched,
        (path, state, bundle) => settled(path, state, loading, unavailable, bundle), failRequired)
      if (!activeBundles) return
      const document = await ctx.agentPresets.readDocument(expected.preset_id)
      if (!document || typeof document.content !== 'string') return
      if (!await presetIsMounted(ctx.agentPresets, expected.preset_id, loading, failRequired)) return
      const inventory = (await ctx.agentPresets.compositionInventory()).find((item: any) => item.id === expected.preset_id)
      if (!inventory || inventory.rows.some((row: any) => row.enabled && !settled(localPath(row.moduleName), row.fiberState, loading, unavailable))) return
      const missing = required.find(bundle => !activeBundles.has(bundle.name))
      if (missing) {
        if (!loading) failRequired(`必要 Profile Bundle ${missing.name} 未登记，请查看实例日志`)
        return
      }
      verifyMountedFiles()
      if (!verifyPresetIsolation(ctx.agentPresets, expected.preset_id, failRequired)) return
      report({ ok: true,
        source_id: expected.source_id, digest: expected.digest, files_digest: digest(expected.files),
        preset_id: expected.preset_id, loaded_at: new Date().toISOString(),
        ...(selection ? { plugin_generation: selection.generation } : {}),
        ...(unavailable.size ? { unavailable_plugins: [...unavailable].map(([id, reason]) => ({ id, reason })) } : {}),
      })
      completed = true
    } catch {
    } finally { checking = false }
  }
  ctx.effect(() => {
    const timer = setInterval(() => { void check() }, 200)
    void check()
    return () => clearInterval(timer)
  })
}
