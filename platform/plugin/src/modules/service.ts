import type { Context, FiberState } from '@deepseek-ai/cordis'
import type { ConnectionRpcHandler } from '@deepseek-ai/dsh-client-connection'
import type { Loader } from '@deepseek-ai/cordis-plugin-loader'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { background as runBackground } from '../background.ts'
import { createPlatformHandler } from '../platform-rpc.ts'
import type { PlatformStartup } from '../platform-entry.ts'
import type { PlatformDomain } from '../realtime/client.ts'
import { platformModuleEntries, platformModuleLabels, type ModuleStatus, type PlatformModuleId, type PlatformModuleState } from './state.ts'

export type PlatformRoute = 'agents' | 'assistant' | 'control' | 'database' | 'delivery' | 'sdk' | 'evaluation' | 'feedback' | 'instances' | 'mcp' | 'models'

// 与锁定 Cordis 的启动审计相同。FiberState 是 const enum，运行时不导出。
const FIBER_FAILED = 3 as FiberState.FAILED
const FIBER_ACTIVE = 2 as FiberState.ACTIVE
const FIBER_DISPOSED = 4 as FiberState.DISPOSED

export interface PlatformModules {
  assetRoot: string
  startup: PlatformStartup
  dispatch: ConnectionRpcHandler
  notify: (domains: readonly PlatformDomain[], ids?: readonly string[]) => void
  register(ctx: Context, route: PlatformRoute, handler: ConnectionRpcHandler): void
  snapshot(): ModuleStatus[]
  degraded(id: PlatformModuleId, reason: string): void
}

declare module '@deepseek-ai/cordis' {
  interface Context { platformWeb: PlatformModules }
}

type WorkspaceExtension = { id?: unknown; displayName?: unknown; statusId?: unknown }

function workspaceExtensionRegistrations(assetRoot: string): WorkspaceExtension[] {
  try {
    const { extensions } = JSON.parse(readFileSync(join(assetRoot, 'workspace.json'), 'utf8'))
    if (Array.isArray(extensions)) return extensions
  } catch { /* 缺失或无效的扩展声明不影响平台基础模块。 */ }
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

/** Loader 保留激活结果，平台只记录自身后台故障及状态变化的时间。 */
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
            state = issue && issue.fiber === entry.fiber ? 'degraded' : 'ok'
            if (state === 'degraded' && issue) reason = issue.reason
            else reason = '已就绪'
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
    dispatch: createPlatformHandler(assetRoot, domains, { snapshot }),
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
