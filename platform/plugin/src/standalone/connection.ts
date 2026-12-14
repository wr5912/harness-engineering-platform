import type { Context } from '@deepseek-ai/cordis'
import type { ConnectionConfig } from '@deepseek-ai/dsh-client-connection'
import { runtimeModule } from '../../../../runtime/adapters/dsh-web/src/resolve-runtime.ts'

const Native: typeof import('@deepseek-ai/dsh-client-connection') = await runtimeModule('@deepseek-ai/dsh-client-connection')
export const name = 'standalone-connection'
export const inject = ['webServer']
export const Config = Native.Config

/** 独立实例共享原生 owner Peer；不签发登录身份、Cookie 或访问 Token。 */
export function apply(ctx: Context, config: ConnectionConfig) {
  Native.apply(ctx, config)
  ctx.inject(['connection', 'connection.authentication'], scope => {
    const connection = scope.connection as InstanceType<typeof Native.HostConnectionService>
    scope['connection.authentication'].register({ authenticate: () => connection.browserPeer })
  })
  ctx.on('webserver/index-inject', table => table.push({ kind: 'global', name: '__DSH_CONNECTION_RECOVERY__', value: config.recovery?.get() }))
  ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: Native.CONNECT_PATH, auth: 'anonymous',
    handler: (_req, res) => { res.writeHead(302, { location: './api/remote.mux' }); res.end() } }))
}
