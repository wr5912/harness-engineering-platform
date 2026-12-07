import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import test from 'node:test'
import { build } from 'esbuild'
import { Context } from '@deepseek-ai/cordis'
import { SessionStore, appendPluginRecord } from '@deepseek-ai/dsh-session'
import { SessionProjectionRegistry } from '@deepseek-ai/dsh-session-projection'
import { assistantProjection } from '../src/assistant/index.ts'
import { TOOL_INPUT_JSON_RETRY_POLICY } from '../src/assistant/tool-input-recovery.ts'
import { compactAssistantHistory } from '../src/assistant/history-cache.ts'
import { managerSources } from '../build.mjs'
import { runtimeModule } from '../../../runtime/adapters/dsh-web/src/resolve-runtime.ts'

const sdkRequire = createRequire(createRequire(import.meta.url).resolve('@deepseek-ai/dsh-session'))
const { snapshotJsonValue } = await import(sdkRequire.resolve('@deepseek-ai/dsh-util-values'))
const { createUserMessage } = await import(sdkRequire.resolve('@deepseek-ai/dsh-llm'))

test('管理会话的用户输入、重试清理和退役任务记录都可写入原生 JSON 检查点并冷恢复', async t => {
  const ctx = new Context()
  new SessionStore(ctx)
  new SessionProjectionRegistry(ctx)
  ctx.sessionProjections.register(assistantProjection)
  t.after(() => ctx.fiber.dispose())
  const session = ctx.sessions.create('session-projection-cache')
  const state = () => ctx.sessionProjections.stateOf(session, 'harnessPlatformAssistant')
  const check = () => {
    const checkpoint = ctx.sessionProjections.checkpoint(session)
    assert.notEqual(snapshotJsonValue(checkpoint), undefined, '不能让一个投影阻止整份会话缓存写入')
    assert.deepEqual(JSON.parse(JSON.stringify(checkpoint)), checkpoint)
    const cold = ctx.sessionProjections.restore({}, session.snapshotEvents(), 0, session.header, 0)
    assert.deepEqual(cold.checkpoint.harnessPlatformAssistant.val, state())
  }
  const append = (type, data) => { session.append(type, data); check() }
  const record = data => { appendPluginRecord(session, 'plugin:harness-platform/assistant', data); check() }
  const user = () => {
    session.append('user/message', createUserMessage({ content: [{ type: 'text', text: '查看会话' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    check()
  }
  const retry = () => append('llm/retry', { turn: 1, step: 1, provider: 'basic', retry: 1, retryId: 'retry-basic', maxRetries: 2, delayMs: 1, policyKey: TOOL_INPUT_JSON_RETRY_POLICY })
  check()
  record({ kind: 'task', task: '检查会话', context: {} })
  record({ kind: 'task', context: {} })
  assert.equal(Object.hasOwn(state(), 'task'), false)
  user()
  append('turn/start', { turn: 1 })
  retry()
  assert.equal(state().extraction_json_retry.retry, 1)
  append('step/start', { turn: 1, step: 2 })
  assert.equal(Object.hasOwn(state(), 'extraction_json_retry'), false)
  retry()
  append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  assert.equal(Object.hasOwn(state(), 'extraction_json_retry'), false)
  const execution = { id: 'task-basic', owner_session_id: session.id, state: 'running', plan: { agent_id: 'inspection' } }
  record({ kind: 'execution', owner_session_id: session.id, execution })
  record({ kind: 'execution', owner_session_id: session.id, execution: { ...execution, state: 'completed' } })
  assert.equal(Object.hasOwn(state(), 'execution'), false)
  assert.equal(Object.hasOwn(state(), 'closing_task_id'), false)
  user()
  assert.equal(Object.hasOwn(state(), 'closing_task_id'), false)
  record({ kind: 'execution', owner_session_id: session.id, execution: { ...execution, state: 'failed' } })
  assert.equal(Object.hasOwn(state(), 'closing_task_id'), false)
})

test('历史缓存覆盖父工作区、业务仓和旧数据根，排除程序仓会话', async t => {
  const base = mkdtempSync(join(tmpdir(), 'manager-history-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const manager = join(base, 'manager-workspace'), data = join(manager, 'harness-engineering-platform-data')
  const business = join(manager, 'business-agents'), legacy = join(base, 'old-data')
  mkdirSync(data, { recursive: true }); mkdirSync(business)
  writeFileSync(join(data, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: 'workspace-history', legacyRoots: [legacy] }))
  const rows = [manager, data, business, legacy, join(base, 'harness-engineering-platform')].map((cwd, index) => ({
    header: { id: `session-${index}`, cwd }, revision: index, formatStatus: 'ready',
  }))
  const written = new Set(), closed = []
  const services = {
    sessions: { get() {}, messageProjections: {} }, agents: { get() {} },
    sessionPersistence: {
      async list() { return rows }, async stat(id) { return rows.find(row => row.header.id === id) },
      async open(id) { const row = rows.find(row => row.header.id === id); return {
        header: row.header, inheritedEventCount: 0, async read() { return { events: [], eventState: {} } }, async close() { closed.push(id) },
      } },
    },
    sessionProjectionCache: {
      cachedSnapshot(header) { return written.has(header.id) }, hydratePrepared() {}, async write(session) { written.add(session.header.id) },
    },
  }
  const result = await compactAssistantHistory(data, services, (id, events, header) => ({ header }), new AbortController().signal)
  assert.deepEqual(result, { written: 4, skipped: 1, failed: 0 })
  assert.deepEqual([...written], rows.slice(0, 4).map(row => row.header.id))
  assert.equal(closed.length, 4)
})

test('助手模块启动后能从原生冷会话重建历史缓存', async t => {
  const root = mkdtempSync(join(tmpdir(), 'manager-history-native-'))
  const ctx = new Context()
  t.after(async () => { await ctx.fiber.dispose(); rmSync(root, { recursive: true, force: true }) })
  symlinkSync(fileURLToPath(new URL('../node_modules', import.meta.url)), join(root, 'node_modules'))
  const outfile = join(root, 'assistant.mjs')
  await build({ entryPoints: [fileURLToPath(new URL('../src/modules/assistant.ts', import.meta.url))], outfile,
    bundle: true, platform: 'node', format: 'esm', packages: 'external', loader: { '.svg': 'dataurl' }, plugins: [managerSources] })
  const assistantModule = await import(pathToFileURL(outfile).href)
  const [session, persistence, projections, cache, storage, json, domain] = await Promise.all([
    'session', 'session-persistence-jsonl', 'session-projection', 'session-projection-cache', 'storage', 'storage-json', 'storage-domain',
  ].map(name => runtimeModule(`@deepseek-ai/dsh-${name}`)))
  await ctx.plugin(storage.default)
  await ctx.plugin(json, { root: join(root, 'storage') })
  await ctx.plugin(domain, { backend: 'json' })
  await ctx.plugin(session.default)
  await ctx.plugin(projections.default)
  await ctx.plugin(persistence, { root: join(root, 'sessions'), compression: 'none' })

  const assetRoot = join(root, 'harness-engineering-platform-data')
  mkdirSync(assetRoot)
  const prepared = ctx.sessions.prepare(session.SessionId('cold-history'), { meta: { cwd: assetRoot } })
  const detach = ctx.sessions.enter(prepared)
  ctx.sessions.announce(prepared)
  const user = createUserMessage({ content: [{ type: 'text', text: '查看现有管理会话' }], source: { kind: 'user' } })
  prepared.append('user/message', user, { surfaceOp: 'append' })
  const log = await ctx.sessionPersistence.create(prepared.header)
  try { await log.append(prepared.snapshotEvents()); await log.flush() }
  finally { await log.close(); detach() }
  await ctx.plugin(cache.default, { writeEveryEvents: 100, writeIntervalMs: 60_000 })
  const rows = await ctx.sessionPersistence.list({ signal: new AbortController().signal })
  assert.equal(rows.length, 1)
  assert.equal(rows[0].header.id, prepared.id)
  assert.equal(rows[0].header.cwd, assetRoot)
  assert.ok(rows[0].revision)
  assert.equal(rows[0].revision, (await ctx.sessionPersistence.stat(prepared.id)).revision)
  assert.equal(ctx.sessions.get(prepared.id), undefined)
  const cached = () => ctx.sessionProjectionCache.cachedSnapshot(rows[0].header, ['harnessPlatformAssistant'])
  assert.equal(cached(), undefined)

  const degraded = []
  let assistantRpc
  await ctx.plugin({ name: 'assistant-history-test-ports', apply(ctx) {
    ctx.provide('platformContext', { dataRoot: assetRoot })
    ctx.provide('platformWeb', { assetRoot, notify() {}, register(_ctx, route, handler) { if (route === 'assistant') assistantRpc = handler }, degraded(...issue) { degraded.push(issue) } })
    for (const name of ['sessionController', 'sessionQuery', 'skills', 'attachments', 'fs']) ctx.provide(name, {})
    ctx.provide('tools', { register() {} })
    ctx.provide('agents', new Map())
  } })
  await ctx.plugin(assistantModule)
  await t.waitFor(() => {
    assert.deepEqual(degraded, [])
    assert.ok(cached()?.values.harnessPlatformAssistant)
  }, { timeout: 1500 })
  const unavailable = await assistantRpc('variant-generation/status', { request_id: 'request' }, AbortSignal.timeout(500), {principal:{kind:'owner'}})
  assert.equal(unavailable.error.code, 'compute_variants_unavailable')
  assert.match(unavailable.error.message, /hep-compute-variants/)
  assert.equal(ctx.sessions.get(prepared.id), undefined)
  assert.equal((await ctx.sessionPersistence.stat(prepared.id)).revision, rows[0].revision)
})
