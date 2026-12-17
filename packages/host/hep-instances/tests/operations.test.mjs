import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import fs, { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { dirname, join, relative } from 'node:path'
import test from 'node:test'
import { workspaceIdentity } from '@harness-engineering-platform/hep-context/workspace'
import { createInstanceOperationStore } from '../src/operations.ts'
import { operationDirectory } from './fixtures/operation-directory.mjs'

function fixture(t) {
  const root = operationDirectory(t, 'hep-instance-operations-')
  return { root, target: { name: 'example-one', operation: 'create' },
    request: { name: 'example-one', operation: 'create', source: 'business:example', port: 18500 },
    file: id => join(root, '.hep/state/instance-operations', `${id}.json`) }
}
const settle = () => new Promise(resolve => setImmediate(resolve))
function deferred() {
  let resolve, reject
  const promise = new Promise((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

test('受理先落盘且立即返回，丢失受理响应后按原操作查询实际成功回执', async t => {
  const f = fixture(t), store = createInstanceOperationStore(f.root), id = randomUUID(), work = deferred()
  let calls = 0
  const accepted = store.start(id, f.request, () => { calls++; return work.promise })
  assert.equal(accepted.state, 'queued')
  assert.equal(calls, 0, 'HTTP 受理不等待或提前执行生命周期命令')
  assert.equal(JSON.parse(readFileSync(f.file(id))).state, 'queued')
  assert.equal(accepted.request_sha256, undefined)
  assert.equal(store.read(id, f.target).state, 'queued')
  await settle()
  assert.equal(calls, 1)
  assert.equal(store.read(id, f.target).state, 'running')
  const result = { ...f.target, ok: true, requested_source_id: 'business:example', value: { value: { port: 18500 } } }
  work.resolve(result)
  await settle()
  assert.equal(store.read(id, f.target).state, 'responded')
  assert.deepEqual(store.read(id, f.target).result, result)
  assert.equal(calls, 1)
  assert.equal(JSON.parse(readFileSync(f.file(id))).source, undefined, '不重复保存原请求内容')
})

test('并发重复受理与不同 handler 共用活动状态，同一 ID 参数变化不再次派发', async t => {
  const f = fixture(t), store = createInstanceOperationStore(f.root), other = createInstanceOperationStore(f.root)
  const id = randomUUID(), work = deferred()
  let calls = 0
  const run = () => { calls++; return work.promise }
  store.start(id, f.request, run)
  assert.equal(other.start(id, { port: 18500, source: 'business:example', operation: 'create', name: 'example-one' }, run).state, 'queued')
  assert.equal(other.read(id, f.target).state, 'queued')
  assert.throws(() => other.start(id, { ...f.request, port: 18501 }, run), error => error.code === 'operation_conflict')
  await settle()
  assert.equal(calls, 1)
  work.resolve({ ...f.target, ok: true })
  await settle()
  assert.equal(other.start(id, f.request, run).state, 'responded')
  assert.equal(calls, 1)
})

test('命令失败和结果未知均保留真实终态回执，不把 responded 写成成功', async t => {
  const f = fixture(t), store = createInstanceOperationStore(f.root)
  for (const status of ['failed', 'unknown']) {
    const id = randomUUID(), result = { ...f.target, ok: false, status, error: { code: 'operation_failed', message: `${status} actual detail` } }
    store.start(id, f.request, async () => result)
    await settle()
    const saved = store.read(id, f.target)
    assert.equal(saved.state, 'responded')
    assert.deepEqual(saved.result, result)
  }
})

test('创建、直接调用与重载共用宿主锁的排队顺序，失败后继续派发', async t => {
  const f = fixture(t), store = createInstanceOperationStore(f.root)
  const other = createInstanceOperationStore(fixture(t).root)
  const first = { name: 'example-one', operation: 'create' }
  const second = { name: 'example-two', operation: 'reload' }
  const firstId = randomUUID(), secondId = randomUUID(), work = deferred()
  const calls = []
  assert.equal(store.start(firstId, first, () => { calls.push(first.name); return work.promise }).state, 'queued')
  const direct = other.enqueue(async () => {
    assert.equal(store.read(firstId, first).result.status, 'unknown')
    calls.push('direct')
    throw new Error('direct operation failed')
  })
  const finished = assert.rejects(direct, /direct operation failed/)
  assert.equal(store.start(secondId, second, async () => {
    calls.push(second.name)
    return { ...second, ok: true }
  }).state, 'queued')
  await settle()
  assert.deepEqual(calls, [first.name])
  assert.equal(store.read(firstId, first).state, 'running')
  assert.equal(JSON.parse(readFileSync(f.file(secondId))).state, 'queued')
  work.resolve({ ...first, ok: false, status: 'unknown' })
  await finished
  await settle()
  assert.deepEqual(calls, [first.name, 'direct', second.name])
  assert.equal(store.read(secondId, second).result.ok, true)
})

test('重启遗留的排队回执表示未派发，原 ID 不会补派发', async t => {
  const f = fixture(t), store = createInstanceOperationStore(f.root), id = randomUUID()
  const request = { name: 'example-one', operation: 'start' }
  store.start(id, request, async () => ({ ...request, ok: true }))
  await settle()
  const { result, ...saved } = JSON.parse(readFileSync(f.file(id), 'utf8'))
  writeFileSync(f.file(id), JSON.stringify({ ...saved, state: 'queued' }))
  assert.equal(store.read(id, request).result.status, 'not_dispatched')
  let dispatched = false
  assert.equal(store.start(id, request, async () => { dispatched = true }).result.status, 'not_dispatched')
  await settle()
  assert.equal(dispatched, false)
})

test('异常和服务重建遗留 running 如实返回 unknown，原 ID 不自动重跑', async t => {
  const f = fixture(t), store = createInstanceOperationStore(f.root), id = randomUUID()
  store.start(id, f.request, async () => { throw new Error('private secret should not persist') })
  await settle()
  assert.equal(store.read(id, f.target).state, 'unknown')
  assert.equal(readFileSync(f.file(id), 'utf8').includes('private secret'), false)
  const saved = JSON.parse(readFileSync(f.file(id), 'utf8'))
  writeFileSync(f.file(id), JSON.stringify({ ...saved, state: 'running' }))
  const rebuilt = createInstanceOperationStore(f.root)
  assert.equal(rebuilt.read(id, f.target).state, 'unknown')
  let calls = 0
  assert.equal(rebuilt.start(id, f.request, async () => { calls++; return { ...f.target, ok: true } }).state, 'unknown')
  await settle()
  assert.equal(calls, 0)
})

test('外部命令返回后保存终态失败，查询原 ID 只返回未知并回收残留的临时文件', async t => {
  const f = fixture(t), store = createInstanceOperationStore(f.root), id = randomUUID(), path = f.file(id)
  const rename = fs.renameSync
  const fault = t.mock.method(fs, 'renameSync', (source, target) => {
    if (target === path) {
      assert.match(relative(f.root, source), /^\.tmp\/work\//u)
      if (JSON.parse(readFileSync(source, 'utf8')).state === 'responded') throw new Error('final receipt write failed')
    }
    return rename(source, target)
  })
  syncBuiltinESMExports()
  t.after(() => { fault.mock.restore(); syncBuiltinESMExports() })
  let effects = 0
  const run = async () => { effects++; return { ...f.target, ok: true } }
  store.start(id, f.request, run)
  await settle()
  const restored = createInstanceOperationStore(f.root)
  const original = restored.read(id, f.target)
  assert.equal(original.state, 'unknown')
  assert.equal(original.result, undefined)
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).result, undefined)
  assert.deepEqual(restored.start(id, f.request, run), original)
  assert.deepEqual(readdirSync(dirname(path)), [`${id}.json`])
  assert.deepEqual(readdirSync(join(f.root, '.tmp/work')), [])
  assert.equal(effects, 1)
})

test('回执路径读取失败视为未知，缺少结果的终态也不能确认', async t => {
  const f = fixture(t), store = createInstanceOperationStore(f.root), id = randomUUID(), path = f.file(id)
  mkdirSync(dirname(dirname(path)), { recursive: true })
  writeFileSync(dirname(path), 'unreadable receipt directory')
  assert.throws(() => store.read(id, f.target), { code: 'unknown' })
  rmSync(dirname(path))
  store.start(id, f.request, async () => ({ ...f.target, ok: true }))
  await settle()
  const { result, ...saved } = JSON.parse(readFileSync(path, 'utf8'))
  writeFileSync(path, JSON.stringify(saved))
  assert.equal(store.read(id, f.target).state, 'unknown')
  writeFileSync(path, JSON.stringify({ ...saved, state: 'unknown', result }))
  assert.equal(store.read(id, f.target).result, undefined)
})

test('回执查询核对工作区、目标与 UUID，缺失与损坏分开报告且不派发', async t => {
  const f = fixture(t), store = createInstanceOperationStore(f.root), id = randomUUID()
  assert.equal(store.read(id, f.target), undefined)
  assert.throws(() => store.read('../outside', f.target), error => error.code === 'invalid_request')
  assert.equal(existsSync(f.file(id)), false)
  store.start(id, f.request, async () => ({ ...f.target, ok: true }))
  await settle()
  assert.throws(() => store.read(id, { ...f.target, name: 'another-one' }), error => error.code === 'invalid_request')
  assert.throws(() => store.read(id, { ...f.target, operation: 'delete' }), error => error.code === 'invalid_request')
  const saved = JSON.parse(readFileSync(f.file(id), 'utf8'))
  writeFileSync(f.file(id), JSON.stringify({ ...saved, workspace_id: 'workspace-another' }))
  assert.throws(() => store.read(id, f.target), error => error.code === 'unknown')
  writeFileSync(f.file(id), '{incomplete')
  assert.throws(() => store.read(id, f.target), error => error.code === 'unknown')
})

test('持久回执使用调用方脱敏结果且不保存原模型连接或环境', async t => {
  const f = fixture(t), store = createInstanceOperationStore(f.root, result => ({ ...result, value: { log: '<redacted>' } })), id = randomUUID()
  store.start(id, f.request, async () => ({ ...f.target, ok: true, value: { log: 'credential-value' } }))
  await settle()
  assert.equal(readFileSync(f.file(id), 'utf8').includes('credential-value'), false)
  assert.equal(store.read(id, f.target).result.value.log, '<redacted>')
  assert.equal(store.read(id, f.target).workspace_id, workspaceIdentity(f.root).id)
})
