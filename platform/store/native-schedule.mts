import { createRequire } from 'node:module'
import { useBusinessAuthority } from './business-control.mts'
import type { InstanceBinding } from '../plugin/src/business-control/contracts.ts'

const { sql } = createRequire(new URL('../plugin/package.json', import.meta.url))('kysely') as typeof import('../plugin/node_modules/kysely/dist/index.js')

export type ScheduleOccurrence = {
  taskId: string; revision: string; occurrenceAt: string; deliveredAt: string; nextAt: string | null; promptDigest: string
}
export type ScheduleAdmission =
  | { kind: 'check' }
  | { kind: 'register'; taskId: string; revision: string; nextAt: string; promptDigest: string }
  | ({ kind: 'admit'; messageId: string } & ScheduleOccurrence)
  | { kind: 'admit-batch'; messageId: string; occurrences: ScheduleOccurrence[] }

const rejected = Symbol('native schedule occurrence rejected')

function instant(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)
    && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value
}

function verifyOccurrence(request: ScheduleOccurrence) {
  if (!request || !/^schedule-[a-f0-9-]{36}$/.test(request.taskId) || !instant(request.revision)
    || !/^[a-f0-9]{64}$/.test(request.promptDigest) || !instant(request.occurrenceAt) || !instant(request.deliveredAt)
    || (request.nextAt !== null && !instant(request.nextAt))) throw new Error('无效的原生日程发生项')
}

export function useNativeScheduleAdmission(dataRoot: string, urlFile: string, binding: InstanceBinding,
  sessionId: string, subjectId: string, request: ScheduleAdmission): Promise<boolean> {
  if (!request || !['check', 'register', 'admit', 'admit-batch'].includes(request.kind)) throw new Error('无效的原生日程登记')
  if (request.kind === 'register' && (!/^schedule-[a-f0-9-]{36}$/.test(request.taskId) || !instant(request.revision)
    || !instant(request.nextAt) || !/^[a-f0-9]{64}$/.test(request.promptDigest))) throw new Error('无效的原生日程登记')

  if (request.kind === 'admit' || request.kind === 'admit-batch') {
    const occurrences = request.kind === 'admit' ? [request] : request.occurrences
    if (!Array.isArray(occurrences) || !occurrences.length || typeof request.messageId !== 'string'
      || !request.messageId || request.messageId.length > 128) throw new Error('无效的原生日程发生项')
    occurrences.forEach(verifyOccurrence)
    if (new Set(occurrences.map(item => item.taskId)).size !== occurrences.length) throw new Error('原生日程批次包含重复任务')
  }
  return useBusinessAuthority(dataRoot, urlFile, async (db, workspace) => {
    if (workspace.id !== binding.workspaceId) return false
    if (request.kind === 'check') {
      await sql`select 1 from hep.native_schedule_registrations limit 0`.execute(db)
      await sql`select 1 from hep.native_schedule_messages limit 0`.execute(db)
      return true
    }
    const { instanceId, runtimeGeneration } = binding
    if (request.kind === 'register') {
      const inserted = await sql`insert into hep.native_schedule_registrations
        (workspace_id, instance_id, runtime_generation, task_id, session_id, subject_id, task_revision, next_at, prompt_digest)
        values (${workspace.id}, ${instanceId}, ${runtimeGeneration}, ${request.taskId}, ${sessionId}, ${subjectId},
          ${request.revision}::timestamptz, ${request.nextAt}::timestamptz, ${request.promptDigest})
        on conflict (workspace_id, instance_id, runtime_generation, task_id) do update
          set task_revision = excluded.task_revision, next_at = excluded.next_at, prompt_digest = excluded.prompt_digest
          where (native_schedule_registrations.session_id, native_schedule_registrations.subject_id) = (excluded.session_id, excluded.subject_id)
            and native_schedule_registrations.task_revision < excluded.task_revision
        returning 1`.execute(db)
      return inserted.rows.length === 1
    }
    const occurrences = request.kind === 'admit' ? [request] : [...request.occurrences]
    occurrences.sort((left, right) => left.taskId.localeCompare(right.taskId))
    try {
      return await db.transaction().execute(async transaction => {
        const message = await sql`insert into hep.native_schedule_messages
          (workspace_id, instance_id, runtime_generation, message_id, admission_transaction)
          values (${workspace.id}, ${instanceId}, ${runtimeGeneration}, ${request.messageId}, pg_current_xact_id())
          on conflict do nothing returning 1`.execute(transaction)
        if (!message.rows.length) return false
        for (const occurrence of occurrences) {
          // 同一原生消息的所有发生项一起提交。拒绝一项时回滚消息及其余发生项。
          const admitted = await sql`with eligible as (
        select workspace_id, instance_id, runtime_generation, task_id from hep.native_schedule_registrations
        where workspace_id = ${workspace.id} and instance_id = ${instanceId} and runtime_generation = ${runtimeGeneration}
          and task_id = ${occurrence.taskId} and session_id = ${sessionId} and subject_id = ${subjectId}
          and prompt_digest = ${occurrence.promptDigest}
          and task_revision < ${occurrence.revision}::timestamptz
        for update
      ), admitted as (
        insert into hep.native_schedule_occurrences
          (workspace_id, instance_id, runtime_generation, task_id, message_id, scheduled_at)
        select workspace_id, instance_id, runtime_generation, task_id, ${request.messageId},
          ${occurrence.occurrenceAt}::timestamptz from eligible
        on conflict do nothing returning workspace_id, instance_id, runtime_generation, task_id
      )
      update hep.native_schedule_registrations as registration
      set next_at = ${occurrence.nextAt}::timestamptz, task_revision = ${occurrence.revision}::timestamptz from admitted
      where (registration.workspace_id, registration.instance_id, registration.runtime_generation, registration.task_id)
        = (admitted.workspace_id, admitted.instance_id, admitted.runtime_generation, admitted.task_id) returning 1`.execute(transaction)
          if (!admitted.rows.length) throw rejected
        }
        return true
      })
    } catch (error) {
      if (error === rejected) return false
      throw error
    }
  })
}
