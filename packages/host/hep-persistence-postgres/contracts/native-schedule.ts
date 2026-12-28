import { useBusinessAuthority } from './business-authority-scope.ts'
import { sql, type createStore } from './postgres-store.ts'

type ScheduleBinding = { workspaceId: string; agentId: string; instanceId: string; runtimeGeneration: string; sourceDigest: string }
type ScheduleRevision = { taskId: string; revision: string; ruleDigest: string }
export type ScheduleOccurrence = ScheduleRevision & { occurrenceAt: string; deliveredAt: string; nextAt: string | null }
export type ScheduleAdmission =
  | { kind: 'check' }
  | (ScheduleRevision & { kind: 'register'; nextAt: string; mutationId?: string })
  | (ScheduleRevision & { kind: 'lookup' } & ({ nextAt: string } | { current: true }))
  | (ScheduleRevision & { kind: 'fence' | 'restore'; mutationId: string })
  | (ScheduleRevision & { kind: 'occurrence'; messageId: string; occurrenceAt: string })
  | (ScheduleOccurrence & { kind: 'admit'; messageId: string })
  | { kind: 'admit-batch'; messageId: string; occurrences: ScheduleOccurrence[] }

const rejected = Symbol('native schedule occurrence rejected')

function instant(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)
    && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value
}

function verifyVersion(request: ScheduleRevision) {
  if (!request || !/^schedule-[a-f0-9-]{36}$/.test(request.taskId) || !instant(request.revision)
    || !/^[a-f0-9]{64}$/.test(request.ruleDigest)) throw new Error('无效的原生日程登记')
}

function verifyMessage(messageId: unknown) {
  if (typeof messageId !== 'string' || !messageId || messageId.length > 128) throw new Error('无效的原生日程消息')
}

function verifyOccurrence(request: ScheduleOccurrence) {
  verifyVersion(request)
  if (!instant(request.occurrenceAt) || !instant(request.deliveredAt) || request.deliveredAt < request.occurrenceAt
    || (request.nextAt !== null && (!instant(request.nextAt) || request.nextAt <= request.occurrenceAt)))
    throw new Error('无效的原生日程发生项')
}

type OccurrenceAdmission = Extract<ScheduleAdmission, { kind: 'admit' | 'admit-batch' }>
type RegistrationAdmission = Exclude<ScheduleAdmission, OccurrenceAdmission | { kind: 'check' }>
type RegistrationOwner = ScheduleBinding & { sessionId: string; subjectId: string }
type Store = ReturnType<typeof createStore>

function verifyAdmissionOccurrences(request: OccurrenceAdmission) {
  const occurrences = request.kind === 'admit' ? [request] : request.occurrences
  verifyMessage(request.messageId)
  if (!Array.isArray(occurrences) || !occurrences.length) throw new Error('无效的原生日程发生项')
  occurrences.forEach(verifyOccurrence)
  if (new Set(occurrences.map(item => item.taskId)).size !== occurrences.length) throw new Error('原生日程批次包含重复任务')
}

function verifyAdmission(request: ScheduleAdmission) {
  if (!request || !['check', 'register', 'lookup', 'fence', 'restore', 'occurrence', 'admit', 'admit-batch'].includes(request.kind))
    throw new Error('无效的原生日程登记')
  if (request.kind === 'check') return
  if (request.kind === 'admit' || request.kind === 'admit-batch') return verifyAdmissionOccurrences(request)
  verifyVersion(request)
  if ((request.kind === 'register' || request.kind === 'lookup' && !('current' in request)) && !instant(request.nextAt))
    throw new Error('无效的原生日程时间')
  if (request.kind === 'lookup' && 'current' in request && request.current !== true) throw new Error('无效的原生日程回查')
  if ((request.kind === 'fence' || request.kind === 'restore' || request.kind === 'register' && request.mutationId !== undefined)
    && !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(request.mutationId ?? ''))
    throw new Error('无效的原生日程修改标识')
  if (request.kind === 'occurrence') {
    verifyMessage(request.messageId)
    if (!instant(request.occurrenceAt)) throw new Error('无效的原生日程发生项')
  }
}

