import type { Context } from '@deepseek-ai/cordis'
import { applyBusinessGateway } from '../business-control/index.ts'
import { platformEntryUrl } from '../business-control/group-link.ts'
import type {} from './service.ts'

export const name = 'hep-gateway'
export const inject = ['hepModules']

export async function apply(ctx: Context) {
  const { assetRoot, startup } = ctx.hepModules
  platformEntryUrl(assetRoot, startup)
  await applyBusinessGateway(ctx, assetRoot, type => {
    ctx.hepModules.degraded('gateway', '处理网关请求时发生异常，请查看平台日志')
    ctx.logger('hep-background').warn('gateway / 处理网关 HTTP 请求: %s', type)
  })
}
