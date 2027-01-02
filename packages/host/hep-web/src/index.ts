import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-api-settings-controller'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/cordis-plugin-loader'
import type * as NativeWebApp from '@deepseek-ai/dsh-web-app'
import type {} from '@harness-engineering-platform/hep-branding'
import { runtimeModule } from '@harness-engineering-platform/hep-context/dsh-runtime'
import { finishPlatformBootstrap } from '@harness-engineering-platform/hep-context/platform-entry'
import platformLogo from '../assets/harness-logo.svg'
import { applyAuthentication } from './auth.ts'
import { bindConversationWorkspace, relocateManagementSession } from './conversation-workspace.ts'
import { registerShell } from './register-shell.ts'
import { managedWebRequiredModules } from './host-services.ts'

export { background, createInventoryHandler, createPlatformHandler, inventory } from '@harness-engineering-platform/hep-web/host-services'
export { registerShell }

const WebApp: typeof NativeWebApp = await runtimeModule('@deepseek-ai/dsh-web-app')

export const name = 'hep-web'
export const inject = ['connection', 'connection:authentication', 'webServer', 'platformBranding', 'credentials', 'workspaceRegistry', 'workspaceController', 'sessionController', 'settingsController', 'workingDirectory']
export const Config = WebApp.Config
export type Config = NativeWebApp.Config

export async function apply(ctx: Context, config: Config) {
  Object.assign(process.report, { excludeNetwork: true })
  const assetRoot = process.env.HARNESS_ASSET_ROOT
  if (!assetRoot) throw new Error('未设置 HARNESS_ASSET_ROOT')
  await bindConversationWorkspace(ctx, assetRoot)
  ctx.on('agent/created', async ({ agent, signal }) => {
    await relocateManagementSession(assetRoot, (ctx as any).workingDirectory, agent, signal)
  })
  const branding = ctx.platformBranding
  await applyAuthentication(ctx, assetRoot, branding, undefined, config.publicUrl)
  const icon = `<link rel="icon" type="image/svg+xml" href="${platformLogo.replaceAll('&', '&amp;').replaceAll('"', '&quot;')}" />`
  ctx.effect(() => ctx.webServer.tapIndex(html => html
    .replace(/<link\b[^>]*\brel=["'](?:shortcut )?icon["'][^>]*>/gi, '')
    .replace(/<title>[^<]*<\/title>/i, () => `<title>${branding().name.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')}</title>`)
    .replace('</head>', `${icon}</head>`)))
  const fallback = new URL(ctx.webServer.publicPath('/'), ctx.webServer.getOrigin()).href
  const startup = { publicUrl: config.publicUrl, host: ctx.webServer.host, fallback }
  registerShell(ctx, assetRoot, startup, managedWebRequiredModules)
  ctx.inject(['webApp'], child => {
    finishPlatformBootstrap(assetRoot, child.webApp.getAdvertisedUrl())
  })
}
