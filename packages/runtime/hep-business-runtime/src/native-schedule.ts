import { createHash } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import type { ScheduleAdmission, ScheduleOccurrence } from '@harness-engineering-platform/hep-business-control/runtime-transport'

import type { BusinessContext } from '@harness-engineering-platform/hep-business-control/contract'
import type { BusinessControl } from '@harness-engineering-platform/hep-business-control/runtime-control'

type CurrentMessage = { id: string; source?: { kind: string }; content?: readonly { type: string; text?: string }[] }
export type NativeTask = {
  id: string; kind: string; title: string; prompt: string; status: string; updatedAt?: string; scheduledAt: string;
  afterSeconds?: number; everySeconds?: number; time?: string; timeZone?: string; weekdays?: number[]; expression?: string; rrule?: string;
  executionActive?: boolean;
  target: { kind: string; sessionId?: string };
  lastDelivery?: { messageId?: string; targetSessionId: string; scheduledAt: string; deliveredAt: string };
}
export type NativeSchedules = {
  catalog(): Promise<NativeTask[]>;
  view(request: { id: string }): Promise<NativeTask | { code: string }>;
  edit(request: { id: string; expectedUpdatedAt: string; action: 'update'; patch: { active: false } },
    actor: string, signal: AbortSignal): Promise<NativeTask | { code: string }>;
}
export type ScheduleAuthority = (sessionId: string, request: ScheduleAdmission, signal: AbortSignal) => Promise<boolean>

const scheduleId = /^schedule-[0-9a-f-]{36}$/
export function scheduleVersion(task: NativeTask, sessionId: string) {
  if (typeof task.prompt !== 'string' || typeof task.title !== 'string' || task.target?.kind !== 'session' || task.target.sessionId !== sessionId || !task.updatedAt || !scheduleId.test(task.id)) return
  const clock = clockRule(task)
  if (!clock) return
  const ruleDigest = createHash('sha256').update(JSON.stringify([sessionId, task.kind, task.title, task.prompt, clock])).digest('hex')
  return { taskId: task.id, revision: task.updatedAt, ruleDigest }
}

function clockRule(task: NativeTask) {
  switch (task.kind) {
    case 'at': return [task.scheduledAt]
    case 'after': return [task.scheduledAt, task.afterSeconds]
    case 'every': return [task.everySeconds]
    case 'rrule': return [task.rrule]
    case 'daily': return [task.timeZone, task.time]
    case 'weekly': return [task.timeZone, task.time, task.weekdays]
    case 'cron': return [task.timeZone, task.expression]
  }
}

export function unconfirmedSchedule(taskId: string, pausedConfirmed = false) {
  return `原生任务 ${taskId} 已保存，执行登记未确认。${pausedConfirmed ? '该版本已暂停。' : ''}请在自动化任务中核对原任务。`
}

export async function confirmSchedule(schedule: NativeSchedules, authority: ScheduleAuthority, sessionId: string,
  saved: NativeTask, signal: AbortSignal, assertOwner: () => void, mutationId?: string) {
  const unknown = { registration: 'unknown', pausedConfirmed: false } as const
  const version = scheduleVersion(saved, sessionId)
  if (!version || saved.status !== 'active' || signal.aborted) return unknown
  const register = { ...version, kind: 'register' as const, nextAt: saved.scheduledAt, ...(mutationId && { mutationId }) }
  if (await authority(sessionId, register, signal).catch(() => false)) return
  if (signal.aborted) return unknown
  let registration: 'missing' | 'unknown' = 'unknown'
  try {
    if (await authority(sessionId, { ...version, kind: 'lookup', nextAt: saved.scheduledAt }, signal)) return
    registration = 'missing'
  } catch { /* A failed read cannot prove that the registration is absent. */ }
  let pausedConfirmed = false
  try {
    signal.throwIfAborted()
    const current = await schedule.view({ id: saved.id })
    if (!('code' in current) && sameSchedule(current, saved, sessionId) && current.status === 'active' && !current.executionActive) {
      const untilDue = Date.parse(current.scheduledAt) - Date.now()
      if (!(untilDue > 0)) return { registration, pausedConfirmed }
      signal.throwIfAborted()
      assertOwner()
      // Native checks cancellation again after waiting for its store, before writing the pause.
      const beforeDelivery = AbortSignal.any([signal, AbortSignal.timeout(Math.min(untilDue, 2147483647))])
      const paused = await schedule.edit({ id: saved.id, action: 'update', patch: { active: false },
        expectedUpdatedAt: version.revision }, sessionId, beforeDelivery)
      pausedConfirmed = !('code' in paused) && paused.id === saved.id && paused.status === 'paused'
    }
  } catch { /* The native pause may have committed before its receipt was lost. */ }
  return { registration, pausedConfirmed }
}

export const scheduleEditRefusals = new Set(['schedule_conflict', 'schedule_not_found'])
export const scheduleSaveUnknown = '写入结果待核实。请在自动化任务中查询原任务。'

