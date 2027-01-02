import { redactInstanceText } from '@harness-engineering-platform/hep-context/redaction'
import type { InstanceActionReceipt, StoredInstanceOperation } from './instance-operations.ts'

export const instanceOperationIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
export const unknownOperationMessage = '原操作未留下完整回执；请核对实例状态，平台不会自动重新执行'

export class InstanceOperationError extends Error {
  readonly code: string
  constructor(code: string, message: string) { super(message); this.code = code }
}

export function unknownOperationReceipt({ result: _result, ...value }: StoredInstanceOperation): StoredInstanceOperation {
  return { ...value, state: 'unknown', message: unknownOperationMessage }
}

export function sanitizeInstanceOperationReceipt(receipt: InstanceActionReceipt): InstanceActionReceipt {
  return JSON.parse(redactInstanceText(JSON.stringify(receipt))) as InstanceActionReceipt
}
