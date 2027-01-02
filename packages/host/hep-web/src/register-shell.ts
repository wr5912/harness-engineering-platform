import type { Context } from '@deepseek-ai/cordis'
import type { WebAuthRequest } from '@deepseek-ai/dsh-host-webserver'
import type { PlatformModuleId } from '@harness-engineering-platform/hep-context/module-state'
import { bindPlatformEntry, type PlatformStartup } from '@harness-engineering-platform/hep-context/platform-entry'
import { CHANNEL, PLATFORM_UPDATE_RPC, PLATFORM_UPDATE_UPLOAD } from '@harness-engineering-platform/hep-context/platform-rpc'
import { createPlatformModules } from '@harness-engineering-platform/hep-web/host-services'
import { createPlatformEvents } from './events.ts'
import { createPlatformUpdateSettings } from './platform-update-settings.ts'
import { registerPlatformUpdateUpload } from './platform-update-upload.ts'

function readinessAuthentication({ headers }: WebAuthRequest) {
  const hasCredential = headers instanceof Headers
    ? headers.has('authorization') || headers.has('cookie')
    : Boolean(headers.authorization || headers.cookie)
  return hasCredential ? 'required' as const : 'anonymous' as const
}

export function registerShell(ctx: Context, assetRoot: string, startup: PlatformStartup, requiredModules: readonly PlatformModuleId[] = []) {
  bindPlatformEntry(assetRoot, startup.publicUrl ?? startup.fallback, startup.host)
  const registrationContext = ctx.extend({ webServer: ctx.webServer })
  const events = createPlatformEvents(assetRoot)
  events.register(registrationContext)
  const modules = createPlatformModules(ctx, assetRoot, startup, events.notify, requiredModules)
  ctx.provide('platformWeb', modules)
  const upgrades = createPlatformUpdateSettings(assetRoot, ctx.webServer.publicPath(PLATFORM_UPDATE_UPLOAD))
  ctx.effect(() => upgrades.dispose)
  registerPlatformUpdateUpload(registrationContext, upgrades.upload, startup.publicUrl)
  registrationContext.connection.rpc.handle(CHANNEL, (endpoint, payload, signal, peer) => endpoint.startsWith(PLATFORM_UPDATE_RPC)
    ? upgrades.handle(endpoint.slice(PLATFORM_UPDATE_RPC.length), payload, signal, peer)
    : modules.dispatch(endpoint, payload, signal, peer))
  for (const path of ['/healthz', '/readyz']) {
    ctx.effect(() => ctx.webServer.register({ kind: 'exact', path, auth: path === '/readyz' ? readinessAuthentication : 'anonymous', handler(req, res, peer) {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, { allow: 'GET, HEAD' }); res.end(); return
      }
      const states = path === '/readyz' ? modules.snapshot() : undefined
      const ready = !states?.some(item => item.state !== 'ok' && item.state !== 'disabled')
      res.writeHead(ready ? 200 : 503, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      const body = states ? { ready, ...(peer ? { modules: states } : {}) } : { alive: true }
      res.end(req.method === 'HEAD' ? undefined : JSON.stringify(body))
    } }))
  }
}
