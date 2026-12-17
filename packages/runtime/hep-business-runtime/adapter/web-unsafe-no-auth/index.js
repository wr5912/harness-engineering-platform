export const name = 'web-unsafe-no-auth'
export const inject = ['connection', 'connection.authentication', 'webServer']

export function apply(ctx) {
  const { connection, webServer } = ctx
  ctx['connection.authentication'].register({
    authenticate: () => connection.browserPeer,
  })
  ctx.on('webserver/entry-url', (base, entries) => {
    const url = new URL(base)
    url.pathname = webServer.publicPath(url.pathname)
    entries.push({ label: 'dsh web', url: url.href, open: true })
  })
  ctx.on('webserver/index-inject', table => {
    table.push({ kind: 'global', name: '__DSH_TRANSPORT__', value: { ownsHost: true } })
  })
}
