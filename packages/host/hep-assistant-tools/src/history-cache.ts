import { setImmediate as yieldToLoop } from 'node:timers/promises'
import type { Context } from '@deepseek-ai/cordis'
import { workspaceOwnsManagementCwd } from '@harness-engineering-platform/hep-context/workspace'
import { assistantProjection, projectionKey, type AssistantState } from './assistant-projection.ts'

type HistoryServices = Pick<Context, 'sessionPersistence' | 'sessionQuery' | 'sessionData' | 'sessions' | 'agents'>
type Observation = Awaited<ReturnType<HistoryServices['sessionQuery']['observeSession']>>

export function projectHistory(observation: Pick<Observation, 'header' | 'inheritedEventCount' | 'events'>, signal?: AbortSignal) {
  let state = assistantProjection.init(observation.header, observation.inheritedEventCount) as AssistantState
  for (const event of observation.events) {
    signal?.throwIfAborted()
    state = assistantProjection.apply(state, event) as AssistantState
  }
  return state
}

export async function prepareAssistantHistory(root: string, services: HistoryServices, signal: AbortSignal,
  register: (id: string, cwd: string, state: AssistantState) => void) {
  const summary = { prepared: 0, skipped: 0, failed: 0 }
  for (const before of await services.sessionPersistence.list({ signal })) {
    signal.throwIfAborted()
    const header = before.header, id = header.id
    if (typeof header.cwd !== 'string' || !workspaceOwnsManagementCwd(root, header.cwd) || before.formatStatus === 'migration-required'
      || services.sessions.get(id) || services.agents.get(id)) {
      summary.skipped++
      continue
    }
    try {
      const state = services.sessionData.getStatesFromCache(header, [projectionKey])?.states[projectionKey] as AssistantState | undefined
      if (state) {
        register(id, header.cwd, state)
        summary.skipped++
        continue
      }
      // 原生查询复用冷会话的只读投影，原始会话日志保持原样。
      using observation = await services.sessionQuery.observeSession(id, { signal })
      if (observation.source === 'prepared') {
        register(id, header.cwd, projectHistory(observation, signal))
        summary.prepared++
      }
      else summary.skipped++
    } catch (error) {
      signal.throwIfAborted()
      summary.failed++
    }
    await yieldToLoop(undefined, { signal })
  }
  return summary
}
