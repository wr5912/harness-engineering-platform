import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, unlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { platformInstallationGeneration, requireInstalledPlatformGeneration } from '../../host/hep-context/contracts/installed-workspace-identity.ts'
import { workspaceLocalPath, writeWorkspaceFile } from '../../host/hep-context/contracts/paths.ts'
import { retireBootstrapRepositoryDraft } from './bootstrap/repository-draft.ts'
import type { BootstrapRepositories } from './bootstrap/repository-draft.ts'
import { bundlePaths } from './bundle-layout.mts'
import { withInstallationChildLeases } from './fsutil.mts'
import { inspectBundle, install, recordInstalledResources, type InstallCheckpoint, type InstallOptions, type InstallReport } from './install.mts'
import { sameDirectory, stampDirectory, type DirectoryStamp } from './installation-files.mts'
import { acquireGuardedInstallationLease, installationOperationPath } from './installation-lock.mts'
import { startInstalledPlatform } from './installation-start.mts'
import { collectEntries, readManifest } from './manifest.mts'
import { installedRuntimeEnvironment } from './runtime.mts'
import { assertRealInstallationDirectory } from './workspace.mts'

const kind = 'fresh-install'
type Input = Pick<InstallOptions, 'prefix' | 'dataRoot' | 'host' | 'port' | 'publicUrl' | 'gatewayPort' | 'skipPrepare' | 'skipImage' | 'start'>
type GitSelection = { revision: string; repositories: BootstrapRepositories }
type Transaction = {
  schemaVersion: 1
  kind: typeof kind
  installationGeneration: typeof platformInstallationGeneration
  workspaceId: string
  packageSha256: string
  mediaSha256: string
  input: Input
  root: DirectoryStamp
  git?: GitSelection
  checkpoint?: InstallCheckpoint
  parking?: string
  retained?: string[]
}

function input(options: InstallOptions): Input {
  const { prefix, dataRoot, host, port, publicUrl, gatewayPort, skipPrepare, skipImage, start } = options
  return { prefix, dataRoot, host, port, publicUrl, gatewayPort, skipPrepare, skipImage, start }
}

function readOperation(root: string): unknown {
  const path = installationOperationPath(root)
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!stat) return
  if (!stat.isFile() || realpathSync(path) !== path || stat.nlink !== 1
    || (stat.mode & 0o022) || stat.uid !== process.getuid?.()) throw new Error('安装事务记录归属无效')
  return JSON.parse(readFileSync(path, 'utf8'))
}

export function freshInstallationPending(root: string) {
  return (readOperation(root) as { kind?: string } | undefined)?.kind === kind
}

function verifyTransaction(transaction: Transaction, options: InstallOptions, packageSha256: string) {
  if (transaction?.schemaVersion !== 1 || transaction.kind !== kind
    || transaction.installationGeneration !== platformInstallationGeneration) throw new Error('新装事务缺失或代际不兼容')
  if (packageSha256 !== transaction.packageSha256 || JSON.stringify(input(options)) !== JSON.stringify(transaction.input)
    || !/^[a-f0-9]{64}$/u.test(transaction.mediaSha256)) {
    throw new Error('续跑须使用同一安装介质、目标与启动参数')
  }
  const saved = transaction.checkpoint
  if (saved && (!['prepared', 'database'].includes(saved.phase) || saved.report.status !== 'installed'
    || saved.report.prefix !== options.prefix || saved.report.dataRoot !== options.dataRoot)) {
    throw new Error('新装阶段回执与目标不一致')
  }
}

function save(root: string, transaction: Transaction) {
  writeWorkspaceFile(dirname(root), installationOperationPath(root), JSON.stringify(transaction) + '\n', 0o600)
}

function diskIdentity(root: string) {
  const identity = stampDirectory(root)
  if (!identity) throw new Error(`安装目录不存在：${root}`)
  return identity
}

function mediaDigest(root: string) {
  return createHash('sha256').update(JSON.stringify(collectEntries(root))).digest('hex')
}

function resetUnpreparedDirectory(root: string, transaction: Transaction) {
  const current = stampDirectory(root)
  if (!transaction.parking && !sameDirectory(transaction.root, current)) throw new Error('新装目录已被替换')
  if (!transaction.parking && !readdirSync(root).length) return
  if (!transaction.parking) {
    // 首次文件准备中断时保留原件，以免覆盖尚未取得核对结果的内容。
    transaction.parking = randomUUID()
    save(root, transaction)
  }
  if (!/^[0-9a-f-]{36}$/u.test(transaction.parking)) throw new Error('未完成安装的保留路径无效')
  const retained = installationOperationPath(root) + '.partial-' + transaction.parking
  if (sameDirectory(transaction.root, current)) {
    if (lstatSync(retained, { throwIfNoEntry: false })) throw new Error('保留路径已被占用')
    renameSync(root, retained)
  }
  if (!sameDirectory(transaction.root, stampDirectory(retained))) throw new Error('未完成安装的保留目录归属已变化')
  if (!stampDirectory(root)) mkdirSync(root, { mode: 0o700 })
  if (readdirSync(root).length) throw new Error('续跑目标目录已被其它操作使用')
  transaction.root = diskIdentity(root)
  transaction.parking = undefined
  transaction.retained = [...transaction.retained ?? [], retained]
  save(root, transaction)
}

