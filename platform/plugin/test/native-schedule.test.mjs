import assert from 'node:assert/strict'
import test from 'node:test'
import { admitScheduledMessage, registrationFor } from '../src/business-control/native-schedule.ts'

test('native schedule admission uses the stored prompt and exact session delivery receipt', async () => {
  const id = 'schedule-e66e81f0-2708-4d33-8d12-e7a30c61e122'
  const sessionId = 'session-owned', messageId = 'message-inbox'
  const scheduledAt = '2026-12-03T01:00:00.000Z', nextAt = '2026-12-03T01:01:00.000Z'
  const prompt = 'Read one pending item'
  const task = { id, status: 'active', prompt, target: { kind: 'session', sessionId },
    updatedAt: scheduledAt, scheduledAt: nextAt,
    lastDelivery: { messageId, targetSessionId: sessionId, scheduledAt, deliveredAt: scheduledAt } }
  const schedule = { view: ({ id: requested }) => (assert.equal(requested, id), task) }
  const requests = []
  const authority = (target, request) => {
    assert.equal(target, sessionId)
    requests.push(request)
    return requests.length === 1
  }
  const frame = 'This is a scheduled message from the user'
  const item = { schedule_id: id, occurrence_at: scheduledAt, reminder_prompt: prompt }
  const batch = items => `[SCHEDULE REMINDER BATCH]\n${frame}\nreminders_json: ${JSON.stringify(items)}`
  const invoke = (text, kind = 'schedule') => admitScheduledMessage(schedule, authority, sessionId,
    { id: messageId, source: { kind }, content: [{ type: 'text', text }] }, new AbortController().signal)
  assert.equal(await invoke(batch([item]), 'user'), undefined)
  assert.equal(await invoke(batch([item, item])), undefined)
  assert.equal(await invoke(batch([{ ...item, reminder_prompt: 'changed' }])), undefined)
  assert.equal(await invoke(batch([{ ...item, occurrence_at: nextAt }])), undefined)
  assert.equal(requests.length, 0)
  assert.equal(await invoke(batch([item])), prompt)
  assert.equal(requests[0].promptDigest, registrationFor(task, sessionId).promptDigest)
  assert.deepEqual(requests[0], { kind: 'admit', taskId: id, revision: scheduledAt,
    nextAt, occurrenceAt: scheduledAt, deliveredAt: scheduledAt, messageId, promptDigest: requests[0].promptDigest })
  assert.equal(await invoke(batch([item])), undefined)
  const single = `[SCHEDULE REMINDER]\n${frame}\nschedule_id_json: "${id}"\noccurrence_at: ${scheduledAt}\nreminder_prompt_json: "${prompt}"`
  assert.equal(await invoke(single), undefined)
  assert.equal(requests.length, 3)
})