async function accessRegistration(db: Store, { workspaceId, instanceId, runtimeGeneration, sessionId, subjectId }: RegistrationOwner,
  request: RegistrationAdmission) {
  const match = sql`workspace_id = ${workspaceId} and instance_id = ${instanceId} and runtime_generation = ${runtimeGeneration}
    and task_id = ${request.taskId}`
  const owner = sql`session_id = ${sessionId} and subject_id = ${subjectId}`
  const revision = sql`${request.revision}::timestamptz`
  if (request.kind === 'lookup') {
    const { rows: [status] } = await sql<{ registered: boolean }>`select exists (
      select 1 from hep.native_schedule_registrations where ${match} and ${owner}
        and mutation_id is null and rule_digest = ${request.ruleDigest}
        and ${'current' in request ? sql`registered_revision <= ${revision} and task_revision <= ${revision}`
          : sql`registered_revision = ${revision} and registered_next_at = ${request.nextAt}::timestamptz`}) as registered`.execute(db)
    return status!.registered
  }
  if (request.kind === 'occurrence') {
    const { rows: [status] } = await sql<{ admitted: boolean }>`select exists (
      select 1 from hep.native_schedule_occurrences
      where ${match} and message_id = ${request.messageId} and scheduled_at = ${request.occurrenceAt}::timestamptz
        and exists (select 1 from hep.native_schedule_registrations where ${match} and ${owner})) as admitted`.execute(db)
    return status!.admitted
  }
  if (request.kind === 'fence') {
    const fenced = await sql`insert into hep.native_schedule_registrations as registration
      (workspace_id, instance_id, runtime_generation, task_id, session_id, subject_id, task_revision, mutation_id)
      values (${workspaceId}, ${instanceId}, ${runtimeGeneration}, ${request.taskId}, ${sessionId}, ${subjectId},
        ${revision}, ${request.mutationId}::uuid)
      on conflict (workspace_id, instance_id, runtime_generation, task_id) do update
        set mutation_id = excluded.mutation_id, task_revision = excluded.task_revision,
          mutation_restorable = registration.mutation_id is null
            and registration.rule_digest is not distinct from ${request.ruleDigest}
        where (registration.session_id, registration.subject_id) = (excluded.session_id, excluded.subject_id)
          and registration.task_revision <= excluded.task_revision
      returning 1`.execute(db)
    return fenced.rows.length === 1
  }
  if (request.kind === 'restore') {
    const restored = await sql`update hep.native_schedule_registrations set mutation_id = null, mutation_restorable = false
      where ${match} and ${owner} and mutation_id = ${request.mutationId}::uuid and mutation_restorable
        and rule_digest = ${request.ruleDigest} and registered_revision <= ${revision} and task_revision <= ${revision}
      returning 1`.execute(db)
    return restored.rows.length === 1
  }
  if (request.kind === 'register') {
    if (request.mutationId) {
      const updated = await sql`update hep.native_schedule_registrations
        set task_revision = ${revision}, registered_revision = ${revision},
          registered_next_at = ${request.nextAt}::timestamptz, next_at = ${request.nextAt}::timestamptz,
          rule_digest = ${request.ruleDigest}, mutation_id = null, mutation_restorable = false
        where ${match} and ${owner} and mutation_id = ${request.mutationId}::uuid and task_revision < ${revision}
        returning 1`.execute(db)
      return updated.rows.length === 1
    }
    const inserted = await sql`insert into hep.native_schedule_registrations
      (workspace_id, instance_id, runtime_generation, task_id, session_id, subject_id,
        task_revision, registered_revision, registered_next_at, next_at, rule_digest)
      values (${workspaceId}, ${instanceId}, ${runtimeGeneration}, ${request.taskId}, ${sessionId}, ${subjectId},
        ${revision}, ${revision}, ${request.nextAt}::timestamptz, ${request.nextAt}::timestamptz, ${request.ruleDigest})
      on conflict do nothing returning 1`.execute(db)
    return inserted.rows.length === 1
  }
  return false
}

