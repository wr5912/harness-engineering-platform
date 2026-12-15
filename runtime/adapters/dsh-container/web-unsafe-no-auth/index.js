export const name = 'web-unsafe-no-auth'
export const inject = ['connection', 'connection.authentication', 'webServer']

export function apply(ctx) {
  const connection = ctx.connection
  // 无认证模式已向 LAN 浏览器开放 Host API，设置页也需读取同一 Host 文档。
  ctx.on('webserver/index-inject', (table) => {
    table.push({ kind: 'global', name: '__DSH_TRANSPORT__', value: { ownsHost: true } })
  })
  ctx['connection.authentication'].register({ authenticate: () => connection.browserPeer })
  ctx.on('webserver/authorize', (_request, policy) => policy === 'anonymous'
    ? { kind: 'allow' } : { kind: 'allow', peer: connection.browserPeer }, { prepend: true })
  ctx.on('webserver/entry-url', (base, entries) => {
    entries.push({ label: 'dsh web', url: new URL(ctx.webServer.publicPath('/'), base).href, open: true })
  })
}
