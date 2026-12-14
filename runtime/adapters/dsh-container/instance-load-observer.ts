import { readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { digest, verifyFiles } from './instance-assets.ts'
import { managedProfileBundles } from './profile-bundles.mjs'
import { verifyManagedProfileBundles } from './profile-bundle-load.mjs'

export const name = 'harness-instance-load-observer'
export const inject = ['agentPresets']

/** 由本次 DSH 进程核对挂载字节、Preset 登记和本地插件装载；不调用模型、工具或外部 MCP。 */
export function apply(ctx: any) {
  const expected = JSON.parse(readFileSync('/opt/harness-asset-load/expected.json', 'utf8'))
  const optional = (expected.optional_plugins ?? []) as { id: string; path: string; reason?: string }[]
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
  const profileManifest = '/var/lib/dsh/profiles/web/package.json'
  const pluginRoot = expected.native_bundle ? expected.native_bundle + '/plugins/' : '/opt/dsh-managed/'
  const bundles = (async () => {
    const names = managedProfileBundles(JSON.parse(readFileSync(profileManifest, 'utf8')))
    if (!names.length && !expected.native_bundle) return []
    const boot = await import(createRequire('/opt/dsh/apps/cli/package.json').resolve('@deepseek-ai/dsh-app-boot'))
    if (expected.native_bundle) {
      const manifest = JSON.parse(readFileSync(join(expected.native_bundle, 'package.json'), 'utf8'))
      const profile = ctx.get('profileContext')
      if (!profile?.startedBundles.includes(manifest.name)
        || realpathSync(boot.resolveBundleDir('dsh', manifest.name, profile.installAnchor, profile.dir)) !== expected.native_bundle) {
        throw new Error(`必要 Profile Bundle ${manifest.name} 未从实例 HOME 装载`)
      }
    }
    const parent = pathToFileURL(profileManifest).href
    return verifyManagedProfileBundles(profileManifest, names, {
      managedDirectory: pluginRoot.slice(0, -1), resolveEntry: name => boot.resolvePluginResource(name, parent),
    })
  })().catch((error: Error) => {
    failRequired(error.message)
    return []
  })
  // 与锁定 Cordis 的启动审计使用相同的 FiberState 值。
  const active = 2, failed = 3, disposed = 4
  function localPath(name: string, base = 'file:///') {
    return name.startsWith('/') ? name : name.startsWith('file:') || name.startsWith('.') ? fileURLToPath(new URL(name, base)) : ''
  }
  function settled(path: string, state: number | undefined, loading: boolean, unavailable: Map<string, string>, bundle?: string) {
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
  const check = async () => {
    if (checking || completed) return
    checking = true
    try {
      const required = await bundles
      if (completed) return
      const loading = Boolean(ctx.loader.getTasks().length)
      const unavailable = new Map(optional.filter(plugin => plugin.reason).map(plugin => [plugin.id, plugin.reason!]))
      const activeBundles = new Set<string>()
      for (const entry of ctx.loader.entries()) {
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
          if (!settled(path || bundle.entry, entry.fiber?.state, loading, unavailable, bundle.name)) return
          activeBundles.add(bundle.name)
          continue
        }
        if (entry.disabled) continue
        const watched = path.startsWith(pluginRoot) || path && expected.files.some((file: any) => file.path === path || file.path.startsWith(`${path}/`))
        if (watched && !settled(path, entry.fiber?.state, loading, unavailable)) return
      }
      const document = await ctx.agentPresets.readDocument(expected.preset_id)
      if (!document || typeof document.content !== 'string') return
      if (!ctx.agentPresets.inspectCompositions().some((item: any) => item.id === expected.preset_id)) return
      const inventory = (await ctx.agentPresets.compositionInventory()).find((item: any) => item.id === expected.preset_id)
      if (!inventory || inventory.rows.some((row: any) => row.enabled && !settled(localPath(row.moduleName), row.fiberState, loading, unavailable))) return
      const missing = required.find(bundle => !activeBundles.has(bundle.name))
      if (missing) {
        if (!loading) failRequired(`必要 Profile Bundle ${missing.name} 未登记，请查看实例日志`)
        return
      }
      verifyMountedFiles()
      report({ ok: true,
        source_id: expected.source_id, digest: expected.digest, files_digest: digest(expected.files),
        preset_id: expected.preset_id, loaded_at: new Date().toISOString(),
        ...(unavailable.size ? { unavailable_plugins: [...unavailable].map(([id, reason]) => ({ id, reason })) } : {}),
      })
      completed = true
    } catch {
      // 启动期间 Preset 可能尚未登记；由 CLI 的有界等待给出未核验结果。
    } finally { checking = false }
  }
  ctx.effect(() => {
    const timer = setInterval(() => { void check() }, 200)
    void check()
    return () => clearInterval(timer)
  })
}
