import assert from 'node:assert/strict'
import test from 'node:test'
import { FeedbackCaptureError, feedbackSelectionRequest } from '@harness-engineering-platform/hep-business-feedback/evidence'
import { projectFeedbackSelection } from '../src/evidence.ts'
import { apply, inject } from '../src/index.ts'

test('反馈插件只从宿主授权的 Session 获取原生证据', async () => {
  const message = (id, kind, value) => ({ id, source: { kind }, content: [{ type: 'text', text: value }] })
  const events = [
    { type: 'turn/start', seq: 1, data: { turn: 1 } },
    { type: 'user/message', seq: 2, surfaceOp: 'append', data: message('prompt', 'user', '示例输入') },
    { type: 'assistant/message', seq: 3, surfaceOp: 'append', data: { turn: 1, message: message('reply', 'model', '示例答复') } },
    { type: 'turn/end', seq: 4, data: { turn: 1, reason: { kind: 'completed' } } },
  ]
  const source = {
    businessRuntime: { redactEvidence: value => value, withReadableSession(id, execute) {
      assert.equal(id, 'owned-session')
      return execute()
    } },
    sessionPersistence: { async open(id, mode) {
      assert.equal(id, 'owned-session'); assert.equal(mode, 'read')
      return { inheritedEventCount: 0, async read() { return { events } }, async close() {} }
    } },
    messageFeedback: { async list() { return { ok: true, value: { items: [] } } } },
  }
  let service
  apply({ get: name => source[name], provide(name, value) { assert.equal(name, 'businessFeedback'); service = value } })
  assert.deepEqual(inject, ['businessRuntime'])
  const signal = new AbortController().signal
  const denied = await service.capture(JSON.stringify({ session_id: '../untrusted', message_id: 'reply' }), signal)
  assert.equal(denied.status, 400)
  const response = await service.capture(JSON.stringify({ session_id: 'owned-session', message_id: 'reply' }), signal)
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.equal((await response.json()).turns[0].replies[0].text, '示例答复')
  events.at(-1).data.reason = { kind: 'interrupted' }
  assert.equal((await service.capture(JSON.stringify({ session_id: 'owned-session', message_id: 'reply' }), signal)).status, 404)
})

test('公开反馈合同校验选轮和确认字段，原生取证使用同一异常类型', () => {
  const preview = { session_id: 'fixture-session', message_id: 'fixture-reply' }
  const confirmation = { native_version: 'fixture-version', expected_selection_sha256: 'sha256:' + 'a'.repeat(64),
    user_resolution: 'resolved' }
  assert.equal(feedbackSelectionRequest(preview).turn_count, 1)
  assert.deepEqual(feedbackSelectionRequest({ ...preview, turn_count: 20, ...confirmation }),
    { ...preview, turn_count: 20, ...confirmation })
  const invalid = [
    { turn_count: 0 }, { turn_count: 21 }, { turn_count: 1.5 }, { agent_id: 'unselected' },
    { native_version: confirmation.native_version }, { expected_selection_sha256: confirmation.expected_selection_sha256 },
    { ...confirmation, user_resolution: 'unknown' },
  ]
  for (const fields of invalid) {
    assert.throws(() => feedbackSelectionRequest({ ...preview, ...fields }), error =>
      error instanceof FeedbackCaptureError && error.status === 400)
  }
  assert.throws(() => projectFeedbackSelection(text => text, [], preview.message_id, 1), error =>
    error instanceof FeedbackCaptureError && error.status === 404)
})
