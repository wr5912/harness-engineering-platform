import type { Context } from '@deepseek-ai/cordis'
import type { ConnectionRpcHandler } from '@deepseek-ai/dsh-client-connection'
import { authenticatedManagementUser } from './authenticated-peer.ts'
import type { ModuleStatus, PlatformModuleId } from './module-state.ts'
import type { PlatformStartup } from './platform-entry.ts'
import type { PlatformDomain } from './platform-rpc.ts'

export type PlatformRoute = 'agents' | 'assistant' | 'control' | 'database' | 'delivery' | 'sdk' | 'engineering' | 'computeVariants' | 'evaluation' | 'feedback' | 'instances' | 'mcp' | 'models'

export type PlatformAuditEvent = { actor: string; action: string; objectKind: string; objectId: string; outcome: string;
  detail?: Record<string, string | number | boolean | readonly string[] | null> }

export interface PlatformModules {
  assetRoot: string
  startup: PlatformStartup
  dispatch: ConnectionRpcHandler
  notify: (domains: readonly PlatformDomain[], ids?: readonly string[]) => void
  register(ctx: Context, route: PlatformRoute, handler: ConnectionRpcHandler): void
  snapshot(): ModuleStatus[]
  degraded(id: PlatformModuleId, reason: string): void
  recordAudit(event: PlatformAuditEvent): Promise<void>
}

export type AuthorizeManagementTool = <T>(sessionId: string, signal: AbortSignal | undefined,
  run: (peer: Parameters<ConnectionRpcHandler>[3], signal: AbortSignal) => Promise<T>) => Promise<T>

export function managementReadResource(read: (request: Request) => Promise<Response>) {
  const denied = () => new Response(null, { status: 403, headers: { 'cache-control': 'no-store' } })
  return async (request: Request, peer?: Parameters<ConnectionRpcHandler>[3]) => {
    if (!peer || !authenticatedManagementUser(peer)) return denied()
    const signal = AbortSignal.any([request.signal, peer.signal])
    const response = await read(new Request(request, { signal }))
    if (!signal.aborted && authenticatedManagementUser(peer)) return response
    await response.body?.cancel().catch(() => {})
    return denied()
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    platformWeb: PlatformModules
    authorizeManagementTool: AuthorizeManagementTool
  }
}
