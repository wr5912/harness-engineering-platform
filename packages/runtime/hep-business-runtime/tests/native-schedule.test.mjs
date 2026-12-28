import assert from 'node:assert/strict'
import test from 'node:test'
import { admitScheduledMessage, confirmSchedule, scheduleVersion, writeNativeSchedule } from '../src/native-schedule.ts'
import { intervalScheduleTool } from '../src/interval-schedule.ts'

test('固定间隔只在当前主会话按原生相对时间创建一次', async () => {
  const created = []
  const result = { id: 'fixture-schedule', kind: 'every', title: '定时核对', prompt: '核对已保存的台账条目',
    updatedAt: '2026-12-14T12:00:00Z', scheduledAt: '2026-12-14T12:03:00Z', everySeconds: 180,
    status: 'active', target: { kind: 'session', sessionId: 'session-owned' } }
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

test('原生已保存后只回查一次，且只暂停尚未执行的同一版本', async () => {
  const id = 'schedule-e66e81f0-2708-4d33-8d12-e7a30c61e122'
  const target = { kind: 'session', sessionId: 'session-owned' }
  const task = { id, kind: 'every', everySeconds: 60, title: '核对台账', status: 'active', prompt: 'Read one pending item', target,
    updatedAt: new Date().toISOString(), scheduledAt: new Date(Date.now() + 60000).toISOString() }
  const version = scheduleVersion(task, target.sessionId)
  assert.equal(scheduleVersion(task, 'session-other'), undefined)
  assert.notEqual(scheduleVersion({ ...task, everySeconds: 120 }, target.sessionId).ruleDigest, version.ruleDigest)
  const cases = [
    { present: true, current: task, expected: undefined },
    { current: task, expected: { registration: 'missing', pausedConfirmed: true } },
    { unreadable: true, current: task, expected: { registration: 'unknown', pausedConfirmed: true } },
    { current: { ...task, executionActive: true }, expected: { registration: 'missing', pausedConfirmed: false } },
    { current: { ...task, everySeconds: 120 }, expected: { registration: 'missing', pausedConfirmed: false } },
  ]
  for (const { present, unreadable, current, expected } of cases) {
    const calls = []
    const pause = []
    const schedule = {
      async view({ id: requested }) { assert.equal(requested, id); return current },
      async edit(request, actor) { pause.push([request, actor]); return { ...current, status: 'paused' } },
    }
    const authority = async (session, request) => {
      assert.equal(session, target.sessionId)
      calls.push(request)
      if (request.kind === 'register' || unreadable) throw Error('receipt lost')
      return Boolean(present)
    }
    assert.deepEqual(await confirmSchedule(schedule, authority, target.sessionId, task, AbortSignal.timeout(1000), () => {}), expected)
    assert.deepEqual(calls, [{ ...version, kind: 'register', nextAt: task.scheduledAt },
      { ...version, kind: 'lookup', nextAt: task.scheduledAt }])
    assert.deepEqual(pause, expected?.pausedConfirmed
      ? [[{ id, action: 'update', patch: { active: false }, expectedUpdatedAt: task.updatedAt }, target.sessionId]] : [])
  }
})

test('原生编辑前阻断旧规则，仅在原生明确拒绝且版本未变时恢复', async () => {
  const sessionId = 'session-owned'
  const task = { id: 'schedule-e66e81f0-2708-4d33-8d12-e7a30c61e122', kind: 'every', everySeconds: 60,
    title: '核对台账', status: 'active', prompt: 'Check', target: { kind: 'session', sessionId },
    updatedAt: '2026-12-03T01:00:00.000Z', scheduledAt: '2026-12-03T01:01:00.000Z' }
  const calls = []
  const authority = async (_session, request) => { calls.push(request.kind); return true }
  const schedule = { async view() { return task } }
  const write = action => writeNativeSchedule(schedule, authority, sessionId, AbortSignal.timeout(1000), () => {}, task, 'edit-1', action)
  await write(async () => { calls.push('native edit'); return { value: 'conflict', refused: true } })
  assert.deepEqual(calls, ['fence', 'native edit', 'restore'])
  calls.length = 0
  await assert.rejects(write(async () => { throw Error('receipt lost') }), /receipt lost/)
  assert.deepEqual(calls, ['fence'])
})

test('native schedule admission uses the stored prompt and exact session delivery receipt', async () => {
  const id = 'schedule-e66e81f0-2708-4d33-8d12-e7a30c61e122'
  const sessionId = 'session-owned', messageId = 'message-inbox'
  const scheduledAt = '2026-12-03T01:00:00.000Z', nextAt = '2026-12-03T01:01:00.000Z'
  const prompt = 'Read one pending item'
  const task = { id, kind: 'every', title: '核对台账', everySeconds: 60, status: 'active', prompt, target: { kind: 'session', sessionId },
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
  assert.deepEqual(requests[0], { ...scheduleVersion(task, sessionId), kind: 'admit',
    nextAt, occurrenceAt: scheduledAt, deliveredAt: scheduledAt, messageId })
  assert.equal(await invoke(batch([item])), undefined)
  const single = `[SCHEDULE REMINDER]\n${frame}\nschedule_id_json: "${id}"\noccurrence_at: ${scheduledAt}\nreminder_prompt_json: "${prompt}"`
  assert.equal(await invoke(single), undefined)
  assert.equal(requests.length, 2)
  Object.assign(task, { kind: 'at', status: 'ended', scheduledAt })
  requests.length = 0
  assert.equal(await invoke(single), prompt)
  assert.equal(requests[0].nextAt, null)
  assert.equal(await invoke(single), undefined)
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
    return { id, kind: 'rrule', title: '核对台账', rrule: 'FREQ=DAILY;COUNT=1', status: 'ended',
      prompt: item.reminder_prompt, target, updatedAt: scheduledAt, scheduledAt,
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
