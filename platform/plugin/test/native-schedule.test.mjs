import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { admitScheduledMessage, readScheduleConfirmation, registerCreatedSchedule, registrationFor, ScheduleConfirmationTimeout } from '../src/business-control/native-schedule.ts'

test('a task created by the native tool is registered only for its own session and stored prompt', async () => {
  const id = 'schedule-e66e81f0-2708-4d33-8d12-e7a30c61e122'
  const target = { kind: 'session', sessionId: 'session-owned' }
  const task = { id, status: 'active', prompt: 'Read one pending item', target,
    updatedAt: '2026-12-03T01:00:00.000Z', scheduledAt: '2026-12-03T01:01:00.000Z' }
  const schedule = { view: ({ id: requested }) => (assert.equal(requested, id), task) }
  const registrations = []
  const authority = (session, request) => { registrations.push([session, request]); return true }
  const register = (session, prompt) => registerCreatedSchedule(schedule, authority, session, id, prompt, AbortSignal.timeout(1000))
  assert.equal(await register('session-other', task.prompt), false)
  assert.equal(await register(target.sessionId, 'Altered prompt'), false)
  assert.equal(await register(target.sessionId, ` ${task.prompt} `), true)
  assert.deepEqual(registrations, [[target.sessionId, registrationFor(task, target.sessionId)]])
})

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
  task.id = 'schedule-e66e81f0-2708-4d33-8d12-e7a30c61e123'
  assert.equal(await invoke(batch([item])), undefined)
  task.id = id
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

test('送达回执匹配后只确认一次，超时不会授权或重发', async () => {
  const id = 'schedule-e66e81f0-2708-4d33-8d12-e7a30c61e122'
  const sessionId = 'session-owned', messageId = 'message-inbox'
  const scheduledAt = '2026-12-03T01:00:00.000Z', prompt = 'Read one pending item'
  const message = { id: messageId, source: { kind: 'schedule' }, content: [{ type: 'text', text:
    `[SCHEDULE REMINDER BATCH]\nThis is a scheduled message from the user\nreminders_json: ${JSON.stringify([
      { schedule_id: id, occurrence_at: scheduledAt, reminder_prompt: prompt },
    ])}` }] }
  const task = { id, status: 'active', prompt, target: { kind: 'session', sessionId },
    updatedAt: scheduledAt, scheduledAt, lastDelivery: { messageId, targetSessionId: sessionId, scheduledAt, deliveredAt: scheduledAt } }
  const schedule = { view: async () => task }
  for (const [result, expected] of [[true, undefined], [false, 'rejected'],
    [new ScheduleConfirmationTimeout(), 'confirmation_timeout'], [new Error('connection reset'), 'confirmation_unavailable']]) {
    const failures = []
    let requests = 0
    const authority = async () => { requests++; if (result instanceof Error) throw result; return result }
    assert.equal(await admitScheduledMessage(schedule, authority, sessionId, message, new AbortController().signal, reason => failures.push(reason)),
      expected === undefined ? prompt : undefined)
    assert.deepEqual(failures, expected === undefined ? [] : [expected])
    assert.equal(requests, 1)
  }
  const cancelled = new AbortController()
  const failures = []
  await assert.rejects(admitScheduledMessage({ view: async () => { cancelled.abort(); return task } },
    async () => assert.fail('取消后不得发起确认'), sessionId, message, cancelled.signal, reason => failures.push(reason)), { name: 'AbortError' })
  assert.deepEqual(failures, [])
})

test('原生投递可接收超过旧时限的 HTTP 回执，同时保留调用方取消', async t => {
  const calls = []
  const server = createServer((req, res) => {
    calls.push(req.url)
    res.writeHead(200, { 'content-type': 'application/json' })
    res.flushHeaders()
    const timer = setTimeout(() => res.end('{"confirmed":true}'), 2700)
    res.once('close', () => clearTimeout(timer))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)) })
  const read = path => async signal => (await fetch(`http://127.0.0.1:${server.address().port}/${path}`, { method: 'POST', signal })).json()
  const signal = new AbortController().signal
  const limited = readScheduleConfirmation('check', signal, read('check'))
  const admitted = readScheduleConfirmation('admit', signal, read('admit'))
  const controller = new AbortController()
  const cancelled = readScheduleConfirmation('admit', controller.signal, read('cancelled'))
  const cancelledCheck = assert.rejects(cancelled, { name: 'AbortError' })
  await delay(35)
  controller.abort()
  await Promise.all([
    cancelledCheck,
    assert.rejects(limited, ScheduleConfirmationTimeout),
    admitted.then(reply => assert.deepEqual(reply, { confirmed: true })),
  ])
  assert.equal(calls.filter(path => path === '/admit').length, 1)
  assert.equal(calls.filter(path => path === '/check').length, 1)
  assert.ok(calls.filter(path => path === '/cancelled').length <= 1)
})
