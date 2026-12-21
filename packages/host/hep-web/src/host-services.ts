import type { Context, FiberState } from '@deepseek-ai/cordis'
import type { ConnectionRpcHandler } from '@deepseek-ai/dsh-client-connection'
import type { Loader } from '@deepseek-ai/cordis-plugin-loader'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { background as runBackground } from '@harness-engineering-platform/hep-context/background'
import { platformModuleEntries, platformModuleLabels, type ModuleStatus, type PlatformModuleId,
  type PlatformModuleState } from '@harness-engineering-platform/hep-context/module-state'
import type { PlatformStartup } from '@harness-engineering-platform/hep-context/platform-entry'
import { BUSINESS_REPOSITORY_RPC, type PlatformDomain } from '@harness-engineering-platform/hep-context/platform-rpc'
import type { PlatformAuditEvent, PlatformModules, PlatformRoute } from '@harness-engineering-platform/hep-context/platform-web'
import { recordWorkspaceAudit } from '@harness-engineering-platform/hep-persistence-postgres/audit'
import { databaseUrlFile } from '@harness-engineering-platform/hep-persistence-postgres/postgres-store'
import { createPlatformHandler } from './platform-rpc.ts'
import { createRepositorySettingsHandler } from './repository-settings.ts'

export { createInventoryHandler, createPlatformHandler, inventory } from './platform-rpc.ts'

export type { PlatformModules, PlatformRoute }

const FIBER_FAILED = 3 as FiberState.FAILED
const FIBER_ACTIVE = 2 as FiberState.ACTIVE
const FIBER_DISPOSED = 4 as FiberState.DISPOSED

type WorkspaceExtension = { id?: unknown; displayName?: unknown; statusId?: unknown }

function workspaceExtensionRegistrations(assetRoot: string): WorkspaceExtension[] {
  try {
    const { extensions } = JSON.parse(readFileSync(join(assetRoot, 'workspace.json'), 'utf8'))
    if (Array.isArray(extensions)) return extensions
  } catch {   }
  return []
}

function workspaceModuleEntries(assetRoot: string) {
  const modules = new Map<string, { entryId: string; label: string; statusId: string }>()
  for (const extension of workspaceExtensionRegistrations(assetRoot)) {
    const entryId = extension?.id
    if (typeof entryId !== 'string' || !/^[a-z][a-z0-9-]*$/.test(entryId)) continue
    const label = typeof extension.displayName === 'string' ? extension.displayName.trim() : ''
    const statusId = typeof extension.statusId === 'string' && /^[a-z][a-zA-Z0-9]{0,63}$/.test(extension.statusId)
      ? extension.statusId : ''
    modules.set(entryId, { entryId, label: label || entryId, statusId })
  }
  const counts = new Map<string, number>()
  for (const { statusId } of modules.values()) counts.set(statusId, (counts.get(statusId) ?? 0) + 1)
  return [...modules.values()].map(({ entryId, label, statusId }) => ({
    id: statusId && counts.get(statusId) === 1 && !Object.hasOwn(platformModuleEntries, statusId)
      ? statusId : `extension:${entryId}`,
    entryId, label,
  }))
}

function withRepositorySettings(assetRoot: string, route: ConnectionRpcHandler, notify: PlatformModules['notify']): ConnectionRpcHandler {
  const repository = createRepositorySettingsHandler(assetRoot, () => notify(['catalog', 'agents', 'assistant']))
  return (endpoint, payload, signal, peer) => endpoint.startsWith(BUSINESS_REPOSITORY_RPC)
    ? repository(endpoint.slice(BUSINESS_REPOSITORY_RPC.length), payload, signal, peer)
    : route(endpoint, payload, signal, peer)
}

export async function recordPlatformAudit(assetRoot: string, event: PlatformAuditEvent) {
  const connection = databaseUrlFile()
  if (!connection) throw new Error('缺少平台 PostgreSQL 审计连接')
  await recordWorkspaceAudit(assetRoot, connection, event)
}

export function createPlatformModules(ctx: Context, assetRoot: string, startup: PlatformStartup, notify: PlatformModules['notify']): PlatformModules {
  const domains: Partial<Record<PlatformRoute, ConnectionRpcHandler>> = {}
  const status = new Map<string, ModuleStatus>()
  const backgroundIssues = new Map<string, { reason: string, fiber: unknown }>()
  const modules = [
    ...(Object.keys(platformModuleEntries) as PlatformModuleId[]).map(id => ({
      id, entryId: platformModuleEntries[id], label: platformModuleLabels[id],
    })),
    ...workspaceModuleEntries(assetRoot),
  ]
  let loader: Loader | undefined
  ctx.inject(['loader'], child => {
    child.effect(() => {
      loader = child.loader
      return () => { loader = undefined }
    })
  })

  function snapshot() {
    const entries = new Map([...loader?.entries() ?? []].map(entry => [entry.options.id, entry]))
    const loading = Boolean(loader?.getTasks().length)
    return modules.map(({ id, entryId, label }) => {
      const entry = entries.get(entryId)
      let state: PlatformModuleState = 'disabled'
      let reason = '当前 Profile 未启用'
      try {
        if (entry && !entry.disabled) {
          const failed = entry.fiber?.state === FIBER_FAILED || (!entry.fiber || entry.fiber.state === FIBER_DISPOSED) && !loading
          const issue = backgroundIssues.get(id)
          if (issue && issue.fiber !== entry.fiber) backgroundIssues.delete(id)
          if (failed) {
            state = 'failed'
            reason = '模块启动失败，请查看平台启动日志'
          } else if (entry.fiber?.state === FIBER_ACTIVE) {
            if (issue && issue.fiber === entry.fiber) {
              state = 'degraded'
              reason = issue.reason
            } else if (id === 'business' && (!domains.agents || !domains.instances)) {
              state = 'degraded'
              reason = '业务资产或实例管理路由尚未登记'
            } else {
              state = 'ok'
              reason = '已就绪'
            }
          } else {
            state = 'degraded'
            reason = '正在启动或等待依赖模块'
          }
        }
      } catch {
        state = 'failed'
        reason = '模块配置无法读取，请查看平台启动日志'
      }
      const previous = status.get(id)
      if (previous?.state === state && previous.reason === reason) return previous
      const current: ModuleStatus = {
        id, label, state, reason, since: new Date().toISOString(),
        ...(state === 'failed' || state === 'degraded' ? { recover: 'hep platform status' } : {}),
      }
      status.set(id, current)
      return current
    })
  }

  return {
    assetRoot, startup, notify, snapshot,
    recordAudit: event => recordPlatformAudit(assetRoot, event),
    dispatch: withRepositorySettings(assetRoot, createPlatformHandler(assetRoot, domains, { snapshot }), notify),
    register(owner, route, handler) {
      if (domains[route]) throw new Error(`平台路由已登记：${route}`)
      owner.effect(() => {
        domains[route] = handler
        return () => { if (domains[route] === handler) delete domains[route] }
      })
    },
    degraded(id, reason) {
      const entry = [...loader?.entries() ?? []].find(entry => entry.options.id === platformModuleEntries[id])
      backgroundIssues.set(id, { reason, fiber: entry?.fiber })
    },
  }
}

export function background(ctx: Context, id: PlatformModuleId, name: string, fn: () => unknown | Promise<unknown>, signal?: AbortSignal): Promise<void> {
  return runBackground(name, fn, { signal, onError(type) {
    ctx.platformWeb.degraded(id, `${name}失败，请查看平台日志`)
    ctx.logger('hep-background').warn('%s / %s: %s', id, name, type)
  } })
}
