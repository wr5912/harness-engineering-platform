import { lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { workspaceLocalPath, writeWorkspaceFile } from '../../../host/hep-context/contracts/paths.ts'
import { workspaceIdentity } from '../../../host/hep-context/contracts/workspace.ts'
import { legacySdkOperationsRelative, sdkOperationId, sdkOperationPath } from '../../../host/hep-instances/contracts/sdk-operation-paths.ts'
import { managedState } from '../platform-lifecycle.mts'

const retained = new Set(['operation.json', 'control-ack.json', 'worker.log'])
const disposable = new Set(['input.json', 'model-policy.json', 'worker.json', 'control.json', 'control-result.json', 'stop-requested'])
const knownState = new Set(['starting', 'running', 'stopping', 'unknown', 'completed', 'failed', 'stopped'])

function legacyDirectory(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!stat) return false
  if (!stat.isDirectory() || realpathSync(path) !== path) throw new Error(`旧 SDK 目录须为实体路径：${path}`)
  return true
}

function legacyWorkerAlive(pid: unknown, directory: string) {
  if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 1) return false
  try { return readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').includes(directory) }
  catch (error) {
    if (['ENOENT', 'ESRCH'].includes((error as NodeJS.ErrnoException).code ?? '')) return false
    throw new Error(`旧 SDK Worker 状态无法核验：${directory}`, { cause: error })
  }
}

function operationBody(content: Buffer, id: string, workspace: string, directory: string, verifyWorkers: boolean) {
  const record = JSON.parse(content.toString('utf8'))
  if (record?.id !== id || record.workspace_id !== workspace || !knownState.has(record.status)) {
    throw new Error(`旧 SDK 操作身份或状态无效：${directory}`)
  }
  if (verifyWorkers && legacyWorkerAlive(record.worker_pid, directory)) throw new Error(`旧 SDK Worker 仍在运行：${id}`)
  if (['starting', 'running', 'stopping'].includes(record.status)) {
    record.status = 'unknown'
    record.error = '旧 SDK 启动环境已退出，执行结果须核对。'
    delete record.worker_pid
    return Buffer.from(JSON.stringify(record))
  }
  return content
}

function operationFiles(dataRoot: string, legacy: string, id: string, workspace: string, verifyWorkers: boolean) {
  const directory = join(legacy, id)
  if (!sdkOperationId.test(id) || !legacyDirectory(directory)) throw new Error(`旧 SDK 操作未登记：${directory}`)
  const files = readdirSync(directory, { withFileTypes: true })
  if (files.length && !files.some(file => file.name === 'operation.json' && file.isFile())) throw new Error(`旧 SDK 操作缺少回执：${id}`)
  return files.flatMap(file => {
    const name = file.name
    if (!file.isFile() || !(retained.has(name) || disposable.has(name) || /^operation-\d+\.tmp$/u.test(name))) {
      throw new Error(`旧 SDK 状态包含未登记文件：${id}/${name}`)
    }
    if (!retained.has(name)) return []
    const content = readFileSync(join(directory, name))
    return [{ path: join(sdkOperationPath(dataRoot, id), name),
      bytes: name === 'operation.json' ? operationBody(content, id, workspace, directory, verifyWorkers) : content }]
  })
}

/** 既有安装副本与停机工作树共用记录迁移，冲突时保留旧回执。 */
export function migrateSdkOperationHistory(dataRoot: string, { sourceRoot = dataRoot, verifyWorkers = false } = {}) {
  const legacy = join(sourceRoot, legacySdkOperationsRelative)
  if (!legacyDirectory(legacy)) return
  const workspace = workspaceIdentity(sourceRoot).id
  const files = readdirSync(legacy).flatMap(id => operationFiles(dataRoot, legacy, id, workspace, verifyWorkers))
  const pending = files.filter(({ path, bytes }) => {
    for (const directory of [dirname(dirname(dirname(path))), dirname(dirname(path)), dirname(path)]) legacyDirectory(directory)
    const existing = lstatSync(path, { throwIfNoEntry: false })
    if (!existing) return true
    if (!existing.isFile() || !readFileSync(path).equals(bytes)) throw new Error(`SDK 操作迁移遇到不同的同名记录：${path}`)
    return false
  })
  for (const { path, bytes } of pending) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    writeWorkspaceFile(dataRoot, path, bytes, 0o600)
  }
  if (sourceRoot === dataRoot) rmSync(legacy, { recursive: true })
}

function checkOldChannels(path: string) {
  for (const name of readdirSync(path)) {
    const child = join(path, name)
    if (!/^c-[a-zA-Z0-9]+$/u.test(name) || !legacyDirectory(child)) throw new Error(`旧 SDK 通道目录未登记：${child}`)
    for (const file of readdirSync(child, { withFileTypes: true })) {
      const known = file.name === 'control.sock' ? file.isSocket() : ['capability', 'release'].includes(file.name) && file.isFile()
      if (!known) throw new Error(`旧 SDK 通道包含未登记对象：${join(child, file.name)}`)
    }
  }
}

export function prepareSdkOperationHistory(programRoot: string, dataRoot: string) {
  const legacy = join(dataRoot, legacySdkOperationsRelative)
  const channels = workspaceLocalPath(programRoot, 'sdk-control')
  const hasChannels = legacyDirectory(channels)
  if (!legacyDirectory(legacy) && !hasChannels) return
  if (managedState(dataRoot, programRoot)) throw new Error('旧 SDK 目录须在平台停止后由 prepare 迁移')
  if (hasChannels) checkOldChannels(channels)
  migrateSdkOperationHistory(dataRoot, { verifyWorkers: true })
  if (hasChannels) rmSync(channels, { recursive: true })
}
