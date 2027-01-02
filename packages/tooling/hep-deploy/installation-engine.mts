import { randomUUID } from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { Readable } from 'node:stream'
import { inspectBundle, install, type InstallOptions, type InstallReport } from './install.mts'
import { completeInstallation, freshInstallationPending, transactFreshInstallation } from './installation-fresh.mts'
import { updateBundle } from './bundle-update.mts'
import { assertDeveloperEnrollmentComplete, platformDeveloper, withPlatformAccountChangesPaused } from '../../host/hep-context/contracts/platform-account-store.ts'
import { readUpdateActivity } from './update.mts'
import { readManifest, sha256File } from './manifest.mts'
import { installationProgressOutput, safeRelative } from './fsutil.mts'
import { assertPlatformInstallationGeneration, platformInstallationGeneration, requireInstalledPlatformGeneration } from '../../host/hep-context/contracts/installed-workspace-identity.ts'
import { archiveDirectory, backupCapacity, containedBy, installationWorkspaceRoot, installedLocation, repositoryState, restoreDirectories, sameDirectory, stampDirectory, verifiedArchive, verifiedRootArchives, type ArchiveFile, type DirectoryStamp, type InstallationLocation } from './installation-files.mts'
import { discoverDocker, stopDocker, restartDocker, backupVolumes, purgeDocker, restoreDocker, verifyDockerArchives, verifyDockerEmpty, type DockerState } from './installation-docker.mts'
import { discoverHost, stopHost, startHost, purgeHost, restoreHost, type HostState } from './installation-host.mts'
import { managedState, waitForPlatformModuleReadiness } from './platform-lifecycle.mts'
import { assertFullOfflineManifest, resolveFullInstallationTargets, workspaceInstallDataPath, workspaceTargets } from './workspace.mts'
import { contract } from '../../host/hep-context/contracts/directory-layout.ts'
import { acquireInstallationGuard, installationOperationPath as operationPath } from './installation-lock.mts'
import { bundlePaths } from './bundle-layout.mts'
import type { InstallationStateProvider } from './installation-provider.mts'
import { createWorkspaceOperation, workspaceLocalPath, writeWorkspaceFile } from '../../host/hep-context/contracts/paths.ts'
import { installationDiskBudget, verifyRequestedPorts } from './installation-preflight.mts'
import { assertNoUnboundPersonalWorktrees } from './installation-repositories.mts'
import { assertPluginReleaseHistory } from './plugin-release-media.mts'
import { loadEnvironment } from '../../host/hep-context/contracts/environment.ts'
import { readInstallationRepositoryDraft } from './bootstrap/repository-draft.ts'
import { DEFAULT_PLATFORM_PORT } from '../../host/hep-context/contracts/environment-schema.ts'
import { processBirth } from '../../host/hep-context/contracts/platform-entry.ts'

export class InstallUsageError extends Error { readonly exitCode = 2 }
interface MaintenanceOptions {
  prefix: string
  dataRoot: string
  backupDir?: string
  keepBackups?: number
  dryRun?: boolean
  yes?: boolean
  confirmDelete?: string
  resume?: boolean
}
export interface EngineOptions extends InstallOptions, Omit<MaintenanceOptions, 'prefix' | 'dataRoot' | 'dryRun'> {
  update?: boolean
  canonical?: boolean
  configureGit?: boolean
  overwrite?: 'ask' | 'backup' | 'purge'
  noRollback?: boolean
}
interface BackupManifest {
  schemaVersion: 1
  installationGeneration: typeof platformInstallationGeneration
  createdAt: string
  installation: InstallationLocation
  host: HostState
  docker: DockerState
  files: ArchiveFile[]
  providers?: Record<string, { state: unknown; receipt?: unknown }>
}
const phases = ['planned', 'stopped', 'backed-up', 'purging', 'purged', 'installing', 'installed'] as const
type Phase = typeof phases[number]
type Snapshot = Omit<BackupManifest, 'schemaVersion' | 'installationGeneration' | 'createdAt' | 'files'>
type RemovalDirectory = { id: string; stamp: DirectoryStamp }
interface Transaction {
  schemaVersion: 1
  kind: 'overwrite' | 'uninstall' | 'backup'
  installationGeneration: typeof platformInstallationGeneration
  mode: 'backup' | 'purge'
  phase: Phase
  snapshot: Snapshot
  original: DirectoryStamp
  replacement?: { stamp: DirectoryStamp; workspaceId: string; removal?: RemovalDirectory; retained?: boolean }
  removal?: RemovalDirectory
  packageSha256?: string
  backup?: string
  installed?: InstallReport
}
type MaintenanceResult = { status: 'backed-up' | 'uninstalled'; workspaceId: string; backup?: string; warnings?: string[] }

const defaultBackupDir = () => join(homedir(), 'hep-lab-backups')
const operationsRoot = (location: InstallationLocation) => location.roots[0].path
const installationRecord = (prefix: string) => workspaceLocalPath(prefix, 'installation.json')
const manifestFile = 'backup-manifest.json'
const readJson = (path: string) => JSON.parse(readFileSync(path, 'utf8'))
const writeJson = (path: string, value: unknown) => writeWorkspaceFile(dirname(path), path, JSON.stringify(value, null, 2) + '\n', 0o600)

async function providers() {
  const { postgresInstallationProvider } = await import('./postgres-installation-provider.mts')
  return [postgresInstallationProvider] as InstallationStateProvider[]
}

async function providerStates(value: Snapshot) {
  const registered = await providers()
  return Object.entries(value.providers ?? {}).map(([id, entry]) => {
    const provider = registered.find(item => item.id === id)
    if (!provider) throw new Error(`缺少备份状态提供者 ${id}`)
    return { provider, entry }
  })
}

