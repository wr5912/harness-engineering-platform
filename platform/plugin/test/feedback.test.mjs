import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createFeedbackHandler } from '../src/evaluation/feedback.ts'

const digest = 'sha256:' + 'a'.repeat(64)
const base = {
  idempotency_key: 'native-001', agent_id: 'security-operations-expert', source_id: 'business:security-operations-expert', source_digest: digest,
  instance_id: 'security-operations-expert-1', runtime_generation: 'generation-1', session_id: 'session-1', message_id: 'message-1',
  selected_turn_ids: ['message-1'], rating: 'negative', category: 'incorrect', note: '需要人工复核', native_version: 'version-1',
  native_created_at: 1732500000000, native_updated_at: 1732500001000,
}

function repository() {
  const rows = new Map()
  return {
    rows,
    async receive(input) {
      const prior = [...rows.values()].find(row => row.idempotency_key === input.idempotency_key)
      if (prior) {
        assert.deepEqual({ ...prior, id: undefined, state: undefined, created_at: undefined, updated_at: undefined },
          { ...input, id: undefined, state: undefined, created_at: undefined, updated_at: undefined })
        return { status: 'duplicate', feedback: prior }
      }
      const now = new Date().toISOString()
      const feedback = { ...input, id: 'feedback-00000000-0000-4000-8000-000000000001', state: 'received', created_at: now, updated_at: now }
      rows.set(feedback.id, feedback)
      return { status: 'received', feedback }
    },
    async get(id) { return rows.get(id) },
    async markPendingReview(id) { const row = rows.get(id); if (row?.state === 'received') row.state = 'pending-review'; return row },
    async list(filter = {}) { return [...rows.values()].filter(row => (!filter.agent_id || row.agent_id === filter.agent_id) && (!filter.instance_id || row.instance_id === filter.instance_id) && (!filter.state || row.state === filter.state)) },
  }
}

function call(handler, endpoint, payload) {
  return handler(endpoint, payload, new AbortController().signal, { principal: { kind: 'owner' } })
}

test('原生反馈记录进入 received，重复提交保持幂等且不追加记录', async () => {
  const store = repository()
  const handler = createFeedbackHandler(mkdtempSync(join(tmpdir(), 'feedback-handler-')), store)
  const first = await call(handler, 'feedback/receive', base)
  assert.equal(first.ok, true)
  assert.equal(first.value.status, 'received')
  assert.equal(first.value.feedback.state, 'received')
  const duplicate = await call(handler, 'feedback/receive', base)
  assert.equal(duplicate.ok, true)
  assert.equal(duplicate.value.status, 'duplicate')
  assert.equal(store.rows.size, 1)
  const listed = await call(handler, 'feedback/list', { state: 'received' })
  assert.equal(listed.ok, true)
  assert.equal(listed.value.items.length, 1)
})

test('复用幂等键但内容不同返回冲突，不覆盖原始事实', async () => {
  const rows = new Map()
  const store = {
    async receive(input) {
      const prior = [...rows.values()].find(row => row.idempotency_key === input.idempotency_key)
      if (prior) {
        const same = JSON.stringify({ ...prior, id: undefined, state: undefined, created_at: undefined, updated_at: undefined }) === JSON.stringify({ ...input, id: undefined, state: undefined, created_at: undefined, updated_at: undefined })
        if (!same) throw Object.assign(new Error('幂等键冲突'), { code: 'feedback_idempotency_conflict' })
        return { status: 'duplicate', feedback: prior }
      }
      const feedback = { ...input, id: 'feedback-00000000-0000-4000-8000-000000000002', state: 'received', created_at: new Date().toISOString(), updated_at: new Date().toISOString() }
      rows.set(feedback.id, feedback)
      return { status: 'received', feedback }
    },
    async get(id) { return rows.get(id) },
    async markPendingReview(id) { const row = rows.get(id); if (row?.state === 'received') row.state = 'pending-review'; return row },
    async list() { return [...rows.values()] },
  }
  const handler = createFeedbackHandler(mkdtempSync(join(tmpdir(), 'feedback-conflict-')), store)
  assert.equal((await call(handler, 'feedback/receive', base)).ok, true)
  const conflict = await call(handler, 'feedback/receive', { ...base, rating: 'positive' })
  assert.equal(conflict.ok, false)
  assert.equal(conflict.error.code, 'feedback_idempotency_conflict')
  assert.equal(rows.size, 1)
})

test('候选预览只投影 pending-review，不写入 evaluation.md', async () => {
  const root = mkdtempSync(join(tmpdir(), 'feedback-preview-'))
  const evaluation = join(root, 'evaluation.md')
  writeFileSync(evaluation, '# existing')
  const store = repository()
  const handler = createFeedbackHandler(root, store)
  const created = await call(handler, 'feedback/receive', base)
  const feedbackId = created.value.feedback.id
  const preview = await call(handler, 'feedback/candidate-preview', { feedback_id: feedbackId })
  assert.equal(preview.ok, true)
  assert.equal(preview.value.candidate.state, 'pending-review')
  assert.equal(preview.value.feedback_state, 'received')
  assert.equal(preview.value.write_requires_existing_case_flow, true)
  assert.equal(readFileSync(evaluation, 'utf8'), '# existing')
})

test('反馈可显式转入 pending-review，候选预览仍不写入正式用例', async () => {
  const store = repository()
  const handler = createFeedbackHandler(mkdtempSync(join(tmpdir(), 'feedback-review-')), store)
  const created = await call(handler, 'feedback/receive', { ...base, idempotency_key: 'native-review' })
  const moved = await call(handler, 'feedback/mark-pending-review', { feedback_id: created.value.feedback.id })
  assert.equal(moved.ok, true)
  assert.equal(moved.value.feedback.state, 'pending-review')
  const listed = await call(handler, 'feedback/list', { state: 'pending-review' })
  assert.equal(listed.ok, true)
  assert.equal(listed.value.items.length, 1)
})

test('非法原生字段在持久化前拒绝', async () => {
  const handler = createFeedbackHandler(mkdtempSync(join(tmpdir(), 'feedback-invalid-')), repository())
  for (const payload of [
    { ...base, rating: 'unknown' },
    { ...base, source_digest: 'bad' },
    { ...base, selected_turn_ids: [] },
    { ...base, note: ' '.repeat(8193) },
    { ...base, note: '字'.repeat(4097) },
    { ...base, idempotency_key: 'contains space' },
  ]) {
    const response = await call(handler, 'feedback/receive', payload)
    assert.equal(response.ok, false)
    assert.equal(response.error.code, 'invalid_request')
  }
})
