import { closeSync, constants, fsyncSync, lstatSync, openSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { contract, ensureDirectory, requirePlatformLayout } from '../../host/hep-context/contracts/directory-layout.ts'
import { managerHome } from '../../host/hep-context/contracts/manager-home.ts'
import { writeMigrationFile } from '../../host/hep-context/contracts/migration-file.ts'
import { processBirth } from '../../host/hep-context/contracts/platform-entry.ts'
import { installedWorkspaceGit, platformInstallationGeneration } from '../../host/hep-context/contracts/installed-workspace-identity.ts'
import { workspaceIdentity } from '../../host/hep-context/contracts/workspace.ts'

export type UpdateRoots = { programRoot: string; dataRoot: string }
const uuid = new RegExp(`^${contract.segments.UUID}$`, 'u')
export const receiptKind = 'platform-update-preflight'
const activeStatuses = new Set(['queued', 'checking-activation', 'stopping', 'switching', 'starting',
  'verifying', 'finalizing', 'recovering', 'starting-restored', 'recovery-required'])
export const switchInProgress = (status: string) => activeStatuses.has(status)

export const platformUpdateBootId = () => readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()

export function platformUpdateWorkerRunning(worker?: { pid: number; birth: string; bootId?: string }) {
  return Boolean(worker && Number.isSafeInteger(worker.pid) && worker.pid > 0
    && typeof worker.birth === 'string' && worker.bootId === platformUpdateBootId() && processBirth(worker.pid) === worker.birth)
}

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

function pendingPlatformSwitches(programRoot: string, except?: string) {
  const parent = join(programRoot, '.hep/state/platform-updates')
  const directory = lstatSync(parent, { throwIfNoEntry: false })
  if (!directory) return []
  if (!directory.isDirectory() || realpathSync(parent) !== parent) throw new Error('平台升级事务目录须为实体目录')
  return readdirSync(parent).filter(id => id !== except && uuid.test(id)).filter(id => {
    const raw = readRecordFile(join(parent, id, 'receipt.json'))
    if (!raw) return false
    const receipt = JSON.parse(raw)
    return receipt.kind === receiptKind && switchInProgress(receipt.status)
  })
}

export function assertNoPendingPlatformSwitch(programRoot: string, except?: string) {
  const [id] = pendingPlatformSwitches(programRoot, except)
  if (id) throw new Error(`须先查询或恢复未结束的平台升级事务：${id}`)
}

function platformSwitchAtLaunch(roots: UpdateRoots) {
  const pending = pendingPlatformSwitches(roots.programRoot)
  if (!pending.length) return
  if (pending.length !== 1) throw new Error('存在多个未完成的平台升级事务，无法判断可恢复的安装版本')
  const [id] = pending
  const receipt = readUpdateReceipt(updateLocation(roots, id))
  // 发布终态可能与目录检查并行完成。
  if (!receipt || !switchInProgress(receipt.status)) return
  const running = platformUpdateWorkerRunning(receipt.worker)
  const compatibility = receipt.release.compatibility
  const expected = receipt.status === 'starting' ? receipt.release.components.program.commit
    : receipt.status === 'starting-restored' ? compatibility?.programCommit : undefined
  if (running && expected && compatibility?.installationGeneration === platformInstallationGeneration) {
    const head = spawnSync(installedWorkspaceGit(roots.programRoot), ['-C', roots.programRoot, 'rev-parse', 'HEAD'], {
      encoding: 'utf8', timeout: 3000,
    })
    if (head.status === 0 && head.stdout.trim() === expected) return { id, running, receipt, ready: true }
  }
  return { id, running, receipt, ready: false }
}

export function blockingPlatformSwitch(roots: UpdateRoots) {
  const pending = platformSwitchAtLaunch(roots)
  if (pending && !pending.ready) return pending
}

/** 到达合法启动阶段后，只接受所属的 systemd 单元或该事务的父进程。 */
export function assertPlatformLaunchReady(roots: UpdateRoots, activation?: { systemd: boolean; parent: number }) {
  const pending = platformSwitchAtLaunch(roots)
  if (!pending) return
  if (pending.ready && activation && (activation.systemd || pending.receipt.worker.pid === activation.parent)) return pending.id
  throw new Error(`平台升级事务 ${pending.id} 尚未完成。请通过 dsh-deploy recover-platform-update 安全恢复后重试启动。`)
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
