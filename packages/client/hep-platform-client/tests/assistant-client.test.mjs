import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { build } from './browser-test-runtime.mjs'

const output = await mkdtemp(join(tmpdir(), 'harness-assistant-client-'))
const file = join(output, 'assistant.mjs')
await build({ entryPoints: [new URL('../src/assistant/client.tsx', import.meta.url).pathname], outfile: file, bundle: true, platform: 'node', format: 'esm' })
const { createAssistant, AssistantConversation } = await import(`file://${file}`)
after(() => rm(output, { recursive: true, force: true }))

function fixture(call, selection, rows = {}, config = {}) {
  const retained = []
  const opened = []
  const references = []
  const nativeCreates = []
  const workspaceCreates = []
  const preparedSessions = []
  const preparedRows = {}
  const selectionListeners = new Set()
  const assistant = createAssistant({
    uiSession: { adapter: { current: { getSnapshot: () => ({ key: selection }), subscribe: listener => { selectionListeners.add(listener); return () => selectionListeners.delete(listener) } } } },
    workspaces: { create: async request => { workspaceCreates.push(request); throw new Error('助手不能在客户端注册原生工作区') } },
    sessions: { list: { getSnapshot: () => ({ byId: rows }), subscribe: () => () => {} }, async refresh() { Object.assign(rows, preparedRows, config.refreshedRows) }, async create(request) {
      nativeCreates.push(request)
      throw new Error('助手应由服务端准备原生 Session')
    }, retain(id, options) {
      if (!rows[id]) throw new Error(`sessions.retain: unknown session ${id}`)
      retained.push([id, options.source])
      const reference = { sessionId: id, ready: config.ready?.(id) ?? Promise.resolve({}), released: 0, release() { this.released++ } }
      references.push(reference)
      return reference
    }, async using(id, options, operation) {
      if (!rows[id] && config.refreshedRows?.[id]) rows[id] = config.refreshedRows[id]
      const reference = this.retain(id, options)
      try { await reference.ready; return await operation(reference) }
      finally { reference.release() }
    } },
    uiWorkspace: { openSession: id => opened.push(id) },
  }, { async call(channel, endpoint, body) {
    if (endpoint === 'assistant/configuration') return config.configuration ?? { ok: true, value: { ready: true } }
    if (endpoint === 'assistant/prepare-session') {
      preparedSessions.push(body)
      if (config.prepareSession) return config.prepareSession(body)
      await config.beforePrepare?.(body)
      const id = config.sessionIds?.[preparedSessions.length - 1] ?? `session-${preparedSessions.length}`
      preparedRows[id] = { cwd: config.managerRoot ?? '/repo' }
      return { ok: true, value: { session_id: id } }
    }
    return call(channel, endpoint, body)
  } }, () => '/repo', () => config.managementRoots ?? config.legacyRoots ?? [])
  return { assistant, retained, opened, references, nativeCreates, workspaceCreates, preparedSessions, setSelection(id) { selection = id; selectionListeners.forEach(listener => listener()) } }
}

test('每个新任务使用独立 Session；融合确认可以续接原任务，切换后释放旧引用', async () => {
  const calls = []
  const f = fixture(async (channel, endpoint, body) => {
    calls.push([channel, endpoint, body])
    return { ok: true, value: endpoint === 'assistant/session' ? { session_id: body.session_id } : { proposals: [] } }
  })
  await f.assistant.create('检查版本', { page: 'agents', experiment_id: 'EXP-a' })
  const feedbackContext = {
    page: 'evaluation', tab: 'feedback', agent_id: 'alpha', instance_name: 'alpha-dev',
    feedback_id: 'feedback-11111111-1111-4111-8111-111111111111', source_session_id: 'session-business',
    source_message_id: 'reply-4', selected_turn_ids: ['turn-30', 'turn-40'],
  }
  await f.assistant.create('提炼验收用例草稿', feedbackContext)
  const feedbackTask = calls.find(([, endpoint, body]) => endpoint === 'assistant/session' && body.task === '提炼验收用例草稿')[2]
  assert.equal(feedbackTask.session_id, 'session-2', '来源业务会话独立于新建的管理会话')
  assert.deepEqual(JSON.parse(JSON.stringify(feedbackTask.context)), feedbackContext, '按原顺序保留准确的选轮范围')
  assert.deepEqual(f.preparedSessions, [{}, {}])
  assert.deepEqual(f.workspaceCreates, [])
  assert.deepEqual(f.nativeCreates, [])
  assert.equal(calls[0][2].session_id, 'session-1')
  assert.equal(f.assistant.getSnapshot().sessionId, 'session-2')
  assert.equal(f.references[1].released, 1)
  await f.assistant.create('继续融合', { page: 'agents', session_id: 'session-1' })
  assert.equal(f.assistant.getSnapshot().sessionId, 'session-1')
  assert.deepEqual(f.opened, ['session-1', 'session-2', 'session-1'])
  assert.equal(calls.filter(([, endpoint]) => endpoint === 'assistant/session')[2][2].session_id, 'session-1')
  assert.equal(f.preparedSessions.length, 2, '续接不另建会话')
  assert.equal(f.nativeCreates.length, 0)
  assert.equal(calls.some(([channel]) => channel !== '/harness-platform'), false)
  f.assistant.dispose()
  assert.ok(f.references.every(item => item.released === 1))
})

