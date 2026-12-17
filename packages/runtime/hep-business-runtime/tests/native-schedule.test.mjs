import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { admitScheduledMessage, registerCreatedSchedule, registrationFor } from '../src/native-schedule.ts'
import { intervalScheduleTool } from '../src/interval-schedule.ts'

test('固定间隔只在当前主会话按原生相对时间创建一次', async () => {
  const created = []
  const result = { id: 'fixture-schedule', kind: 'every', title: '定时核对', scheduledAt: '2026-12-14T12:03:00Z', everySeconds: 180, status: 'active' }
  const tool = intervalScheduleTool({ async create(request, actor, signal) { created.push({ request, actor, signal }); return result } })
  const session = { id: 'session-owned', header: { origin: 'user', delegationDepth: 0 } }
  const signal = AbortSignal.timeout(1000)
  const input = { title: result.title, prompt: '核对已保存的台账条目', interval_minutes: 3 }
  await assert.rejects(tool.execute({ ...input, interval_minutes: 1.5 }, { agent: { session }, signal }), /有效的整数间隔/)
  await assert.rejects(tool.execute(input, { agent: { session: { ...session, header: { origin: 'subagent' } } }, signal }), /主会话/)
  assert.equal(created.length, 0)
  assert.deepEqual(await tool.execute(input, { agent: { session }, signal }), result)
  assert.deepEqual(created, [{ request: { title: input.title, prompt: input.prompt, timing: { kind: 'every', every_seconds: 180 },
    target: { kind: 'session', sessionId: session.id } }, actor: session.id, signal }])
})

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

test('批量日程等待全部原生投递回执，然后按同一消息一次提交', async () => {
  const sessionId = 'session-owned'
  const messageId = 'native-batch'
  const scheduledAt = '2026-12-03T01:00:00.000Z'
  const target = { kind: 'session', sessionId }
  const ids = ['schedule-e66e81f0-2708-4d33-8d12-e7a30c61e122', 'schedule-e66e81f0-2708-4d33-8d12-e7a30c61e123']
  const reminders = ids.map((id, index) => ({ schedule_id: id, occurrence_at: scheduledAt, reminder_prompt: 'Reminder ' + index }))
  const text = '[SCHEDULE REMINDER BATCH]\nThis is a scheduled message from the user\nreminders_json: ' + JSON.stringify(reminders)
  const message = { id: messageId, source: { kind: 'schedule' }, content: [{ type: 'text', text }] }
  let secondViews = 0
  let targetSessionId = 'other-session'
  const schedule = { async view({ id }) {
    const item = reminders.find(reminder => reminder.schedule_id === id)
    const pending = id === ids[1] && ++secondViews === 1
    return { id, status: 'ended', prompt: item.reminder_prompt, target, updatedAt: scheduledAt, scheduledAt,
      lastDelivery: pending ? undefined : { messageId, targetSessionId: id === ids[1] ? targetSessionId : sessionId,
        scheduledAt, deliveredAt: scheduledAt } }
  } }
  const requests = []
  const authority = async (session, request) => {
    assert.equal(session, sessionId)
    requests.push(request)
    return requests.length === 1
  }
  const invoke = () => admitScheduledMessage(schedule, authority, sessionId, message, AbortSignal.timeout(1500))
  assert.equal(await invoke(), undefined)
  assert.deepEqual(requests, [])
  targetSessionId = sessionId
  secondViews = 0
  assert.equal(await invoke(), text)
  assert.equal(secondViews, 2)
  assert.equal(requests[0].kind, 'admit-batch')
  assert.equal(requests[0].messageId, messageId)
  assert.deepEqual(requests[0].occurrences.map(item => item.taskId), ids)
  assert.equal(await invoke(), undefined)
})
