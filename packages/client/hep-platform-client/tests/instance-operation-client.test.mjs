import assert from 'node:assert/strict'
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
