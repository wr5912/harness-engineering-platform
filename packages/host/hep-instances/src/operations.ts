import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync, type Dirent } from 'node:fs'
import { join } from 'node:path'
import { workspaceLocalPath } from '@harness-engineering-platform/hep-context/paths'
import { workspaceIdentity } from '@harness-engineering-platform/hep-context/workspace'
import type { InstanceOperationRecord, InstanceOperationRepository, StoredInstanceOperation } from '@harness-engineering-platform/hep-persistence-postgres/instance-operations'
import type { InstanceActionReceipt, InstanceActionRequest, InstanceOperation } from '../contracts/actions.ts'

type SavedOperation = StoredInstanceOperation
const active = new Set<string>()
let lifecycleTail = Promise.resolve()

function enqueue<T>(run: () => Promise<T>): Promise<T> {
  const work = lifecycleTail.then(run)
  lifecycleTail = work.then(() => {}, () => {})
  return work
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const canonical = (value: any): any => Array.isArray(value) ? value.map(canonical)
  : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value
const project = ({ request_sha256: _request, ...value }: SavedOperation): InstanceOperationRecord => value
const requestDigest = (request: InstanceActionRequest) => createHash('sha256').update(JSON.stringify(canonical(request))).digest('hex')
const unknownMessage = '原操作未留下完整回执；请核对实例状态，平台不会自动重新执行'

function unknownReceipt({ result: _result, ...value }: SavedOperation): SavedOperation {
  return { ...value, state: 'unknown', message: unknownMessage }
}

export class InstanceOperationError extends Error {
  code: string
  constructor(code: string, message: string) { super(message); this.code = code }
}

export function createInstanceOperationStore(root: string, sanitize: (receipt: InstanceActionReceipt) => InstanceActionReceipt = value => value) {
  const workspace = workspaceIdentity(root).id
  const directory = workspaceLocalPath(root, 'instance-operations')
  const file = (id: unknown) => {
    if (typeof id !== 'string' || !UUID.test(id)) throw new InstanceOperationError('invalid_request', '实例操作标识必须是 UUID')
    return join(directory, `${id}.json`)
  }
  const save = (path: string, value: SavedOperation) => {
    const temporary = `${path}.${randomUUID()}.tmp`
    try {
      writeFileSync(temporary, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 })
      renameSync(temporary, path)
    } catch (error) {
      try { rmSync(temporary, { force: true }) } catch {   }
      throw error
    }
  }
  function readSaved(id: unknown): SavedOperation | undefined {
    const path = file(id)
    let value: SavedOperation
    try { value = JSON.parse(readFileSync(path, 'utf8')) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw new InstanceOperationError('unknown', '原操作回执无法读取；请核对实例状态，不要重新派发')
    }
    if (value?.operation_id !== id || value.workspace_id !== workspace) {
      throw new InstanceOperationError('unknown', '原操作回执的工作区或身份不匹配；请核对原实例')
    }
    if (!['queued', 'running', 'responded', 'unknown'].includes(value.state) || typeof value.request_sha256 !== 'string') {
      throw new InstanceOperationError('unknown', '原操作回执不完整；请核对实例状态，不要重新派发')
    }
    if (value.state === 'responded') {
      const result = value.result
      return result?.name === value.name && result?.operation === value.operation && typeof result?.ok === 'boolean'
        ? value : unknownReceipt(value)
    }
    if (value.state === 'unknown' || value.result !== undefined) return unknownReceipt(value)
    if (active.has(path)) return value
    if (value.state === 'queued') return { ...value, state: 'responded', result: {
      name: value.name, operation: value.operation, ok: false, status: 'not_dispatched',
      error: { code: 'not_dispatched', message: '平台在执行本项操作前已重启，可以重新预览后提交。' },
    } }
    return unknownReceipt(value)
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
    const digest = requestDigest(request)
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
      state: 'queued', created_at: now, updated_at: now }
    try { writeFileSync(path, JSON.stringify(record, null, 2) + '\n', { flag: 'wx', mode: 0o600 }) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      return start(id, request, run)
    }
    active.add(path)
    const release = () => active.delete(path)
    enqueue(async () => {
      try {
        const running: SavedOperation = { ...record, state: 'running', updated_at: new Date().toISOString() }
        save(path, running)
        record = running
        const result = await run()
        save(path, { ...record, state: 'responded', result: sanitize(result), updated_at: new Date().toISOString() })
      } catch {
        if (record.state !== 'queued') {
          try { save(path, unknownReceipt({ ...record, updated_at: new Date().toISOString() })) }
          catch {   }
        }
      }
    }).then(release, release)
    return project(record)
  }
  return { read, start, enqueue }
}

