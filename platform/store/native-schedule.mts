import { createRequire } from 'node:module'
import { useBusinessAuthority } from './business-control.mts'
import type { InstanceBinding } from '../plugin/src/business-control/contracts.ts'

const { sql } = createRequire(new URL('../plugin/package.json', import.meta.url))('kysely') as typeof import('../plugin/node_modules/kysely/dist/index.js')

export type ScheduleAdmission =
  | { kind: 'check' }
  | { kind: 'register'; taskId: string; revision: string; nextAt: string; promptDigest: string }
  | { kind: 'admit'; taskId: string; revision: string; occurrenceAt: string; deliveredAt: string; nextAt: string | null; messageId: string; promptDigest: string }

function instant(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)
    && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value
}

export function useNativeScheduleAdmission(dataRoot: string, urlFile: string, binding: InstanceBinding,
  sessionId: string, subjectId: string, request: ScheduleAdmission): Promise<boolean> {
  if (request?.kind !== 'check') {
    if (!request || !['register', 'admit'].includes(request.kind) || !/^schedule-[a-f0-9-]{36}$/.test(request.taskId)
      || !instant(request.revision) || !/^[a-f0-9]{64}$/.test(request.promptDigest)) throw new Error('无效的原生日程登记')
    if (request.kind === 'register' && (!instant(request.nextAt) || Date.parse(request.nextAt) <= Date.now()))
      throw new Error('原生日程首个发生项须在未来')
    if (request.kind === 'admit' && (!instant(request.occurrenceAt) || Date.parse(request.occurrenceAt) > Date.now()
      || !instant(request.deliveredAt) || request.deliveredAt < request.occurrenceAt || request.revision < request.deliveredAt
      || typeof request.messageId !== 'string' || !request.messageId || request.messageId.length > 128
      || (request.nextAt !== null && (!instant(request.nextAt) || request.nextAt <= request.occurrenceAt))))
      throw new Error('无效的原生日程发生项')
  }
  return useBusinessAuthority(dataRoot, urlFile, async (db, workspace) => {
    if (workspace.id !== binding.workspaceId) return false
    if (request.kind === 'check') {
      await sql`select 1 from hep.native_schedule_registrations limit 0`.execute(db)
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
    // shortcut: a missed occurrence needs a new registration, revisit when native delivery exposes an occurrence ID and task revision.
    const admitted = await sql`with eligible as (
        select workspace_id, instance_id, runtime_generation, task_id from hep.native_schedule_registrations
        where workspace_id = ${workspace.id} and instance_id = ${instanceId} and runtime_generation = ${runtimeGeneration}
          and task_id = ${request.taskId} and session_id = ${sessionId} and subject_id = ${subjectId}
          and prompt_digest = ${request.promptDigest}
          and greatest(task_revision + interval '1 millisecond', ${request.deliveredAt}::timestamptz) = ${request.revision}::timestamptz
          and next_at = ${request.occurrenceAt}::timestamptz
        for update
      ), admitted as (
        insert into hep.native_schedule_occurrences
          (workspace_id, instance_id, runtime_generation, task_id, message_id, scheduled_at)
        select workspace_id, instance_id, runtime_generation, task_id, ${request.messageId},
          ${request.occurrenceAt}::timestamptz from eligible
        on conflict do nothing returning workspace_id, instance_id, runtime_generation, task_id
      )
      update hep.native_schedule_registrations as registration
      set next_at = ${request.nextAt}::timestamptz, task_revision = ${request.revision}::timestamptz from admitted
      where (registration.workspace_id, registration.instance_id, registration.runtime_generation, registration.task_id)
        = (admitted.workspace_id, admitted.instance_id, admitted.runtime_generation, admitted.task_id) returning 1`.execute(db)
    return admitted.rows.length === 1
  })
}