function assertPreparedIdentity(root: string, transaction: Transaction, options: InstallOptions) {
  if (!sameDirectory(transaction.root, stampDirectory(root))) throw new Error('新装目录已被替换')
  const local = requireInstalledPlatformGeneration(options.prefix, options.dataRoot)
  const incoming = readManifest(join(options.bundleRoot, bundlePaths.manifest))
  const installed = readManifest(workspaceLocalPath(options.prefix, 'installation.json'))
  if (local.workspaceId !== transaction.workspaceId || !isDeepStrictEqual(incoming.package, installed.package)
    || incoming.image?.id !== local.runtime?.id || incoming.image?.fingerprint !== local.runtime?.fingerprint) {
    throw new Error('阶段回执与实际安装、工作区或 Runtime 不一致')
  }
}

export async function completeInstallation(options: InstallOptions, report: InstallReport) {
  if (options.start) {
    const env = installedRuntimeEnvironment(report.prefix, report.dataRoot)
    if (report.businessRoot) env.HARNESS_BUSINESS_AGENTS_ROOT = report.businessRoot
    await startInstalledPlatform(options, report, env)
    recordInstalledResources(options, report)
  }
  return report
}

async function drive(root: string, transaction: Transaction, options: InstallOptions) {
  const report = install({ ...options, deferTargetCleanup: true, freshWorkspaceId: transaction.workspaceId,
    initialRepositories: transaction.git?.repositories ?? options.initialRepositories }, {
    completed: transaction.checkpoint,
    save(completed) {
      transaction.checkpoint = structuredClone(completed)
      save(root, transaction)
    },
  })
  await completeInstallation(options, report)
  for (const path of transaction.retained ?? []) report.warnings.push(`中断安装的文件原件保存在 ${path}`)
  const receipt = workspaceLocalPath(options.prefix, 'installation-result.json')
  writeWorkspaceFile(options.prefix, receipt, JSON.stringify({ packageSha256: transaction.packageSha256, mediaSha256: transaction.mediaSha256,
    installationGeneration: transaction.installationGeneration, workspaceId: transaction.workspaceId, report }) + '\n', 0o600)
  unlinkSync(installationOperationPath(root))
  if (transaction.git) {
    try { retireBootstrapRepositoryDraft(transaction.git.revision) }
    catch { console.warn('安装已完成，Git 仓库配置草稿无法清理，请检查文件权限') }
  }
  return report
}

function prepareFreshResume(root: string, options: InstallOptions, packageSha256: string) {
  const transaction = readOperation(root) as Transaction
  verifyTransaction(transaction, options, packageSha256)
  if (transaction.checkpoint) assertPreparedIdentity(root, transaction, options)
  if (options.dryRun) return transaction
  if (mediaDigest(options.bundleRoot) !== transaction.mediaSha256) throw new Error('续跑介质内容不符，须使用首次确认的文件与权限')
  if (!transaction.checkpoint) resetUnpreparedDirectory(root, transaction)
  return transaction
}

function beginFreshInstall(root: string, options: InstallOptions, packageSha256: string, git?: GitSelection) {
  if (readOperation(root)) throw new Error('已有未完成安装事务，请使用原介质 --resume')
  assertRealInstallationDirectory(root, true)
  const mediaSha256 = mediaDigest(options.bundleRoot)
  mkdirSync(root, { recursive: true, mode: 0o700 })
  const transaction: Transaction = { schemaVersion: 1, kind, installationGeneration: platformInstallationGeneration,
    workspaceId: `workspace-${randomUUID()}`, packageSha256, mediaSha256, input: input(options), root: diskIdentity(root), git }
  save(root, transaction)
  return transaction
}

export async function transactFreshInstallation(root: string, options: InstallOptions, packageSha256: string, resume: boolean,
  verifyStart: () => void, git?: GitSelection) {
  if (options.dryRun) {
    const { checkpoint } = prepareFreshResume(root, options, packageSha256)
    return { ...inspectBundle(options, true).report, ...checkpoint?.report, status: 'planned' as const }
  }
  // 新装在事务发布前退出时可以接管同类失效租约，首次安装仍要求目标为空。
  const lease = acquireGuardedInstallationLease(root, kind, 'same-operation')
  try {
    verifyStart()
    const transaction = resume ? prepareFreshResume(root, options, packageSha256) : beginFreshInstall(root, options, packageSha256, git)
    return await withInstallationChildLeases([lease.fd], () => drive(root, transaction, options))
  } catch (error) {
    throw new Error(`${(error as Error).message}；可用原介质和相同参数 --resume 续跑已登记的安装事务`, { cause: error })
  } finally {
    lease.release()
  }
}
