import type { ConnectionRpcHandler } from '@deepseek-ai/dsh-client-connection'
import { authenticatedManagementUser } from '@harness-engineering-platform/hep-context/authenticated-peer'
import { failure } from '@harness-engineering-platform/hep-context/rpc-result'
import { BusinessControlError, currentBusinessContext, getBusinessControl, withBusinessContext } from '@harness-engineering-platform/hep-business-control/runtime-control'

type Peer = Parameters<ConnectionRpcHandler>[3]
type ToolInvocation = { sessionId: string; invocationId?: string; callerModel?: string }

export function managementRequest<T>(assetRoot: string, peer: Peer | undefined,
  dispatch: (signal: AbortSignal) => Promise<T>, tool?: ToolInvocation): Promise<T> {
  const user = authenticatedManagementUser(peer)
  if (!peer || !user) throw new BusinessControlError('forbidden', '平台管理操作要求已认证的管理身份', 403)
  const current = currentBusinessContext()
  if (current && (current.subject.id !== user || current.subject.identitySource !== 'platform-account')) {
    throw new BusinessControlError('forbidden', '管理请求与当前授权身份不一致', 403)
  }
  if (current) return dispatch(peer.signal)
  return withBusinessContext(getBusinessControl(assetRoot).managementContext(user, tool), () => dispatch(peer.signal))
}

export function createMcpManagementAuthority(assetRoot: string, activeHandler: () => ConnectionRpcHandler | undefined) {
  const isPeer = (peer?: Peer) => Boolean(authenticatedManagementUser(peer))
  const control: ConnectionRpcHandler = async (endpoint, payload, signal, peer) => {
    if (!isPeer(peer)) return failure('forbidden', '业务控制需要已认证的管理身份')
    const handler = activeHandler()
    if (!handler) return failure('unavailable', '业务控制服务尚未装载')
    return managementRequest(assetRoot, peer, lifetime => handler(endpoint, payload, AbortSignal.any([signal, lifetime]), peer))
  }
  return {
    isPeer, control,
    within: <T>(peer: Peer | undefined, run: (signal: AbortSignal) => Promise<T>, tool?: ToolInvocation) =>
      managementRequest(assetRoot, peer, run, tool),
  }
}

export type McpManagementAuthority = ReturnType<typeof createMcpManagementAuthority>
