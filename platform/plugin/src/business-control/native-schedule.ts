import { createHash } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import type { ScheduleAdmission, ScheduleOccurrence } from '../../../store/native-schedule.mts'

type CurrentMessage = { id: string; source?: { kind: string }; content?: readonly { type: string; text?: string }[] }
type NativeTask = {
  id: string; prompt: string; status: string; updatedAt?: string; scheduledAt: string;
  target: { kind: string; sessionId?: string };
  lastDelivery?: { messageId: string; targetSessionId: string; scheduledAt: string; deliveredAt: string };
}
export type NativeSchedules = { view(request: { id: string }): Promise<NativeTask | { code: string }> }
type Authority = (sessionId: string, request: ScheduleAdmission, signal: AbortSignal) => Promise<boolean>
const scheduleId = /^schedule-[0-9a-f-]{36}$/
const scheduleFraming = 'This is a scheduled message from the user'
const promptDigest = (prompt: string) => createHash('sha256').update(prompt).digest('hex')

export function registrationFor(task: NativeTask, sessionId: string): ScheduleAdmission | undefined {
  if (task.status !== 'active' || task.target.kind !== 'session' || task.target.sessionId !== sessionId
    || !task.updatedAt || !scheduleId.test(task.id)) return
  return { kind: 'register', taskId: task.id, revision: task.updatedAt, nextAt: task.scheduledAt, promptDigest: promptDigest(task.prompt) }
}

export async function registerCreatedSchedule(schedule: NativeSchedules | undefined, authority: Authority, sessionId: string,
  id: string, prompt: string, signal: AbortSignal): Promise<boolean> {
  if (!schedule || !scheduleId.test(id)) return false
  const task = await schedule.view({ id })
  if ('code' in task || task.id !== id || task.prompt !== prompt.trim()) return false
  const registration = registrationFor(task, sessionId)
  return !!registration && authority(sessionId, registration, signal)
}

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

async function readDelivery(schedule: NativeSchedules, reminder: Reminder, sessionId: string, messageId: string):
  Promise<ScheduleOccurrence | 'pending' | 'invalid'> {
  const task = await schedule.view({ id: reminder.schedule_id })
  if ('code' in task || task.id !== reminder.schedule_id || task.prompt !== reminder.reminder_prompt
    || task.target.kind !== 'session' || task.target.sessionId !== sessionId || !task.updatedAt) return 'invalid'
  const delivery = task.lastDelivery
  if (delivery?.messageId !== messageId) return 'pending'
  if (delivery.targetSessionId !== sessionId || delivery.scheduledAt !== reminder.occurrence_at) return 'invalid'
  return { taskId: task.id, revision: task.updatedAt, nextAt: task.status === 'active' ? task.scheduledAt : null,
    occurrenceAt: delivery.scheduledAt, deliveredAt: delivery.deliveredAt, promptDigest: promptDigest(task.prompt) }
}

export async function admitScheduledMessage(schedule: NativeSchedules | undefined, authority: Authority, sessionId: string,
  message: CurrentMessage, signal: AbortSignal): Promise<string | undefined> {
  const reminders = readReminders(message)
  if (!schedule || !reminders) return
  try {
    // Native starts the Agent before it persists the inbox receipt.
    for (let attempt = 0; attempt < 10; attempt++) {
      signal.throwIfAborted()
      const deliveries = await Promise.all(reminders.map(reminder => readDelivery(schedule, reminder, sessionId, message.id)))
      if (deliveries.includes('invalid')) return
      if (!deliveries.every(delivery => typeof delivery !== 'string')) {
        await delay(50, undefined, { signal })
        continue
      }
      const request: ScheduleAdmission = deliveries.length === 1
        ? { kind: 'admit', messageId: message.id, ...deliveries[0] }
        : { kind: 'admit-batch', messageId: message.id, occurrences: deliveries }
      if (!await authority(sessionId, request, signal)) return
      if (reminders.length === 1) return reminders[0].reminder_prompt
      const verified = reminders.map(({ schedule_id, occurrence_at, reminder_prompt }) => ({ schedule_id, occurrence_at, reminder_prompt }))
      return '[SCHEDULE REMINDER BATCH]\n' + scheduleFraming + '\nreminders_json: ' + JSON.stringify(verified)
    }
  } catch { signal.throwIfAborted() }
}
