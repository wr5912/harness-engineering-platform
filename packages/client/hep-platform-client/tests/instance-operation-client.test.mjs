import assert from 'node:assert/strict'
import { getEventListeners } from 'node:events'
import test from 'node:test'
import { instanceOperation, instanceOperationId } from '../src/instances/operation-client.ts'

const target = { operation_id: 'cfa7fe96-7541-4cc0-8375-d2aad2b0049c', name: 'slow-agent', operation: 'create' }
const receipt = { name: target.name, operation: target.operation, ok: true, value: { port: 18500 } }
const record = (state, result) => ({ ...target, state, ...(result ? { result } : {}) })

test('创建只派发一次，丢失受理响应与查询断线后仍找回真实回执', async () => {
  const calls = [], messages = []
  let reads = 0
  const result = await instanceOperation(async (endpoint, payload) => {
    calls.push({ endpoint, payload })
    if (endpoint === 'start-operation') throw new Error('NetworkError when attempting to fetch resource.')
    if (++reads === 1) throw new Error('net::ERR_NETWORK_CHANGED')
    return reads === 2 ? record('running') : record('responded', receipt)
  }, target, { submit: target, intervalMs: 0, onProgress: message => messages.push(message) })
  assert.equal(result.ok, true)
  assert.equal(result.value.port, 18500)
  assert.equal(calls.filter(item => item.endpoint === 'start-operation').length, 1)
  assert.equal(calls.filter(item => item.endpoint === 'operation').length, 3)
  assert.ok(messages.some(message => /连接暂时中断/.test(message)))
})

test('刷新恢复只查询原操作，不根据已有实例伪造成功', async () => {
  const calls = []
  const result = await instanceOperation(async endpoint => {
    calls.push(endpoint)
    return record('unknown')
  }, target, { intervalMs: 0 })
  assert.deepEqual(calls, ['operation'])
  assert.equal(result.ok, false)
  assert.equal(result.status, 'unknown')
})

test('真实失败保留错误，回执目标不符保持未知', async () => {
  const failed = { ...receipt, ok: false, status: 'failed', error: { message: 'Docker 服务不可用' } }
  assert.equal((await instanceOperation(async () => record('responded', failed), target)).error.message, failed.error.message)
  const mismatch = await instanceOperation(async () => ({ ...record('responded', receipt), name: 'other' }), target)
  assert.equal(mismatch.status, 'unknown')
  assert.match(mismatch.error.message, /目标不一致/)
})

test('未查到受理、持续离线与页面离开均不重放写操作', async () => {
  for (const scenario of ['not_found', 'offline', 'left']) {
    const calls = []
    const controller = new AbortController()
    if (scenario === 'left') controller.abort()
    const result = await instanceOperation(async endpoint => {
      calls.push(endpoint)
      throw Object.assign(new Error('cannot read'), scenario === 'not_found' ? { code: 'not_found' } : {})
    }, target, { intervalMs: 0, signal: controller.signal })
    assert.equal(result.status, 'unknown')
    assert.equal(calls.includes('start-operation'), false)
    assert.ok(calls.length <= 5)
  }
})

