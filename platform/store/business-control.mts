import { createHash } from 'node:crypto'
import { lstatSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { hostname } from 'node:os'
import { join } from 'node:path'
import { workspaceIdentity, workspaceLocalPath } from '../plugin/src/workspace.ts'
import type { Restriction, SessionBinding } from '../plugin/src/business-control/contracts.ts'
import { legacyBusinessInstanceBindings } from './instances.mts'
import { createStore, readDatabaseUrl } from './store.mts'

const { sql } = createRequire(new URL('../plugin/package.json', import.meta.url))('kysely') as typeof import('../plugin/node_modules/kysely/dist/index.js')
type Issue = { kind: 'session' | 'restriction'; id: string; reason: string }
type InstanceIdentity = { agent: string; generation?: string }
type HistoricalRow = { kind: Issue['kind']; id: string; instance: string; value: SessionBinding | Restriction }

function table(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function readLegacyBusinessControl(dataRoot: string) {
  const path = workspaceLocalPath(dataRoot, 'business-control', 'state.json')
  let bytes: Buffer | undefined
  try {
    if (!lstatSync(path).isFile()) throw new Error('业务控制状态必须是普通文件')
    bytes = readFileSync(path)
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  const state = bytes ? JSON.parse(bytes.toString('utf8')) : {
    schemaVersion: 1, restrictionVersion: 0, sessions: {}, restrictions: {},
  }
  if (state.schemaVersion !== 1 || !Number.isSafeInteger(state.restrictionVersion) || state.restrictionVersion < 0
    || !table(state.sessions) || !table(state.restrictions)
    || state.instances !== undefined && !table(state.instances)) throw new Error('业务控制状态格式或限制版本无效')
  return { state, digest: createHash('sha256').update(bytes ?? '').digest('hex') }
}

function inspectBusinessControl(dataRoot: string, activeInstances: ReadonlyMap<string, InstanceIdentity>) {
  const workspace = workspaceIdentity(dataRoot)
  const { state, digest } = readLegacyBusinessControl(dataRoot)
  const issues: Issue[] = []
  const sessions: SessionBinding[] = []
  const restrictions: Restriction[] = []
  const historical: HistoricalRow[] = []
  const recorded = (instance: string, agent: string) => {
    const binding = state.instances?.[instance]
    return !!binding && binding.instanceId === instance && binding.agentId === agent && binding.workspaceId === workspace.id
  }
  for (const [id, value] of Object.entries(state.sessions)) {
    const session = value as SessionBinding
    const current = activeInstances.get(session?.instanceId)
    if (!table(session) || id !== session.sessionId || !session.subjectId || typeof session.subjectId !== 'string'
      || session.subject?.id !== session.subjectId || !Number.isFinite(Date.parse(session.createdAt))
      || !session.agentId || !session.runtimeGeneration) {
      issues.push({ kind: 'session', id, reason: '会话身份、归属或时间无效' })
    } else if (session.workspaceId === workspace.id && current?.agent === session.agentId && current.generation === session.runtimeGeneration) {
      sessions.push(session)
    } else if (session.workspaceId === workspace.id && recorded(session.instanceId, session.agentId)) {
      historical.push({ kind: 'session', id, instance: session.instanceId, value: session })
    } else issues.push({ kind: 'session', id, reason: '旧会话缺少可核对的本工作区实例登记' })
  }
  for (const [id, value] of Object.entries(state.restrictions)) {
    const restriction = value as Restriction
    if (!table(restriction) || id !== restriction.id || typeof restriction.active !== 'boolean'
      || !Array.isArray(restriction.deniedActions) || restriction.deniedActions.some(action => typeof action !== 'string')
      || typeof restriction.reason !== 'string' || !table(restriction.scope)) {
      issues.push({ kind: 'restriction', id, reason: '限制条目或作用域无效' })
    } else {
      const scope = restriction.scope
      const owned = [workspace.id, workspace.root, ...workspace.legacyRoots].includes(scope.workspaceId)
      const current = scope.instanceId && activeInstances.get(scope.instanceId)
      if (owned && (!scope.instanceId || current && current.agent === scope.agentId
        && (!scope.runtimeGeneration || current.generation === scope.runtimeGeneration))) {
        restrictions.push(restriction)
      } else if (owned && scope.instanceId && recorded(scope.instanceId, scope.agentId)) {
        historical.push({ kind: 'restriction', id, instance: scope.instanceId, value: restriction })
      } else issues.push({ kind: 'restriction', id, reason: '限制作用域缺少可核对的本工作区实例登记' })
    }
  }
  return { workspace, digest, restrictionVersion: state.restrictionVersion as number, sessions, restrictions, historical, issues }
}

function summarizeBusinessControl(value: ReturnType<typeof inspectBusinessControl>) {
  return { workspace_id: value.workspace.id, source_digest: value.digest, restriction_version: value.restrictionVersion,
    sessions: value.sessions.length, restrictions: value.restrictions.length,
    archived_sessions: value.historical.filter(row => row.kind === 'session').length,
    archived_restrictions: value.historical.filter(row => row.kind === 'restriction').length, issues: value.issues }
}

export function planBusinessControlImport(dataRoot: string) {
  const instances = legacyBusinessInstanceBindings(dataRoot)
  return { ...summarizeBusinessControl(inspectBusinessControl(dataRoot, instances.bindings)), instance_issues: instances.issues }
}

export async function importBusinessControl(dataRoot: string, urlFile: string, expectedDigest: string) {
  const workspace = workspaceIdentity(dataRoot)
  const db = createStore(readDatabaseUrl(urlFile))
  try {
    return await db.transaction().execute(async transaction => {
      const lock = 'hep:import:business-control:' + workspace.id
      await sql`select pg_advisory_xact_lock(hashtextextended(${lock},0))`.execute(transaction)
      const active = (await sql<{ root: string; host: string }>`select w.root, w.host from hep.workspaces w
        join hep.domain_imports d on w.id = d.workspace_id where w.id = ${workspace.id}
        and d.domain = 'instances' and d.activated_at is not null`.execute(transaction)).rows[0]
      if (active?.root !== workspace.root || active.host !== hostname()) throw new Error('先完成本工作区的实例域对账和激活')
      const instances = (await sql<{ id: string; name: string; agent: string; generation?: string }>`
        select id, name, agent_id as agent, payload->'business_control'->>'runtime_generation' as generation from hep.instances
        where workspace_id = ${workspace.id} and deleted_at is null for share`.execute(transaction)).rows
      const instanceIds = new Map(instances.map(row => [row.name, row.id]))
      const input = inspectBusinessControl(dataRoot, new Map(instances.map(row => [row.name, row])))
      if (input.issues.length || input.digest !== expectedDigest) throw new Error('业务控制对账有未解决的条目，或来源快照已变化')
      const existing = (await sql<{ source_digest: string }>`select source_digest from hep.domain_imports
        where workspace_id = ${workspace.id} and domain = 'business-control'`.execute(transaction)).rows[0]
      if (existing) {
        if (existing.source_digest !== expectedDigest) throw new Error('业务控制域已有不同来源的导入回执')
        return { status: 'unchanged', ...summarizeBusinessControl(input) }
      }
      for (const session of input.sessions) {
        await sql`insert into hep.business_sessions (instance_id, session_id, owner, created_at, payload)
          values (${instanceIds.get(session.instanceId)!}, ${session.sessionId}, ${session.subjectId},
            ${session.createdAt}::timestamptz, ${JSON.stringify(session)}::jsonb)`.execute(transaction)
      }
      for (const restriction of input.restrictions) {
        const instance = restriction.scope.instanceId ? instanceIds.get(restriction.scope.instanceId) : null
        await sql`insert into hep.restrictions (id, instance_id, workspace_id, kind, scope, resolved_at, payload)
          values (${restriction.id}, ${instance}, ${workspace.id}, 'denied-actions',
            ${JSON.stringify(restriction.scope)}::jsonb, ${restriction.active ? null : new Date().toISOString()}::timestamptz,
            ${JSON.stringify(restriction)}::jsonb)`.execute(transaction)
      }
      for (const row of input.historical) {
        await sql`insert into hep.business_control_archive (workspace_id, row_kind, legacy_id, legacy_instance_name, payload)
          values (${workspace.id}, ${row.kind}, ${row.id}, ${row.instance}, ${JSON.stringify(row.value)}::jsonb)`.execute(transaction)
      }
      await sql`insert into hep.business_control_epochs (workspace_id, restriction_version)
        values (${workspace.id}, ${input.restrictionVersion})`.execute(transaction)
      if (readLegacyBusinessControl(dataRoot).digest !== expectedDigest) throw new Error('导入期间业务控制状态发生变化，事务已取消')
      await sql`insert into hep.domain_imports (workspace_id, domain, source_digest, row_count)
        values (${workspace.id}, 'business-control', ${expectedDigest}, ${input.sessions.length + input.restrictions.length + input.historical.length})`.execute(transaction)
      return { status: 'imported', ...summarizeBusinessControl(input) }
    })
  } finally { await db.destroy() }
}