test('服务端明确拒绝过期提醒后释放待确认提交，可以发送最新提醒', async () => {
  let submissions = 0
  const f = fixture(async (_channel, endpoint, body) => {
    if (endpoint !== 'assistant/session') return { ok: true, value: { proposals: [] } }
    if (++submissions === 1) return { ok: false, error: { code: 'notice_changed', message: '提醒版本已变化' } }
    return { ok: true, value: { session_id: body.session_id } }
  }, undefined, { original: { cwd: '/repo' } })
  const target = { page: 'mcp', session_id: 'original', notice_continuation: { id: 'notice', revision: '1' } }
  await assert.rejects(f.assistant.create('验证旧提醒', target), /提醒版本已变化/)
  assert.equal(f.assistant.getSnapshot().pendingSubmission, undefined)
  await f.assistant.create('验证新提醒', { ...target, notice_continuation: { id: 'notice', revision: '2' } })
  assert.equal(f.assistant.getSnapshot().sessionId, 'original')
  assert.equal(submissions, 2)
  f.assistant.dispose()
})

test('拒绝回执丢失后按服务端终态清除提醒提交', async () => {
  let submissions = 0, state = 'not_received'
  const f = fixture(async (_channel, endpoint) => {
    if (endpoint === 'assistant/session') { submissions++; throw new Error('连接中断') }
    return { ok: true, value: { submission: { state } } }
  }, undefined, { original: { cwd: '/repo' } })
  const target = { page: 'mcp', session_id: 'original', notice_continuation: { id: 'notice', revision: '1' } }
  await assert.rejects(f.assistant.create('验证旧提醒', target), /连接中断/)
  assert.ok(f.assistant.getSnapshot().pendingSubmission)
  state = 'rejected'
  await f.assistant.recoverSubmission()
  assert.equal(f.assistant.getSnapshot().pendingSubmission, undefined)
  assert.match(f.assistant.getSnapshot().error, /提醒版本或会话任务已变化/)
  await f.assistant.retrySubmission()
  assert.equal(submissions, 1)
  f.assistant.dispose()
})

test('未加载仓库目录时使用服务端缺省值，收到分离布局后采用已登记目标', async () => {
  const manager = { id: 'manager-workspace', workspace: '/manager-workspace', available: true }
  const business = { id: 'business-agents', workspace: '/manager-workspace/business-agents', available: true }
  const sync = { id: 'dsh-business-plugins', available: true, sync_only: true }
  const f = fixture(async (_channel, endpoint, body) => {
    if (endpoint === 'assistant/repositories') {
      return { ok: true, value: { repositories: [manager, business, sync], default_repository_id: manager.id } }
    }
    if (endpoint === 'assistant/session') return { ok: true, value: { session_id: body.session_id } }
    return { ok: true, value: { proposals: [] } }
  })
  await f.assistant.create('新任务')
  assert.deepEqual(f.preparedSessions, [{}])
  await f.assistant.refreshRepositories()
  assert.equal(f.assistant.getSnapshot().repositoryId, manager.id)
  assert.throws(() => f.assistant.selectRepository('data'), /不可用/)
  assert.throws(() => f.assistant.selectRepository(sync.id), /不可用/)
  await f.assistant.create('默认工作区')
  f.assistant.selectRepository(business.id)
  await f.assistant.refreshRepositories()
  await f.assistant.create('已选仓库')
  assert.deepEqual(f.preparedSessions, [{}, { repository_id: manager.id }, { repository_id: business.id }])
  f.assistant.dispose()
})

