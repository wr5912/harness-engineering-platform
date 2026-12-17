import { join } from 'node:path'
import { contract } from '@harness-engineering-platform/hep-context/directory-layout'
import { workspaceLocalRelativePath } from '@harness-engineering-platform/hep-context/paths'

export const sdkOperationsRelative = workspaceLocalRelativePath('instance-operations', 'sdk')
export const legacySdkOperationsRelative = workspaceLocalRelativePath('sdk-operations')
export const sdkOperationId = new RegExp(`^${contract.segments['sdk-operation-id']}$`, 'u')
const commandScratch = new RegExp(`^operation-command-${contract.segments.UUID}$`, 'u')

export function sdkOperationPath(root: string, id: string) {
  if (!sdkOperationId.test(id)) throw new Error('SDK 操作标识格式无效')
  return join(root, sdkOperationsRelative, id)
}

export function sdkOperationScratchPath(root: string, value: unknown) {
  if (typeof value !== 'string' || !commandScratch.test(value)) throw new Error('SDK 操作暂存标识无效')
  return join(root, '.tmp/work', value)
}