async function snapshot(location: InstallationLocation, beforeActivation = false): Promise<Snapshot> {
  if (!location.roots.some(root => containedBy(root.path, location.home))) throw new Error('管理 HOME 位于安装外，请先将其归入该安装或单独迁移')
  if (beforeActivation) verifyDockerEmpty(location)
  const extra: NonNullable<Snapshot['providers']> = {}
  for (const provider of await providers()) {
    const state = await provider.discover(location)
    if (state !== undefined) extra[provider.id] = { state }
  }
  const docker = beforeActivation ? { instances: [], containers: [], networks: [], volumes: [] } : await discoverDocker(location)
  return { installation: location, host: discoverHost(location), docker, providers: extra }
}

function plan(value: Snapshot, backupDir?: string) {
  const location = value.installation
  return { workspaceId: location.workspaceId, roots: location.roots, repositories: repositoryState(location),
    containers: value.docker.containers.map(item => ({ id: item.id, name: item.name, running: item.running })),
    networks: value.docker.networks.map(item => item.name), volumes: value.docker.volumes.map(item => item.name),
    systemd: value.host.unit ? { service: value.host.unit.service, active: value.host.unit.active, enabled: value.host.unit.enabled } : null,
    locator: value.host.locator?.path, cliLinks: value.host.links.map(item => item.path), firewall: value.host.firewall,
    providers: Object.keys(value.providers ?? {}), backup: backupDir ? backupCapacity(location, backupDir) : undefined,
  }
}

function confirmNonInteractive(input: MaintenanceOptions, selected: 'ask' | 'backup' | 'purge', preview: ReturnType<typeof plan>) {
  if (selected === 'ask') throw new InstallUsageError('已有安装；非交互环境须指定 --overwrite backup|purge --yes')
  if (!input.yes) throw new InstallUsageError('请先用 --dry-run 核对计划，再用 --yes 确认操作')
  if (selected === 'purge' && preview.repositories.some(item => item.unpushed > 0) && input.confirmDelete !== 'DELETE') {
    throw new InstallUsageError('存在未推送提交；查询 --dry-run 后，使用 --confirm-delete DELETE 再确认')
  }
  return selected
}

async function chooseMode(input: MaintenanceOptions, selected: 'ask' | 'backup' | 'purge', preview: ReturnType<typeof plan>) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return confirmNonInteractive(input, selected, preview)
  if (selected === 'backup' && input.yes) return selected
  const shell = createInterface({ input: process.stdin, output: installationProgressOutput() })
  try {
    console.error(JSON.stringify(preview, null, 2))
    const mode = selected === 'ask' ? ({ '1': 'backup', '2': 'purge' } as const)[(await shell.question('1. 备份后清除  2. 直接清除  3. 取消\n选择 ')).trim() as '1' | '2'] : selected
    if (!mode) throw new InstallUsageError('已取消')
    if (mode === 'purge' && await shell.question('确认清除此安装，请输入 DELETE ') !== 'DELETE') throw new InstallUsageError('已取消')
    if (mode === 'backup' && selected === 'backup' && (await shell.question('备份并清除安装？[y/N] ')).toLowerCase() !== 'y') throw new InstallUsageError('已取消')
    return mode
  } finally { shell.close() }
}

async function lock<T>(root: string, resume: boolean, operation: () => Promise<T>) {
  const release = acquireInstallationGuard(root, 'installation', resume)
  try { return await operation() }
  finally { release() }
}

function verifyMedia(options: InstallOptions) {
  const { manifest, report } = inspectBundle(options, true)
  const arch = process.arch === 'arm64' ? 'arm64' : process.arch === 'x64' ? 'amd64' : process.arch
  if (manifest.package.arch !== arch) throw new Error(`安装包架构 ${manifest.package.arch} 与主机 ${arch} 不一致`)
  if (options.start && options.skipPrepare) throw new Error('覆盖安装并启动需要执行离线 prepare')
  if (!manifest.data) throw new Error('覆盖安装需要完整数据仓快照')
  const compose = spawnSync('docker', ['compose', 'version', '--short'], { encoding: 'utf8', timeout: 20_000 })
  if (compose.status !== 0) throw new Error('覆盖安装需要可用 Docker Compose')
  for (const item of manifest.files) {
    const path = join(options.bundleRoot, safeRelative(item.path)), stat = lstatSync(path)
    if (item.type === 'symlink' ? !stat.isSymbolicLink() || readlinkSync(path) !== item.target
      : !stat.isFile() || sha256File(path) !== item.sha256) throw new Error(`安装介质摘要不符：${item.path}`)
  }
  return { report, manifest }
}

async function stop(value: Snapshot) {
  const { installation, host, docker } = value
  const state = managedState(installation.dataRoot, installation.prefix)
  if (state) {
    const tasks = await readUpdateActivity({ programRoot: installation.prefix, dataRoot: installation.dataRoot }, state, installation.workspaceId)
    if (tasks.length) throw new Error(`发现 ${tasks.length} 个在途任务；请等待完成后重试`)
  }
  stopHost(installation, host)
  try {
    stopDocker(docker)
    for (const { provider, entry } of await providerStates(value)) await provider.stop(installation, entry.state)
  } catch (error) { await restart(value); throw error }
}

async function restart(value: Snapshot) {
  for (const { provider, entry } of await providerStates(value)) await provider.start(value.installation, entry.state)
  restartDocker(value.docker)
  startHost(value.installation, value.host)
}

