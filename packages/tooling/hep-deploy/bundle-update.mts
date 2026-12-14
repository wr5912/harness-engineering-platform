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
import { managerTasksRelativePath } from '../../host/hep-context/contracts/manager-task-files.ts'
import { run } from './fsutil.mts'
import { inspectManagerWorkspaceTasks } from './manager-workspace-state.mts'
import { bundlePaths } from './bundle-layout.mts'
import { containedBy, installedLocation, type InstallationLocation } from './installation-files.mts'
import { acquireInstallationGuard, installationLockRoot } from './installation-lock.mts'
import { installationEnvironment } from './installation-host.mts'
import { prepareInstallationRelocation } from './installation-relocation.mts'
import { installationHome } from '../../../runtime/adapters/dsh-container/install-location.mts'

type UpdateOptions = InstallOptions & { fromPrefix?: string; fromDataRoot?: string; canonical?: boolean }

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

/** 完整快照替换业务资产；现场配置与原生运行状态从备份恢复。 */
export async function updateBundle(options: UpdateOptions): Promise<InstallReport> {
  const { manifest, report } = inspectBundle(options, true)
  const { prefix, dataRoot } = report
  const targets = workspaceTargets(manifest, prefix, dataRoot)
  if (!manifest.data) throw new Error('全量更新需要同时包含程序和数据仓库')
  if (options.fromDataRoot !== undefined && options.fromPrefix === undefined) throw new Error('--from-data-root 需要同时指定 --from-prefix')
  if (![options.fromPrefix, options.fromDataRoot].every(path => path === undefined || isAbsolute(path))) throw new Error('旧安装源须为绝对路径')
  const previousPrefix = resolve(options.fromPrefix ?? prefix)
  const previousRoot = dirname(previousPrefix)
  const previousData = resolve(options.fromDataRoot ?? (options.fromPrefix ? join(previousRoot, bundlePaths.data) : dataRoot))
  const relocating = previousPrefix !== prefix || previousData !== dataRoot
  if (relocating) {
    if (!targets) throw new Error('搬迁安装需要完整五仓介质')
    if (options.skipPrepare) throw new Error('迁入规范路径需要完成离线 prepare')
    if (containedBy(previousRoot, targets.root) || containedBy(targets.root, previousRoot)) throw new Error('新旧五仓安装根须相互独立')
    if (containedBy(previousRoot, realpathSync(options.bundleRoot))) throw new Error('安装介质须位于旧安装根之外')
    assertRealInstallationDirectory(targets.root, true)
  }
  for (const path of [previousPrefix, previousData]) {
    if (!lstatSync(path, { throwIfNoEntry: false })?.isDirectory() || realpathSync(path) !== path) throw new Error(`更新源必须是已有的独立真实目录：${path}`)
  }
  const oldHome = targets ? join(previousRoot, bundlePaths.managerHome) : managerHome(previousData)
  const descriptor = join(previousData, 'workspace.json')
  if (!lstatSync(descriptor, { throwIfNoEntry: false })?.isFile()) throw new Error('目标工作区身份无效，未更新')
  const workspace = JSON.parse(readFileSync(descriptor, 'utf8'))
  if (typeof workspace.id !== 'string' || !workspace.id) throw new Error('目标工作区身份无效，未更新')
  const source: InstallationLocation = options.canonical || relocating ? completeInstallation(previousPrefix, previousData) : {
    prefix: previousPrefix, dataRoot: previousData, home: oldHome, workspaceId: workspace.id,
    roots: targets ? [{ id: 'workspace', path: previousRoot }] : [{ id: 'program', path: previousPrefix }, { id: 'data', path: previousData }],
  }
  if (relocating) report.migratedFrom = { root: previousRoot, prefix: previousPrefix, dataRoot: previousData }
  const managerWorkspace = targets && dirname(dataRoot)
  const previousManagerWorkspace = targets && dirname(previousData)
  if (previousManagerWorkspace) {
    const tasks = inspectManagerWorkspaceTasks(previousManagerWorkspace)
    if (tasks) report.managerTasks = tasks
  }
  if (!existsSync(workspaceLocalPath(previousPrefix, 'installation.json'))) report.warnings.push('目标未保留安装来源清单；按当前目标目录继续更新')
  inspectMcpUpgradeSources(previousData)
  const state = managedState(previousData, previousPrefix)
  if (state && !ownsPort(state.pid, state.host, state.port)) throw new Error('目标受管进程尚未就绪，未更新')
  if (state && !options.start) throw new Error('目标平台正在运行；请使用 --update --start，或先通过平台启动器停止')
  if (options.start && options.skipPrepare) throw new Error('--update --start 不能跳过离线 prepare')
  const before = state ? await activationSnapshot({ prefix: previousPrefix, dataRoot: previousData }) : undefined
  if (state) {
    const busy = await readUpdateActivity({ programRoot: previousPrefix, dataRoot: previousData }, state, source.workspaceId)
    if (busy.length) throw new Error(`目标存在在途任务，未更新：${JSON.stringify(busy)}`)
  }
  const suffix = `.backup-${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID().slice(0, 8)}`
  report.backups = targets ? {
    workspace: previousRoot + suffix,
    prefix: join(previousRoot + suffix, relative(previousRoot, previousPrefix)),
    dataRoot: join(previousRoot + suffix, relative(previousRoot, previousData)),
    managerHome: join(previousRoot + suffix, relative(previousRoot, source.home)),
  } : { prefix: previousPrefix + suffix, dataRoot: previousData + suffix }
  const target: InstallationLocation = { ...source, prefix, dataRoot, home: targets?.managerHome ?? source.home,
    roots: targets ? [{ id: 'workspace', path: targets.root }] : source.roots }
  if (options.dryRun) {
    if (relocating) await prepareInstallationRelocation(source, target)
    return report
  }
  // 早期五仓安装没有两个探针，回退到同一份原安装时按原接口确认进程和会话。
  const restoreWithoutHealthEndpoints = Boolean(state && await platformHealthEndpointsMissing(state.url))
  const previousRules = new Set(deploymentFirewall(previousData).filter(rule => rule.added).map(firewallRuleIdentity))
  const moved: Array<{ path: string; backup: string; mode: number }> = []
  const command = (where: InstallationLocation, args: string[]) => {
    const result = spawnSync(join(where.prefix, 'platform/dsh-platform'), args, {
      cwd: where.prefix, stdio: 'inherit', env: installationEnvironment(where),
    })
    if (result.error || result.status !== 0) throw new Error(`平台 ${args[0]} 失败（退出码 ${result.status}）`)
  }
  const address = !options.host && state ? platformAddressArgs(state) : []
  let stopped = false
  let installing = false
  let modifying = false
  let destination: { path: string; existed: boolean; mode: number; device: number; inode: number } | undefined
  let relocation: Awaited<ReturnType<typeof prepareInstallationRelocation>> | undefined
  const releases: (() => void)[] = []
  try {
    const lockRoots = [...new Set([installationLockRoot(previousPrefix, previousData), installationLockRoot(prefix, dataRoot)])].sort()
    for (const root of lockRoots) {
      const release = acquireInstallationGuard(root, 'bundle-update')
      releases.push(release)
      if (existsSync(root + '.installation-operation.json')) throw new Error(`存在未完成安装事务：${root}.installation-operation.json`)
    }
    if ((options.canonical || relocating) && completeInstallation(previousPrefix, previousData).workspaceId !== source.workspaceId) throw new Error('更新源工作区已变化')
    if (relocating) {
      assertRealInstallationDirectory(targets!.root, true)
      relocation = await prepareInstallationRelocation(source, target)
    }
    if (state) {
      const current = managedState(previousData, previousPrefix)
      if (current?.pid !== state.pid) throw new Error('平台进程在更新检查后已变化')
      const busy = await readUpdateActivity({ programRoot: previousPrefix, dataRoot: previousData }, state, source.workspaceId)
      if (busy.length) throw new Error('目标刚启动了新任务，未更新')
      modifying = stopped = true
      command(source, ['stop'])
    } else if (managedState(previousData, previousPrefix)) {
      throw new Error('目标刚启动平台，未更新')
    }
    if (previousManagerWorkspace && inspectManagerWorkspaceTasks(previousManagerWorkspace)?.sha256 !== report.managerTasks?.sha256) {
      throw new Error('管理工作区任务已变化，请重新检查更新')
    }
    modifying = true
    await relocation?.detach()
    for (const { path } of source.roots) {
      const mode = lstatSync(path).mode & 0o777, backup = path + suffix
      if (lstatSync(backup, { throwIfNoEntry: false })) throw new Error(`现场备份目标已存在：${backup}`)
      renameSync(path, backup); moved.push({ path, backup, mode }); chmodSync(backup, 0o700)
    }
    if (relocating) {
      const path = targets!.root
      assertRealInstallationDirectory(path, true)
      const existed = Boolean(lstatSync(path, { throwIfNoEntry: false }))
      if (!existed) mkdirSync(path, { mode: 0o700 })
      const info = lstatSync(path)
      destination = { path, existed, mode: info.mode & 0o777, device: info.dev, inode: info.ino }
    }
    installing = true
    const installed = install({ ...options, start: false, deferLocator: true, preserveFrom: report.backups,
      ...(relocating && { previousPaths: { prefix: previousPrefix, dataRoot: previousData, home: source.home, workspace: previousRoot } }) })
    if (managerWorkspace && report.managerTasks) {
      const local = dirname(managerTasksRelativePath)
      const destination = join(managerWorkspace, local)
      if (lstatSync(destination, { throwIfNoEntry: false })) throw new Error('管理工作区任务恢复目标已存在')
      // 预检已验证 .local 只包含 tasks。保留父目录属主与权限，任务仍可由原用户访问。
      run('/bin/cp', ['-aT', '--preserve=ownership', '--', join(dirname(report.backups.dataRoot), local), destination], { timeout: 0 })
      if (inspectManagerWorkspaceTasks(managerWorkspace)?.sha256 !== report.managerTasks.sha256) {
        throw new Error('管理工作区任务恢复后摘要不符')
      }
      installed.managerTasks = report.managerTasks
    }
    await relocation?.attach()
    if (relocation?.unitEnabled) installed.autostart = 'enabled'
    if (options.start) {
      if (options.host) installed.warnings.push(...prepareInstalledFirewall(prefix, dataRoot))
      command(target, ['start', ...address])
      const current = managedState(dataRoot, prefix)
      if (!current) throw new Error('更新后平台没有受管进程')
      await readUpdateActivity({ programRoot: prefix, dataRoot }, current, source.workspaceId)
      const after = await activationSnapshot({ prefix, dataRoot }, false, {})
      if (before?.sessions.some(id => !after.sessions.includes(id))) throw new Error('更新后管理会话清单不完整')
    }
    if (relocation && report.backups.workspace) report.backups.database = relocation.retainDatabaseBackup(report.backups.workspace)
    if (installed.prepare === 'ok') writeDeploymentLocator(dataRoot, targets?.managerHome ?? managerHome(dataRoot))
    return { ...installed, status: 'updated', backups: report.backups, migratedFrom: report.migratedFrom,
      warnings: [...new Set([...report.warnings, ...installed.warnings])] }
  } catch (error) {
    if (!modifying) throw error
    try {
      if (installing) {
        if (managedState(dataRoot, prefix)) command(target, ['stop'])
        reconcileDeploymentFirewall(deploymentFirewall(dataRoot).filter(rule => !previousRules.has(firewallRuleIdentity(rule))), false)
        await relocation?.rollbackTarget()
        if (destination) {
          const info = lstatSync(destination.path, { throwIfNoEntry: false })
          if (info && (info.dev !== destination.device || info.ino !== destination.inode) && (!info.isDirectory() || readdirSync(destination.path).length)) {
            throw new Error(`恢复时目标目录已被替换，请保留现场并检查：${destination.path}`)
          }
        }
        for (const { path } of target.roots) rmSync(path, { recursive: true, force: true })
        if (destination?.existed) mkdirSync(destination.path, { mode: destination.mode })
      }
      for (const entry of moved.reverse()) { renameSync(entry.backup, entry.path); chmodSync(entry.path, entry.mode) }
      await relocation?.restoreSource(installing)
      if (stopped) {
        command(source, ['start', ...platformAddressArgs(state!)])
        const restored = await activationSnapshot({ prefix: previousPrefix, dataRoot: previousData }, false, { restoreWithoutHealthEndpoints })
        if (before?.sessions.some(id => !restored.sessions.includes(id))) throw new Error('恢复后管理会话清单不完整')
      }
      relocation?.clearDatabaseBackup()
    } catch (recovery) {
      throw new Error(`更新失败：${error instanceof Error ? error.message : error}；自动恢复未完成：${recovery instanceof Error ? recovery.message : recovery}；备份位置：${JSON.stringify(report.backups)}${relocation?.databaseBackupPath() ? `；数据库副本：${relocation.databaseBackupPath()}` : ''}`)
    }
    throw new Error(`更新失败，已恢复原安装：${error instanceof Error ? error.message : error}`)
  } finally { for (const release of releases.reverse()) release() }
}
