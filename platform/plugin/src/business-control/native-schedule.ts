import { createHash } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import type { ScheduleAdmission } from '../../../store/native-schedule.mts'

type CurrentMessage = { id: string; source?: { kind: string }; content?: readonly { type: string; text?: string }[] }
type NativeTask = {
  id: string; prompt: string; status: string; updatedAt?: string; scheduledAt: string;
  target: { kind: string; sessionId?: string };
  lastDelivery?: { messageId: string; targetSessionId: string; scheduledAt: string; deliveredAt: string };
}
export type NativeSchedules = { view(request: { id: string }): Promise<NativeTask | { code: string }> }
type Authority = (sessionId: string, request: ScheduleAdmission, signal: AbortSignal) => Promise<boolean>
export class ScheduleConfirmationTimeout extends Error {}
export type ScheduleDeliveryFailure = 'confirmation_timeout' | 'confirmation_unavailable' | 'receipt_missing' | 'rejected'

/** Only the confirmation wait is extended; signed-request freshness remains unchanged. */
export async function readScheduleConfirmation<T>(kind: ScheduleAdmission['kind'], signal: AbortSignal,
  read: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const timeout = AbortSignal.timeout(kind === 'admit' ? 8000 : 2500)
  const pending = AbortSignal.any([signal, timeout])
  try {
    pending.throwIfAborted()
    const result = await read(pending)
    pending.throwIfAborted()
    return result
  } catch (error) {
    if (timeout.aborted && pending.reason === timeout.reason) throw new ScheduleConfirmationTimeout('日程确认超时')
    throw error
  }
}

const scheduleId = /^schedule-[0-9a-f-]{36}$/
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

function readOccurrence(message: CurrentMessage) {
  if (message.source?.kind !== 'schedule' || message.content?.length !== 1 || message.content[0].type !== 'text') return
  const lines = message.content[0].text?.split('\n')
  if (lines?.[1] !== 'This is a scheduled message from the user') return
  try {
    if (lines.length === 3 && lines[0] === '[SCHEDULE REMINDER BATCH]' && lines[2].startsWith('reminders_json: ')) {
      const batch = JSON.parse(lines[2].slice('reminders_json: '.length))
      if (!Array.isArray(batch) || batch.length !== 1) return
      return batch[0]
    }
    if (lines.length === 5 && lines[0] === '[SCHEDULE REMINDER]'
      && lines[2].startsWith('schedule_id_json: ') && lines[3].startsWith('occurrence_at: ') && lines[4].startsWith('reminder_prompt_json: ')) {
      return { schedule_id: JSON.parse(lines[2].slice('schedule_id_json: '.length)),
        occurrence_at: lines[3].slice('occurrence_at: '.length), reminder_prompt: JSON.parse(lines[4].slice('reminder_prompt_json: '.length)) }
    }
  } catch { return }
}

export async function admitScheduledMessage(schedule: NativeSchedules | undefined, authority: Authority, sessionId: string,
  message: CurrentMessage, signal: AbortSignal, onFailure?: (code: ScheduleDeliveryFailure) => void): Promise<string | undefined> {
  const fail = (code: ScheduleDeliveryFailure): undefined => { onFailure?.(code); return undefined }
  const occurrence = readOccurrence(message)
  if (!schedule || !occurrence || typeof occurrence.schedule_id !== 'string' || !scheduleId.test(occurrence.schedule_id)
    || typeof occurrence.occurrence_at !== 'string' || typeof occurrence.reminder_prompt !== 'string') return fail('receipt_missing')
  try {
    // Native starts the Agent before it persists the inbox receipt. Only the read may be polled.
    for (let attempt = 0; attempt < 10; attempt++) {
      signal.throwIfAborted()
      const task = await schedule.view({ id: occurrence.schedule_id })
      if ('code' in task || task.id !== occurrence.schedule_id || task.prompt !== occurrence.reminder_prompt || task.target.kind !== 'session'
        || task.target.sessionId !== sessionId || !task.updatedAt) return fail('receipt_missing')
      const delivery = task.lastDelivery
      if (delivery?.messageId === message.id) {
        if (delivery.targetSessionId !== sessionId || delivery.scheduledAt !== occurrence.occurrence_at) return fail('receipt_missing')
        const nextAt = task.status === 'active' ? task.scheduledAt : null
        signal.throwIfAborted()
        const authorized = await authority(sessionId, { kind: 'admit', taskId: task.id, revision: task.updatedAt, nextAt,
          occurrenceAt: delivery.scheduledAt, deliveredAt: delivery.deliveredAt, messageId: message.id, promptDigest: promptDigest(task.prompt) }, signal)
        signal.throwIfAborted()
        return authorized ? task.prompt : fail('rejected')
      }
      await delay(50, undefined, { signal })
    }
    return fail('receipt_missing')
  } catch (error) {
    signal.throwIfAborted()
    // The server may have recorded the occurrence even if its reply did not arrive. Do not resend it.
    return fail(error instanceof ScheduleConfirmationTimeout ? 'confirmation_timeout' : 'confirmation_unavailable')
  }
}