test('状态刷新串行合并，重连恢复同会话，不创建或投递任务', async () => {
  const pending = []
  let creates = 0
  const f = fixture(async (_channel, endpoint) => {
    if (endpoint === 'assistant/session') { creates++; return { ok: true, value: { session_id: 'session-a' } } }
    if (pending.length < 1) return { ok: true, value: { proposals: [] } }
    return new Promise(resolve => pending.push(resolve))
  }, undefined, {}, { sessionIds: ['session-a'] })
  await f.assistant.create('检查')
  pending.push(null)
  const first = f.assistant.refresh()
  const second = f.assistant.refresh()
  const third = f.assistant.refresh()
  assert.equal(pending.length, 2, '同一时刻只发一个状态请求')
  pending[1]({ ok: true, value: { proposals: [{ id: 'p', state: 'awaiting_confirmation' }] } })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(pending.length, 3, '并发刷新合并为一次后续读取')
  pending[2]({ ok: true, value: { proposals: [{ id: 'p', state: 'completed' }] } })
  await Promise.all([first, second, third])
  assert.equal(f.assistant.getSnapshot().status.proposals[0].state, 'completed')
  pending.splice(0)
  const retainedBeforeReconnect = f.retained.length
  await f.assistant.reconnect()
  assert.equal(creates, 1)
  assert.equal(f.retained.length, retainedBeforeReconnect + 1)
  assert.equal(f.retained.at(-1)[0], 'session-a')
  assert.equal(f.references[1].released, 1)
  f.assistant.dispose()
})

test('会话创建失败保留当前选择，错误可见；上下文同步不重新启动任务', async () => {
  let fail = false
  const contexts = []
  const f = fixture(async (_channel, endpoint, body) => {
    if (endpoint === 'assistant/session') return fail ? { ok: false, error: { message: '模型不可用' } } : { ok: true, value: { session_id: 'existing' } }
    if (endpoint === 'assistant/context') contexts.push(body)
    return { ok: true, value: { proposals: [] } }
  }, undefined, {}, { sessionIds: ['existing', 'next'] })
  await f.assistant.create('第一个任务')
  contexts.splice(0)
  f.assistant.updateContext({ page: 'mcp', composition_id: 'c' })
  await Promise.resolve()
  assert.deepEqual(contexts, [{ session_id: 'existing', context: { page: 'mcp', composition_id: 'c' } }])
  fail = true
  await assert.rejects(f.assistant.create('第二个任务'), /模型不可用/)
  assert.equal(f.assistant.getSnapshot().sessionId, 'existing')
  assert.equal(f.assistant.getSnapshot().error, '模型不可用')
  assert.equal(f.assistant.getSnapshot().busy, false)
  f.assistant.dispose()
})

test('快速切换页面时按顺序同步上下文，最终保留最后选中的对象', async () => {
  const writes = []
  let release
  const f = fixture(async (_channel, endpoint, body) => {
    if (endpoint === 'assistant/session') return { ok: true, value: { session_id: 'session-a' } }
    if (endpoint === 'assistant/context') {
      writes.push(body.context)
      if (body.context.page === 'agents') await new Promise(resolve => { release = resolve })
    }
    return { ok: true, value: { proposals: [] } }
  }, undefined, {}, { sessionIds: ['session-a'] })
  await f.assistant.create()
  writes.splice(0)
  f.assistant.updateContext({ page: 'agents', experiment_id: 'EXP-a' })
  f.assistant.updateContext({ page: 'instances', instance_name: 'one' })
  f.assistant.updateContext({ page: 'mcp', composition_id: 'latest' })
  assert.equal(writes.length, 1)
  release()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(writes.at(-1), { page: 'mcp', composition_id: 'latest' })
  f.assistant.dispose()
})

test('刷新后跟随原生当前会话，其他工作区保留聊天且不注入平台上下文', async () => {
  for (const cwd of ['/repo', '/another-project']) {
    const endpoints = []
    const f = fixture(async (_channel, endpoint) => {
      endpoints.push(endpoint)
      return { ok: true, value: { proposals: [] } }
    }, 'last-session', { 'last-session': { cwd } })
    f.assistant.restore()
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(f.assistant.getSnapshot().sessionId, 'last-session')
    assert.equal(f.assistant.getSnapshot().platformContext, cwd === '/repo')
    assert.equal(endpoints.includes('assistant/session'), false)
    if (cwd !== '/repo') {
      f.assistant.updateContext({ page: 'agents' })
      await f.assistant.refresh()
      assert.deepEqual(endpoints, [])
    }
    f.assistant.dispose()
  }
})

