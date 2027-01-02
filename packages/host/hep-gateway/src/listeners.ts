import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { Server as HttpsServer } from 'node:https'
import type { Duplex } from 'node:stream'
import type { BusinessGatewayConfig } from '@harness-engineering-platform/hep-business-control/contract'
import { background } from '@harness-engineering-platform/hep-context/background'
import type { GatewayTlsSettings } from './certificate-issuer.ts'
import { GatewayTls } from './gateway-tls.ts'

type GatewayListeners = {
  handle(req: IncomingMessage, res: ServerResponse): Promise<void>
  upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void
  currentInstances(): BusinessGatewayConfig['instances']
  onUnexpected?: (type: string) => void
  tlsTiming?: { clock?: () => number; intervalMs?: number }
}

export async function listenBusinessGateway(assetRoot: string, config: BusinessGatewayConfig, settings: GatewayTlsSettings | undefined,
  callbacks: GatewayListeners) {
  const connections = new Set<Duplex>()
  let tls: GatewayTls | undefined
  const requestHandler = (req: IncomingMessage, res: ServerResponse) => {
    background('处理网关 HTTP 请求', () => {
      if (!tls?.challenge(req, res)) return callbacks.handle(req, res)
    }, { onError(type) {
      res.destroy()
      if (callbacks.onUnexpected) callbacks.onUnexpected(type)
      else console.warn('处理网关 HTTP 请求失败：%s', type)
    } })
  }
  function attach(server: ReturnType<typeof createServer> | HttpsServer) {
    server.on('connection', socket => { connections.add(socket); socket.once('close', () => connections.delete(socket)) })
    server.on('upgrade', callbacks.upgrade)
  }
  const server = createServer(requestHandler)
  attach(server)
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(config.port, config.host, () => { server.removeListener('error', reject); resolve() })
  })
  const report = (message: string) => console.warn('业务网关 HTTPS：%s', message)
  tls = settings && new GatewayTls(assetRoot, config.host, settings, {
    handle: requestHandler, attach, currentInstances: callbacks.currentInstances, report, ...callbacks.tlsTiming,
  })
  try { await tls?.start() }
  catch (error) { report((error as Error).message); await tls?.close(); tls = undefined }
  return {
    server,
    async close() {
      for (const socket of connections) socket.destroy()
      await Promise.all([tls?.close(), new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))])
    },
  }
}
