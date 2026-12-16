import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-settings-controller'
import type { WebAuthRequest } from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/cordis-plugin-loader'
import type * as NativeWebApp from '@deepseek-ai/dsh-web-app'
import { applyAuthentication } from './auth.ts'
import { CHANNEL } from './protocol.ts'
import { runtimeModule } from '../../../runtime/adapters/dsh-web/src/resolve-runtime.ts'
import { createPlatformEvents } from './realtime/index.ts'
import logo from '../assets/harness-logo.svg'
import { bindPlatformEntry, type PlatformStartup } from './platform-entry.ts'
import { finishPlatformBootstrap } from '../../service-records.mts'
import { bindConversationWorkspace, relocateManagementSession } from './conversation-workspace.ts'
import { createPlatformModules } from './modules/service.ts'
import { databaseRpc } from './database/rpc.ts'
import type {} from './database/config.ts'
import type {} from './branding-config.ts'
import { registerTaskFilePrune } from './task-file-prune.ts'

export { createInventoryHandler, createPlatformHandler, inventory } from './platform-rpc.ts'
export { background } from './modules/service.ts'

// 使用启动器核对过的全局 Runtime；开发依赖只提供类型和隔离测试环境。
const WebApp: typeof NativeWebApp = await runtimeModule('@deepseek-ai/dsh-web-app')

export const name = 'harness-platform'
export const inject = ['connection', 'connection.authentication', 'webServer', 'platformBranding', 'credentials', 'workspaceRegistry', 'workspaceController', 'sessionController', 'settingsController', 'workingDirectory']
export const Config = WebApp.Config
export type Config = NativeWebApp.Config

function readinessAuthentication({ headers }: WebAuthRequest) {
  const hasCredential = headers instanceof Headers
    ? headers.has('authorization') || headers.has('cookie')
    : Boolean(headers.authorization || headers.cookie)
  return hasCredential ? 'required' as const : 'anonymous' as const
}

export function registerShell(ctx: Context, assetRoot: string, startup: PlatformStartup, databaseEnabled = () => false) {
  bindPlatformEntry(assetRoot, startup.publicUrl ?? startup.fallback, startup.host)
  // 原生 Connection 提供方可没有 webServer 注入。仅给注册子上下文绑定载体。
  const registrationContext = ctx.extend({ webServer: ctx.webServer })
  const events = createPlatformEvents(assetRoot)
  events.register(registrationContext)
  const modules = createPlatformModules(ctx, assetRoot, startup, events.notify)
  ctx.provide('hepModules', modules)
  modules.register(ctx, 'database', databaseRpc(ctx, databaseEnabled))
  registrationContext.connection.rpc.handle(CHANNEL, modules.dispatch)
  for (const path of ['/healthz', '/readyz']) {
    ctx.effect(() => ctx.webServer.register({ kind: 'exact', path, auth: path === '/readyz' ? readinessAuthentication : 'anonymous', handler(req, res, peer) {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, { allow: 'GET, HEAD' }); res.end(); return
      }
      const states = path === '/readyz' ? modules.snapshot() : undefined
      const ready = !states?.some(item => item.state === 'failed' || item.state === 'degraded')
      res.writeHead(ready ? 200 : 503, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      const body = states ? { ready, ...(peer ? { modules: states } : {}) } : { alive: true }
      res.end(req.method === 'HEAD' ? undefined : JSON.stringify(body))
    } }))
  }
}

export async function apply(ctx: Context, config: Config) {
  // 原生文件锁会读取诊断报告；离线环境不得因此同步等待反向 DNS。
  Object.assign(process.report, { excludeNetwork: true })
  const assetRoot = process.env.HARNESS_ASSET_ROOT
  if (!assetRoot) throw new Error('未设置 HARNESS_ASSET_ROOT')
  await bindConversationWorkspace(ctx, assetRoot)
  ctx.on('agent/created', async ({ agent, signal }) => {
    await relocateManagementSession(assetRoot, (ctx as any).workingDirectory, agent, signal)
  })
  const branding = ctx.platformBranding
  await applyAuthentication(ctx, assetRoot, branding)
  // 替换原生明暗主题图标，避免浏览器从多条候选中继续选择 DSH 图标。
  const icon = `<link rel="icon" type="image/svg+xml" href="${logo.replaceAll('&', '&amp;').replaceAll('"', '&quot;')}" />`
  ctx.effect(() => ctx.webServer.tapIndex(html => html
    .replace(/<link\b[^>]*\brel=["'](?:shortcut )?icon["'][^>]*>/gi, '')
    .replace(/<title>[^<]*<\/title>/i, () => `<title>${branding().name.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')}</title>`)
    .replace('</head>', `${icon}</head>`)))
  const fallback = new URL(ctx.webServer.publicPath('/'), ctx.webServer.getOrigin()).href
  const startup = { publicUrl: config.publicUrl, host: ctx.webServer.host, fallback }
  const publicUrl = config.publicUrl ?? fallback
  let databaseEnabled: (() => boolean) | undefined
  ctx.inject(['platformDatabaseBrowserEnabled'], child => {
    child.effect(() => {
      databaseEnabled = child.platformDatabaseBrowserEnabled
      return () => { databaseEnabled = undefined }
    })
  })
  registerShell(ctx, assetRoot, startup, () => databaseEnabled?.() === true)
  await WebApp.apply(ctx, { ...config, publicUrl })
  finishPlatformBootstrap(assetRoot, publicUrl)
  registerTaskFilePrune(ctx, assetRoot)
}
