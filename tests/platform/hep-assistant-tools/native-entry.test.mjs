import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { runtimeModule, runtimeRequire } from '@harness-engineering-platform/hep-context/dsh-runtime'
import { registerAuthenticatedUser } from '../../../packages/host/hep-context/contracts/authenticated-peer.ts'
import { freezeInstancePreview } from '../../../packages/host/hep-assistant-tools/src/instance-preview.ts'
import { actionRequest } from '../../../packages/host/hep-instances/src/request.ts'
import { isolateBusinessEnvironment } from '../../support/business-workspace.mjs'
import { registerProgramPluginSources } from '../../support/program-plugin-sources.mjs'

const programRoot = new URL('../../../', import.meta.url)
const programSources = registerProgramPluginSources(programRoot)
test.after(() => programSources.deregister())
isolateBusinessEnvironment(test)

const assistantPackage = '@harness-engineering-platform/hep-assistant-tools'
const loaderName = '@deepseek-ai/cordis-plugin-loader'
const runtimeEntry = process.env.HARNESS_DSH_ENTRY || process.env.HEP_DSH
assert.ok(runtimeEntry, '请通过统一环境加载锁定的 DSH Runtime')
const loaderEntry = runtimeRequire(loaderName, runtimeEntry).resolve(loaderName)
const { Loader } = await import(pathToFileURL(loaderEntry).href)
const { Context } = await runtimeModule('@deepseek-ai/cordis', loaderEntry)

test('assistant-tools 原生装载身份与必需依赖', async t => {
  const plugin = await import(assistantPackage)
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  assert.equal(plugin.name, 'hep-assistant-tools')
  assert.ok(plugin.inject.includes('platformWeb'))
  assert.ok(plugin.inject.includes('tools'))
  const pending = ctx.plugin(plugin)
  assert.equal(pending.state, 0)
  await pending.dispose()
})

test('管理助手按目标和预览摘要确认托管插件批次', () => {
  const release = 'sha256:' + '1'.repeat(64)
  const expected = 'sha256:' + '2'.repeat(64)
  const input = { name: 'fixture', operation: 'reload', plugin_release: release }
  const result = { value: { name: input.name, operation: input.operation, model_policy_hash: 'a'.repeat(64),
    plan: { source_id: 'business:fixture', current_asset_digest: 'sha256:' + '3'.repeat(64), generation_digest: 'sha256:' + '4'.repeat(64),
      plugin_profile: { release, expected } } } }
  const confirmed = actionRequest(freezeInstancePreview('run', input, result))
  assert.equal(confirmed.expected_source_id, 'business:fixture')
  assert.equal(confirmed.expected_plugin_profile, expected)
  assert.equal(confirmed.plugin_release, release)
  assert.throws(() => freezeInstancePreview('run', { ...input, name: 'other' }, result), /请求对象不一致/u)
  assert.throws(() => freezeInstancePreview('run', { ...input, plugin_release: 'none' }, result), /插件发布批次与预览不一致/u)
  result.value.plan.plugin_profile.release = null
  const clear = actionRequest(freezeInstancePreview('run', { ...input, plugin_release: 'none' }, result))
  assert.equal(clear.plugin_release, 'none')
  assert.equal(clear.expected_plugin_profile, expected)
  assert.throws(() => actionRequest({ ...input, operation: 'restart' }), /只有按发布批次重载/u)
  assert.throws(() => actionRequest({ ...input, plugin_release: 'latest' }), /回执摘要无效/u)
})

