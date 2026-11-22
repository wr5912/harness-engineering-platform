import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { digest, verifyFiles } from './instance-assets.ts'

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
  // 与锁定 Cordis 的启动审计使用相同的 FiberState 值。
  const active = 2, failed = 3, disposed = 4
  function localPath(name: string, base = 'file:///') {
    return name.startsWith('/') ? name : name.startsWith('file:') || name.startsWith('.') ? fileURLToPath(new URL(name, base)) : ''
  }
  function settled(path: string, state: number | undefined, loading: boolean, unavailable: Map<string, string>) {
    if (!path || state === active) return true
    const plugin = optional.find(item => path === item.path || path.startsWith(item.path + '/'))
    if (state !== failed && !((state === undefined || state === disposed) && !loading)) return false
    if (plugin) {
      if (!unavailable.has(plugin.id)) unavailable.set(plugin.id, 'Cordis 插件装载失败，请查看实例日志')
      return true
    }
    if (!path.startsWith('/opt/dsh-managed/')) return false
    report({ ok: false, required_plugin_failed: true, error: `必要插件 ${path} 装载失败，请查看实例日志` })
    completed = true
    return false
  }
  const check = async () => {
    if (checking || completed) return
    checking = true
    try {
      const loading = Boolean(ctx.loader.getTasks().length)
      const unavailable = new Map(optional.filter(plugin => plugin.reason).map(plugin => [plugin.id, plugin.reason!]))
      for (const entry of ctx.loader.entries()) {
        if (entry.disabled || typeof entry.options?.name !== 'string') continue
        const path = localPath(entry.options.name, entry.parent?.tree?.ctx?.baseUrl)
        const watched = path.startsWith('/opt/dsh-managed/') || path && expected.files.some((file: any) => file.path === path || file.path.startsWith(`${path}/`))
        if (watched && !settled(path, entry.fiber?.state, loading, unavailable)) return
      }
      const document = await ctx.agentPresets.readDocument(expected.preset_id)
      if (!document || typeof document.content !== 'string') return
      if (!ctx.agentPresets.inspectCompositions().some((item: any) => item.id === expected.preset_id)) return
      const inventory = (await ctx.agentPresets.compositionInventory()).find((item: any) => item.id === expected.preset_id)
      if (!inventory || inventory.rows.some((row: any) => row.enabled && !settled(localPath(row.moduleName), row.fiberState, loading, unavailable))) return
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
