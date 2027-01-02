import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionStore, appendPluginRecord } from '@deepseek-ai/dsh-session-store'
import { SessionProjectionRegistry } from '@deepseek-ai/dsh-session-projection'
import { runtimeModule } from '@harness-engineering-platform/hep-context/dsh-runtime'
import { assistantProjection } from '../src/assistant-projection.ts'
import { TOOL_INPUT_JSON_RETRY_POLICY } from '../src/tool-input-recovery.ts'
import { prepareAssistantHistory } from '../src/history-cache.ts'

const { snapshotJsonValue } = await runtimeModule('@deepseek-ai/dsh-util-values')
const { default: PersistedSessionData } = await runtimeModule('@deepseek-ai/dsh-session-data-persisted')

test('管理会话的用户输入、重试清理和退役任务记录可写入原生 JSON 状态', async t => {
  const ctx = new Context()
  await ctx.plugin(PersistedSessionData)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.sessionProjections.register(assistantProjection)
  t.after(() => ctx.fiber.dispose())
  const data = await ctx.sessionData.create('session-projection-cache')
  const session = ctx.sessions.prepare(data, { mode: 'create' })
  const detach = ctx.sessions.enter(session)
  ctx.sessions.announce(session)
  t.after(async () => { detach(); await data.close() })
  const state = () => ctx.sessionProjections.stateOf(session, 'harnessPlatformAssistant')
  const check = () => {
    const value = session.readonlyView().getState('harnessPlatformAssistant')?.value
    assert.notEqual(snapshotJsonValue(value), undefined, '管理会话状态须能写入 JSON')
    assert.deepEqual(JSON.parse(JSON.stringify(value)), value)
    assert.deepEqual(value, state())
  }
  const append = (type, data) => { session.append(type, data); check() }
  const record = data => { appendPluginRecord(session, 'plugin:harness-platform/assistant', data); check() }
  const user = () => {
    session.append('user/message', createUserMessage({ content: [{ type: 'text', text: '查看会话' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    check()
  }
  const retry = () => append('llm/retry', { turn: 1, step: 1, provider: 'basic', retry: 1, retryId: 'retry-basic', maxRetries: 2, delayMs: 1, policyKey: TOOL_INPUT_JSON_RETRY_POLICY })
  check()
  record({ kind: 'task', task: '检查会话', context: { composition_id: 'report', context_id: 'ctx-report' } })
  assert.equal(assistantProjection.wire.view(state()).notice_subject, 'composition:report')
  assert.equal(assistantProjection.wire.view(state()).notice_context_id, 'ctx-report')
  const notices = [{ id: 'job:1', revision: '1', title: '需要继续' }]
  const delivery = { kind: 'notices', subject: 'composition:report', context_id: 'ctx-report', owner_session_id: state().session_id, notices }
  record({ ...delivery, owner_session_id: 'another' })
  assert.equal(state().notices, undefined)
  record({ ...delivery, context_id: 'ctx-previous' })
  assert.equal(state().notices, undefined)
  record(delivery)
  assert.deepEqual(state().notices, notices)
  record({ kind: 'task', task: '重新检查会话', context: { composition_id: 'report', context_id: 'ctx-next-report' } })
  assert.equal(state().notices, undefined)
  record(delivery)
  assert.equal(state().notices, undefined)
  assert.equal(state().proposals.length, 0)
  record({ kind: 'task', context: { context_id: 'ctx-publish' } })
  assert.equal(Object.hasOwn(state(), 'task'), false)
  assert.equal(state().notices, undefined)
  record(delivery)
  assert.equal(state().notices, undefined)
  const proposal = { id: 'p1', owner_session_id: state().session_id, domain: 'mcp', action: 'publishComposition',
    input: { compositionId: 'submit' }, context_id: 'ctx-publish' }
  record({ ...proposal, kind: 'proposal', state: 'running' })
  record({ ...proposal, kind: 'settlement', state: 'failed', owner_session_id: 'another' })
  assert.equal(state().notice_subject, undefined)
  record({ ...proposal, kind: 'settlement', state: 'failed' })
  assert.equal(assistantProjection.wire.view(state()).notice_subject, 'composition:submit')
  assert.equal(assistantProjection.wire.view(state()).notice_owner, undefined)
  record({ kind: 'task', context: { context_id: 'ctx-current' } })
  record({ ...proposal, kind: 'settlement', state: 'completed' })
  assert.equal(state().proposals[0].state, 'completed')
  assert.equal(state().notice_subject, undefined)
  user()
  append('turn/start', { turn: 1 })
  retry()
  assert.equal(state().extraction_json_retry.retry, 1)
  append('step/start', { turn: 1, step: 2 })
  assert.equal(Object.hasOwn(state(), 'extraction_json_retry'), false)
  append('llm/retry', { turn: 1, step: 2, provider: 'basic', retry: 1, policyKey: TOOL_INPUT_JSON_RETRY_POLICY })
  assert.equal(Object.hasOwn(state(), 'extraction_json_retry'), false)
  append('llm/retry', { turn: 1, step: 2, provider: 'basic', retry: 1, retryId: 'retry-other', policyKey: 'probe/other' })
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

test('历史投影准备覆盖父工作区、业务仓和旧数据根，排除程序仓会话', async t => {
  const base = mkdtempSync(join(tmpdir(), 'manager-history-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const manager = join(base, 'manager-workspace'), data = join(manager, 'harness-engineering-platform-data')
  const business = join(manager, 'business-agents'), legacy = join(base, 'old-data')
  mkdirSync(data, { recursive: true }); mkdirSync(business)
  writeFileSync(join(data, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: 'workspace-history', legacyRoots: [legacy] }))
  const rows = [manager, data, business, legacy, join(base, 'harness-engineering-platform')].map((cwd, index) => ({
    header: { id: `session-${index}`, cwd }, revision: index, formatStatus: 'ready',
  }))
  const observed = [], closed = [], registered = []
  const services = {
    sessions: { get() {} }, agents: { get() {} },
    sessionPersistence: { async list() { return rows } },
    sessionData: { getStatesFromCache(header) {
      if (header.id === rows[0].header.id) return { states: { harnessPlatformAssistant: { session_id: header.id, actor_id: 'fixture-owner' } } }
    } },
    sessionQuery: {
      async observeSession(id) {
        observed.push(id)
        return { source: 'prepared', header: { id }, inheritedEventCount: 0, events: [], [Symbol.dispose]() { closed.push(id) } }
      },
    },
  }
  const result = await prepareAssistantHistory(data, services, new AbortController().signal, (id, cwd, state) => {
    assert.equal(state.session_id, id)
    registered.push({ id, cwd, actor: state.actor_id })
  })
  assert.deepEqual(result, { prepared: 3, skipped: 2, failed: 0 })
  assert.deepEqual(registered, rows.slice(0, 4).map(({ header }, index) => ({ ...header, actor: index === 0 ? 'fixture-owner' : undefined })))
  assert.deepEqual(observed, rows.slice(1, 4).map(row => row.header.id))
  assert.deepEqual(closed, observed)
})
