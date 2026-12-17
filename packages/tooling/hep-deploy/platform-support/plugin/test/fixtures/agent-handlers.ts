import { createBusinessAgentsHandler } from '../../../../../../../apps/cli/agent-management.mts'
import { createEvaluationAgentsHandler } from '../../../../../../host/hep-evaluation/src/evaluation.ts'
import { createSdkHandler } from '@harness-engineering-platform/hep-sdk/operations'
import { isEvaluationAction } from '../../../../../../host/hep-context/contracts/platform-rpc.ts'
import type { ConnectionRpcHandler } from '@deepseek-ai/dsh-client-connection'

export { createBusinessAgentsHandler } from '../../../../../../../apps/cli/agent-management.mts'
export { createEvaluationAgentsHandler, updateCaseFromFeedback } from '../../../../../../host/hep-evaluation/src/evaluation.ts'

export function createTestAgentsHandler(root: string, options?: Parameters<typeof createEvaluationAgentsHandler>[1]): ConnectionRpcHandler {
  const business = createBusinessAgentsHandler(root, { onChange: options?.onChange })
  const evaluation = createEvaluationAgentsHandler(root, options)
  const sdk = createSdkHandler(root, options)
  return (action, payload, signal, peer) => {
    if (action.startsWith('sdk/')) return sdk(action.slice(4), payload, signal, peer)
    return (isEvaluationAction(action) ? evaluation : business)(action, payload, signal, peer)
  }
}
