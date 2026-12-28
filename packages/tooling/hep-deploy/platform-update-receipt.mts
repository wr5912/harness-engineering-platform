import { closeSync, constants, fsyncSync, lstatSync, openSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { contract, ensureDirectory, requirePlatformLayout } from '../../host/hep-context/contracts/directory-layout.ts'
import { managerHome } from '../../host/hep-context/contracts/manager-home.ts'
import { writeMigrationFile } from '../../host/hep-context/contracts/migration-file.ts'
import { workspaceIdentity } from '../../host/hep-context/contracts/workspace.ts'

export type UpdateRoots = { programRoot: string; dataRoot: string }
const uuid = new RegExp(`^${contract.segments.UUID}$`, 'u')
export const receiptKind = 'platform-update-preflight'
const activeStatuses = new Set(['queued', 'checking-activation', 'stopping', 'switching', 'starting',
  'verifying', 'finalizing', 'recovering', 'recovery-required'])
export const switchInProgress = (status: string) => activeStatuses.has(status)

export function updateLocation({ programRoot, dataRoot }: UpdateRoots, id: string) {
  if (!uuid.test(id)) throw new Error('平台升级事务须使用 UUID')
  const home = managerHome(dataRoot), root = requirePlatformLayout(programRoot, dataRoot, home)
  const relative = join(contract.repositories.program, '.hep/state/platform-updates', id)
  const binding = { programRoot, dataRoot, workspaceId: workspaceIdentity(dataRoot).id }
  return { id, binding, root, home, relative, directory: join(root, relative) }
}

type Location = ReturnType<typeof updateLocation>

function readRecordFile(file: string) {
  const entry = lstatSync(file, { throwIfNoEntry: false })
  if (!entry) return undefined
  if (!entry.isFile() || realpathSync(file) !== file) throw new Error('平台升级事务记录须为真实文件')
  return readFileSync(file, 'utf8')
}

export function readUpdateRecord(location: Location, name: 'receipt.json' | 'activation.json' | 'worker.mjs') {
  return readRecordFile(join(location.directory, name))
}

export function assertNoPendingPlatformSwitch(programRoot: string, except?: string) {
  const parent = join(programRoot, '.hep/state/platform-updates')
  const directory = lstatSync(parent, { throwIfNoEntry: false })
  if (!directory) return
  if (!directory.isDirectory() || realpathSync(parent) !== parent) throw new Error('平台升级事务目录须为实体目录')
  for (const id of readdirSync(parent).filter(name => name !== except && uuid.test(name))) {
    const raw = readRecordFile(join(parent, id, 'receipt.json'))
    if (!raw) continue
    const receipt = JSON.parse(raw)
    if (receipt.kind === receiptKind && switchInProgress(receipt.status)) {
      throw new Error(`须先查询或恢复未结束的平台升级事务：${id}`)
    }
  }
}

export function readUpdateReceipt(location: Location) {
  const { binding, id } = location
  const raw = readUpdateRecord(location, 'receipt.json')
  if (!raw) return undefined
  const receipt = JSON.parse(raw)
  const matches = receipt?.binding?.workspaceId === binding.workspaceId && receipt.binding.programRoot === binding.programRoot
    && receipt.binding.dataRoot === binding.dataRoot
  if (receipt?.schemaVersion !== 1 || receipt.kind !== receiptKind || receipt.id !== id || !matches) {
    throw new Error('平台升级事务回执与本机工作区身份不符')
  }
  if (!Number.isSafeInteger(receipt.attempts) || receipt.attempts < 1 || !/^[0-9a-f]{64}$/.test(receipt.release?.manifestSha256 ?? '')) {
    throw new Error('平台升级事务回执格式无效')
  }
  return receipt
}

export function syncUpdateDirectory(directory: string) {
  const fd = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try { fsyncSync(fd) } finally { closeSync(fd) }
}

export function persistUpdateRecord(location: Location, name: 'receipt.json' | 'activation.json' | 'worker.mjs', content: string) {
  const { root, binding } = location
  const directory = ensureDirectory(root, location.relative)
  writeMigrationFile(binding.programRoot, join(directory, name), content, 0o600)
  syncUpdateDirectory(directory)
  syncUpdateDirectory(dirname(directory))
}

export function persistUpdateReceipt(location: Location, receipt: object) {
  persistUpdateRecord(location, 'receipt.json', JSON.stringify(receipt, null, 2) + '\n')
}
