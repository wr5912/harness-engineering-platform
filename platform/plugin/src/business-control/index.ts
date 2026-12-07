import type { Context } from '@deepseek-ai/cordis'
import { getBusinessControl } from './core.ts'
import { startBusinessGateway, type GatewayRoutes } from './gateway.ts'
import { validateBusinessGateway } from './configuration.ts'
import { ensureBusinessSecret } from './secret-file.ts'
export { ensureBusinessSecret, resolveBusinessSecretFile } from './secret-file.ts'
export { startBusinessGateway, allowedBusinessPath, resolveBusinessInstance } from './gateway.ts'
export { businessAssertionHeaders, readBusinessAssertion, signBusinessAssertion, verifyBusinessAssertion, readBusinessSecret, businessRpcDigest } from './transport.ts'
export type { BusinessGatewayConfig, BusinessGatewayHandle } from './gateway.ts'

/** 管理平台启动独立业务监听；管理登录、owner Connection及浏览器来源保持独立。 */
export async function applyBusinessGateway(ctx: Context, assetRoot: string, onUnexpected?: (type: string) => void, control = getBusinessControl(assetRoot)): Promise<GatewayRoutes | undefined> {
  const { enabled, gateway } = control.config()
  if (!gateway) return
  validateBusinessGateway(gateway)
  if (enabled && gateway.sharedSecretFile) {
    try { ensureBusinessSecret(assetRoot, gateway.sharedSecretFile) }
    catch { /* 发布接入单独核对密钥，开发实例仍可运行。 */ }
  }
  const config = gateway
  const handle = await startBusinessGateway(assetRoot, config, onUnexpected, () => ctx.get('platformFeedback')?.receive, control)
  control.setAvailable(true)
  ctx.effect(() => () => { control.setAvailable(false); return handle.close() }, '业务网关独立监听')
  return handle.routes
}

export { registerBusinessReport, readBusinessReport, setBusinessReportHeaderResolver } from './reports.ts'