function sameSchedule(current: NativeTask, previous: NativeTask, sessionId: string) {
  const version = scheduleVersion(current, sessionId)
  return !!version && current.id === previous.id && current.updatedAt === previous.updatedAt && current.scheduledAt === previous.scheduledAt
    && current.status === previous.status && version.ruleDigest === scheduleVersion(previous, sessionId)?.ruleDigest
    && (previous.lastDelivery?.messageId === undefined || current.lastDelivery?.messageId === previous.lastDelivery.messageId)
    && current.lastDelivery?.scheduledAt === previous.lastDelivery?.scheduledAt
    && current.lastDelivery?.deliveredAt === previous.lastDelivery?.deliveredAt
    && current.lastDelivery?.targetSessionId === previous.lastDelivery?.targetSessionId
}

export function assertScheduleOwner(control: BusinessControl, owner: BusinessContext, sessionId: string, action = 'session:prompt') {
  const current = control.contextForSession(sessionId)
  if (!current || current.subject.id !== owner.subject.id || current.subject.identitySource !== owner.subject.identitySource
    || current.scope.workspaceId !== owner.scope.workspaceId || current.scope.instanceId !== owner.scope.instanceId
    || current.scope.runtimeGeneration !== owner.scope.runtimeGeneration || current.sourceDigest !== owner.sourceDigest
    || control.parentSessionId(owner, sessionId)) throw new Error('自动化任务会话归属已变化')
  const resources = [{ kind: 'session' as const, id: sessionId }]
  control.assert(owner, action, resources)
  control.assert(current, action, resources)
}

export type ScheduleWriteReceipt<T> = { value: T; refused?: boolean; task?: NativeTask }
const pendingEdits = new Set<string>()

export function isSavedSchedule(task: NativeTask | undefined, sessionId: string, previous: NativeTask | undefined, prompt: unknown): task is NativeTask {
  return !!task && !!scheduleVersion(task, sessionId) && (previous ? task.id === previous.id : task.status === 'active')
    && ['active', 'paused', 'ended'].includes(task.status) && (typeof prompt !== 'string' || task.prompt === prompt.trim())
}

async function restoreSchedule(schedule: NativeSchedules, authority: ScheduleAuthority, sessionId: string,
  previous: NativeTask, request: ScheduleAdmission, signal: AbortSignal) {
  try {
    const current = await schedule.view({ id: previous.id })
    if (!('code' in current) && !current.executionActive && sameSchedule(current, previous, sessionId))
      await authority(sessionId, request, signal)
  } catch { /* Keep the fence if restoration cannot be confirmed. */ }
}

export async function writeNativeSchedule<T>(schedule: NativeSchedules, authority: ScheduleAuthority, sessionId: string,
  signal: AbortSignal, assertOwner: () => void, previous: NativeTask | undefined, mutationId: string,
  write: () => Promise<ScheduleWriteReceipt<T>>) {
  if (previous && pendingEdits.has(previous.id)) throw new Error('原任务已有修改进行中，请查询当前版本')
  if (previous) pendingEdits.add(previous.id)
  try {
    const version = previous && scheduleVersion(previous, sessionId)
    if (previous && !version) throw new Error('原任务缺少可校验的版本')
    const checked: ScheduleAuthority = async (session, request, signal) => {
      assertOwner()
      return authority(session, request, signal)
    }
    if (!await checked(sessionId, version ? { ...version, kind: 'fence', mutationId } : { kind: 'check' }, signal))
      throw new Error('未能核对任务归属及版本，请查询当前状态')
    signal.throwIfAborted()
    assertOwner()
    const receipt = await write()
    if (receipt.refused && previous?.status === 'active' && version && !signal.aborted)
      await restoreSchedule(schedule, checked, sessionId, previous, { ...version, kind: 'restore', mutationId }, signal)
    const task = receipt.task
    const unconfirmed = task?.status === 'active' ? await confirmSchedule(schedule, checked, sessionId, task,
      signal, assertOwner, previous ? mutationId : undefined) : undefined
    return { ...receipt, unconfirmed }
  } finally {
    if (previous) pendingEdits.delete(previous.id)
  }
}

export async function readScheduleStatus(task: NativeTask, sessionId: string, authority: ScheduleAuthority, signal: AbortSignal) {
  const version = scheduleVersion(task, sessionId)
  const delivery = task.lastDelivery?.targetSessionId === sessionId ? task.lastDelivery : undefined
  const [registered, admitted] = !version ? [] : await Promise.all([
    authority(sessionId, { ...version, kind: 'lookup', current: true }, signal).catch(() => undefined),
    delivery?.messageId ? authority(sessionId, { ...version, kind: 'occurrence', messageId: delivery.messageId,
      occurrenceAt: delivery.scheduledAt }, signal).catch(() => undefined) : undefined,
  ])
  return { nativeStatus: task.status, registration: registered === undefined ? 'unknown' : registered ? 'matched' : 'missing',
    ...(delivery && { lastDelivery: { ...delivery, authorization: admitted === undefined ? 'unknown' : admitted ? 'admitted' : 'not_recorded' } }) }
}

