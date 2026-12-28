import { workspaceLocalPath } from '../../host/hep-context/contracts/paths.ts'
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmdirSync, rmSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { managedState, ownsPort, platformHealthEndpointsMissing } from './platform-lifecycle.mts'
import { inspectBundle, install, prepareInstalledFirewall, writeDeploymentLocator, type InstallOptions, type InstallReport } from './install.mts'
import { managerHome } from '../../host/hep-context/contracts/manager-home.ts'
import { inspectMcpUpgradeSources } from './mcp-migrate.mts'
import { activationSnapshot } from './remote-update.mts'
import { readUpdateActivity } from './update.mts'
import { deploymentFirewall, firewallRuleIdentity, reconcileDeploymentFirewall } from './firewall.mts'
import { assertRealInstallationDirectory, workspaceTargets } from './workspace.mts'
import { platformAddressArgs } from '../../host/hep-context/contracts/platform-entry.ts'
import { assertLiveManagerWorkspace, managerWorkspaceRoot, restoreManagerWorkspaceTasks } from './manager-workspace-state.mts'
import { bundlePaths } from './bundle-layout.mts'
import { containedBy, installedLocation, type InstallationLocation } from './installation-files.mts'
import { acquireGuardedInstallationLease, installationOperationPath } from './installation-lock.mts'
import { installationEnvironment } from './installation-host.mts'
import { installationReplacement, prepareInstallationReplacement } from './installation-relocation.mts'
import { installationHome } from '../../runtime/hep-business-runtime/adapter/install-location.mts'
import { contract, workspaceDirectoryLayout } from '../../host/hep-context/contracts/directory-layout.ts'
import { installationDiskBudget, verifyInstallationManagerMount } from './installation-preflight.mts'
import { installationProgressStdio, installationStdio, withInstallationChildLeases } from './fsutil.mts'
import { sha256File } from './manifest.mts'
import { describeBundleTransaction, readBundleTransaction, sameDirectory, saveBundleTransaction, stampDirectory, type BundleUpdateTransaction } from './bundle-update-transaction.mts'
import { assertPluginReleaseHistory } from './plugin-release-media.mts'
import { bundleBusinessSourceImpact } from './business-source-impact.mts'
import { inspectPersonalWorktrees } from './installation-repositories.mts'
import { confirmRetiredBusinessSources, describeRetirement, finishSourceRetirement, pendingSourceRetirement,
  planRetiredBusinessSources, purgeRetiredBusinessSources } from './retired-business-sources.mts'

type UpdateOptions = InstallOptions & { fromPrefix?: string; fromDataRoot?: string; canonical?: boolean; resume?: boolean; noRollback?: boolean }
type Replacement = Awaited<ReturnType<typeof prepareInstallationReplacement>>

function backupPaths(source: InstallationLocation, suffix: string): NonNullable<InstallReport['backups']> {
  const root = source.roots[0]
  if (root.id !== 'workspace') return { prefix: source.prefix + suffix, dataRoot: source.dataRoot + suffix }
  const workspace = root.path + suffix
  return { workspace, prefix: join(workspace, relative(root.path, source.prefix)), dataRoot: join(workspace, relative(root.path, source.dataRoot)),
    managerHome: join(workspace, relative(root.path, source.home)) }
}

function installationRootBackups(source: InstallationLocation, suffix: string) {
  const moved: Array<{ path: string; backup: string; mode: number }> = []
  return {
    at: (path: string) => moved.find(item => item.path === path)?.backup,
    move(replacement?: Replacement) {
      for (const { path } of source.roots) {
        const mode = lstatSync(path).mode & 0o777, backup = path + suffix
        if (lstatSync(backup, { throwIfNoEntry: false })) throw new Error(`现场备份目标已存在：${backup}`)
        renameSync(path, backup)
        moved.push({ path, backup, mode })
        if (path === source.roots[0].path) replacement?.sourceDirectoryMoved(backup)
        chmodSync(backup, 0o700)
      }
    },
    restore(replacement?: Replacement) {
      for (const { path, backup, mode } of moved.toReversed()) {
        renameSync(backup, path)
        if (path === source.roots[0].path) replacement?.sourceDirectoryMoved(path)
        chmodSync(path, mode)
      }
    },
  }
}

