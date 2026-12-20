import { workspaceLocalPath } from '../../host/hep-context/contracts/paths.ts'
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync } from 'node:fs'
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
import { acquireInstallationGuard } from './installation-lock.mts'
import { installationEnvironment } from './installation-host.mts'
import { prepareInstallationReplacement } from './installation-relocation.mts'
import { installationHome } from '../../runtime/hep-business-runtime/adapter/install-location.mts'
import { contract, workspaceDirectoryLayout } from '../../host/hep-context/contracts/directory-layout.ts'
import { installationDiskBudget } from './installation-preflight.mts'

type UpdateOptions = InstallOptions & { fromPrefix?: string; fromDataRoot?: string; canonical?: boolean }
type Replacement = Awaited<ReturnType<typeof prepareInstallationReplacement>>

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
  if (location.roots[0]?.id !== 'workspace' || location.roots[0].path !== expectedRoot || location.home !== expectedHome) throw new Error('更新源须为完整五仓安装')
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
  if (!targets) throw new Error('搬迁安装需要完整五仓介质')
  if (options.skipPrepare) throw new Error('迁入规范路径需要完成离线 prepare')
  const sameRoot = previousRoot === targets.root
  if (!sameRoot && (containedBy(previousRoot, targets.root) || containedBy(targets.root, previousRoot))) {
    throw new Error('新旧五仓安装根不能相互嵌套')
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

async function inspectBundleUpdate(options: UpdateOptions) {
  const { manifest, report } = inspectBundle(options, true)
  const locations = selectUpdateLocations(options, manifest, report)
  report.storage = installationDiskBudget(locations.target.roots, options, manifest, { action: '全量更新' })
  const { source, targets, previousRoot, relocating } = locations
  if (relocating) report.migratedFrom = { root: previousRoot, prefix: source.prefix, dataRoot: source.dataRoot }
  const managerWorkspace = targets && join(targets.root, managerWorkspaceRoot)
  const previousManagerWorkspace = targets && join(previousRoot, managerWorkspaceRoot)
  const tasks = previousManagerWorkspace ? assertLiveManagerWorkspace(previousManagerWorkspace) : undefined
  if (tasks) report.managerTasks = tasks
  if (!existsSync(workspaceLocalPath(source.prefix, 'installation.json'))) report.warnings.push('目标未保留安装来源清单；按当前目标目录继续更新')
  inspectMcpUpgradeSources(source.dataRoot)
  const activity = await inspectUpdateActivity(options, source)
  const suffix = `.backup-${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID().slice(0, 8)}`
  const backup = previousRoot + suffix
  const backups: NonNullable<InstallReport['backups']> = targets ? {
    workspace: backup,
    prefix: join(backup, relative(previousRoot, source.prefix)),
    dataRoot: join(backup, relative(previousRoot, source.dataRoot)),
    managerHome: join(backup, relative(previousRoot, source.home)),
  } : { prefix: source.prefix + suffix, dataRoot: source.dataRoot + suffix }
  return { ...locations, ...activity, report: { ...report, backups }, manifest, managerWorkspace, previousManagerWorkspace, tasks, suffix }
}

type BundleUpdatePlan = Awaited<ReturnType<typeof inspectBundleUpdate>>
type Destination = { path: string; existed: boolean; mode: number; device: number; inode: number }

function lifecycleCommand(where: InstallationLocation, args: string[]) {
  const result = spawnSync(join(where.prefix, 'packages/tooling/hep-deploy/platform-support/dsh-platform'), args, {
    cwd: where.prefix, stdio: 'inherit', env: installationEnvironment(where),
  })
  if (result.error || result.status !== 0) throw new Error(`平台 ${args[0]} 失败（退出码 ${result.status}）`)
}

function prepareDestination(path: string): Destination {
  assertRealInstallationDirectory(path, true)
  const existed = Boolean(lstatSync(path, { throwIfNoEntry: false }))
  if (!existed) mkdirSync(path, { mode: 0o700 })
  const info = lstatSync(path)
  return { path, existed, mode: info.mode & 0o777, device: info.dev, inode: info.ino }
}

async function prepareBundleSwitch(options: UpdateOptions, plan: BundleUpdatePlan, releases: (() => void)[]) {
  const { source, target, targets, relocating, state, previousManagerWorkspace, tasks } = plan
  for (const root of [...new Set([source.roots[0].path, targets?.root ?? target.prefix])].sort()) {
    releases.push(acquireInstallationGuard(root, 'bundle-update'))
    if (existsSync(root + '.installation-operation.json')) throw new Error(`存在未完成安装事务：${root}.installation-operation.json`)
  }
  if ((options.canonical || relocating) && completeInstallation(source.prefix, source.dataRoot).workspaceId !== source.workspaceId) {
    throw new Error('更新源工作区已变化')
  }
  assertUpdatePaths(options, plan.previousRoot, targets, relocating)
  const replacement = targets ? await prepareInstallationReplacement(source, target) : undefined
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

async function removeFailedTarget(target: InstallationLocation, previousRules: Set<string>, replacement?: Replacement, destination?: Destination) {
  if (managedState(target.dataRoot, target.prefix)) lifecycleCommand(target, ['stop'])
  reconcileDeploymentFirewall(deploymentFirewall(target.dataRoot).filter(rule => !previousRules.has(firewallRuleIdentity(rule))), false)
  await replacement?.rollbackTarget()
  if (destination) {
    const info = lstatSync(destination.path, { throwIfNoEntry: false })
    if (info && (info.dev !== destination.device || info.ino !== destination.inode) && (!info.isDirectory() || readdirSync(destination.path).length)) {
      throw new Error(`恢复时目标目录已被替换，请保留现场并检查：${destination.path}`)
    }
  }
  for (const { path } of target.roots) rmSync(path, { recursive: true, force: true })
  if (destination?.existed) mkdirSync(destination.path, { mode: destination.mode })
}

function restoreTaskFiles(plan: BundleUpdatePlan, backup: string | undefined, installed: InstallReport) {
  if (!plan.managerWorkspace || !plan.tasks) return
  if (!backup) throw new Error('缺少已登记的管理工作区备份')
  restoreManagerWorkspaceTasks(join(backup, managerWorkspaceRoot), plan.managerWorkspace, plan.tasks.sha256)
  installed.managerTasks = plan.tasks
}

async function restoreStoppedService(plan: BundleUpdatePlan, restoreWithoutHealthEndpoints: boolean) {
  lifecycleCommand(plan.source, ['start', ...platformAddressArgs(plan.state!)])
  const restored = await activationSnapshot(plan.source, false, { restoreWithoutHealthEndpoints })
  if (plan.before?.sessions.some(id => !restored.sessions.includes(id))) throw new Error('恢复后管理会话清单不完整')
}

const errorText = (error: unknown) => error instanceof Error ? error.message : String(error)

type SwitchProgress = {
  stopped: boolean; modifying: boolean; installing: boolean
  replacement?: Replacement; destination?: Destination
}

async function performBundleSwitch(options: UpdateOptions, plan: BundleUpdatePlan, progress: SwitchProgress,
  backups: ReturnType<typeof installationRootBackups>) {
  const { report, source, target, targets, previousRoot, relocating, state, previousManagerWorkspace, tasks } = plan
  const { replacement } = progress
  if (state) {
    progress.modifying = progress.stopped = true
    lifecycleCommand(source, ['stop'])
  }
  if (previousManagerWorkspace && assertLiveManagerWorkspace(previousManagerWorkspace)?.sha256 !== tasks?.sha256) {
    throw new Error('管理工作区任务已变化，请重新检查更新')
  }
  progress.modifying = true
  await replacement?.detach()
  backups.move(replacement)
  if (relocating) progress.destination = prepareDestination(targets!.root)
  progress.installing = true
  const installed = install({ ...options, start: false, deferLocator: true, preserveFrom: report.backups,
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
  const { installing, stopped, replacement, destination } = progress
  if (installing) await removeFailedTarget(plan.target, previousRules, replacement, destination)
  backups.restore(replacement)
  await replacement?.restoreSource(installing)
  if (stopped) await restoreStoppedService(plan, restoreWithoutHealthEndpoints)
  replacement?.clearDatabaseBackup()
}

async function applyBundleUpdate(options: UpdateOptions, plan: BundleUpdatePlan): Promise<InstallReport> {
  const { report, source, state } = plan
  // 早期五仓安装没有两个探针，回退到同一份原安装时按原接口确认进程和会话。
  const restoreWithoutHealthEndpoints = Boolean(state && await platformHealthEndpointsMissing(state.url))
  const previousRules = new Set(deploymentFirewall(source.dataRoot).filter(rule => rule.added).map(firewallRuleIdentity))
  const backups = installationRootBackups(source, plan.suffix)
  const releases: (() => void)[] = []
  const progress: SwitchProgress = { stopped: false, modifying: false, installing: false }
  try {
    progress.replacement = await prepareBundleSwitch(options, plan, releases)
    installationDiskBudget(plan.target.roots, options, plan.manifest, { action: '全量更新' })
    const installed = await performBundleSwitch(options, plan, progress, backups)
    return { ...installed, status: 'updated', backups: report.backups, migratedFrom: report.migratedFrom,
      warnings: [...new Set([...report.warnings, ...installed.warnings])] }
  } catch (error) {
    if (!progress.modifying) throw error
    try {
      await rollBackBundleSwitch(plan, progress, backups, previousRules, restoreWithoutHealthEndpoints)
    } catch (recovery) {
      const database = progress.replacement?.databaseBackupPath()
      throw new Error(`更新失败：${errorText(error)}；自动恢复未完成：${errorText(recovery)}；备份位置：${JSON.stringify(report.backups)}${database ? `；数据库副本：${database}` : ''}`)
    }
    throw new Error(`更新失败，已恢复原安装：${errorText(error)}`)
  } finally { for (const release of releases.reverse()) release() }
}

/** 完整快照替换业务资产；现场配置与原生运行状态从备份恢复。 */
export async function updateBundle(options: UpdateOptions): Promise<InstallReport> {
  const plan = await inspectBundleUpdate(options)
  if (!options.dryRun) return applyBundleUpdate(options, plan)
  if (plan.targets) await prepareInstallationReplacement(plan.source, plan.target)
  return plan.report
}
