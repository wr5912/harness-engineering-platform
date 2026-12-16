import assert from 'node:assert/strict'
import test from 'node:test'
import { apply, observeCommandTools, EVALUATION_TOOLS_READY_PATH, EVALUATION_WAIT_PATH, waitForEvaluationTree, waitForSessionTools, waitForSessionTree } from './evaluation-wait.mts'

const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done }); return { promise, resolve } }

test('只等待已有根Agent，不创建或恢复Session，无子任务时按原生稳定序列结束', async () => {
  const agent = { session: { seq: 4 }, status: 'idle', whenIdle: async () => {} }
  await waitForEvaluationTree({ agents: { get: id => id === 'root' ? agent : undefined }, get: () => undefined }, 'root', new AbortController().signal)
  await assert.rejects(waitForEvaluationTree({ agents: { get: () => undefined } }, 'absent', new AbortController().signal), /not-live/)
})

test('session 已创建但 Agent 尚未注册时等待注册窗口，不误报 task-tree-wait-failed', async () => {
  const agent = { session: { seq: 1 }, status: 'idle', whenIdle: async () => {} }
  let live
  const session = {}
  const ctx = { agents: { get: () => live }, sessions: { get: () => session }, get: () => undefined }
  const waiting = waitForEvaluationTree(ctx, 'root', AbortSignal.timeout(500))
  await new Promise(resolve => setTimeout(resolve, 35))
  live = agent
  await waiting
})

test('HTTP evaluation.wait 覆盖 prompt accepted 后的 Agent 注册竞态', async () => {
  let agent
  const session = {}
  const ctx = { agents: { get: () => agent }, sessions: { get: () => session }, get: () => undefined,
    connection: { fetch: { register: value => { if (value.path === EVALUATION_WAIT_PATH) ctx.route = value } } } }
  apply(ctx)
  const response = ctx.route.fetch(new Request('http://runtime/api/evaluation.wait?sessionId=root'))
  await new Promise(resolve => setTimeout(resolve, 35))
  agent = { session: { seq: 1 }, status: 'idle', whenIdle: async () => {} }
  const result = await response
  assert.equal(result.status, 200)
  assert.deepEqual(await result.json(), { session_id: 'root', settled: true })
})

test('子任务完成回报后必须再等根后续回合，不能用根首次idle提前返回', async () => {
  const child = deferred(), root = deferred()
  let idleCalls = 0, childCalls = 0, done = false
  const agent = { session: { seq: 7 }, status: 'idle', whenIdle: async () => { if (++idleCalls > 1) await root.promise } }
  const ctx = { agents: { get: () => agent }, get: () => ({ waitForTreeWork: async () => { if (++childCalls === 1) { await child.promise; return true } return false } }) }
  const waiting = waitForEvaluationTree(ctx, 'root', new AbortController().signal).then(() => { done = true })
  await Promise.resolve(); await Promise.resolve()
  assert.equal(done, false)
  agent.status = 'running'; agent.session.seq++
  child.resolve()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(done, false)
  assert.equal(idleCalls, 2)
  agent.status = 'idle'; agent.session.seq++
  root.resolve()
  await waiting
  assert.equal(done, true)
})

test('子任务查询期间根seq变化必须重查稳定边界，会话身份替换必须失败', async () => {
  let calls = 0
  const agent = { session: { seq: 1 }, status: 'idle', whenIdle: async () => {} }
  const ctx = { agents: { get: () => agent }, get: () => ({ waitForTreeWork: async () => { if (++calls === 1) agent.session.seq++; return false } }) }
  await waitForEvaluationTree(ctx, 'root', new AbortController().signal)
  assert.equal(calls, 2)
  const original = deferred(); let selected = agent
  agent.whenIdle = () => original.promise
  const wait = waitForEvaluationTree({ ...ctx, agents: { get: () => selected } }, 'root', new AbortController().signal)
  selected = { ...agent }; original.resolve()
  await assert.rejects(wait, /replaced/)
})

test('HTTP取消只停止等待，不取消业务Agent或伪造完成', async () => {
  const child = deferred(), controller = new AbortController()
  const agent = { session: { seq: 1 }, status: 'idle', whenIdle: async () => {} }
  const waiting = waitForEvaluationTree({ agents: { get: () => agent }, get: () => ({ waitForTreeWork: () => child.promise }) }, 'root', controller.signal)
  await Promise.resolve(); await Promise.resolve()
  controller.abort(new Error('request-cancelled'))
  await assert.rejects(waiting, /request-cancelled/)
  assert.equal(agent.status, 'idle')
  child.resolve(false)
})

test('原生等待入口只返回脱敏code/message/cause，不泄露额外env、headers或stack', async () => {
  let route
  const failure = Object.assign(new Error('native wait token=fixture-secret', { cause: Object.assign(new Error('Bearer cause-secret'), { code: 'E_CAUSE' }) }),
    { code: 'E_NATIVE_WAIT', env: { SECRET: 'extra-env-secret' }, headers: { Authorization: 'extra-header-secret' } })
  const agent = { status: 'idle', session: { seq: 1 }, whenIdle: async () => { throw failure } }
  const ctx = { agents: { get: () => agent }, get: () => undefined,
    connection: { fetch: { register: value => { if (value.path === EVALUATION_WAIT_PATH) route = value } } } }
  apply(ctx)
  assert.equal(route.path, '/api/evaluation.wait')
  assert.deepEqual(route.methods, ['GET'])
  assert.equal((await route.fetch(new Request('http://runtime/api/evaluation.wait'))).status, 400)
  const response = await route.fetch(new Request('http://runtime/api/evaluation.wait?sessionId=root'))
  assert.equal(response.status, 409)
  const value = await response.json()
  assert.equal(value.error.code, 'E_NATIVE_WAIT')
  assert.equal(value.error.cause.code, 'E_CAUSE')
  assert.match(value.error.message, /native wait/)
  assert.match(value.error.cause.message, /Bearer \[REDACTED\]/)
  assert.doesNotMatch(JSON.stringify(value), /fixture-secret|cause-secret|extra-env-secret|extra-header-secret|stack|headers|env/)
  assert.deepEqual(Object.keys(value.error).sort(), ['cause', 'code', 'message'])
})