test('跟随原生侧栏选择且不重复导航，归档清空当前选择后释放浮窗引用', async () => {
  const f = fixture(async () => ({ ok: true, value: { proposals: [] } }), undefined, { 'native-session': { cwd: '/repo' } })
  f.setSelection('native-session')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(f.assistant.getSnapshot().sessionId, 'native-session')
  assert.deepEqual(f.opened, [])
  f.setSelection(undefined)
  assert.equal(f.assistant.getSnapshot().sessionId, undefined)
  assert.equal(f.assistant.getSnapshot().reference, undefined)
  assert.equal(f.references[0].released, 1)
  f.assistant.dispose()
})

test('列表通知未到时先完成原生登记与绑定，再向同一Session投递一次真实任务', async () => {
  let register, open, startedCreate, startedOpen
  const registration = new Promise(resolve => { register = resolve })
  const opening = new Promise(resolve => { open = resolve })
  const createStarted = new Promise(resolve => { startedCreate = resolve })
  const openStarted = new Promise(resolve => { startedOpen = resolve })
  const calls = []
  // fixture 刻意不发 Session list 通知；服务端预备返回后由 refresh 按原生合同装载身份。
  const f = fixture(async (_channel, endpoint, body) => {
    calls.push([endpoint, body])
    return { ok: true, value: endpoint === 'assistant/session' ? { session_id: body.session_id } : { proposals: [] } }
  }, undefined, {}, {
    sessionIds: ['session-race'],
    beforePrepare() { startedCreate(); return registration },
    ready() { startedOpen(); return opening },
  })
  const creating = f.assistant.create('你好', { page: 'home' })
  await createStarted
  assert.deepEqual(calls, [])
  assert.deepEqual(f.retained, [])
  register()
  await openStarted
  assert.deepEqual(calls, [])
  assert.equal(f.retained[0][0], 'session-race')
  open()
  await creating
  assert.deepEqual(calls.filter(([endpoint]) => endpoint === 'assistant/session'), [
    ['assistant/session', { task: '你好', context: { page: 'home' }, session_id: 'session-race', request_id: calls.find(([endpoint]) => endpoint === 'assistant/session')[1].request_id }],
  ])
  assert.deepEqual(f.preparedSessions, [{}])
  assert.deepEqual(f.nativeCreates, [])
  assert.deepEqual(f.workspaceCreates, [])
  assert.equal(f.assistant.getSnapshot().sessionId, 'session-race')
  assert.equal(f.assistant.getSnapshot().error, '')
  assert.equal(f.assistant.getSnapshot().busy, false)
  f.assistant.dispose()
  assert.ok(f.references.every(item => item.released === 1))
})

test('新会话绑定失败不投递任务，保留已有选择和Host已登记的Session', async () => {
  const calls = []
  const rows = { existing: { cwd: '/repo' } }
  const f = fixture(async (_channel, endpoint) => {
    calls.push(endpoint)
    return { ok: true, value: { proposals: [] } }
  }, 'existing', rows, {
    sessionIds: ['created-but-unavailable'],
    ready: id => id === 'created-but-unavailable' ? Promise.reject(new Error('history open failed')) : Promise.resolve({}),
  })
  f.assistant.restore()
  await new Promise(resolve => setImmediate(resolve))
  await assert.rejects(f.assistant.create('你好'), /history open failed/)
  assert.equal(calls.includes('assistant/session'), false)
  assert.equal(f.assistant.getSnapshot().sessionId, 'existing')
  assert.equal(f.assistant.getSnapshot().busy, false)
  assert.equal(f.references[0].released, 0)
  assert.equal(f.references[1].released, 1)
  assert.deepEqual(rows['created-but-unavailable'], { cwd: '/repo' })
  f.assistant.dispose()
})

test('retain同步失败后解除选择锁，原生恢复错误可见且后续选择仍能联动', async () => {
  const f = fixture(async () => ({ ok: true, value: { proposals: [] } }), undefined, { known: { cwd: '/repo' } })
  await assert.rejects(f.assistant.select('unknown'), /sessions.retain: unknown session/)
  f.setSelection('unknown-native')
  await new Promise(resolve => setImmediate(resolve))
  assert.match(f.assistant.getSnapshot().error, /unknown-native/)
  f.setSelection('known')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(f.assistant.getSnapshot().sessionId, 'known')
  assert.equal(f.assistant.getSnapshot().error, '')
  assert.deepEqual(f.opened, [])
  f.assistant.dispose()
})

