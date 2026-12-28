import assert from 'node:assert/strict'
import { readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'

const anchor = '/opt/dsh/apps/cli/package.json'
const req = createRequire(anchor)
const active = 2, failed = 3
export const pluginReleaseEnvironment = 'HEP_STANDALONE_PLUGIN_RELEASE'

export type PluginObservation = {
  generation: string
  profile: 'web' | 'sdk'
  bundles: string[]
  roots: { name: string; version: string }[]
}

type Entry = { id?: string; name?: string; group?: boolean; config?: unknown; disabled?: boolean }
type LoadedEntry = { options?: Entry; disabled?: boolean; fiber?: { state: number } }
type LoaderContext = {
  get(service: 'profileContext'): { startedBundles: string[] } | undefined
  effect(setup: () => () => void): void
  loader: { entries(): Iterable<LoadedEntry>; getTasks(): unknown[] }
}

function visitEntries(entries: Entry[], visit: (entry: Entry, enabled: boolean) => void, parentEnabled = true) {
  for (const entry of entries) {
    const enabled = parentEnabled && entry.disabled !== true
    visit(entry, enabled)
    if (entry.group && Array.isArray(entry.config)) visitEntries(entry.config, visit, enabled)
  }
}

/** 使用锁定 DSH 的同一套原生 Profile 与 Patch 解析入口。 */
export async function inspectPublishedPluginProfile(expected: PluginObservation) {
  assert.ok(expected.profile === 'web' || expected.profile === 'sdk', '发布插件的原生 Profile 类型无效')
  const { composeEntries, loadProfileDirectory } = await import(pathToFileURL(req.resolve('@deepseek-ai/dsh-app-boot')).href)
  // 核对已准备的目录，沿用原生装配规则而无需执行启动路径的旧链接清理。
  const profile = loadProfileDirectory('dsh', join('/var/lib/dsh/profiles', expected.profile), anchor)
  assert.deepEqual(profile.layers.map((layer: { packageName: string }) => layer.packageName), expected.bundles, '原生 DSH Bundle 装载顺序不同')
  const baseline = profile.layers.slice(0, profile.layers.length - expected.roots.length)
  const release = profile.layers.slice(baseline.length)
  const originalDiagnostics: string[] = [], diagnostics: string[] = []
  const original = composeEntries(baseline.map((layer: { patches: unknown[] }) => layer.patches), (warning: string) => originalDiagnostics.push(warning))
  const existingIds = new Set<string>()
  const insertedIds = new Set<string>()
  visitEntries(original, entry => { if (entry.id) existingIds.add(entry.id) })
  for (const [index, layer] of release.entries()) {
    verifyReleaseRoot(profile.dir, layer, expected.roots[index])
    for (const patch of layer.patches) if (patch.insert) {
      visitEntries(patch.insert, entry => registerReleaseEntry(entry, existingIds, insertedIds))
    }
  }
  const graph = composeEntries(profile.layers.map((layer: { patches: unknown[] }) => layer.patches), (warning: string) => diagnostics.push(warning))
  assert.equal(diagnostics.length, originalDiagnostics.length,
    '原生 DSH 跳过了发布 Bundle 的补丁：' + diagnostics.slice(originalDiagnostics.length).join(' '))
  const required = new Set<string>()
  visitEntries(graph, (entry, enabled) => {
    if (enabled && entry.name && entry.id && insertedIds.has(entry.id)) required.add(entry.id)
  })
  return required
}

export { inspectPublishedPluginProfile as inspectStandalonePluginRelease }

function registerReleaseEntry(entry: Entry, existing: Set<string>, inserted: Set<string>) {
  assert.ok(entry.id, '发布 Bundle 插入的 Cordis 条目须声明 id')
  assert.ok(!existing.has(entry.id) && !inserted.has(entry.id), '发布 Bundle 重复登记 Cordis 条目：' + entry.id)
  inserted.add(entry.id)
}

function verifyReleaseRoot(profile: string, layer: { packageDir: string; packageName: string }, root: PluginObservation['roots'][number]) {
  const folder = join(profile, 'node_modules', root.name)
  assert.equal(layer.packageName, root.name, '原生 DSH 发布 Bundle 顺序不同')
  assert.equal(realpathSync(layer.packageDir), folder, '原生 DSH 选择了未锁定的插件目录')
  const manifest = JSON.parse(readFileSync(join(folder, 'package.json'), 'utf8'))
  assert.equal(manifest.version, root.version, '原生 DSH 选择了未锁定的插件版本')
}

function receiptPath() {
  const temporary = process.env.TMPDIR
  assert.ok(typeof temporary === 'string' && temporary.startsWith('/work/project/.tmp/'), '发布插件装载回执需要实例任务暂存')
  return join(temporary, 'hep-plugin-load.json')
}

function processStart(pid: number) {
  const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
  return stat.slice(stat.lastIndexOf(') ') + 2).trim().split(' ')[19]
}

export function observeStandalonePluginRelease(ctx: LoaderContext, payload = process.env[pluginReleaseEnvironment]) {
  if (!payload) return
  const expected: PluginObservation = JSON.parse(payload)
  const receipt = (message?: string) => writeFileSync(receiptPath(), JSON.stringify({ generation: expected.generation,
    pid: process.pid, processStart: processStart(process.pid), ok: message === undefined, error: message }), { mode: 0o600 })
  const required = inspectPublishedPluginProfile(expected)
  ctx.effect(() => {
    let checking = false
    const timer = setInterval(async () => {
      if (checking) return
      checking = true
      try {
        if (!verifyActivatedEntries(ctx, expected, await required)) return
        receipt()
        clearInterval(timer)
      } catch (error) {
        receipt((error as Error).message)
        clearInterval(timer)
      } finally { checking = false }
    }, 200)
    void required.catch(() => {})
    return () => clearInterval(timer)
  })
}

export function verifyActivatedEntries(ctx: LoaderContext, expected: PluginObservation, required: Set<string>) {
  const started = ctx.get('profileContext')?.startedBundles
  if (started) assert.deepEqual(started, expected.bundles, '运行中的 DSH 未确认预期 Bundle 顺序')
  const entries = [...ctx.loader.entries()]
  let pending: string | undefined
  for (const id of required) {
    const matching = entries.filter(entry => entry.options?.id === id)
    const entry = matching[0]
    assert.ok(matching.length <= 1 && !entry?.disabled && entry?.fiber?.state !== failed, `必要发布插件条目未成功启动：${id}`)
    if (entry?.fiber?.state !== active) pending ??= id
  }
  if (started && pending === undefined) return true
  // 等待本次选择的条目时，加载器空闲可确认它们已无启动工作。
  if (ctx.loader.getTasks().length !== 0) return false
  assert.ok(started, '运行中的 DSH 未确认预期 Bundle 顺序')
  throw new Error(`必要发布插件条目未成功启动：${pending}`)
}

export async function waitForStandalonePluginRelease(generation: string) {
  const timeout = Date.now() + 30_000
  while (Date.now() < timeout) {
    const receipt = currentReleaseReceipt(generation)
    if (receipt?.ok) return
    if (receipt?.error) throw new Error(receipt.error)
    await delay(200)
  }
  throw new Error('等待实际 DSH 进程的发布插件装载回执超时')
}

function currentReleaseReceipt(generation: string): { ok?: boolean; error?: string } | undefined {
  try {
    const value = JSON.parse(readFileSync(receiptPath(), 'utf8'))
    if (value.generation === generation && Number.isSafeInteger(value.pid) && value.pid > 1
      && value.processStart === processStart(value.pid)) return value
  } catch { /* 回执尚未发布，或原进程已退出。 */ }
}
