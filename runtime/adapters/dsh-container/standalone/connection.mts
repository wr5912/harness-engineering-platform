import type { Context } from '@deepseek-ai/cordis'
import { runtimeModule } from '../../../../packages/host/hep-context/contracts/dsh-runtime.ts'

const Native = await runtimeModule<typeof import('@deepseek-ai/dsh-client-connection')>('@deepseek-ai/dsh-client-connection')
export const name = 'standalone-connection'
export const inject = ['webServer']
export const Config = Native.Config

export async function apply(ctx: Context, config: Parameters<typeof Native.apply>[1]) {
  Native.apply(ctx, config)
  await ctx.inject(['connection.authentication', 'connection'], owner => {
    const { browserPeer } = owner.connection
    owner['connection.authentication'].register({ authenticate: () => browserPeer })
    owner.effect(() => owner.webServer.register({
      kind: 'exact', path: Native.CONNECT_PATH, auth: 'required',
      handler(_request, response) { response.writeHead(302, { location: './api/remote.mux' }); response.end() },
    }))
  })
}