test('嵌入会话只交给原生 Factory，不替换视图、工具回执或输入区', () => {
  for (const [session, conversation, phase] of [
    [undefined, undefined, 'hero'],
    [{ blank: true }, { activeTargets: new Set() }, 'hero'],
    [{ running: true, blank: true }, undefined, 'active'],
    [{ blank: false }, undefined, 'active'],
    [{ blank: true, promptAttempted: true }, undefined, 'active'],
    [undefined, { activeTargets: new Set(['target']) }, 'active'],
  ]) {
    const calls = [], native = Symbol('native conversation')
    const result = AssistantConversation({
      useSession: select => select(session), useConversation: select => select(conversation),
      renderFactorySlot: (...args) => { calls.push(args); return native },
    })
    assert.equal(result, native)
    const [[slot, { onWorkspaceSelected, ...options }]] = calls
    assert.equal(typeof onWorkspaceSelected, 'function')
    assert.equal(calls.length, 1)
    assert.deepEqual([slot, options], ['conversation.content', { variant: 'embedded', phase, hero: phase === 'hero' }])
  }
})

test('迁移前原生会话按服务端提供的旧根恢复平台上下文', async () => {
  const calls = []
  const f = fixture(async (_channel, endpoint, body) => { calls.push({ endpoint, body }); return { ok: true, value: { proposals: [] } } }, 'legacy', { legacy: { cwd: '/old-repo' } }, { legacyRoots: ['/old-repo'] })
  f.assistant.restore()
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(f.assistant.getSnapshot().platformContext, true)
  assert.ok(calls.some(call => call.endpoint === 'assistant/status'))
  f.assistant.dispose()
})


test('原生续接保留历史 cwd，不增加管理会话资格检查', async () => {
  const f = fixture(async (_channel, endpoint, body) => ({ ok: true, value: endpoint === 'assistant/session' ? { session_id: body.session_id } : { proposals: [] } }), undefined, { legacy: { cwd: '/old-repo' }, foreign: { cwd: '/another-project' } }, { legacyRoots: ['/old-repo'] })
  await f.assistant.create('继续任务', { session_id: 'legacy' })
  assert.equal(f.assistant.getSnapshot().sessionId, 'legacy')
  assert.equal(f.nativeCreates.length, 0)
  await f.assistant.create('继续任务', { session_id: 'foreign' })
  assert.equal(f.assistant.getSnapshot().sessionId, 'foreign')
  assert.equal(f.nativeCreates.length, 0)
  f.assistant.dispose()
})

test('通过原生 using 装载尚未出现在目录的历史会话', async () => {
  const f = fixture(async (_channel, endpoint, body) => ({ ok: true, value: endpoint === 'assistant/session' ? { session_id: body.session_id } : { proposals: [] } }), undefined, {}, { legacyRoots: ['/old-repo'], refreshedRows: { legacy: { cwd: '/old-repo' } } })
  await f.assistant.create('继续任务', { session_id: 'legacy' })
  assert.equal(f.assistant.getSnapshot().sessionId, 'legacy')
  assert.equal(f.nativeCreates.length, 0)
  f.assistant.dispose()
})


test('可选业务配置缺失不阻断原生新建和既有会话', async () => {
  const f = fixture(async (_channel, endpoint, body) => ({ ok: true, value: endpoint === 'assistant/session' ? { session_id: body.session_id } : { proposals: [] } }), 'existing', { existing: { cwd: '/repo' } }, { configuration: { ok: true, value: { ready: false, message: '当前工作区未配置平台管理助手，请连接或克隆已有数据仓库。' } } })
  await f.assistant.select('existing', false)
  await f.assistant.create('新任务')
  assert.equal(f.preparedSessions.length, 1)
  assert.equal(f.nativeCreates.length, 0)
  assert.equal(f.assistant.getSnapshot().sessionId, 'session-1')
  assert.equal(f.assistant.getSnapshot().error, '')
  f.assistant.dispose()
})