const scheduleFraming = 'This is a scheduled message from the user'

type Reminder = { schedule_id: string; occurrence_at: string; reminder_prompt: string }

function isReminder(value: unknown): value is Reminder {
  if (!value || typeof value !== 'object') return false
  const reminder = value as Partial<Reminder>
  return typeof reminder.schedule_id === 'string' && scheduleId.test(reminder.schedule_id)
    && typeof reminder.occurrence_at === 'string' && typeof reminder.reminder_prompt === 'string'
}

function readReminders(message: CurrentMessage): Reminder[] | undefined {
  if (message.source?.kind !== 'schedule' || message.content?.length !== 1 || message.content[0].type !== 'text') return
  const lines = message.content[0].text?.split('\n')
  if (lines?.[1] !== scheduleFraming) return
  try {
    if (lines.length === 3 && lines[0] === '[SCHEDULE REMINDER BATCH]' && lines[2].startsWith('reminders_json: ')) {
      const batch = JSON.parse(lines[2].slice('reminders_json: '.length))
      if (!Array.isArray(batch) || !batch.length || !batch.every(isReminder)
        || new Set(batch.map(reminder => reminder.schedule_id)).size !== batch.length) return
      return batch
    }
    if (lines.length === 5 && lines[0] === '[SCHEDULE REMINDER]'
      && lines[2].startsWith('schedule_id_json: ') && lines[3].startsWith('occurrence_at: ') && lines[4].startsWith('reminder_prompt_json: ')) {
      const reminder = { schedule_id: JSON.parse(lines[2].slice('schedule_id_json: '.length)),
        occurrence_at: lines[3].slice('occurrence_at: '.length), reminder_prompt: JSON.parse(lines[4].slice('reminder_prompt_json: '.length)) }
      return isReminder(reminder) ? [reminder] : undefined
    }
  } catch { return }
}

async function readDelivery(schedule: Pick<NativeSchedules, 'view'>, reminder: Reminder, sessionId: string, messageId: string, recurring: boolean):
  Promise<ScheduleOccurrence | 'pending' | 'invalid'> {
  const task = await schedule.view({ id: reminder.schedule_id })
  if ('code' in task || task.id !== reminder.schedule_id || task.prompt !== reminder.reminder_prompt || task.status === 'paused')
    return 'invalid'
  const version = scheduleVersion(task, sessionId)
  if (!version || recurring !== (task.kind !== 'at' && task.kind !== 'after')) return 'invalid'
  const delivery = task.lastDelivery
  if (delivery?.messageId !== messageId) return 'pending'
  if (delivery.targetSessionId !== sessionId || delivery.scheduledAt !== reminder.occurrence_at
    || (!recurring && (task.status !== 'ended' || task.scheduledAt !== delivery.scheduledAt))) return 'invalid'
  return { ...version, nextAt: task.status === 'active' ? task.scheduledAt : null,
    occurrenceAt: delivery.scheduledAt, deliveredAt: delivery.deliveredAt }
}

export async function admitScheduledMessage(schedule: Pick<NativeSchedules, 'view'> | undefined, authority: ScheduleAuthority, sessionId: string,
  message: CurrentMessage, signal: AbortSignal): Promise<string | undefined> {
  const reminders = readReminders(message)
  if (!schedule || !reminders) return
  const recurring = message.content?.[0].text?.startsWith('[SCHEDULE REMINDER BATCH]\n') === true
  try {
    // Native starts the Agent before the inbox receipt is committed.
    for (let attempt = 0; attempt < 10; attempt++) {
      signal.throwIfAborted()
      const deliveries = await Promise.all(reminders.map(reminder => readDelivery(schedule, reminder, sessionId, message.id, recurring)))
      if (deliveries.includes('invalid')) return
      if (!deliveries.every(delivery => typeof delivery !== 'string')) {
        await delay(50, undefined, { signal })
        continue
      }
      const request: ScheduleAdmission = deliveries.length === 1
        ? { kind: 'admit', messageId: message.id, ...deliveries[0] }
        : { kind: 'admit-batch', messageId: message.id, occurrences: deliveries }
      if (!await authority(sessionId, request, signal)) return
      signal.throwIfAborted()
      if (reminders.length === 1) return reminders[0].reminder_prompt
      const verified = reminders.map(({ schedule_id, occurrence_at, reminder_prompt }) => ({ schedule_id, occurrence_at, reminder_prompt }))
      return '[SCHEDULE REMINDER BATCH]\n' + scheduleFraming + '\nreminders_json: ' + JSON.stringify(verified)
    }
  } catch { signal.throwIfAborted() }
}