test('受理明确拒绝返回失败，未联网环境也能生成有效请求标识', async () => {
  const result = await instanceOperation(async () => { throw Object.assign(new Error('实例已登记'), { code: 'invalid_request' }) }, target, { submit: target })
  assert.equal(result.status, 'failed')
  assert.match(instanceOperationId(), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
})

test('同一操作的受理回执无法核对时只读取原请求，读取失败保留未知', async () => {
  const calls = []
  const result = await instanceOperation(async (endpoint, payload) => {
    calls.push({ endpoint, payload })
    throw Object.assign(new Error('原操作回执无法读取'), { code: 'unknown' })
  }, target, { submit: target })
  assert.equal(result.status, 'unknown')
  assert.equal(result.operation_id, target.operation_id)
  assert.deepEqual(calls, [{ endpoint: 'start-operation', payload: target }, { endpoint: 'operation', payload: target }])
})

const hanging = () => new Promise(() => {})
const observerTurn = () => new Promise(resolve => setImmediate(resolve))

test('受理请求挂起时到期返回原操作的未知回执', { timeout: 1000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const calls = []
  const controller = new AbortController()
  const pending = instanceOperation((endpoint, payload) => {
    calls.push({ endpoint, payload })
    return hanging()
  }, target, { submit: target, timeoutMs: 25, signal: controller.signal })
  await observerTurn()
  t.mock.timers.tick(25)
  const result = await pending
  assert.equal(result.status, 'unknown')
  assert.equal(result.operation_id, target.operation_id)
  assert.match(result.error.message, /超时/)
  assert.deepEqual(calls, [{ endpoint: 'start-operation', payload: target }])
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
})

test('排队时单次查询挂起无法阻塞原操作的截止时间', { timeout: 1000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const calls = []
  const pending = instanceOperation((endpoint, payload) => {
    calls.push({ endpoint, payload })
    return endpoint === 'start-operation' ? Promise.resolve(record('queued')) : hanging()
  }, target, { submit: target, intervalMs: 0, timeoutMs: 50 })
  await observerTurn()
  t.mock.timers.tick(0)
  await observerTurn()
  t.mock.timers.tick(50)
  const result = await pending
  assert.equal(result.status, 'unknown')
  assert.equal(result.operation_id, target.operation_id)
  assert.match(result.error.message, /排队回执超时/)
  assert.deepEqual(calls, [{ endpoint: 'start-operation', payload: target }, { endpoint: 'operation', payload: target }])
})

test('轮询间隔长过剩余期限时到期结束，不发起下次查询', { timeout: 1000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const calls = []
  const pending = instanceOperation(async endpoint => {
    calls.push(endpoint)
    return record('running')
  }, target, { submit: target, intervalMs: 500, timeoutMs: 25 })
  await observerTurn()
  t.mock.timers.tick(25)
  const result = await pending
  assert.equal(result.status, 'unknown')
  assert.equal(result.operation_id, target.operation_id)
  assert.deepEqual(calls, ['start-operation'])
})

test('受理、查询或等待轮询时离页均保留未知回执并释放计时器和监听', { timeout: 1000 }, async t => {
  const timers = new Set()
  const nativeSetTimeout = setTimeout
  const nativeClearTimeout = clearTimeout
  t.mock.method(globalThis, 'setTimeout', (callback, delay) => {
    const timer = nativeSetTimeout(callback, delay)
    timers.add(timer)
    return timer
  })
  t.mock.method(globalThis, 'clearTimeout', timer => {
    timers.delete(timer)
    nativeClearTimeout(timer)
  })
  for (const stage of ['submit', 'query', 'interval']) {
    const controller = new AbortController()
    const calls = []
    let reached
    const ready = new Promise(resolve => { reached = resolve })
    const result = instanceOperation(endpoint => {
      calls.push(endpoint)
      if (stage === 'interval') return Promise.resolve(record('queued'))
      reached()
      return hanging()
    }, target, {
      ...(stage === 'query' ? {} : { submit: target }),
      intervalMs: 500,
      timeoutMs: 10_000,
      signal: controller.signal,
      onProgress: () => { if (stage === 'interval') reached() },
    })
    await ready
    await observerTurn()
    assert.equal(timers.size, stage === 'interval' ? 2 : 1)
    controller.abort()
    const receipt = await result
    assert.equal(receipt.status, 'unknown')
    assert.equal(receipt.operation_id, target.operation_id)
    assert.match(receipt.error.message, /页面已离开.*原回执/)
    assert.deepEqual(calls, [stage === 'query' ? 'operation' : 'start-operation'])
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
    assert.equal(timers.size, 0)
  }
})

test('操作从排队转入执行后获得完整的执行观察期限', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const states = []
  let reads = 0
  const result = instanceOperation(async endpoint => {
    if (endpoint === 'start-operation') return record('queued')
    return ++reads === 1 ? record('running') : record('responded', receipt)
  }, target, { submit: target, timeoutMs: 100, intervalMs: 70, onProgress: (_message, state) => states.push(state) })
  await observerTurn()
  t.mock.timers.tick(70)
  await observerTurn()
  t.mock.timers.tick(70)
  assert.equal((await result).ok, true)
  assert.deepEqual(states, ['queued', 'running'])
})