test('确认回执优先于在途旧状态，刷新失败保持结算且显式提示，跨会话回执被忽略', async () => {
  let fail = false, pending, hold = false
  const f = fixture(async (_channel, endpoint) => {
    if (endpoint !== 'assistant/status') return { ok: true, value: { session_id: 's' } }
    if (fail) throw new Error('offline')
    if (hold) return new Promise(resolve => { pending = resolve })
    return { ok: true, value: { proposals: [{ id: 'p', state: 'awaiting_confirmation' }] } }
  }, undefined, {}, { sessionIds: ['s'] })
  await f.assistant.create('继续')
  hold = true
  const refresh = f.assistant.refresh()
  f.assistant.applySettlement('s', { id: 'p', state: 'completed', result: { content: 'large'.repeat(200_000) } })
  pending({ ok: true, value: { proposals: [{ id: 'p', state: 'awaiting_confirmation' }] } }); await refresh
  assert.equal(f.assistant.getSnapshot().status.proposals[0].state, 'completed')
  assert.equal(f.assistant.getSnapshot().status.proposals[0].result, undefined)
  fail = true; await f.assistant.refresh()
  assert.match(f.assistant.getSnapshot().statusError, /读取失败/)
  assert.equal(f.assistant.getSnapshot().status.proposals[0].state, 'completed')
  f.assistant.applySettlement('other-session', { id: 'p', state: 'running' })
  assert.equal(f.assistant.getSnapshot().status.proposals[0].state, 'completed')
  hold = false; fail = false; await f.assistant.refresh()
  assert.equal(f.assistant.getSnapshot().statusError, '')
  f.assistant.dispose()
})

function submissionStorage() {
  const values = new Map()
  return { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value), removeItem: key => values.delete(key), values }
}
function withSubmissionStorage(storage, operation) {
  const previous = globalThis.sessionStorage
  globalThis.sessionStorage = storage
  try { return operation() } finally { if (previous === undefined) delete globalThis.sessionStorage; else globalThis.sessionStorage = previous }
}

test('受理回执丢失后读取原提交，确认已受理不另建会话或重复投递', async () => {
  const storage = submissionStorage(), calls = [], accepted = new Set()
  const f = withSubmissionStorage(storage, () => fixture(async (_channel, endpoint, body) => {
    calls.push({ endpoint, body })
    if (endpoint === 'assistant/session') {
      assert.ok([...storage.values.values()].some(value => JSON.parse(value).requestId === body.request_id), '投递前已持久保存身份')
      accepted.add(body.request_id); throw new Error('受理后连接断开')
    }
    return { ok: true, value: { proposals: [], ...(body.request_id ? { submission: { request_id: body.request_id, state: accepted.has(body.request_id) ? 'accepted' : 'not_received' } } : {}) } }
  }))
  await f.assistant.create('迁移既有工程', { page: 'agents', workflow: 'migration' })
  assert.equal(f.preparedSessions.length, 1)
  assert.equal(f.nativeCreates.length, 0)
  assert.equal(calls.filter(x => x.endpoint === 'assistant/session').length, 1)
  assert.equal(f.assistant.getSnapshot().sessionId, 'session-1')
  assert.equal(f.assistant.getSnapshot().pendingSubmission, undefined)
  assert.equal(storage.values.size, 0)
  f.assistant.dispose()
})

test('受理前断连和整页重挂沿用原会话及请求；恢复不抢占另一个当前会话', async () => {
  const storage = submissionStorage(), rows = {}, submissions = [], accepted = new Set()
  let online = false, releaseStatus, hold = false
  const call = async (_channel, endpoint, body) => {
    if (endpoint === 'assistant/session') {
      submissions.push(body)
      if (!online) throw new Error('发送前网络断开')
      accepted.add(body.request_id)
      return { ok: true, value: { session_id: body.session_id, request_id: body.request_id } }
    }
    if (body.request_id && hold) await new Promise(resolve => { releaseStatus = resolve })
    return { ok: true, value: { proposals: [], ...(body.request_id ? { submission: { request_id: body.request_id, state: accepted.has(body.request_id) ? 'accepted' : 'not_received' } } : {}) } }
  }
  const first = withSubmissionStorage(storage, () => fixture(call, undefined, rows))
  const context = { page: 'home' }
  await assert.rejects(first.assistant.create('核对版本', context), /网络断开/)
  assert.equal(first.preparedSessions.length, 1)
  assert.equal(first.nativeCreates.length, 0)
  const original = submissions[0]
  assert.ok(first.assistant.getSnapshot().pendingSubmission)
  first.assistant.dispose()
  const restored = withSubmissionStorage(storage, () => fixture(call, undefined, rows))
  restored.assistant.restore()
  assert.equal(restored.assistant.getSnapshot().pendingSubmission.requestId, original.request_id)
  await assert.rejects(restored.assistant.create('另一个任务', context), /上一项任务/)
  online = true
  await restored.assistant.retrySubmission()
  assert.equal(restored.preparedSessions.length, 0)
  assert.equal(restored.nativeCreates.length, 0)
  assert.equal(submissions.length, 2)
  assert.equal(submissions[1].session_id, original.session_id)
  assert.equal(submissions[1].request_id, original.request_id)
  assert.equal(storage.values.size, 0)
  restored.assistant.dispose()

  // 原任务已受理，但状态回执迟到时用户已选择其他原生会话。
  storage.setItem('harness-platform:assistant-submission:v1:/repo', JSON.stringify({ root: '/repo', sessionId: original.session_id, requestId: original.request_id, task: '核对版本', context }))
  rows.other = { cwd: '/repo' }
  const racing = withSubmissionStorage(storage, () => fixture(call, undefined, rows))
  racing.assistant.restore(); hold = true
  const recovery = racing.assistant.recoverSubmission()
  await Promise.resolve()
  await racing.assistant.select('other', false)
  hold = false; releaseStatus(); await recovery
  assert.equal(racing.assistant.getSnapshot().sessionId, 'other')
  assert.deepEqual(racing.opened, [])
  assert.equal(submissions.length, 2)
  racing.assistant.dispose()
})

