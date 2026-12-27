import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import { validatePlatformRemoteAccessUrl } from '@harness-engineering-platform/hep-context/platform-entry'
import { REMOTE_ACCESS_URL } from './remote-access.ts'

export const name = 'hep-platform-client'

export function apply(ctx: Context): void {
  const configured = process.env.HEP_PLATFORM_REMOTE_ACCESS_URL
  const assetRoot = process.env.HARNESS_ASSET_ROOT
  if (!configured || !assetRoot) return

  let url: string
  try {
    url = validatePlatformRemoteAccessUrl(assetRoot, configured)
  } catch {
    ctx.logger.warn('远程连接的公网地址须为无凭据的 HTTPS 地址，路径须匹配当前平台基址')
    return
  }
  ctx.inject(['webServer'], scope => {
    scope.on('webserver/index-inject', table => {
      table.push({ kind: 'global', name: REMOTE_ACCESS_URL, value: url })
    })
  })
}