function legacyHistory(root: string, sanitize: (receipt: InstanceActionReceipt) => InstanceActionReceipt): SavedOperation[] {
  const workspace = workspaceIdentity(root).id
  const directory = workspaceLocalPath(root, 'instance-operations')
  const blocked = (message: string) => new InstanceOperationError('operation_cutover_blocked', message)
  let entries: Dirent[]
  try { entries = readdirSync(directory, { withFileTypes: true }) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw blocked('旧实例操作回执目录无法核对，暂不能启用 PostgreSQL 操作派发')
  }
  return entries.sort((left, right) => left.name.localeCompare(right.name)).flatMap(entry => {
    const id = entry.name.split('.')[0]
    if (!UUID.test(id)) return []
    if (entry.name !== `${id}.json` || !entry.isFile()) throw blocked(`旧实例操作 ${id} 有未完成的文件暂存或异常路径，请先核对原操作`)
    let item: SavedOperation
    try { item = JSON.parse(readFileSync(join(directory, entry.name), 'utf8')) }
    catch { throw blocked(`旧实例操作 ${id} 的回执无法读取，请先核对原操作`) }
    if (item?.operation_id !== id || item.workspace_id !== workspace || !/^[a-f0-9]{64}$/.test(item.request_sha256)
      || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(item.name) || !['create', 'start', 'stop', 'restart', 'reload', 'delete'].includes(item.operation)
      || !Number.isFinite(Date.parse(item.created_at)) || !Number.isFinite(Date.parse(item.updated_at))) {
      throw blocked(`旧实例操作 ${id} 的身份或回执不完整，请先核对原操作`)
    }
    if (!['responded', 'unknown'].includes(item.state)) throw blocked(`旧实例操作 ${id} 尚未确认终态，请先核对原操作`)
    const result = item.result
    return item.state === 'responded' && result?.name === item.name && result.operation === item.operation && typeof result.ok === 'boolean'
      ? [{ ...item, result: sanitize(result) }] : [unknownReceipt(item)]
  })
}

const pendingPostgres = new Map<string, Promise<InstanceActionReceipt>>()

function unavailable() { return new InstanceOperationError('postgres_unavailable', 'PostgreSQL 实例操作回执不可用，请核对原操作后重试查询') }

function checkedOperationId(id: unknown): string {
  if (typeof id !== 'string' || !UUID.test(id)) throw new InstanceOperationError('invalid_request', '实例操作标识必须是 UUID')
  return id
}

function verifyTarget(saved: SavedOperation, target: { name: string; operation: InstanceOperation }) {
  if (saved.name !== target.name || saved.operation !== target.operation) {
    throw new InstanceOperationError('invalid_request', '操作回执与所选实例或动作不一致')
  }
}

function unresolved(id: string, target: Pick<InstanceActionRequest, 'operation' | 'name'>, message = unknownMessage): InstanceActionReceipt {
  return { operation_id: id, name: target.name, operation: target.operation, ok: false, status: 'unknown', error: { code: 'unknown', message } }
}

