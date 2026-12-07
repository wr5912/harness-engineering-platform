import type { Context } from '@deepseek-ai/cordis'
import { applyBusinessGateway } from '../business-control/index.ts'
import type {} from './service.ts'
import type {} from './business.ts'
import type { GatewayRoutes } from '../business-control/gateway.ts'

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
