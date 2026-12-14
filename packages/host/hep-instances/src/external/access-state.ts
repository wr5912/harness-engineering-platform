import { randomUUID } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { ExternalAccessBinding, LegacyInvocation } from '@harness-engineering-platform/hep-persistence-postgres/external-access-archive'
import type { ExternalSessionBinding } from '@harness-engineering-platform/hep-persistence-postgres/external-invocations'
import { workspaceLocalPath } from '@harness-engineering-platform/hep-context/paths'
import { programRoot } from '@harness-engineering-platform/hep-context/workspace'
import { loadExternalPostgresAuthority, type ExternalPostgresAuthority } from './postgres-authority.ts'
import { ExternalAccessError } from './registry.ts'

type FilesystemState = { kind: 'filesystem'; root: string }
type PostgresState = { kind: 'postgres'; root: string } & ExternalPostgresAuthority<'external-invocations'>
export type ExternalAccessState = FilesystemState | PostgresState

type FileData = { schemaVersion: 1; sessions: ExternalSessionBinding[]; requests: LegacyInvocation[] }
function statePath(root: string) { return workspaceLocalPath(root, 'external-instances', 'sessions.json') }

export function readExternalFileState(state: FilesystemState): FileData {
  const path = statePath(state.root), value = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : { schemaVersion: 1, sessions: [], requests: [] }
  if (value.schemaVersion !== 1 || !Array.isArray(value.sessions) || !Array.isArray(value.requests)) throw new ExternalAccessError('invalid_state', '接入会话记录格式无效', 503)
  return value
}

export function updateExternalFileState<T>(authority: FilesystemState, callback: (state: FileData) => T): T {
  const path = statePath(authority.root); mkdirSync(dirname(path), { recursive: true, mode: 0o700 }); let fd: number
  try { fd = openSync(path + '.lock', 'wx', 0o600) } catch { throw new ExternalAccessError('conflict', '接入会话正在更新，请查询原请求结果', 409) }
  const temporary = path + '.' + randomUUID() + '.tmp'
  try { const state = readExternalFileState(authority), result = callback(state); writeFileSync(temporary, JSON.stringify(state) + '\n', { mode: 0o600, flag: 'wx' }); renameSync(temporary, path); return result }
  finally { closeSync(fd); rmSync(path + '.lock', { force: true }); rmSync(temporary, { force: true }) }
}

export async function externalPostgresOperation<T>(operation: () => Promise<T>): Promise<T> {
  try { return await operation() }
  catch (error) {
    if (error instanceof ExternalAccessError) throw error
    const code = (error as { code?: string } | undefined)?.code
    if (code === 'external_migration_required') throw new ExternalAccessError(code, '外接会话数据尚未随业务控制域迁移', 503)
    if (code === 'external_management_migration_required') throw new ExternalAccessError(code, '外接管理状态和回执尚未随业务控制域迁移', 503)
    if (code === 'external_audit_migration_required') throw new ExternalAccessError(code, '外接审计归档尚未迁移，请先核对和补录', 503)
    if (code === 'external-management-conflict') throw new ExternalAccessError('conflict', '请求标识已用于不同操作', 409)
    if (code === 'external-other-save-pending') throw new ExternalAccessError('external_other_save_pending', '该实例已有未完成的保存请求，请先核对原操作', 409)
    if (code === 'request_conflict') throw new ExternalAccessError(code, '请求标识已用于其他操作', 409)
    if (code === 'configuration_changed') throw new ExternalAccessError(code, '原请求的接入绑定已变化，不能沿用旧回执', 409)
    if (code === 'session_forbidden') throw new ExternalAccessError(code, '会话不属于本次主体和接入绑定', 403)
    throw new ExternalAccessError('postgres_unavailable', '外接业务 PostgreSQL 暂不可用，请保留请求标识并稍后查询', 503)
  }
}

export async function selectExternalAccessState(root: string): Promise<ExternalAccessState> {
  return externalPostgresOperation(async () => {
    const location = await loadExternalPostgresAuthority(programRoot(), 'external-invocations')
    if (!location) return { kind: 'filesystem', root }
    await location.store.checkExternalInvocationAuthority(root, location.url)
    return { kind: 'postgres', root, ...location }
  })
}

export function readExternalRequest(state: ExternalAccessState, scope: ExternalAccessBinding, requestId: string) {
  if (state.kind === 'postgres') {
    return externalPostgresOperation(() => state.store.readExternalInvocationStatus(state.root, state.url, { ...scope, requestId }))
  }
  return readExternalFileState(state).requests.find(value => value.id === requestId)
}

export async function requireExternalSession(state: ExternalAccessState, scope: ExternalAccessBinding, id: string) {
  const session = state.kind === 'postgres'
    ? await externalPostgresOperation(() => state.store.readExternalSessionBinding(state.root, state.url, scope, id))
    : readExternalFileState(state).sessions.find(value => value.id === id && value.instanceId === scope.instanceId
      && value.bindingDigest === scope.bindingDigest && value.subjectId === scope.subjectId)
  if (!session) throw new ExternalAccessError('session_forbidden', '会话不属于本次主体和接入绑定', 403)
  return session
}