async function dispatchPostgresOperation(storage: InstanceOperationRepository, record: SavedOperation,
  verifyLegacy: () => Promise<void>, run: () => Promise<InstanceActionReceipt>,
  sanitize: (receipt: InstanceActionReceipt) => InstanceActionReceipt): Promise<InstanceActionReceipt> {
  const { operation_id: id } = record, attempt = randomUUID()
  let claimed = false
  let receiptReceived = false
  try {
    await verifyLegacy()
    claimed = await storage.claim(id, attempt)
    if (!claimed) return unresolved(id, record)
    const reply = await run()
    receiptReceived = true
    const result = sanitize(reply)
    if (await storage.finish(id, attempt, { state: 'responded', result })) return { ...result, operation_id: id }
  } catch {
    const message = !claimed ? 'PostgreSQL 执行权未得到确认，本处理器未派发；请查询原操作回执'
      : receiptReceived ? '已取得实例操作响应，PostgreSQL 最终回执提交未知；请查询原操作回执'
        : '实例操作可能已经执行，实际结果未知；请核对原实例和操作回执'
    if (claimed) await storage.finish(id, attempt, { state: 'unknown', message }).catch(() => {})
    return unresolved(id, record, message)
  }
  return unresolved(id, record)
}

export function createPostgresInstanceOperationStore(root: string, resolveRepository: () => InstanceOperationRepository | undefined,
  sanitize: (receipt: InstanceActionReceipt) => InstanceActionReceipt = value => value) {
  const workspace = workspaceIdentity(root).id
  const activeKey = (id: string) => JSON.stringify([root, workspace, id])
  const repository = () => {
    let storage: InstanceOperationRepository | undefined
    try { storage = resolveRepository() } catch { throw unavailable() }
    if (!storage) throw unavailable()
    return storage
  }
  const observed = (record: SavedOperation) => project(record.state === 'running' && !pendingPostgres.has(activeKey(record.operation_id))
    ? unknownReceipt(record) : record)
  const adopt = async (storage: InstanceOperationRepository) => {
    const history = legacyHistory(root, sanitize)
    try { await storage.adopt(history) }
    catch (error) {
      if ((error as { code?: string }).code === 'operation_cutover_conflict') {
        throw new InstanceOperationError('operation_cutover_blocked', '旧实例操作回执在切换后变化，或与 PostgreSQL 同 ID 记录冲突，请先对账')
      }
      throw unavailable()
    }
  }
  async function read(id: unknown, target: { name: string; operation: InstanceOperation }): Promise<InstanceOperationRecord | undefined> {
    const storage = repository(), key = checkedOperationId(id)
    const lookup = () => storage.read(key).catch(() => { throw unavailable() })
    let saved = await lookup()
    if (!saved) {
      await adopt(storage)
      saved = await lookup()
    }
    if (!saved) return
    verifyTarget(saved, target)
    return observed(saved)
  }
  async function submit(id: unknown, request: InstanceActionRequest, run: () => Promise<InstanceActionReceipt>) {
    const storage = repository(), operation_id = checkedOperationId(id)
    await adopt(storage)
    const request_sha256 = requestDigest(request)
    const { accepted, record } = await storage.accept({ operation_id, name: request.name, operation: request.operation, request_sha256 }).catch(() => {
      throw new InstanceOperationError('unknown', `实例操作 ${operation_id} 的 PostgreSQL 受理结果未知，请查询原操作回执`)
    })
    if (record.request_sha256 !== request_sha256 || record.name !== request.name || record.operation !== request.operation) {
      throw new InstanceOperationError('operation_conflict', '同一操作标识已用于其他实例、动作或参数；原操作未重复执行')
    }
    const key = activeKey(operation_id)
    if (accepted) {
      const completion = enqueue(() => dispatchPostgresOperation(storage, record, () => adopt(storage), run, sanitize))
        .finally(() => pendingPostgres.delete(key))
      pendingPostgres.set(key, completion)
    }
    return { record: observed(record), completion: pendingPostgres.get(key) }
  }
  return {
    read,
    async start(id: unknown, request: InstanceActionRequest, run: () => Promise<InstanceActionReceipt>) {
      return (await submit(id, request, run)).record
    },
    async run(id: unknown, request: InstanceActionRequest, execute: () => Promise<InstanceActionReceipt>): Promise<InstanceActionReceipt> {
      const key = checkedOperationId(id ?? randomUUID())
      try {
        const { record, completion } = await submit(key, request, execute)
        return completion ?? (record.result ? { ...record.result, operation_id: key } : unresolved(key, request, record.message))
      } catch (error) {
        if (error instanceof InstanceOperationError && error.code === 'unknown') return unresolved(key, request, error.message)
        throw error
      }
    },
  }
}
