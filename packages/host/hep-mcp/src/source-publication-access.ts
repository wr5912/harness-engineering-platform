import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import { BusinessTransportError } from '@harness-engineering-platform/hep-business-control/runtime-transport'
import type { McpConfiguration } from '../contracts/configuration-shape.ts'

type SourceGrant = { id: string; digest: string }
type SourceDirectory = Pick<McpConfiguration, 'servers' | 'sourceTokenDigests'>

export function createSourcePublicationAccess(readConfiguration: () => SourceDirectory, businessRuntime: boolean) {
  const requests = new WeakMap<object, SourceGrant>()
  const activeSource = new AsyncLocalStorage<SourceGrant>()

  const isCurrent = ({ id, digest }: SourceGrant) => {
    const view = readConfiguration()
    return view.sourceTokenDigests?.[id] === digest
      && view.servers.some(server => server.id === id && server.enabled !== false && !server.platformComposition)
  }

  return {
    acceptSourceTransport(req: Pick<IncomingMessage, 'headers'>, id: string): boolean {
      if (businessRuntime || typeof req.headers.authorization !== 'string') return false
      const credential = /^Bearer ([a-f0-9]{64})$/.exec(req.headers.authorization)?.[1]
      if (!credential) return false
      const view = readConfiguration()
      const digest = view.sourceTokenDigests?.[id]
      if (typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest)
        || !view.servers.some(server => server.id === id && server.enabled !== false && !server.platformComposition)) return false
      const hash = createHash('sha256').update(credential).digest()
      if (!timingSafeEqual(hash, Buffer.from(digest, 'hex'))) return false
      requests.set(req, { id, digest })
      return true
    },
    withSourceRequest<T>(req: object, run: () => Promise<T>) {
      const grant = requests.get(req)
      if (!grant) return
      if (!isCurrent(grant)) throw new BusinessTransportError('token', 'MCP 来源许可已变化')
      return activeSource.run(grant, async () => {
        const result = await run()
        if (!isCurrent(grant)) throw new BusinessTransportError('token', 'MCP 来源许可已变化')
        return result
      })
    },
    allowsSourceOperation(serverId: string) {
      const grant = activeSource.getStore()
      return grant && grant.id === serverId && isCurrent(grant)
    },
  }
}
