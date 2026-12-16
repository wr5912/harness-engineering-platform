import type { Context } from '@deepseek-ai/cordis'
import type {} from '@harness-engineering-platform/hep-business-control'
import { applyBusinessGateway, type GatewayRoutes } from '@harness-engineering-platform/hep-gateway/gateway'

declare module '@deepseek-ai/cordis' { interface Context { platformGateway: GatewayRoutes } }

export const name = 'hep-gateway'
export const inject = ['platformWeb', 'platformBusinessControl']

export async function apply(ctx: Context) {
  const { assetRoot } = ctx.platformWeb
  const routes = await applyBusinessGateway(ctx, assetRoot, type => {
    ctx.platformWeb.degraded('gateway', '处理网关请求时发生异常，请查看平台日志')
    ctx.logger('hep-background').warn('gateway / 处理网关 HTTP 请求: %s', type)
  }, ctx.platformBusinessControl.authority)
  if (routes) ctx.provide('platformGateway', routes)
}
