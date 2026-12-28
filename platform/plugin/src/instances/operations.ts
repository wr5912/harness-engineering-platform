import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { workspaceIdentity, workspaceLocalPath } from '../workspace.ts'
import type { InstanceActionReceipt, InstanceActionRequest, InstanceOperation } from './index.ts'

export type InstanceOperationRecord = {
  operation_id: string
  workspace_id: string
  name: string
  operation: InstanceOperation
  state: 'queued' | 'running' | 'responded' | 'unknown'
  created_at: string
  updated_at: string
  result?: InstanceActionReceipt
  message?: string
}

type SavedOperation = InstanceOperationRecord & { request_sha256: string }
const active = new Set<string>()
// Deletion holds the runtime adapter's host-wide lifecycle lock.
let deleteTail = Promise.resolve()
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const canonical = (value: any): any => Array.isArray(value) ? value.map(canonical)
  : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value

export class InstanceOperationError extends Error {
  code: string
  constructor(code: string, message: string) { super(message); this.code = code }
}

/** 只保存实例生命周期的操作身份与实际回执；断线后的查询不会再次派发。 */
export function createInstanceOperationStore(root: string, sanitize: (receipt: InstanceActionReceipt) => InstanceActionReceipt = value => value) {
  const workspace = workspaceIdentity(root).id
  const directory = workspaceLocalPath(root, 'instance-operations')
  const file = (id: unknown) => {
    if (typeof id !== 'string' || !UUID.test(id)) throw new InstanceOperationError('invalid_request', '实例操作标识必须是 UUID')
    return join(directory, `${id}.json`)
  }
  const project = ({ request_sha256: _request, ...value }: SavedOperation): InstanceOperationRecord => value
  const save = (path: string, value: SavedOperation) => {
    const temporary = `${path}.${randomUUID()}.tmp`
    writeFileSync(temporary, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 })
    renameSync(temporary, path)
  }
  function readSaved(id: unknown): SavedOperation | undefined {
    const path = file(id)
    if (!existsSync(path)) return undefined
    let value: SavedOperation
    try { value = JSON.parse(readFileSync(path, 'utf8')) }
    catch { throw new InstanceOperationError('unknown', '原操作回执无法读取；请核对实例状态，不要重新派发') }
    if (value.operation_id !== id || value.workspace_id !== workspace) {
      throw new InstanceOperationError('unknown', '原操作回执的工作区或身份不匹配；请核对原实例')
    }
    if (!['queued', 'running', 'responded', 'unknown'].includes(value.state) || typeof value.request_sha256 !== 'string') {
      throw new InstanceOperationError('unknown', '原操作回执不完整；请核对实例状态，不要重新派发')
    }
    if (active.has(path)) return value
    if (value.state === 'queued') return { ...value, state: 'responded', result: {
      name: value.name, operation: value.operation, ok: false, status: 'not_dispatched',
      error: { code: 'not_dispatched', message: '平台在派发本项删除前已重启，可以重新预览后提交。' },
    } }
    if (value.state === 'running') return {
      ...value, state: 'unknown', message: '原操作未留下最终回执；请核对实例状态，平台不会自动重新执行',
    }
    return value
  }
  function read(id: unknown, target: { name: string; operation: InstanceOperation }): InstanceOperationRecord | undefined {
    const saved = readSaved(id)
    if (!saved) return undefined
    if (saved.name !== target.name || saved.operation !== target.operation) {
      throw new InstanceOperationError('invalid_request', '操作回执与所选实例或动作不一致')
    }
    return project(saved)
  }
  function start(id: unknown, request: InstanceActionRequest, run: () => Promise<InstanceActionReceipt>): InstanceOperationRecord {
    const path = file(id)
    const digest = createHash('sha256').update(JSON.stringify(canonical(request))).digest('hex')
    const existing = readSaved(id)
    if (existing) {
      if (existing.request_sha256 !== digest || existing.name !== request.name || existing.operation !== request.operation) {
        throw new InstanceOperationError('operation_conflict', '同一操作标识已用于其他实例、动作或参数；原操作未重复执行')
      }
      return project(existing)
    }
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    const now = new Date().toISOString()
    let record: SavedOperation = { operation_id: id as string, workspace_id: workspace,
      name: request.name, operation: request.operation, request_sha256: digest,
      state: request.operation === 'delete' ? 'queued' : 'running', created_at: now, updated_at: now }
    // 受理回执先落盘，再调用可能改变 Docker 网络和中断浏览器连接的 CLI。
    try { writeFileSync(path, JSON.stringify(record, null, 2) + '\n', { flag: 'wx', mode: 0o600 }) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      return start(id, request, run)
    }
    active.add(path)
    const dispatch = (request.operation === 'delete' ? deleteTail : Promise.resolve()).then(async () => {
      if (record.state === 'queued') {
        const running: SavedOperation = { ...record, state: 'running', updated_at: new Date().toISOString() }
        save(path, running)
        record = running
      }
      const result = await run()
      record = { ...record, state: 'responded', result: sanitize(result), updated_at: new Date().toISOString() }
      save(path, record)
    }).catch(() => {
      if (record.state !== 'queued') {
        record = { ...record, state: 'unknown', updated_at: new Date().toISOString(),
          message: '原操作未留下完整回执；请核对实例状态，平台不会自动重新执行' }
        try { save(path, record) } catch { /* 查询仍可从受理记录恢复状态。 */ }
      }
    }).finally(() => { active.delete(path) })
    if (request.operation === 'delete') deleteTail = dispatch
    return project(record)
  }
  return { read, start }
}
