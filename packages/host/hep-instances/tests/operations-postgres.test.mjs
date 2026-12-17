import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { createPostgresInstanceOperationStore } from '../src/operations.ts'
import { operationDirectory } from './fixtures/operation-directory.mjs'

const request = { name: 'fixture', operation: 'stop' }
const receipt = { ...request, ok: true, value: { token: 'local-fixture-value' } }
const workspace = 'workspace-operation-test'
const time = new Date().toISOString()

function fixture(t) {
  const root = operationDirectory(t, 'hep-instance-receipts-')
  writeFileSync(join(root, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: workspace }))
  const history = join(root, '.hep/state/instance-operations'), rows = new Map(), failures = new Set()
  const outage = phase => { if (failures.has(phase)) throw new Error('合成数据库断连') }
  const repository = {
    async read(id) { outage('read'); return rows.get(id) },
    async adopt(items) { for (const item of items) if (!rows.has(item.operation_id)) rows.set(item.operation_id, item) },
    async accept(key) {
      const existing = rows.get(key.operation_id)
      if (existing) return { accepted: false, record: existing }
      const record = { ...key, workspace_id: workspace, state: 'queued', created_at: time, updated_at: time }
      rows.set(key.operation_id, record)
      outage('accept')
      return { accepted: true, record }
    },
    async claim(id, attempt) {
      const saved = rows.get(id)
      if (saved?.state !== 'queued') return false
      rows.set(id, { ...saved, attempt, state: 'running' })
      outage('claim')
      return true
    },
    async finish(id, attempt, outcome) {
      const saved = rows.get(id)
      if (saved?.state !== 'running' || saved.attempt !== attempt) return false
      outage('before-finish')
      rows.set(id, { ...saved, ...outcome })
      outage('after-finish')
      return true
    },
  }
  const service = () => createPostgresInstanceOperationStore(root, () => repository, value => ({ ...value, value: '<redacted>' }))
  const legacy = (id, state) => {
    mkdirSync(history, { recursive: true })
    writeFileSync(join(history, `${id}.json`), JSON.stringify({ ...request, operation_id: id, workspace_id: workspace,
      request_sha256: 'a'.repeat(64), state, created_at: time, updated_at: time, ...(state === 'responded' ? { result: receipt } : {}) }))
  }
  return { service, rows, failures, history, legacy }
}

test('PostgreSQL 模式同一请求只派发一次，换参数冲突并原 ID 跨处理器回读', async t => {
  const f = fixture(t), id = randomUUID(), a = f.service(), b = f.service()
  let dispatches = 0
  const run = async () => { dispatches++; return receipt }
  const values = await Promise.all([a.run(id, request, run), b.run(id, request, run)])
  for (const value of values) assert.deepEqual(value, { ...receipt, operation_id: id, value: '<redacted>' })
  assert.equal(dispatches, 1)
  assert.equal((await b.read(id, request)).state, 'responded')
  await assert.rejects(b.start(id, { ...request, expected_state: 'running' }, run), { code: 'operation_conflict' })
  await assert.rejects(b.read(id, { ...request, name: 'other' }), { code: 'invalid_request' })
  assert.equal(existsSync(f.history), false)
})

test('受理、领取、终态分别断连时保留原 ID，并拒绝重复派发', async t => {
  const f = fixture(t), source = f.service()
  let dispatches = 0
  const run = async () => { dispatches++; return receipt }
  for (const phase of ['accept', 'claim', 'before-finish', 'after-finish']) {
    const id = randomUUID()
    f.failures.add(phase)
    assert.equal((await source.run(id, request, run)).status, 'unknown', phase)
    f.failures.delete(phase)
    const count = dispatches
    for (const recovered of [await f.service().read(id, request), await f.service().start(id, request, run)]) {
      assert.equal(recovered.operation_id, id)
      assert.equal(recovered.state, phase === 'accept' ? 'queued' : phase === 'after-finish' ? 'responded' : 'unknown')
    }
    assert.equal(dispatches, count, phase)
  }
  assert.equal(dispatches, 2)
  f.failures.add('read')
  await assert.rejects(source.read(randomUUID(), request), { code: 'postgres_unavailable' })
  assert.equal(existsSync(f.history), false)
})

test('终态旧回执只作为保留历史进入 PostgreSQL，在途旧操作阻止新派发', async t => {
  const f = fixture(t), pending = randomUUID(), complete = randomUUID()
  const store = f.service()
  f.legacy(pending, 'running')
  const run = async () => { throw new Error('不能在切换失败时派发') }
  await assert.rejects(store.start(randomUUID(), request, run), { code: 'operation_cutover_blocked' })
  assert.equal(f.rows.size, 0)
  f.legacy(pending, 'unknown')
  f.legacy(complete, 'responded')
  const imported = await store.read(complete, request)
  assert.deepEqual(imported.result, { ...receipt, value: '<redacted>' })
  assert.equal((await store.read(pending, request)).state, 'unknown')
  assert.equal(f.rows.size, 2)
  f.failures.add('read')
  await assert.rejects(store.read(complete, request), { code: 'postgres_unavailable' })
})