test('工具就绪只核对同一 Agent 的已选注册，仍在发现时保持等待', async () => {
  const required = ['mcp__fixture__read_asset']
  const agent = {}
  const lookedUp = deferred()
  let route, ready = false, completed = false
  apply({
    agents: { get: id => id === 'root' ? agent : undefined },
    tools: { get: (name, scope) => {
      assert.equal(name, required[0])
      assert.equal(scope, agent)
      lookedUp.resolve()
      return ready ? {} : undefined
    } },
    connection: { fetch: { register: value => { if (value.path === EVALUATION_TOOLS_READY_PATH) route = value } } },
  })
  assert.deepEqual(route.methods, ['POST'])
  const request = (session_id, required_tools, signal) => new Request('http://runtime' + EVALUATION_TOOLS_READY_PATH,
    { method: 'POST', body: JSON.stringify({ session_id, required_tools }), signal })
  assert.equal((await route.fetch(request('root', ['read']))).status, 400)
  assert.equal((await route.fetch(request('absent', required))).status, 409)
  const check = route.fetch(request('root', required)).then(value => { completed = true; return value })
  await lookedUp.promise
  assert.equal(completed, false)
  ready = true
  const response = await check
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { session_id: 'root', ready: true })

  const controller = new AbortController()
  ready = false
  const pending = route.fetch(request('root', required, controller.signal))
  controller.abort(new Error('request-cancelled'))
  await assert.rejects(pending, /request-cancelled/)
})

test('工具等待客户端传递同一会话和已选名称，拒绝错配回执并保留超时原因', async t => {
  const connection = { baseUrl: 'http://runtime/private/', cookie: 'fixture' }
  const required = ['mcp__fixture__read_asset']
  const method = t.mock.method(globalThis, 'fetch', async (url, request) => {
    assert.equal(url.href, 'http://runtime/private/api/evaluation.tools-ready')
    assert.equal(request.headers.cookie, connection.cookie)
    assert.equal(request.method, 'POST')
    assert.deepEqual(JSON.parse(request.body), { session_id: 'root', required_tools: required })
    return Response.json({ session_id: 'other', ready: true })
  })
  await assert.rejects(waitForSessionTools(connection, 'root', required, 100), error =>
    error.error_code === 'evaluation-tools-wait-invalid')
  method.mock.mockImplementation(async () => Response.json({ error: 'evaluation-tools-timeout' }, { status: 408 }))
  await assert.rejects(waitForSessionTools(connection, 'root', required, 100), error =>
    error.error_code === 'evaluation-tools-timeout' && error.http_status === 408)
})

test('HTTP等待客户端把安全的原code/message/cause保留到运行诊断', async t => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({ error: {
    code: 'E_NATIVE_WAIT', message: 'native dependency unavailable token=fixture-secret',
    cause: { code: 'E_DEPENDENCY', message: 'Bearer cause-secret' }, env: { SECRET: 'extra-env-secret' },
  } }, { status: 409 }))
  await assert.rejects(waitForSessionTree({ baseUrl: 'http://runtime/' }, 'root', 500), error => {
    assert.equal(error.message, 'task-tree-wait-failed')
    assert.equal(error.error_code, 'E_NATIVE_WAIT')
    assert.equal(error.http_status, 409)
    assert.equal(error.runtime_diagnostic.cause.code, 'E_DEPENDENCY')
    assert.match(error.runtime_diagnostic.message, /native dependency unavailable/)
    assert.doesNotMatch(JSON.stringify(error.runtime_diagnostic), /fixture-secret|cause-secret|extra-env-secret|env/)
    return true
  })
})

test('原生命令的工具最终回执只归入单一目标会话，同步模型或并行命令证据不混入', () => {
  const hooks = new Map(), receipts = []
  const session = { header: { agentPreset: 'ledger' } }
  const other = { header: { agentPreset: 'reviewer' } }
  observeCommandTools({ on(name, handler) { hooks.set(name, handler) } }, 'ledger',
    (source, type, data) => receipts.push({ source, type, data }))
  const event = (s, type, data = {}) => hooks.get('session/event')(s, { type, data })
  const command = id => ({ commandId: id, source: { kind: 'user' } })
  const completed = (s = session) => hooks.get('tools/result')({ agent: { session: s }, callId: 'c1', name: 'read', arguments: {} },
    { isError: false, content: [{ type: 'text', text: '普通回执' }] })
  completed()
  event(other, 'command/run', command('different-session'))
  completed(other)
  event(session, 'command/run', command('first'))
  event(session, 'command/run', command('overlap'))
  completed()
  event(session, 'command/done', command('overlap'))
  event(session, 'turn/start')
  completed()
  event(session, 'turn/end')
  completed()
  event(session, 'command/done', command('first'))
  completed()
  assert.equal(receipts.length, 1)
  assert.equal(receipts[0].source, session)
  assert.equal(receipts[0].type, 'plugin:hep-evaluation/command-tool-result')
  assert.deepEqual(receipts[0].data, { command_id: 'first', call_id: 'c1', name: 'read',
    is_error: false, content: [{ type: 'text', text: '普通回执' }] })
})