async function admitOccurrence(transaction: Store, { workspaceId, instanceId, runtimeGeneration, sessionId, subjectId }: RegistrationOwner,
  messageId: string, occurrence: ScheduleOccurrence) {
  const admitted = await sql`with eligible as (
    select workspace_id, instance_id, runtime_generation, task_id from hep.native_schedule_registrations
    where workspace_id = ${workspaceId} and instance_id = ${instanceId} and runtime_generation = ${runtimeGeneration}
      and task_id = ${occurrence.taskId} and session_id = ${sessionId} and subject_id = ${subjectId}
      and mutation_id is null and rule_digest = ${occurrence.ruleDigest}
      and task_revision < ${occurrence.revision}::timestamptz and next_at <= ${occurrence.occurrenceAt}::timestamptz
    for update
  ), admitted as (
    insert into hep.native_schedule_occurrences
      (workspace_id, instance_id, runtime_generation, task_id, message_id, scheduled_at)
    select workspace_id, instance_id, runtime_generation, task_id, ${messageId},
      ${occurrence.occurrenceAt}::timestamptz from eligible
    on conflict do nothing returning workspace_id, instance_id, runtime_generation, task_id
  )
  update hep.native_schedule_registrations as registration
  set next_at = ${occurrence.nextAt}::timestamptz, task_revision = ${occurrence.revision}::timestamptz from admitted
  where (registration.workspace_id, registration.instance_id, registration.runtime_generation, registration.task_id)
    = (admitted.workspace_id, admitted.instance_id, admitted.runtime_generation, admitted.task_id) returning 1`.execute(transaction)
  if (!admitted.rows.length) throw rejected
}

async function admitOccurrences(transaction: Store, owner: RegistrationOwner, request: OccurrenceAdmission) {
  const { workspaceId, instanceId, runtimeGeneration } = owner
  const occurrences = request.kind === 'admit' ? [request] : [...request.occurrences]
  occurrences.sort((left, right) => left.taskId.localeCompare(right.taskId))
  const message = await sql`insert into hep.native_schedule_messages
    (workspace_id, instance_id, runtime_generation, message_id)
    values (${workspaceId}, ${instanceId}, ${runtimeGeneration}, ${request.messageId})
    on conflict do nothing returning 1`.execute(transaction)
  if (!message.rows.length) return false
  for (const occurrence of occurrences) {
    await admitOccurrence(transaction, owner, request.messageId, occurrence)
  }
  return true
}

export async function useNativeScheduleAdmission(dataRoot: string, urlFile: string, binding: ScheduleBinding,
  sessionId: string, subjectId: string, restrictionVersion: number, request: ScheduleAdmission): Promise<boolean> {
  verifyAdmission(request)
  if (!Number.isSafeInteger(restrictionVersion) || restrictionVersion < 0) return false
  try {
    return await useBusinessAuthority(dataRoot, urlFile, (db, workspace) => db.transaction().execute(async transaction => {
      if (workspace.id !== binding.workspaceId) return false
      // Restriction and generation updates lock the workspace epoch before the instance row.
      const epoch = await sql`select 1 from hep.business_control_epochs
        where workspace_id = ${workspace.id} and restriction_version = ${restrictionVersion} for share`.execute(transaction)
      if (!epoch.rows.length) return false
      const session = await sql`select 1 from hep.instances i join hep.business_sessions s on s.instance_id = i.id
        where i.workspace_id = ${workspace.id} and i.name = ${binding.instanceId} and i.agent_id = ${binding.agentId}
          and i.deleted_at is null and i.payload->'business_control'->>'runtime_generation' = ${binding.runtimeGeneration}
          and i.payload->'business_control'->>'source_digest' = ${binding.sourceDigest}
          and s.session_id = ${sessionId} and s.owner = ${subjectId}
          and s.payload->>'runtimeGeneration' = ${binding.runtimeGeneration} and s.payload->>'sourceDigest' = ${binding.sourceDigest}
        for share of i, s`.execute(transaction)
      if (!session.rows.length) return false
      if (request.kind === 'check') {
        await sql`select rule_digest, registered_revision, registered_next_at, mutation_id, mutation_restorable
          from hep.native_schedule_registrations limit 0`.execute(transaction)
        await sql`select 1 from hep.native_schedule_messages limit 0`.execute(transaction)
        return true
      }
      const owner = { ...binding, sessionId, subjectId }
      return request.kind === 'admit' || request.kind === 'admit-batch'
        ? admitOccurrences(transaction, owner, request) : accessRegistration(transaction, owner, request)
    }))
  } catch (error) {
    if (error === rejected) return false
    throw error
  }
}