test('浏览器无法保存恢复身份时不投递，原生会话仍可定位', async () => {
  const calls = []
  const storage = { getItem: () => null, setItem() { throw new Error('storage blocked') } }
  const f = withSubmissionStorage(storage, () => fixture(async (_channel, endpoint) => { calls.push(endpoint); return { ok: true, value: {} } }))
  await assert.rejects(f.assistant.create('核对任务'), /无法保存任务恢复信息/)
  assert.equal(f.preparedSessions.length, 1)
  assert.equal(f.nativeCreates.length, 0)
  assert.equal(calls.includes('assistant/session'), false)
  f.assistant.dispose()
})

test('明确新建才清理原提交恢复身份，保留原生会话；旧组件迟到回执不删除新提交', async () => {
  const storage = submissionStorage(), rows = {}, pending = []
  const call = async (_channel, endpoint, body) => {
    if (endpoint === 'assistant/session') return new Promise(resolve => pending.push({ body, resolve }))
    return { ok: true, value: { proposals: [], submission: { request_id: body.request_id, state: 'unknown' } } }
  }
  const first = withSubmissionStorage(storage, () => fixture(call, undefined, rows))
  const creating = first.assistant.create('原任务')
  while (!pending.length) await new Promise(resolve => setImmediate(resolve))
  await assert.rejects(first.assistant.startNewTask(), /任务正在/)
  first.assistant.dispose()
  const next = withSubmissionStorage(storage, () => fixture(call, undefined, rows, { sessionIds: ['session-explicit-new'] }))
  next.assistant.restore()
  const fresh = next.assistant.startNewTask({ page: 'instances' })
  while (pending.length < 2) await new Promise(resolve => setImmediate(resolve))
  assert.notEqual(pending[0].body.request_id, pending[1].body.request_id)
  pending[0].resolve({ ok: true, value: { session_id: pending[0].body.session_id } }); await creating
  assert.equal(JSON.parse([...storage.values.values()][0]).requestId, pending[1].body.request_id)
  assert.ok(rows[pending[0].body.session_id])
  pending[1].resolve({ ok: true, value: { session_id: pending[1].body.session_id } }); await fresh
  assert.equal(next.preparedSessions.length, 1)
  assert.equal(next.nativeCreates.length, 0)
  assert.equal(next.assistant.getSnapshot().sessionId, 'session-explicit-new')
  next.assistant.dispose()
})

test('受理回执迟到时页面已切到其他对象，不自动打开原Session', async () => {
  let release
  const f = fixture(async (_channel, endpoint, body) => {
    if (endpoint === 'assistant/session') return new Promise(resolve => { release = () => resolve({ ok: true, value: { session_id: body.session_id } }) })
    return { ok: true, value: { proposals: [] } }
  })
  const task = f.assistant.create('核对固定版本', { page: 'agents', experiment_id: 'EXP-a' })
  while (!release) await new Promise(resolve => setImmediate(resolve))
  f.assistant.updateContext({ page: 'instances', instance_name: 'other' })
  release(); await task
  assert.deepEqual(f.opened, [])
  assert.equal(f.preparedSessions.length, 1)
  assert.equal(f.nativeCreates.length, 0)
  assert.equal(f.assistant.getSnapshot().pendingSubmission, undefined)
  f.assistant.dispose()
})