async function backup(value: Snapshot, directory: string) {
  requireInstalledPlatformGeneration(value.installation.prefix, value.installation.dataRoot)
  const capacity = requireBackupCapacity(value.installation, directory)
  mkdirSync(capacity.backupDir, { recursive: true, mode: 0o700 })
  const timestamp = new Date().toISOString()
  const base = `${timestamp.replace(/[:.]/g, '-')}-${randomUUID().slice(0, 8)}`, final = join(capacity.backupDir, base)
  const temporary = createWorkspaceOperation(capacity.backupDir, 'installation-backup', capacity.backupDir)
  try {
    const files = value.installation.roots.map(root => {
      console.error(`backup: ${root.id} ${root.path}`)
      const entry = archiveDirectory(root.id, root.path, temporary)
      verifiedArchive(temporary, entry)
      return entry
    })
    backupVolumes(value.docker, temporary)
    for (const { provider, entry } of await providerStates(value)) entry.receipt = await provider.backup(value.installation, entry.state, temporary)
    const report: BackupManifest = { schemaVersion: 1, installationGeneration: platformInstallationGeneration,
      createdAt: timestamp, ...value, files }
    writeFileSync(join(temporary, manifestFile), JSON.stringify(report, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
    renameSync(temporary, final)
    return final
  } finally { rmSync(temporary, { recursive: true, force: true }) }
}

function requireBackupCapacity(location: InstallationLocation, directory: string) {
  const capacity = backupCapacity(location, directory)
  if (capacity.availableBytes < capacity.fileBytes) throw new Error(`备份目录可用 ${capacity.availableBytes} 字节，少于安装文件 ${capacity.fileBytes} 字节`)
  return capacity
}

function readBackup(directory: string): BackupManifest {
  const file = join(directory, manifestFile)
  if (!lstatSync(file).isFile()) throw new Error('备份清单须是普通文件')
  const value = readJson(file) as BackupManifest
  assertPlatformInstallationGeneration(value.installationGeneration)
  if (value.schemaVersion !== 1 || !value.installation || !Array.isArray(value.files) || !value.host || !value.docker) throw new Error('备份清单格式无效')
  const location = value.installation
  if (location.prefix !== resolve(location.prefix) || location.dataRoot !== resolve(location.dataRoot)
    || containedBy(location.prefix, location.dataRoot) || containedBy(location.dataRoot, location.prefix)) throw new Error('备份程序根或数据根无效')
  const expected = location.roots.length === 1 && location.roots[0].id === 'workspace'
    ? [{ id: 'workspace', path: dirname(location.prefix) }] : [{ id: 'program', path: location.prefix }, { id: 'data', path: location.dataRoot }]
  const workspace = expected.length === 1 ? expected[0].path : undefined
  const expectedDataRoot = workspace && join(workspace, workspaceInstallDataPath(contract.splitWorkspace.version))
  if (JSON.stringify(location.roots) !== JSON.stringify(expected)
    || expected.some(root => root.path === dirname(root.path) || containedBy(root.path, homedir()))
    || !workspace || join(workspace, bundlePaths.program) !== location.prefix || location.dataRoot !== expectedDataRoot) {
    throw new Error('备份文件根与安装归属不一致')
  }
  return value
}

async function restore(directory: string, value: BackupManifest) {
  const resources = await providerStates(value)
  for (const { provider, entry } of resources) await provider.verify?.(value.installation, entry.state, entry.receipt, directory)
  const volumes = verifyDockerArchives(value.docker, directory)
  restoreDirectories(value.installation, directory, value.files)
  for (const { provider, entry } of resources) await provider.restore(value.installation, entry.state, entry.receipt, directory)
  restoreHost(value.installation, value.host)
  restoreDocker(value.installation, value.docker, directory, volumes)
  try {
    if (startHost(value.installation, value.host)) await verifyInstallationPlatform(value.installation)
  } catch (error) {
    throw new Error(`文件与数据已恢复，平台启动核对失败。${(error as Error).message}`, { cause: error })
  }
}

function retention(directory: string, workspaceId: string, keep: number) {
  const entries = readdirSync(directory, { withFileTypes: true }).filter(item => item.isDirectory() && /^\d{4}-\d{2}-\d{2}T[\d-]+Z-[0-9a-f]{8}$/.test(item.name))
    .map(item => join(directory, item.name)).sort().reverse().filter(path => {
      try { return readBackup(path).installation.workspaceId === workspaceId } catch { return false }
    })
  for (const path of entries.slice(keep)) rmSync(path, { recursive: true })
}

async function purgeResources(value: Snapshot, verifyOwnership: () => void) {
  verifyOwnership()
  purgeDocker(value.docker)
  verifyDockerEmpty(value.installation)
  for (const { provider, entry } of await providerStates(value)) await provider.purge(value.installation, entry.state)
  purgeHost(value.installation, value.host)
}

export async function restoreInstallation(directory: string, dryRun = false) {
  directory = resolve(directory)
  const value = readBackup(directory)
  if (dryRun) {
    verifiedRootArchives(value.installation, directory, value.files)
    for (const { provider, entry } of await providerStates(value)) await provider.verify?.(value.installation, entry.state, entry.receipt, directory)
    for (const volume of value.docker.volumes) {
      if (!volume.archive) throw new Error(`命名卷 ${volume.name} 缺少备份归档`)
      verifiedArchive(directory, volume.archive)
    }
    return { status: 'planned', backup: directory, installation: value.installation }
  }
  return lock(operationsRoot(value.installation), false, async () => {
    await restore(directory, value)
    return { status: 'restored', backup: directory, installation: value.installation }
  })
}

function checkpoint(transaction: Transaction, path: string, phase: Phase) {
  transaction.phase = phase
  writeJson(path, transaction)
}

function requiredDirectoryStamp(root: string) {
  const stamp = stampDirectory(root)
  if (!stamp) throw new Error(`安装事务的目录不存在：${root}`)
  return stamp
}

function verifyTransactionOwnership(transaction: Transaction, target: 'original' | 'replacement', allowMissing = false) {
  const location = transaction.snapshot.installation
  const root = operationsRoot(location)
  const expected = target === 'original' ? { stamp: transaction.original, workspaceId: location.workspaceId } : transaction.replacement
  if (!expected) throw new Error('安装事务没有目标目录的归属记录')
  const current = stampDirectory(root)
  if (!current && allowMissing) return 'absent'
  if (!sameDirectory(current, expected.stamp)) throw new Error(`安装事务的目标目录已变化，请保留现场并核对：${root}`)
  if (target === 'replacement' && transaction.phase === 'installing'
    && !lstatSync(installationRecord(location.prefix), { throwIfNoEntry: false })) {
    if (readdirSync(root).length) throw new Error('替换目录已有内容且缺少安装回执，请保留现场并核对')
    return 'empty'
  }
  const identity = requireInstalledPlatformGeneration(location.prefix, location.dataRoot)
  if (identity.workspaceId !== expected.workspaceId) throw new Error('安装事务与现场工作区身份不一致')
  return 'installed'
}

function verifyPurgedTarget(transaction: Transaction) {
  const root = operationsRoot(transaction.snapshot.installation)
  if (stampDirectory(root)) throw new Error(`安装事务的空目标已被占用，请保留现场并核对：${root}`)
}

function verifyMaintenancePhase(transaction: Transaction) {
  switch (transaction.phase) {
    case 'purged': return verifyPurgedTarget(transaction)
    case 'purging': return verifyOriginalRemoval(transaction)
    case 'installing': return verifyTransactionOwnership(transaction, 'replacement', true)
    case 'installed': return verifyTransactionOwnership(transaction, 'replacement')
    default: return verifyTransactionOwnership(transaction, 'original')
  }
}

async function archiveBeforeChange(input: MaintenanceOptions, transaction: Transaction, path: string) {
  const value = transaction.snapshot
  const directory = resolve(input.backupDir ?? defaultBackupDir())
  if (transaction.phase === 'planned') {
    if (transaction.mode === 'backup') requireBackupCapacity(value.installation, directory)
    verifyTransactionOwnership(transaction, 'original')
    await stop(value)
    checkpoint(transaction, path, 'stopped')
  }
  if (transaction.phase === 'stopped') {
    verifyTransactionOwnership(transaction, 'original')
    if (transaction.mode === 'backup') transaction.backup = await backup(value, directory)
    checkpoint(transaction, path, 'backed-up')
  }
}

function trimBackups(transaction: Transaction, keep: number, warnings: string[]) {
  if (!transaction.backup) return
  try { retention(dirname(transaction.backup), transaction.snapshot.installation.workspaceId, keep) }
  catch (error) { warnings.push(`旧备份清理未完成：${error}`) }
}

async function removePartialInstallation(transaction: Transaction, path: string) {
  const location = transaction.snapshot.installation
  if (finishReplacementRemoval(transaction)) return
  const state = verifyTransactionOwnership(transaction, 'replacement', transaction.phase === 'installing')
  if (state === 'installed') {
    const target = installedLocation(location.prefix, location.dataRoot)
    const beforeActivation = transaction.phase === 'installing'
      && !lstatSync(workspaceLocalPath(target.prefix, 'installation-resources.json'), { throwIfNoEntry: false })
      && loadEnvironment({ root: target.prefix }).HEP_INSTANCE_PG_ENABLED.value !== true
    if (beforeActivation && managedState(target.dataRoot, target.prefix)) throw new Error('未完成数据库初始化的替换安装已有运行进程，请核对现场')
    const partial = await snapshot(target, beforeActivation)
    const verify = () => { verifyTransactionOwnership(transaction, 'replacement') }
    verify()
    await stop(partial)
    await purgeResources(partial, verify)
    verify()
    parkReplacement(transaction, path)
    finishReplacementRemoval(transaction)
  } else if (state === 'empty') rmdirSync(operationsRoot(location))
}

const removalPath = (root: string, id: string) => operationPath(root) + '.purge-' + id

function reserveRemovalDirectory(root: string) {
  const id = randomUUID(), directory = removalPath(root, id)
  mkdirSync(directory, { mode: 0o700 })
  return { id, stamp: requiredDirectoryStamp(directory) }
}

function beginOriginalRemoval(transaction: Transaction, path: string) {
  if (transaction.phase === 'purging') return
  transaction.removal = reserveRemovalDirectory(operationsRoot(transaction.snapshot.installation))
  checkpoint(transaction, path, 'purging')
}

function verifyRemovalDirectory(root: string, removal: RemovalDirectory | undefined, allowMissing = false) {
  if (!removal || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u.test(removal.id)) {
    throw new Error('安装事务未登记私有清除目录')
  }
  const directory = removalPath(root, removal.id)
  const current = stampDirectory(directory)
  if (!current && allowMissing) return
  if (!sameDirectory(current, removal.stamp) || (current!.mode & 0o077) !== 0) {
    throw new Error(`安装事务的私有清除目录已变化：${directory}`)
  }
  return directory
}

function verifyParkedInstallation(root: string, removal: RemovalDirectory | undefined, expected: DirectoryStamp, allowDone = false) {
  const present = stampDirectory(root)
  const directory = verifyRemovalDirectory(root, removal, allowDone && !present)
  if (!directory) return { root, present, directory, parked: undefined }
  const parked = join(directory, 'original'), held = stampDirectory(parked)
  if (held && (present || !sameDirectory(held, expected))) throw new Error('待清除安装的目录归属已变化')
  return { root, present, directory, parked }
}

function verifyOriginalRemoval(transaction: Transaction) {
  const root = operationsRoot(transaction.snapshot.installation)
  const progress = verifyParkedInstallation(root, transaction.removal, transaction.original)
  const { present, parked } = progress
  if (present) verifyTransactionOwnership(transaction, 'original')
  return { root, present, parked: parked! }
}

function parkReplacement(transaction: Transaction, path: string, retain = false) {
  const root = operationsRoot(transaction.snapshot.installation), replacement = transaction.replacement!
  if (!sameDirectory(stampDirectory(root), replacement.stamp)) throw new Error('替换安装目录的归属已变化')
  if (!replacement.removal) {
    replacement.removal = reserveRemovalDirectory(root)
    replacement.retained = retain
    checkpoint(transaction, path, 'installing')
  }
  const { parked } = verifyParkedInstallation(root, replacement.removal, replacement.stamp)
  renameSync(root, parked!)
  return parked!
}

function finishReplacementRemoval(transaction: Transaction) {
  const replacement = transaction.replacement
  if (!replacement?.removal) return false
  const root = operationsRoot(transaction.snapshot.installation)
  const { present, directory, parked } = verifyParkedInstallation(root, replacement.removal, replacement.stamp, true)
  if (present) return false
  if (parked && !replacement.retained) {
    rmSync(parked, { recursive: true, force: true })
    rmdirSync(directory!)
  }
  return true
}

function preserveUnrecordedReplacement(transaction: Transaction, path: string, installation: EngineOptions) {
  const location = transaction.snapshot.installation
  if (!transaction.backup || installation.noRollback || lstatSync(installationRecord(location.prefix), { throwIfNoEntry: false })) return
  if (!sameDirectory(stampDirectory(operationsRoot(location)), transaction.replacement?.stamp)
    || managedState(location.dataRoot, location.prefix)) return
  // 只有当前失败的安装调用可以隔离自己写入的未登记目录。保留其中所有字节供核对。
  return parkReplacement(transaction, path, true)
}

async function purgeOriginalInstallation(transaction: Transaction) {
  const { root, parked, present } = verifyOriginalRemoval(transaction)
  if (present) {
    await purgeResources(transaction.snapshot, () => { verifyOriginalRemoval(transaction) })
    verifyOriginalRemoval(transaction)
    renameSync(root, parked)
  }
  verifyOriginalRemoval(transaction)
  rmSync(parked, { recursive: true, force: true })
}

function removeEmptyRetirementDirectory(transaction: Transaction) {
  if (!transaction.removal) return
  const directory = verifyRemovalDirectory(operationsRoot(transaction.snapshot.installation), transaction.removal, true)
  if (directory) rmdirSync(directory)
}

async function verifyInstallationPlatform(location: InstallationLocation) {
  const state = managedState(location.dataRoot, location.prefix)
  if (!state) throw new Error('没有当前平台进程')
  await waitForPlatformModuleReadiness(state)
}

async function applyReplacement(transaction: Transaction, path: string, installation: EngineOptions) {
  const location = transaction.snapshot.installation
  if (transaction.phase === 'installing') await removePartialInstallation(transaction, path)
  if (transaction.phase !== 'installed') {
    verifyPurgedTarget(transaction)
    const root = operationsRoot(location)
    mkdirSync(root, { mode: 0o700 })
    const workspaceId = `workspace-${randomUUID()}`
    transaction.replacement = { stamp: requiredDirectoryStamp(root), workspaceId }
    checkpoint(transaction, path, 'installing')
    try {
      transaction.installed = await completeInstallation(installation,
        install({ ...installation, deferTargetCleanup: true, freshWorkspaceId: workspaceId }))
    }
    catch (error) {
      const retained = preserveUnrecordedReplacement(transaction, path, installation)
      if (retained) throw new Error(`${error}；未登记的替换文件已保留在 ${retained}`, { cause: error })
      throw error
    }
    if (verifyTransactionOwnership(transaction, 'replacement') !== 'installed') throw new Error('重装后没有可核对的安装回执')
    checkpoint(transaction, path, 'installed')
  }
  const installed = transaction.installed
  if (!installed) throw new Error('事务没有已完成安装的回执')
  if (installation.start) {
    try { await verifyInstallationPlatform(location) }
    catch (error) { throw new Error(`重装后${(error as Error).message}`, { cause: error }) }
  }
  return installed
}

async function failedOperation(transaction: Transaction, path: string, error: unknown, installation?: EngineOptions): Promise<never> {
  const value = transaction.snapshot
  if (['planned', 'stopped', 'backed-up'].includes(transaction.phase)) {
    if (transaction.phase !== 'planned') {
      verifyTransactionOwnership(transaction, 'original')
      await restart(value)
    }
    rmSync(path, { force: true })
    throw error
  }
  if (!transaction.backup || !installation || installation.noRollback) {
    throw new Error(`操作在 ${transaction.phase} 中止：${error}；事务 ${path}${transaction.backup ? `；备份 ${transaction.backup}` : ''}`)
  }
  try {
    if (['installing', 'installed'].includes(transaction.phase)) await removePartialInstallation(transaction, path)
    else if (transaction.phase === 'purging') await purgeOriginalInstallation(transaction)
    verifyPurgedTarget(transaction)
    await restore(transaction.backup, readBackup(transaction.backup))
    removeEmptyRetirementDirectory(transaction)
    rmSync(path, { force: true })
  } catch (recovery) {
    throw new Error(`安装失败：${error}；自动恢复失败：${recovery}；备份 ${transaction.backup}；事务 ${path}`)
  }
  throw new Error(`安装失败，已恢复原安装：${error}；备份 ${transaction.backup}`)
}

function maintain(input: MaintenanceOptions, transaction: Transaction, path: string, installation: EngineOptions): Promise<InstallReport & { backup?: string }>
function maintain(input: MaintenanceOptions, transaction: Transaction, path: string): Promise<MaintenanceResult>
async function maintain(input: MaintenanceOptions, transaction: Transaction, path: string, installation?: EngineOptions): Promise<(InstallReport & { backup?: string }) | MaintenanceResult> {
  verifyMaintenancePhase(transaction)
  const value = transaction.snapshot, keep = input.keepBackups ?? 2
  const base = { workspaceId: value.installation.workspaceId, backup: transaction.backup }
  try {
    await archiveBeforeChange(input, transaction, path)
    base.backup = transaction.backup
    if (transaction.kind === 'backup') {
      verifyTransactionOwnership(transaction, 'original')
      await restart(value)
      const warnings: string[] = []
      trimBackups(transaction, keep, warnings)
      rmSync(path)
      return { ...base, status: 'backed-up', warnings }
    }
    if (installation && transaction.phase === 'backed-up') {
      const media = readManifest(join(installation.bundleRoot, bundlePaths.manifest))
      installationDiskBudget(value.installation.roots, installation, media, { reclaimExisting: true, action: '覆盖安装' })
    }
    if (transaction.phase === 'backed-up' || transaction.phase === 'purging') {
      beginOriginalRemoval(transaction, path)
      await purgeOriginalInstallation(transaction)
      checkpoint(transaction, path, 'purged')
    }
    if (transaction.phase === 'purged') removeEmptyRetirementDirectory(transaction)
    if (!installation) {
      rmSync(path)
      return { ...base, status: 'uninstalled' }
    }
    const installed = await applyReplacement(transaction, path, installation)
    trimBackups(transaction, keep, installed.warnings)
    rmSync(path)
    return { ...installed, backup: base.backup }
  } catch (error) { return failedOperation(transaction, path, error, installation) }
}

function pendingTransaction(input: MaintenanceOptions, kind: Transaction['kind']) {
  for (const root of [resolve(input.prefix), dirname(resolve(input.prefix))]) {
    const path = operationPath(root)
    const record = lstatSync(path, { throwIfNoEntry: false })
    if (!record) continue
    if (!record.isFile() || record.nlink !== 1 || (record.mode & 0o077) || process.geteuid && record.uid !== process.geteuid()
      || realpathSync(path) !== path) throw new Error('安装事务须为当前账户的私有普通文件')
    const value = readJson(path) as Transaction
    const location = value.snapshot?.installation
    if (value.schemaVersion === 1 && value.kind === kind && location?.prefix === resolve(input.prefix)
      && location.dataRoot === resolve(input.dataRoot) && installationWorkspaceRoot(location, contract.splitWorkspace.version) === root) {
      assertPlatformInstallationGeneration(value.installationGeneration)
      if (!phases.includes(value.phase) || !value.original) throw new Error('安装事务缺少可核对的目录归属或阶段')
      return { root, path, value }
    }
  }
  throw new Error(`没有匹配的 ${kind} 安装事务`)
}

async function resumeMaintenance(input: MaintenanceOptions, kind: 'backup' | 'uninstall') {
  const { root } = pendingTransaction(input, kind)
  const resume = async () => {
    const { path, value } = pendingTransaction(input, kind)
    if (input.dryRun) {
      verifyMaintenancePhase(value)
      return { status: 'planned', stage: value.phase, backup: value.backup }
    }
    return maintain(input, value, path)
  }
  return input.dryRun ? resume() : lock(root, true, resume)
}

export async function backupInstallation(input: MaintenanceOptions) {
  if (input.resume) return resumeMaintenance(input, 'backup')
  const location = installedLocation(input.prefix, input.dataRoot)
  requireInstalledPlatformGeneration(location.prefix, location.dataRoot)
  const directory = resolve(input.backupDir ?? defaultBackupDir())
  if (input.dryRun) return { status: 'planned', plan: plan(await snapshot(location), directory) }
  const root = operationsRoot(location), path = operationPath(root)
  return lock(root, false, async () => {
    if (existsSync(path)) throw new Error('存在未完成安装事务，请先恢复')
    const transaction: Transaction = { schemaVersion: 1, installationGeneration: platformInstallationGeneration,
      kind: 'backup', phase: 'planned', mode: 'backup', original: requiredDirectoryStamp(root), snapshot: await snapshot(location) }
    writeJson(path, transaction)
    return maintain(input, transaction, path)
  })
}

export async function uninstallInstallation(input: MaintenanceOptions & { backup?: boolean }) {
  if (input.resume) return resumeMaintenance(input, 'uninstall')
  const root = resolve(input.prefix), installation = installedLocation(root, input.dataRoot)
  requireInstalledPlatformGeneration(installation.prefix, installation.dataRoot)
  const original = requiredDirectoryStamp(operationsRoot(installation))
  const before = await snapshot(installation), preview = plan(before, input.backup ? input.backupDir ?? defaultBackupDir() : undefined)
  if (input.dryRun) return { status: 'planned', plan: preview }
  const mode = await chooseMode(input, input.backup ? 'backup' : 'purge', preview)
  const path = operationPath(operationsRoot(installation))
  const transaction: Transaction = { schemaVersion: 1, installationGeneration: platformInstallationGeneration,
    kind: 'uninstall', phase: 'planned', mode, original, snapshot: before }
  return lock(operationsRoot(installation), false, async () => {
    if (existsSync(path)) throw new Error(`存在未完成安装事务：${path}`)
    if (JSON.stringify(await snapshot(installation)) !== JSON.stringify(before)
      || JSON.stringify(repositoryState(installation)) !== JSON.stringify(preview.repositories)) throw new Error('安装资源或 Git 状态在确认后已变化，请重新预览')
    writeJson(path, transaction)
    return maintain(input, transaction, path)
  })
}

async function resumeOverwrite(options: EngineOptions, root: string, packageSha256: string, report: InstallReport) {
  const resume = async () => {
    const { path, value, root: recordedRoot } = pendingTransaction(options, 'overwrite')
    if (value.packageSha256 !== packageSha256 || recordedRoot !== root) throw new Error('恢复请求与原覆盖安装介质或目的地不一致')
    if (options.dryRun) {
      verifyMaintenancePhase(value)
      return { ...report, status: 'planned' as const, stage: value.phase, backup: value.backup }
    }
    return maintain(options, value, path, options)
  }
  return options.dryRun ? resume() : lock(root, true, resume)
}

async function overwriteInstallation(options: EngineOptions, root: string, packageSha256: string, verified: ReturnType<typeof verifyMedia>) {
  const path = operationPath(root)
  const location = installedLocation(options.prefix, options.dataRoot)
  const checkDeveloper = () => {
    if (platformDeveloper(location.dataRoot)) throw new InstallUsageError('个人开发安装请使用保留两仓工作树的更新流程')
    if (location.roots[0].id === 'workspace') assertNoUnboundPersonalWorktrees(location.dataRoot)
  }
  assertDeveloperEnrollmentComplete(location.dataRoot)
  checkDeveloper()
  if (operationsRoot(location) !== root) throw new Error('安装介质与已有安装的目录布局不同')
  const original = requiredDirectoryStamp(root)
  assertPluginReleaseHistory(location.dataRoot, verified.manifest.pluginMedia)
  const value = await snapshot(location)
  const storage = installationDiskBudget(location.roots, options, verified.manifest, { reclaimExisting: true, action: '覆盖安装' })
  await verifyRequestedPorts(options, value.host, value.docker)
  const choice = options.overwrite ?? 'ask'
  const preview = { ...plan(value, choice === 'purge' ? undefined : options.backupDir ?? defaultBackupDir()), storage }
  if (options.dryRun) return { ...verified.report, status: 'planned' as const, plan: preview }
  const mode = await chooseMode(options, choice, preview)
  const transaction: Transaction = { schemaVersion: 1, installationGeneration: platformInstallationGeneration, kind: 'overwrite',
    phase: 'planned', mode, original, snapshot: value, packageSha256 }
  const replace = async () => {
    if (existsSync(path)) throw new Error(`存在未完成覆盖安装事务：${path}；使用 --resume`)
    requireInstalledPlatformGeneration(location.prefix, location.dataRoot)
    checkDeveloper()
    const refreshed = await snapshot(location)
    if (JSON.stringify(refreshed) !== JSON.stringify(value)) throw new Error('安装资源在确认后已变化，请重新预览')
    if (JSON.stringify(repositoryState(location)) !== JSON.stringify(preview.repositories)) throw new Error('Git 状态在确认后已变化，请重新预览')
    assertPluginReleaseHistory(location.dataRoot, verified.manifest.pluginMedia)
    await verifyRequestedPorts(options, refreshed.host, refreshed.docker)
    writeJson(path, transaction)
    return maintain(options, transaction, path, options)
  }
  return lock(root, false, () => withPlatformAccountChangesPaused(location.dataRoot, replace))
}

/** 外层 ZIP 解包与随包安装脚本共用该私有暂存。手工介质不参与复用。 */
function privateZipMedia(bundleRoot: string, temporary = process.env.TMPDIR) {
  const scratch = dirname(bundleRoot)
  if (!temporary || dirname(temporary) !== scratch || basename(bundleRoot) !== 'media'
    || !scratch.includes('/.tmp/work/') || !/^bootstrap-zip-[a-zA-Z0-9]{8}$/u.test(basename(scratch))
    || !/^hep-install\.[a-zA-Z0-9]{6}$/u.test(basename(temporary))) return
  const uid = process.getuid?.()
  const owned = [scratch, bundleRoot, temporary].every(path => {
    const info = lstatSync(path, { throwIfNoEntry: false })
    return info?.isDirectory() && info.uid === uid && (info.mode & 0o077) === 0 && realpathSync(path) === path
  })
  if (owned) return bundleRoot
}

function installationLauncherRunning(): () => boolean {
  const launcher = Number(process.env.HEP_INSTALL_LAUNCHER_PID)
  if (!Number.isSafeInteger(launcher) || launcher < 2) return () => true
  const processes = [...new Set([launcher, process.ppid])].map(pid => ({ pid, started: processBirth(pid) }))
  return () => processes.every(({ pid, started }) => started !== undefined && processBirth(pid) === started)
}

async function selectFreshInstallationRepositories(options: EngineOptions, launcherRunning: () => boolean) {
  if (!options.canonical) return
  if (!options.configureGit) return readInstallationRepositoryDraft()
  const program = join(resolve(options.bundleRoot), bundlePaths.program)
  const target = resolve(options.dataRoot)
  const host = options.host ?? '127.0.0.1'
  const port = String(options.port ?? DEFAULT_PLATFORM_PORT)
  if (!launcherRunning()) throw new Error('离线安装入口已退出，未执行安装')
  const setup = spawn(process.execPath,
    [join(program, 'apps/cli/manager-initialize.mts'), 'configure-repositories', target, host, port, program, '3'],
    { cwd: program, stdio: ['pipe', 2, 2, 'pipe'] })
  const completed = new Promise<number | null>((done, failed) => {
    setup.once('error', failed)
    setup.once('close', done)
  })
  const channel = setup.stdio[3]
  if (!(channel instanceof Readable)) throw new Error('无法接收安装 Git 配置回执')
  const receiptText = async () => {
    channel.setEncoding('utf8')
    let result = ''
    for await (const part of channel) result += part
    return result
  }
  const watchLauncher = setInterval(() => { if (!launcherRunning()) setup.stdin?.end() }, 500).unref()
  const [status, output] = await Promise.all([completed, receiptText()]).finally(() => clearInterval(watchLauncher))
  if (status !== 0 || !launcherRunning()) throw new Error('Git 仓库配置未完成，请重新执行安装')
  const receipt = JSON.parse(output)
  const draft = readInstallationRepositoryDraft()
  if (receipt.root !== target || receipt.repositoryDraftRevision !== draft.revision) {
    throw new Error('确认后的 Git 仓库配置已变化，请重新执行安装')
  }
  return draft
}

async function freshInstallation(options: EngineOptions, root: string) {
  const path = operationPath(root)
  if (existsSync(path)) throw new Error(`存在未完成覆盖安装事务：${path}；使用 --resume`)
  if (options.dryRun) {
    if (options.canonical) readInstallationRepositoryDraft()
    return install(options)
  }
  inspectBundle(options)
  const manifestPath = join(options.bundleRoot, bundlePaths.manifest)
  const frozen = sha256File(manifestPath)
  const launcherRunning = installationLauncherRunning()
  const draft = await selectFreshInstallationRepositories(options, launcherRunning)
  if (!launcherRunning()) throw new Error('离线安装入口已退出，未执行安装')
  mkdirSync(dirname(root), { recursive: true })
  const inputs = { ...options, privateZipMedia: privateZipMedia(resolve(options.bundleRoot)) }
  const verify = () => {
    if (existsSync(path) || existsSync(installationRecord(options.prefix)) || sha256File(manifestPath) !== frozen
      || draft && readInstallationRepositoryDraft().revision !== draft.revision) {
      throw new Error('新装目标、介质或 Git 仓库配置已变化，请重新执行安装')
    }
    if (!launcherRunning()) throw new Error('离线安装入口已退出，未执行安装')
  }
  if (!options.canonical) return lock(root, false, async () => {
    verify()
    return completeInstallation(inputs, install(inputs))
  })
  return transactFreshInstallation(root, inputs, frozen, false, verify, draft?.revision && draft.repositories ? draft : undefined)
}

function resumeInterruptedFreshInstallation(options: EngineOptions, root: string, manifestPath: string) {
  if (options.overwrite || options.configureGit) throw new InstallUsageError('新装续跑沿用原安装的 Git 配置与目标')
  const frozen = sha256File(manifestPath)
  const launcherRunning = installationLauncherRunning()
  return transactFreshInstallation(root, { ...options, privateZipMedia: privateZipMedia(resolve(options.bundleRoot)) }, frozen, true, () => {
    if (!launcherRunning()) throw new Error('离线安装入口已退出，未执行安装')
    if (sha256File(manifestPath) !== frozen) throw new Error('安装介质在续跑前变化')
  })
}

async function existingInstallation(options: EngineOptions, root: string, manifestPath: string) {
  const prompt = process.stdin.isTTY && process.stdout.isTTY
  const confirmed = options.overwrite && options.overwrite !== 'ask' && options.yes
  if (!options.resume && !options.dryRun && !prompt && !confirmed) throw new InstallUsageError('已有安装；非交互环境须指定 --overwrite backup|purge --yes')
  if (!options.resume) requireInstalledPlatformGeneration(resolve(options.prefix), resolve(options.dataRoot))
  const verified = verifyMedia(options)
  return options.resume
    ? resumeOverwrite(options, root, sha256File(manifestPath), verified.report)
    : overwriteInstallation(options, root, sha256File(manifestPath), verified)
}

export async function installDeployment(options: EngineOptions) {
  const manifestPath = join(options.bundleRoot, bundlePaths.manifest)
  const incoming = readManifest(manifestPath)
  if (options.canonical) {
    resolveFullInstallationTargets({ ...options, directoryLayoutVersion: incoming.workspace?.directoryLayoutVersion })
    assertFullOfflineManifest(incoming)
  }
  const root = workspaceTargets(incoming, options.prefix, options.dataRoot)?.root ?? options.prefix
  if (options.resume && !options.update && freshInstallationPending(root)) {
    return resumeInterruptedFreshInstallation(options, root, manifestPath)
  }
  const fresh = !options.update && !options.resume && !existsSync(installationRecord(options.prefix))
  if (options.configureGit && (!options.canonical || !fresh)) throw new InstallUsageError('--configure-git 适用于离线介质全新安装')
  if (options.update) {
    if (options.overwrite) throw new InstallUsageError('--update 与 --overwrite 分开使用')
    return updateBundle(options)
  }
  return fresh ? freshInstallation(options, root) : existingInstallation(options, root, manifestPath)
}

type DeploymentInstallReport = Awaited<ReturnType<typeof installDeployment>>

function printInstalledImage(report: DeploymentInstallReport) {
  if (report.image && (report.status === 'planned' || report.image.loaded || report.image.reused)) {
    const action = report.status === 'planned' ? '计划使用' : report.image.loaded ? '已导入' : '已复用'
    const selection = report.image.selected ? '，已设为新建实例的默认镜像' : ''
    console.log(`标准 Runtime 镜像：${action} ${report.image.tag ?? report.image.id ?? ''}${selection}`)
  }
}

export function printInstallResult(report: DeploymentInstallReport, byJson: boolean) {
  if (byJson) {
    console.log(JSON.stringify(report, null, 2))
    return
  }
  console.log(`状态：${report.status}`)
  if (report.transaction) console.log(`安装事务 ${report.transaction.id} 当前阶段 ${report.transaction.stage}`)
  console.log(`程序：${report.prefix}`)
  console.log(`数据根：${report.dataRoot}`)
  console.log(`架构：${report.arch}`)
  if (report.backups) console.log(`原安装备份：${JSON.stringify(report.backups)}`)
  if ('backup' in report && report.backup) console.log(`安装备份：${report.backup}`)
  if ('plan' in report && report.plan) console.log(JSON.stringify(report.plan, null, 2))
  if (Object.keys(report.runtime).length) console.log(`运行时：${JSON.stringify(report.runtime)}`)
  console.log(`自启动：${report.autostart}`)
  printInstalledImage(report)
  if (report.rewritten.length) console.log(`路径已重写：${report.rewritten.length} 个文件`)
  if (report.oldReferences.length) console.warn(`仍存在旧路径引用：${report.oldReferences.length} 处`)
  if (report.pendingInstances.length) console.warn(`待重建实例：${report.pendingInstances.join(', ')}`)
  for (const warning of report.warnings.filter(message => !report.image?.reused || message !== '复用主机上现有的所选 Runtime 镜像；未重复导入归档')) console.warn(`警告：${warning}`)
  if (report.sensitive) console.warn('安装包包含敏感数据根；请限制分发范围。')
}
