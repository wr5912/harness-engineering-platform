import { runtimeModule } from '../../../../packages/host/hep-context/contracts/dsh-runtime.ts'

const Native = await runtimeModule('@deepseek-ai/dsh-web-app', '/opt/dsh/packages/bundle/web-app/package.json')
export const name = Native.name
export const Config = Native.Config
export const inject = Native.inject

export function apply(ctx: any, config: any): void {
  const origin = new URL(ctx.webServer.getOrigin())
  if (origin.hostname === '0.0.0.0' || origin.hostname === '[::]') origin.hostname = '127.0.0.1'
  const publicUrl = config.publicUrl ?? new URL(ctx.webServer.publicPath('/'), origin).href
  Native.apply(ctx, { ...config, publicUrl })
}