test('业务目标保留仓库身份，新任务始终使用管理工作区且不注册子仓', async () => {
  const managerRoot = '/manager-workspace'
  const calls = [], target = { id: 'business-agents', workspace: `${managerRoot}/business-agents`, commit: 'a'.repeat(40), available: true }
  const rows = {}
  const f = fixture(async (_channel, endpoint, body) => {
    calls.push({ endpoint, body })
    if (endpoint === 'assistant/repositories') return { ok: true, value: { repositories: [{ id: 'data', workspace: '/repo', available: true }, target], default_repository_id: 'data' } }
    if (endpoint === 'assistant/session') return { ok: true, value: { session_id: body.session_id } }
    return { ok: true, value: { proposals: [], repository: target } }
  }, undefined, rows, {
    managementRoots: [managerRoot, '/repo', target.workspace],
    prepareSession(body) {
      assert.equal(body.repository_id, target.id)
      rows.external = { cwd: managerRoot }
      return { ok: true, value: { session_id: 'external', repository: target } }
    },
  })
  await f.assistant.refreshRepositories()
  f.assistant.selectRepository('business-agents')
  await f.assistant.create('读取项目规则')
  assert.deepEqual(f.preparedSessions, [{ repository_id: 'business-agents' }])
  assert.deepEqual(f.workspaceCreates, [])
  assert.deepEqual(f.nativeCreates, [])
  assert.equal(rows.external.cwd, managerRoot)
  assert.equal(f.assistant.getSnapshot().sessionId, 'external')
  assert.equal(calls.filter(item => item.endpoint === 'assistant/session').length, 1)
  f.assistant.selectRepository('data')
  assert.equal(f.assistant.getSnapshot().status.repository.workspace, target.workspace, '切换下个任务目标不能重绑已有会话')
  f.setSelection('external')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(f.assistant.getSnapshot().platformContext, true)
  assert.throws(() => f.assistant.selectRepository('unregistered'), /不可用/)
  f.assistant.dispose()
})

test('仓库列表不可用时由服务端选择工作区，客户端仍能跟随原生会话', async () => {
  const managerRoot = '/manager-workspace'
  const calls = []
  const f = fixture(async (_channel, endpoint, body) => {
    calls.push({ endpoint, body })
    if (endpoint === 'assistant/repositories') throw new Error('repositories offline')
    return { ok: true, value: endpoint === 'assistant/session' ? { session_id: body.session_id } : { proposals: [] } }
  }, undefined, {}, { managerRoot, managementRoots: [managerRoot, '/repo'] })
  await f.assistant.create('检查业务登记')
  assert.deepEqual(f.preparedSessions, [{}])
  assert.deepEqual(f.workspaceCreates, [])
  assert.deepEqual(f.nativeCreates, [])
  f.setSelection('session-1')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(f.assistant.getSnapshot().platformContext, true, '仓库列表尚未加载仍认识服务端登记的管理根')
  await f.assistant.refreshRepositories()
  assert.match(f.assistant.getSnapshot().repositoriesError, /repositories offline/)
  f.setSelection(undefined)
  f.setSelection('session-1')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(f.assistant.getSnapshot().platformContext, true)
  assert.equal(calls.filter(item => item.endpoint === 'assistant/session').length, 1, '恢复不会重复投递')
  assert.equal(f.preparedSessions.length, 1, '恢复不会重复预备会话')
  assert.equal(calls.some(item => item.endpoint === 'assistant/status'), true)
  f.assistant.dispose()
})

test('服务端预备失败直接显示错误，不在浏览器创建工作区或会话', async () => {
  const calls = []
  const f = fixture(async (_channel, endpoint) => { calls.push(endpoint); return { ok: true, value: { proposals: [] } } }, undefined, {}, {
    prepareSession: () => ({ ok: false, error: { message: '管理工作区不可用' } }),
  })
  await assert.rejects(f.assistant.create('检查业务登记'), /管理工作区不可用/)
  assert.deepEqual(f.preparedSessions, [{}])
  assert.deepEqual(f.workspaceCreates, [])
  assert.deepEqual(f.nativeCreates, [])
  assert.equal(calls.includes('assistant/session'), false)
  assert.equal(f.assistant.getSnapshot().busy, false)
  f.assistant.dispose()
})

test('策划弹窗的请求编号用于实际原生提交', async () => {
  const submissions = []
  const f = fixture(async (_channel, endpoint, body) => {
    if (endpoint === 'assistant/session') {
      submissions.push(body)
      return { ok: true, value: { session_id: body.session_id } }
    }
    return { ok: true, value: { proposals: [] } }
  })
  const request = 'requested-compute-variant'
  await f.assistant.create('生成变体', { workflow: 'compute-variants', generation_intent: 'implement', request_id: request })
  assert.equal(submissions[0].request_id, request)
  assert.equal(submissions[0].context.request_id, request)
  f.assistant.dispose()
})
