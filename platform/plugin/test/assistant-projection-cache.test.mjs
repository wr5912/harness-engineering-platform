import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import test from 'node:test'
import { build } from 'esbuild'
import { Context } from '@deepseek-ai/cordis'
import { SessionStore, appendPluginRecord } from '@deepseek-ai/dsh-session-store'
import { SessionProjectionRegistry } from '@deepseek-ai/dsh-session-projection'
import { MemorySessionDataService, checkpointRowsOf, createLiveSession, restoreCheckpoint } from '@deepseek-ai/dsh-agent-loop-testkit'
import { assistantProjection } from '../src/assistant/index.ts'
import { TOOL_INPUT_JSON_RETRY_POLICY } from '../src/assistant/tool-input-recovery.ts'
import { managerSources } from '../build.mjs'
import { runtimeModule } from '../../../runtime/adapters/dsh-web/src/resolve-runtime.ts'

const sdkRequire = createRequire(createRequire(import.meta.url).resolve('@deepseek-ai/dsh-session'))
const { snapshotJsonValue } = await import(sdkRequire.resolve('@deepseek-ai/dsh-util-values'))
const { createUserMessage } = await import(sdkRequire.resolve('@deepseek-ai/dsh-llm'))

test('管理会话的用户输入、重试清理和退役任务记录都可写入原生 JSON 检查点并冷恢复', async t => {
  const ctx = new Context()
  new MemorySessionDataService(ctx)
  new SessionStore(ctx)
  new SessionProjectionRegistry(ctx)
  t.after(() => ctx.fiber.dispose())
  const projection = await ctx.sessionProjections.register(assistantProjection)
  const session = await createLiveSession(ctx, { id: 'session-projection-cache' })
  const state = () => projection.stateOf(session)
  const check = () => {
    const checkpoint = checkpointRowsOf(ctx, session)
    assert.notEqual(snapshotJsonValue(checkpoint), undefined, '不能让一个投影阻止整份会话缓存写入')
    assert.deepEqual(JSON.parse(JSON.stringify(checkpoint)), checkpoint)
    const cold = restoreCheckpoint(ctx, {}, {
      header: session.header, events: session.snapshotEvents(), inheritedEventCount: session.inheritedEventCount, eventState: 'shared-frozen',
    })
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

test('助手模块通过原生只读查询读取冷会话且不改写日志', async t => {
  const root = mkdtempSync(join(tmpdir(), 'manager-history-native-'))
  const ctx = new Context()
  t.after(async () => { await ctx.fiber.dispose(); rmSync(root, { recursive: true, force: true }) })
  symlinkSync(fileURLToPath(new URL('../node_modules', import.meta.url)), join(root, 'node_modules'))
  const outfile = join(root, 'assistant.mjs')
  await build({ entryPoints: [fileURLToPath(new URL('../src/modules/assistant.ts', import.meta.url))], outfile,
    bundle: true, platform: 'node', format: 'esm', packages: 'external', loader: { '.svg': 'dataurl' }, plugins: [managerSources] })
  const assistantModule = await import(pathToFileURL(outfile).href)
  const [store, data, persistence, projections, query] = await Promise.all([
    'session-store', 'session-data-persisted', 'session-persistence-jsonl', 'session-projection', 'session-query-sqlite',
  ].map(name => runtimeModule(`@deepseek-ai/dsh-${name}`)))
  await ctx.plugin(persistence, { root: join(root, 'sessions'), compression: 'none' })
  await ctx.plugin(store.default)
  await ctx.plugin(data.default)
  await ctx.plugin(projections.default)
  await ctx.plugin(query.default, { path: join(root, 'query.db'), openAt: 'never' })

  const assetRoot = join(root, 'harness-engineering-platform-data')
  mkdirSync(assetRoot)
  const id = 'cold-history'
  const seed = await ctx.plugin({ name: 'assistant-history-seed', inject: ['sessions', 'sessionData'], async apply(ctx) {
    const live = await createLiveSession(ctx, { id, meta: { cwd: assetRoot } })
    store.appendPluginRecord(live, 'plugin:harness-platform/assistant', { kind: 'task', task: '查看现有管理会话', context: {} })
  } })
  await seed.dispose()
  const before = await ctx.sessionPersistence.stat(id)
  assert.ok(before?.revision)

  let handler
  await ctx.plugin({ name: 'assistant-history-test-ports', apply(ctx) {
    ctx.provide('hepModules', { assetRoot, notify() {}, register(_ctx, domain, run) { assert.equal(domain, 'assistant'); handler = run } })
    ctx.provide('sessionController', { resolveAgent() { assert.fail('查询历史不应恢复可写会话') } })
    for (const name of ['skills', 'attachments', 'fs']) ctx.provide(name, {})
    ctx.provide('tools', { register() {} })
    ctx.provide('agents', new Map())
  } })
  await ctx.plugin(assistantModule)
  const result = await handler('status', { session_id: id }, new AbortController().signal)
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.value.task, '查看现有管理会话')
  assert.equal(ctx.sessions.get(id), undefined)
  assert.equal((await ctx.sessionPersistence.stat(id)).revision, before.revision)
})