test('助手经原生 Loader 装载，准备只读历史投影并可卸载重装', async t => {
  const root = mkdtempSync(join(tmpdir(), 'manager-history-native-'))
  process.env.HARNESS_DSH_ENTRY = runtimeEntry
  const ctx = new Context()
  t.after(async () => {
    try { await ctx.fiber.dispose() }
    finally { rmSync(root, { recursive: true, force: true }) }
  })
  const [{ SessionStore }, persistence, projections, cache, storage, json, domain, { default: Tools }, { SystemPrompt }, { createUserMessage }, sessionData, nativeToolRegistry] = await Promise.all([
    'dsh-session-store', 'dsh-session-persistence-jsonl', 'dsh-session-projection', 'dsh-session-projection-cache', 'dsh-storage', 'dsh-storage-json',
    'dsh-storage-domain', 'dsh-tools', 'dsh-system-prompt', 'dsh-llm', 'dsh-session-data-persisted', 'dsh-tool-registry-native',
  ].map(name => runtimeModule(`@deepseek-ai/${name}`, runtimeEntry)))
  await ctx.plugin(Loader)
  await ctx.plugin(storage.default)
  await ctx.plugin(json, { root: join(root, 'storage') })
  await ctx.plugin(domain, { backend: 'json' })
  await ctx.plugin(sessionData.default)
  await ctx.plugin(SessionStore)
  await ctx.plugin(projections.default)
  await ctx.plugin(persistence, { root: join(root, 'sessions'), compression: 'none' })

  const assetRoot = join(root, 'harness-engineering-platform-data')
  mkdirSync(assetRoot)
  const data = await ctx.sessionData.create('cold-history', { cwd: assetRoot })
  const prepared = ctx.sessions.prepare(data, { mode: 'create' })
  const detach = ctx.sessions.enter(prepared)
  ctx.sessions.announce(prepared)
  const user = createUserMessage({ content: [{ type: 'text', text: '查看现有管理会话' }], source: { kind: 'user' } })
  prepared.append('user/message', user, { surfaceOp: 'append' })
  try { await ctx.sessions.flush(prepared) }
  finally { detach(); await data.close() }
  await ctx.plugin(cache.default, { writeEveryEvents: 100, writeIntervalMs: 60_000 })
  const rows = await ctx.sessionPersistence.list({ signal: new AbortController().signal })
  assert.equal(rows.length, 1)
  assert.equal(rows[0].header.id, prepared.id)
  assert.equal(rows[0].header.cwd, assetRoot)
  assert.ok(rows[0].revision)
  assert.equal(rows[0].revision, (await ctx.sessionPersistence.stat(prepared.id)).revision)
  assert.equal(ctx.sessions.get(prepared.id), undefined)
  const cached = () => ctx.sessionProjections.getProjectionsFromCache(rows[0].header, ['harnessPlatformAssistant'])
  assert.equal(cached(), undefined)

  const degraded = []
  let assistantRpc, projected
  await ctx.plugin({ name: 'assistant-history-test-ports', inject: ['sessionData', 'sessionProjections'], apply(ctx) {
    ctx.provide('platformContext', { dataRoot: assetRoot })
    ctx.provide('webServer', { publicPath: path => '/hep' + path })
    ctx.provide('platformWeb', { assetRoot, notify() {}, register(owner, route, handler) {
      assert.equal(route, 'assistant')
      owner.effect(() => { assistantRpc = handler; return () => { assistantRpc = undefined } })
    }, degraded(...issue) { degraded.push(issue) } })
    for (const name of ['sessionController', 'skills', 'attachments', 'fs']) ctx.provide(name, {})
    ctx.provide('sessionQuery', { async observeSession(id, { signal }) {
      const source = await ctx.sessionData.open(id, { mode: 'read', signal })
      projected = ctx.sessionProjections.getProjections(source, ['harnessPlatformAssistant'])
      return { source: 'prepared', [Symbol.dispose]() {} }
    } })
    new SystemPrompt(ctx, SystemPrompt.Config({}))
    new Tools(ctx)
    ctx.provide('agents', new Map())
  } })
  await ctx.plugin(nativeToolRegistry)
  const entry = { id: 'hep-assistant-tools', name: assistantPackage }
  const mounted = await ctx.loader.create(entry)
  await ctx.loader.await()
  assert.equal(ctx.loader.resolve(mounted).fiber.state, 2)
  await t.waitFor(() => {
    assert.deepEqual(degraded, [])
    assert.ok(projected?.values.harnessPlatformAssistant)
  }, { timeout: 1500 })
  const peer = { principal: { kind: 'owner' }, signal: new AbortController().signal }
  registerAuthenticatedUser(peer, () => 'test-account')
  const variantStatus = () => assistantRpc('variant-generation/status', { request_id: 'request' }, AbortSignal.timeout(500), peer)
  const unavailable = await variantStatus()
  assert.equal(unavailable.error.code, 'compute_variants_unavailable')
  assert.match(unavailable.error.message, /hep-compute-variants/)
  const provider = await ctx.plugin({ name: 'assistant-optional-variants', apply(owner) {
    owner.provide('platformComputeVariants', { forManagement(actualPeer, signal) {
      assert.equal(actualPeer, peer)
      assert.equal(signal.aborted, false)
      return { recoveryStatus({ request_id }) { return { request_id, state: 'ready' } } }
    } })
  } })
  assert.deepEqual(await variantStatus(), { ok: true, value: { request_id: 'request', state: 'ready' } })
  await provider.dispose()
  assert.equal((await variantStatus()).error.code, 'compute_variants_unavailable')
  assert.equal(ctx.sessions.get(prepared.id), undefined)
  assert.equal((await ctx.sessionPersistence.stat(prepared.id)).revision, rows[0].revision)

  const toolNames = ['platform_agents', 'platform_instances', 'platform_mcp', 'platform_browser']
  for (const name of toolNames) assert.ok(ctx.tools.get(name))
  await ctx.loader.remove(mounted)
  await ctx.loader.await()
  assert.equal(assistantRpc, undefined)
  for (const name of toolNames) assert.equal(ctx.tools.get(name), undefined)
  const reloaded = await ctx.loader.create(entry)
  await ctx.loader.await()
  assert.equal(ctx.loader.resolve(reloaded).fiber.state, 2)
  for (const name of toolNames) assert.ok(ctx.tools.get(name))
})