function completeInstallation(prefix: string, dataRoot: string): InstallationLocation {
  const expectedRoot = dirname(prefix)
  const expectedHome = join(expectedRoot, bundlePaths.managerHome)
  if (containedBy(expectedRoot, installationHome())) throw new Error('旧安装根不能是账户主目录或其父目录')
  if (!lstatSync(workspaceLocalPath(prefix, 'installation.json'), { throwIfNoEntry: false })?.isFile()) throw new Error('更新源缺少已有安装清单')
  const location = installedLocation(prefix, dataRoot)
  if (location.roots[0]?.id !== 'workspace' || location.roots[0].path !== expectedRoot || location.home !== expectedHome) throw new Error('更新源须为完整平台安装')
  for (const path of [prefix, dataRoot, expectedRoot, expectedHome, join(expectedRoot, bundlePaths.business)]) {
    assertRealInstallationDirectory(path)
    const git = join(path, '.git')
    if (!lstatSync(git, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`更新源缺少独立 Git 工作树：${path}`)
    assertRealInstallationDirectory(git)
  }
  const recorded = workspaceLocalPath(prefix, 'installation-resources.json')
  if (existsSync(recorded)) {
    if (!lstatSync(recorded).isFile()) throw new Error('安装资源回执须为普通文件')
    const resources = JSON.parse(readFileSync(recorded, 'utf8'))
    if (resources.workspaceId !== location.workspaceId || resources.installation?.[0] !== prefix || resources.installation?.[1] !== dataRoot) throw new Error('安装资源回执与工作区身份或路径不一致')
  }
  return location
}

function assertUpdatePaths(options: UpdateOptions, previousRoot: string, targets: ReturnType<typeof workspaceTargets>, relocating: boolean) {
  if (targets && containedBy(previousRoot, realpathSync(options.bundleRoot))) throw new Error('安装介质须位于旧安装根之外')
  if (!relocating) return
  if (!targets) throw new Error('搬迁安装需要完整平台介质')
  if (options.skipPrepare) throw new Error('迁入规范路径需要完成离线 prepare')
  const sameRoot = previousRoot === targets.root
  if (!sameRoot && (containedBy(previousRoot, targets.root) || containedBy(targets.root, previousRoot))) {
    throw new Error('新旧平台安装根不能相互嵌套')
  }
  // 同根切换保留安装根的规范路径，搬开整棵旧树前只检查新数据目录的占用。
  assertRealInstallationDirectory(sameRoot ? resolve(options.dataRoot) : targets.root, true)
}

function existingWorkspaceId(prefix: string, dataRoot: string): string {
  for (const path of [prefix, dataRoot]) {
    if (!lstatSync(path, { throwIfNoEntry: false })?.isDirectory() || realpathSync(path) !== path) throw new Error(`更新源必须是已有的独立真实目录：${path}`)
  }
  const descriptor = join(dataRoot, 'workspace.json')
  if (!lstatSync(descriptor, { throwIfNoEntry: false })?.isFile()) throw new Error('目标工作区身份无效，未更新')
  const workspace = JSON.parse(readFileSync(descriptor, 'utf8'))
  if (typeof workspace.id !== 'string' || !workspace.id) throw new Error('目标工作区身份无效，未更新')
  return workspace.id
}

function selectUpdateLocations(options: UpdateOptions, manifest: ReturnType<typeof inspectBundle>['manifest'], report: InstallReport) {
  const { prefix, dataRoot } = report
  const targets = workspaceTargets(manifest, prefix, dataRoot)
  if (!manifest.data) throw new Error('全量更新需要同时包含程序和数据仓库')
  if (options.fromDataRoot !== undefined && options.fromPrefix === undefined) throw new Error('--from-data-root 需要同时指定 --from-prefix')
  if (![options.fromPrefix, options.fromDataRoot].every(path => path === undefined || isAbsolute(path))) throw new Error('旧安装源须为绝对路径')
  const previousPrefix = resolve(options.fromPrefix ?? prefix)
  const previousRoot = dirname(previousPrefix)
  const previousLayout = targets || options.fromPrefix ? workspaceDirectoryLayout(previousRoot) : undefined
  const previousData = resolve(options.fromDataRoot ?? (previousLayout ? join(previousRoot, previousLayout.repositories.data) : dataRoot))
  if (targets && previousLayout?.version === contract.splitWorkspace.version && manifest.workspace?.directoryLayoutVersion !== previousLayout.version) {
    throw new Error('分离数据根退回此前目录合同须使用迁移前的安装备份')
  }
  const relocating = previousPrefix !== prefix || previousData !== dataRoot
  assertUpdatePaths(options, previousRoot, targets, relocating)
  const workspaceId = existingWorkspaceId(previousPrefix, previousData)
  const source: InstallationLocation = options.canonical || relocating ? completeInstallation(previousPrefix, previousData) : {
    prefix: previousPrefix, dataRoot: previousData, home: targets ? join(previousRoot, bundlePaths.managerHome) : managerHome(previousData), workspaceId,
    roots: targets ? [{ id: 'workspace', path: previousRoot }] : [{ id: 'program', path: previousPrefix }, { id: 'data', path: previousData }],
  }
  const target: InstallationLocation = { ...source, prefix, dataRoot, home: targets?.managerHome ?? source.home,
    roots: targets ? [{ id: 'workspace', path: targets.root }] : source.roots }
  return { source, target, targets, previousRoot, relocating }
}

async function inspectUpdateActivity(options: UpdateOptions, source: InstallationLocation) {
  const { prefix, dataRoot, workspaceId } = source
  const state = managedState(dataRoot, prefix)
  if (options.start && options.skipPrepare) throw new Error('--update --start 不能跳过离线 prepare')
  if (!state) return {}
  if (!ownsPort(state.pid, state.host, state.port)) throw new Error('目标受管进程尚未就绪，未更新')
  if (!options.start) throw new Error('目标平台正在运行；请使用 --update --start，或先通过平台启动器停止')
  const before = await activationSnapshot({ prefix, dataRoot })
  const busy = await readUpdateActivity({ programRoot: prefix, dataRoot }, state, workspaceId)
  if (busy.length) throw new Error(`目标存在在途任务，未更新：${JSON.stringify(busy)}`)
  return { before, state }
}

async function inspectBundleUpdate(options: UpdateOptions, { manifest, report }: ReturnType<typeof inspectBundle>) {
  const locations = selectUpdateLocations(options, manifest, report)
  verifyInstallationManagerMount(options, manifest)
  const { source, targets, previousRoot, relocating } = locations
  assertPluginReleaseHistory(source.dataRoot, manifest.pluginMedia)
  const managerWorkspace = targets && join(targets.root, managerWorkspaceRoot)
  const previousManagerWorkspace = targets && join(previousRoot, managerWorkspaceRoot)
  const personal = inspectPersonalWorktrees(source.dataRoot)
  if (personal && !targets) throw new Error('个人开发安装的完整升级需要同时保留两仓的工作区布局')
  const preserveFrom = { prefix: source.prefix, dataRoot: source.dataRoot, managerHome: source.home, managerWorkspace: previousManagerWorkspace }
  report.storage = installationDiskBudget(locations.target.roots, options, manifest, { action: '全量更新', preserveFrom })
  if (relocating) report.migratedFrom = { root: previousRoot, prefix: source.prefix, dataRoot: source.dataRoot }
  const tasks = previousManagerWorkspace ? assertLiveManagerWorkspace(previousManagerWorkspace) : undefined
  if (tasks) report.managerTasks = tasks
  if (!existsSync(workspaceLocalPath(source.prefix, 'installation.json'))) report.warnings.push('目标未保留安装来源清单；按当前目标目录继续更新')
  inspectMcpUpgradeSources(source.dataRoot)
  const activity = await inspectUpdateActivity(options, source)
  const retirementScope = { source, targetRoot: locations.target.roots[0]!.path,
    packageSha256: sha256File(join(options.bundleRoot, bundlePaths.manifest)) }
  const pending = pendingSourceRetirement(retirementScope)
  if (personal && pending) throw new Error('先恢复原安装的旧源码处置事务，再升级个人开发环境')
  const impact = pending || personal ? undefined : await bundleBusinessSourceImpact(source, options.bundleRoot, manifest)
  const retirement = pending?.plan ?? await planRetiredBusinessSources(retirementScope, impact?.retired ?? [])
  report.sourceRetirement = describeRetirement(retirement)
  if (impact?.blocked.length) report.sourceRetirementBlocked = impact.blocked
  const suffix = `.backup-${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID().slice(0, 8)}`
  return { ...locations, ...activity, report: { ...report, backups: backupPaths(source, suffix) }, manifest,
    managerWorkspace, previousManagerWorkspace, tasks, suffix, preserveFrom, retirement, retirementScope, pending }
}

type BundleUpdatePlan = Awaited<ReturnType<typeof inspectBundleUpdate>>

function lifecycleCommand(where: InstallationLocation, args: string[]) {
  const result = spawnSync(join(where.prefix, 'packages/tooling/hep-deploy/platform-support/dsh-platform'), args, {
    cwd: where.prefix, stdio: installationStdio(installationProgressStdio()), env: installationEnvironment(where),
  })
  if (result.error || result.status !== 0) throw new Error(`平台 ${args[0]} 失败（退出码 ${result.status}）`)
}

async function withBundleUpdateGuards<T>(source: InstallationLocation, target: InstallationLocation, resume: boolean, work: () => Promise<T>) {
  const leases: ReturnType<typeof acquireGuardedInstallationLease>[] = []
  try {
    for (const root of [...new Set([source.roots[0].path, target.roots[0].path])].sort()) {
      const tracked = target.roots[0].id === 'workspace'
      const operation = tracked ? 'bundle-update-journal' : 'bundle-update'
      leases.push(acquireGuardedInstallationLease(root, operation, resume || (tracked ? 'same-operation' : false)))
      if (!resume && existsSync(installationOperationPath(root))) throw new Error(`存在未完成安装事务：${installationOperationPath(root)}`)
    }
    return await withInstallationChildLeases(leases.map(lease => lease.fd), work)
  } finally { for (const lease of leases.reverse()) lease.release() }
}

async function prepareBundleSwitch(options: UpdateOptions, plan: BundleUpdatePlan, checkpoint: () => void) {
  const { source, target, targets, relocating, state, previousManagerWorkspace, tasks } = plan
  if ((options.canonical || relocating) && completeInstallation(source.prefix, source.dataRoot).workspaceId !== source.workspaceId) {
    throw new Error('更新源工作区已变化')
  }
  assertUpdatePaths(options, plan.previousRoot, targets, relocating)
  const replacement = targets ? await prepareInstallationReplacement(source, target, checkpoint) : undefined
  const current = managedState(source.dataRoot, source.prefix)
  if (current?.pid !== state?.pid) throw new Error(state ? '平台进程在更新检查后已变化' : '目标刚启动平台，未更新')
  if (state) {
    const busy = await readUpdateActivity({ programRoot: source.prefix, dataRoot: source.dataRoot }, state, source.workspaceId)
    if (busy.length) throw new Error('目标刚启动了新任务，未更新')
  }
  if (previousManagerWorkspace && assertLiveManagerWorkspace(previousManagerWorkspace)?.sha256 !== tasks?.sha256) {
    throw new Error('管理工作区任务已变化，请重新检查更新')
  }
  return replacement
}

async function verifyStartedInstall(options: UpdateOptions, plan: BundleUpdatePlan, installed: InstallReport) {
  const { target, source, state, before } = plan
  if (options.host) installed.warnings.push(...prepareInstalledFirewall(target.prefix, target.dataRoot))
  lifecycleCommand(target, ['start', ...(!options.host && state ? platformAddressArgs(state) : [])])
  const current = managedState(target.dataRoot, target.prefix)
  if (!current) throw new Error('更新后平台没有受管进程')
  await readUpdateActivity({ programRoot: target.prefix, dataRoot: target.dataRoot }, current, source.workspaceId)
  const after = await activationSnapshot(target, false, {})
  if (before?.sessions.some(id => !after.sessions.includes(id))) throw new Error('更新后管理会话清单不完整')
}

async function removeFailedTarget(target: InstallationLocation, previousRules: Set<string>, replacement?: Replacement) {
  if (managedState(target.dataRoot, target.prefix)) lifecycleCommand(target, ['stop'])
  reconcileDeploymentFirewall(deploymentFirewall(target.dataRoot).filter(rule => !previousRules.has(firewallRuleIdentity(rule))), false)
  await replacement?.rollbackTarget()
  for (const { path } of target.roots) rmSync(path, { recursive: true, force: true })
}

function restoreTaskFiles(plan: BundleUpdatePlan, backup: string | undefined, installed: InstallReport) {
  if (!plan.managerWorkspace || !plan.tasks) return
  if (!backup) throw new Error('缺少已登记的管理工作区备份')
  restoreManagerWorkspaceTasks(join(backup, managerWorkspaceRoot), plan.managerWorkspace, plan.tasks.sha256)
  installed.managerTasks = plan.tasks
}

async function restoreStoppedService(source: InstallationLocation, state: NonNullable<BundleUpdatePlan['state']>,
  sessions: string[], restoreWithoutHealthEndpoints: boolean) {
  const current = managedState(source.dataRoot, source.prefix)
  if (!current || !ownsPort(current.pid, current.host, current.port)) lifecycleCommand(source, ['start', ...platformAddressArgs(state)])
  const restored = await activationSnapshot(source, false, { restoreWithoutHealthEndpoints })
  if (sessions.some(id => !restored.sessions.includes(id))) throw new Error('恢复后管理会话清单不完整')
}

const errorText = (error: unknown) => error instanceof Error ? error.message : String(error)

type SwitchProgress = {
  stopped: boolean; modifying: boolean; installing: boolean
  replacement?: Replacement
}

function advance(transaction: BundleUpdateTransaction, phase: BundleUpdateTransaction['phase']) {
  transaction.phase = phase
  saveBundleTransaction(transaction)
}

function markUpdateDestination(transaction: BundleUpdateTransaction) {
  const path = transaction.target.roots[0].path
  assertRealInstallationDirectory(path, true)
  if (!existsSync(path)) mkdirSync(path, { mode: 0o700 })
  transaction.destination = stampDirectory(path)!
  advance(transaction, 'installing')
}

async function performBundleSwitch(options: UpdateOptions, plan: BundleUpdatePlan, progress: SwitchProgress,
  backups: ReturnType<typeof installationRootBackups>, transaction?: BundleUpdateTransaction) {
  const { report, source, target, targets, previousRoot, relocating, state, previousManagerWorkspace, tasks } = plan
  const { replacement } = progress
  if (state && !progress.stopped) {
    progress.modifying = progress.stopped = true
    lifecycleCommand(source, ['stop'])
  }
  if (previousManagerWorkspace && assertLiveManagerWorkspace(previousManagerWorkspace)?.sha256 !== tasks?.sha256) {
    throw new Error('管理工作区任务已变化，请重新检查更新')
  }
  progress.modifying = true
  await replacement?.detach()
  if (transaction) advance(transaction, 'switching')
  backups.move(replacement)
  if (transaction) markUpdateDestination(transaction)
  progress.installing = true
  const installed = install({ ...options, start: false, deferLocator: true, deferTargetCleanup: Boolean(transaction), preserveFrom: report.backups,
    ...(relocating && { previousPaths: { prefix: source.prefix, dataRoot: source.dataRoot, home: source.home, workspace: previousRoot } }) })
  restoreTaskFiles(plan, backups.at(previousRoot), installed)
  const rebuilt = await replacement?.attach()
  if (rebuilt?.length) installed.pendingInstances = installed.pendingInstances.filter(name => !rebuilt.includes(name))
  if (replacement?.unitEnabled) installed.autostart = 'enabled'
  if (options.start) await verifyStartedInstall(options, plan, installed)
  if (replacement && report.backups.workspace) report.backups.database = replacement.retainDatabaseBackup(report.backups.workspace)
  if (installed.prepare === 'ok') writeDeploymentLocator(target.dataRoot, targets?.managerHome ?? managerHome(target.dataRoot))
  return installed
}

async function rollBackBundleSwitch(plan: BundleUpdatePlan, progress: SwitchProgress, backups: ReturnType<typeof installationRootBackups>,
  previousRules: Set<string>, restoreWithoutHealthEndpoints: boolean) {
  const { installing, stopped, replacement } = progress
  if (installing) await removeFailedTarget(plan.target, previousRules, replacement)
  backups.restore(replacement)
  await replacement?.restoreSource(installing)
  if (stopped && plan.state) await restoreStoppedService(plan.source, plan.state, plan.before?.sessions ?? [], restoreWithoutHealthEndpoints)
  replacement?.clearDatabaseBackup()
}

function beginBundleTransaction(options: UpdateOptions, plan: BundleUpdatePlan, replacement: Replacement, restoreWithoutHealthEndpoints: boolean) {
  const { source, target, suffix, before, tasks } = plan
  const sourceRoot = source.roots[0].path, targetRoot = target.roots[0].path
  const original = stampDirectory(sourceRoot)
  if (!original) throw new Error('原安装目录在切换前消失')
  const transaction: BundleUpdateTransaction = {
    schemaVersion: 1, kind: 'bundle-update', id: randomUUID(), phase: 'quiescing', source, target, original, suffix,
    sourceLayoutVersion: workspaceDirectoryLayout(sourceRoot).version,
    targetLayoutVersion: plan.manifest.workspace?.directoryLayoutVersion ?? contract.schemaVersion,
    packageSha256: sha256File(join(options.bundleRoot, bundlePaths.manifest)),
    previousDestination: sourceRoot === targetRoot ? undefined : stampDirectory(targetRoot),
    originalSessions: before?.sessions ?? plan.pending?.service?.sessions ?? [], taskSha256: tasks?.sha256, restoreWithoutHealthEndpoints,
    replacement: replacement.snapshot, progress: replacement.progress,
  }
  saveBundleTransaction(transaction)
  return transaction
}

function finishBundleTransaction(transaction: BundleUpdateTransaction, phase: 'rolled-back' | 'committed', report: InstallReport) {
  const result = { ...report, transaction: { ...describeBundleTransaction(transaction), stage: phase } }
  transaction.result = result
  advance(transaction, phase)
  cleanBundleTransaction(transaction, result)
  return result
}

function cleanBundleTransaction(transaction: BundleUpdateTransaction, result: InstallReport) {
  const { source, target, packageSha256 } = transaction
  const targetRoot = target.roots[0].path
  try {
    finishSourceRetirement({ source, targetRoot, packageSha256 })
    rmSync(installationOperationPath(targetRoot))
  }
  catch (error) { result.warnings.push(`事务终态已保存，可使用 --update --resume 清理记录：${errorText(error)}`) }
}

async function restoreInstallationRoot(transaction: BundleUpdateTransaction, replacement: Replacement) {
  const { source, target, suffix, original, destination, previousDestination } = transaction
  const from = source.roots[0].path, to = target.roots[0].path, backup = from + suffix
  const sourceStamp = stampDirectory(from), backupStamp = stampDirectory(backup)
  if (!backupStamp) {
    if (!sameDirectory(sourceStamp, original)) throw new Error('原安装目录和备份均无法核对')
    chmodSync(from, original.mode)
    return
  }
  if (!sameDirectory(backupStamp, original) || from !== to && sourceStamp) throw new Error('旧安装目录或备份的归属已变化')
  const current = stampDirectory(to)
  if (current && destination) {
    if (!sameDirectory(current, destination)) throw new Error(`恢复时目标目录已被替换，请保留现场并检查：${to}`)
    const rules = new Set(transaction.replacement.host.firewall.filter(rule => rule.added).map(firewallRuleIdentity))
    await removeFailedTarget(target, rules, replacement)
  } else if (current && from === to && !sameDirectory(current, previousDestination)) {
    if (readdirSync(to).length) throw new Error(`未登记的目标目录中已有文件，请保留现场并检查：${to}`)
    rmdirSync(to)
  }
  renameSync(backup, from)
  chmodSync(from, original.mode)
}

async function recoverBundleTransaction(transaction: BundleUpdateTransaction, report: InstallReport) {
  const { source, target, replacement: snapshot, progress, previousDestination, restoreWithoutHealthEndpoints } = transaction
  advance(transaction, 'restoring')
  const replacement = installationReplacement(source, target, snapshot, progress, () => saveBundleTransaction(transaction))
  await restoreInstallationRoot(transaction, replacement)
  if (previousDestination && !stampDirectory(target.roots[0].path)) mkdirSync(target.roots[0].path, { mode: previousDestination.mode })
  const root = source.roots[0].path
  if (existingWorkspaceId(source.prefix, source.dataRoot) !== source.workspaceId) throw new Error('恢复后的原工作区身份不符')
  if (!transaction.sourceResourcesRestored) {
    if (transaction.destination && transaction.taskSha256 && assertLiveManagerWorkspace(join(root, managerWorkspaceRoot))?.sha256 !== transaction.taskSha256) {
      throw new Error('恢复后的原管理工作区任务摘要不符')
    }
    await replacement.restoreSource(Boolean(transaction.destination))
    transaction.sourceResourcesRestored = true
    saveBundleTransaction(transaction)
  }
  if (snapshot.host.platform) await restoreStoppedService(source, snapshot.host.platform, transaction.originalSessions, restoreWithoutHealthEndpoints)
  replacement.clearDatabaseBackup()
  return finishBundleTransaction(transaction, 'rolled-back', { ...report, status: 'rolled-back', backups: undefined, migratedFrom: undefined,
    prefix: source.prefix, dataRoot: source.dataRoot, installationRoot: root, managerHome: source.home, businessRoot: join(root, bundlePaths.business) })
}

async function failBundleUpdate(error: unknown, report: InstallReport, progress: SwitchProgress, recover: () => Promise<unknown>,
  transaction?: BundleUpdateTransaction, noRollback?: boolean): Promise<never> {
  if (!transaction && !progress.modifying) throw error
  const resume = transaction ? `；使用 --update --resume 恢复事务 ${transaction.id}` : ''
  if (transaction && noRollback) throw new Error(`全量更新中止：${errorText(error)}${resume}`)
  try { await recover() }
  catch (recovery) {
    const database = progress.replacement?.databaseBackupPath()
    throw new Error(`更新失败：${errorText(error)}；自动恢复未完成：${errorText(recovery)}；备份位置：${JSON.stringify(report.backups)}${database ? `；数据库副本：${database}` : ''}${resume}`)
  }
  throw new Error(`更新失败，已恢复原安装：${errorText(error)}`)
}

async function applyBundleUpdate(options: UpdateOptions, plan: BundleUpdatePlan): Promise<InstallReport> {
  const { report, source, state } = plan
  assertPluginReleaseHistory(source.dataRoot, plan.manifest.pluginMedia)
  // 早期五仓安装没有两个探针，回退到同一份原安装时按原接口确认进程和会话。
  const restoreWithoutHealthEndpoints = Boolean(state && await platformHealthEndpointsMissing(state.url))
  const previousRules = new Set(deploymentFirewall(source.dataRoot).filter(rule => rule.added).map(firewallRuleIdentity))
  const backups = installationRootBackups(source, plan.suffix)
  const progress: SwitchProgress = { stopped: false, modifying: false, installing: false }
  let transaction: BundleUpdateTransaction | undefined
  verifyInstallationManagerMount(options, plan.manifest)
  progress.replacement = await prepareBundleSwitch(options, plan, () => { if (transaction) saveBundleTransaction(transaction) })
  if (plan.retirement) await retireBeforeSwitch(options, plan, progress, restoreWithoutHealthEndpoints,
    () => { if (transaction) saveBundleTransaction(transaction) })
  installationDiskBudget(plan.target.roots, options, plan.manifest, { action: '全量更新', preserveFrom: plan.preserveFrom })
  if (progress.replacement) transaction = beginBundleTransaction(options, plan, progress.replacement, restoreWithoutHealthEndpoints)
  const recover = () => transaction ? recoverBundleTransaction(transaction, report)
    : rollBackBundleSwitch(plan, progress, backups, previousRules, restoreWithoutHealthEndpoints)
  try {
    const installed = await performBundleSwitch(options, plan, progress, backups, transaction)
    const completed: InstallReport = { ...installed, status: 'updated', backups: report.backups, migratedFrom: report.migratedFrom,
      warnings: [...new Set([...report.warnings, ...installed.warnings])] }
    return transaction ? finishBundleTransaction(transaction, 'committed', completed) : completed
  } catch (error) { return failBundleUpdate(error, report, progress, recover, transaction, options.noRollback) }
}

async function retireBeforeSwitch(options: UpdateOptions, plan: BundleUpdatePlan, progress: SwitchProgress,
  restoreWithoutHealthEndpoints: boolean, checkpoint: () => void) {
  const { source, target, state, before, retirement, retirementScope, pending } = plan
  if (!retirement) return
  const candidate = inspectBundle(options, true)
  if (sha256File(join(options.bundleRoot, bundlePaths.manifest)) !== retirementScope.packageSha256) {
    throw Error('确认后升级介质已变化')
  }
  if (!pending) {
    const impact = await bundleBusinessSourceImpact(source, options.bundleRoot, candidate.manifest)
    if (impact.blocked.length || JSON.stringify(impact.retired) !== JSON.stringify(retirement.targets)) {
      throw Error('确认后受影响实例已变化，请重新预览')
    }
  }
  const service = pending?.service ?? (state && { state, sessions: before?.sessions ?? [] })
  plan.report.sourceRetirement = await purgeRetiredBusinessSources(retirementScope, retirement, {
    resume: options.resume, service,
    quiesce() {
      if (managedState(source.dataRoot, source.prefix)) lifecycleCommand(source, ['stop'])
      if (managedState(source.dataRoot, source.prefix)) throw Error('原平台仍在运行，未清除业务数据')
    },
  })
  if (service) {
    progress.stopped = true
    plan.state = service.state
  }
  try {
    progress.replacement = await prepareInstallationReplacement(source, target, checkpoint)
    if (service) progress.replacement.snapshot.host.platform = service.state
  } catch (error) {
    if (service) await restoreStoppedService(source, service.state, service.sessions, restoreWithoutHealthEndpoints)
    throw error
  }
}

async function resumeBundleUpdate(options: UpdateOptions, report: InstallReport, root: string) {
  const transaction = readBundleTransaction(root)
  if (transaction.packageSha256 !== sha256File(join(options.bundleRoot, bundlePaths.manifest))
    || transaction.target.prefix !== report.prefix || transaction.target.dataRoot !== report.dataRoot
    || options.fromPrefix !== undefined && resolve(options.fromPrefix) !== transaction.source.prefix
    || options.fromDataRoot !== undefined && resolve(options.fromDataRoot) !== transaction.source.dataRoot) {
    throw new Error('恢复请求与原全量更新介质、来源或目的地不一致')
  }
  if (options.dryRun) return { ...report, backups: backupPaths(transaction.source, transaction.suffix), transaction: describeBundleTransaction(transaction) }
  return withBundleUpdateGuards(transaction.source, transaction.target, true, async () => {
    const current = readBundleTransaction(root)
    if (current.id !== transaction.id) throw new Error('待恢复的全量更新事务已变化')
    if (current.result && ['committed', 'rolled-back'].includes(current.phase)) {
      cleanBundleTransaction(current, current.result)
      return current.result
    }
    return recoverBundleTransaction(current, report)
  })
}

/** 完整快照替换业务资产；现场配置与原生运行状态从备份恢复。 */
export async function updateBundle(options: UpdateOptions): Promise<InstallReport> {
  const inspection = inspectBundle(options, true)
  const { prefix, dataRoot } = inspection.report
  const targets = workspaceTargets(inspection.manifest, prefix, dataRoot)
  const root = targets?.root ?? prefix
  if (existsSync(installationOperationPath(root))) {
    if (options.resume) return resumeBundleUpdate(options, inspection.report, root)
    throw new Error(`存在未完成安装事务：${installationOperationPath(root)}；使用 --update --resume 查询或恢复`)
  }
  const plan = await inspectBundleUpdate(options, inspection)
  if (options.resume && !plan.pending) throw Error('没有匹配的全量更新或永久清除事务')
  if (options.dryRun) {
    if (plan.targets) await prepareInstallationReplacement(plan.source, plan.target)
    return plan.report
  }
  if (plan.report.sourceRetirementBlocked?.length) throw Error(plan.report.sourceRetirementBlocked.join('\n'))
  if (plan.pending && !options.resume) throw Error('使用原介质和 --update --resume 继续已确认的永久清除')
  if (plan.retirement && !plan.pending) await confirmRetiredBusinessSources(plan.retirement, options.confirmPurge)
  return withBundleUpdateGuards(plan.source, plan.target, Boolean(options.resume), () => applyBundleUpdate(options, plan))
}
