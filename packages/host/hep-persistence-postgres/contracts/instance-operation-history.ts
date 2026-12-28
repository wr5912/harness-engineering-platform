import { readdirSync, readFileSync, type Dirent } from 'node:fs'
import { join } from 'node:path'
import { workspaceLocalPath } from '@harness-engineering-platform/hep-context/paths'
import { redactInstanceText } from '@harness-engineering-platform/hep-context/redaction'
import { workspaceIdentity } from '@harness-engineering-platform/hep-context/workspace'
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

function readLegacyOperation(directory: string, entry: Dirent, id: string, workspace: string,
  sanitize: (value: InstanceActionReceipt) => InstanceActionReceipt): StoredInstanceOperation {
  const blocked = (message: string) => new InstanceOperationError('operation_cutover_blocked', `旧实例操作 ${id} ${message}`)
  if (entry.name !== `${id}.json` || !entry.isFile()) throw blocked('有未完成的文件暂存或异常路径，请先核对原操作')
  let item: StoredInstanceOperation
  try { item = JSON.parse(readFileSync(join(directory, entry.name), 'utf8')) }
  catch { throw blocked('的回执无法读取，请先核对原操作') }
  if (item?.operation_id !== id || item.workspace_id !== workspace || !/^[a-f0-9]{64}$/.test(item.request_sha256)
    || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(item.name) || !['create', 'start', 'stop', 'restart', 'reload', 'delete'].includes(item.operation)
    || !Number.isFinite(Date.parse(item.created_at)) || !Number.isFinite(Date.parse(item.updated_at))) {
    throw blocked('的身份或回执不完整，请先核对原操作')
  }
  if (!['responded', 'unknown'].includes(item.state)) throw blocked('尚未确认终态，请先核对原操作')
  const result = item.result
  return item.state === 'responded' && result?.name === item.name && result.operation === item.operation && typeof result.ok === 'boolean'
    ? { ...item, result: sanitize(result) } : unknownOperationReceipt(item)
}

export function readLegacyInstanceOperationHistory(root: string,
  sanitize = sanitizeInstanceOperationReceipt): StoredInstanceOperation[] {
  const workspace = workspaceIdentity(root).id
  const directory = workspaceLocalPath(root, 'instance-operations')
  let entries: Dirent[]
  try { entries = readdirSync(directory, { withFileTypes: true }) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw new InstanceOperationError('operation_cutover_blocked', '旧实例操作回执目录无法核对，暂不能启用 PostgreSQL 操作派发')
  }
  return entries.sort((left, right) => left.name.localeCompare(right.name)).flatMap(entry => {
    const id = entry.name.split('.')[0]
    return instanceOperationIdPattern.test(id) ? [readLegacyOperation(directory, entry, id, workspace, sanitize)] : []
  })
}
