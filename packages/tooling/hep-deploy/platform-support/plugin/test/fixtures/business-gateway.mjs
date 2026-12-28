import { randomBytes } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export function trustedBusinessProxy(root, gateway, origin) {
  const proof = randomBytes(32).toString('base64url')
  const credentials = join(root, '.hep/state/credentials')
  mkdirSync(credentials, { recursive: true, mode: 0o700 })
  writeFileSync(join(credentials, 'proxy-token'), proof, { mode: 0o600 })
  gateway.proxyOrigin = origin
  gateway.trustedProxy = { addresses: ['127.0.0.1'], secretFile: '.hep/state/credentials/proxy-token' }
  return proof
}

export function runtimeUrl(ctx, path) {
  return `http://127.0.0.1:${ctx.webServer.port}${ctx.webServer.publicPath(path)}`
}
