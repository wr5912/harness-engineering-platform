import { setImmediate as yieldToLoop } from 'node:timers/promises'
import type { Context } from '@deepseek-ai/cordis'
import { workspaceOwnsManagementCwd } from '@harness-engineering-platform/hep-context/workspace'
import { projectionKey } from './assistant-projection.ts'

type HistoryServices = Pick<Context, 'sessionPersistence' | 'sessionQuery' | 'sessionProjections' | 'sessions' | 'agents'>

export async function prepareAssistantHistory(root: string, services: HistoryServices, signal: AbortSignal) {
  const summary = { prepared: 0, skipped: 0, failed: 0 }
  for (const before of await services.sessionPersistence.list({ signal })) {
    signal.throwIfAborted()
    const header = before.header, id = header.id
    if (typeof header.cwd !== 'string' || !workspaceOwnsManagementCwd(root, header.cwd) || before.formatStatus === 'migration-required'
      || services.sessions.get(id) || services.agents.get(id)
      || services.sessionProjections.getProjectionsFromCache(header, [projectionKey])?.values[projectionKey] !== undefined) {
      summary.skipped++
      continue
    }
    try {
      // 原生查询复用冷会话的只读投影，原始会话日志保持原样。
      using observation = await services.sessionQuery.observeSession(id, { signal })
      if (observation.source === 'prepared') summary.prepared++
      else summary.skipped++
    } catch (error) {
      signal.throwIfAborted()
      summary.failed++
    }
    await yieldToLoop(undefined, { signal })
  }
  return summary
}
