import { createHash } from 'node:crypto'
import { lstatSync, readFileSync } from 'node:fs'
import { workspaceLocalPath } from '@harness-engineering-platform/hep-context/paths'
import type { workspaceIdentity } from '@harness-engineering-platform/hep-context/workspace'
import type { InstanceBinding, Restriction, SessionBinding } from './contract.ts'

type Workspace = ReturnType<typeof workspaceIdentity>
type Issue = { kind: 'session' | 'restriction' | 'staged-receipt'; id: string; reason: string }
type InstanceIdentity = { agent: string; generation?: string }
type HistoricalRow = { kind: 'session' | 'restriction'; id: string; instance: string; value: SessionBinding | Restriction }

type LegacyState = {
  schemaVersion: number
  restrictionVersion: number
  sessions: Record<string, unknown>
  restrictions: Record<string, unknown>
  instances?: Record<string, Pick<InstanceBinding, 'instanceId' | 'agentId' | 'workspaceId'>>
}

function table(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function classifyLegacyBusinessControl(state: LegacyState, workspace: Workspace, activeInstances: ReadonlyMap<string, InstanceIdentity>) {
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
  return { restrictionVersion: state.restrictionVersion, sessions, restrictions, historical, issues }
}

export function readLegacyBusinessControl(dataRoot: string) {
  const path = workspaceLocalPath(dataRoot, 'business-control', 'state.json')
  let bytes: Buffer | undefined
  try {
    if (!lstatSync(path).isFile()) throw new Error('业务控制状态必须是普通文件')
    bytes = readFileSync(path)
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  const state: LegacyState = bytes ? JSON.parse(bytes.toString('utf8')) : {
    schemaVersion: 1, restrictionVersion: 0, sessions: {}, restrictions: {},
  }
  if (state.schemaVersion !== 1 || !Number.isSafeInteger(state.restrictionVersion) || state.restrictionVersion < 0
    || !table(state.sessions) || !table(state.restrictions)
    || state.instances !== undefined && !table(state.instances)) throw new Error('业务控制状态格式或限制版本无效')
  return {
    digest: createHash('sha256').update(bytes ?? '').digest('hex'),
    classify(workspace: Workspace, activeInstances: ReadonlyMap<string, InstanceIdentity>) {
      return classifyLegacyBusinessControl(state, workspace, activeInstances)
    },
  }
}
