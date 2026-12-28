import assert from 'node:assert/strict'
import test from 'node:test'
import { apply, waitForEvaluationTree, waitForSessionTree } from './evaluation-wait.mts'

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
    connection: { fetch: { register: value => { ctx.route = value } } } }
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
    connection: { fetch: { register: value => { route = value } } } }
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
