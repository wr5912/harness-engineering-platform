import { existsSync, lstatSync, readFileSync, realpathSync, renameSync, rmSync } from 'node:fs'
import { join, relative } from 'node:path'
import { relocatePostgresWorkspace } from '@harness-engineering-platform/hep-persistence-postgres/workspace-relocation'
import { loadEnvironment } from '../../host/hep-context/contracts/environment.ts'
import { createWorkspaceOperation, workspaceLocator } from '../../host/hep-context/contracts/paths.ts'
import { corePostgresImage, corePostgresPaths, detachCorePostgres, purgeCorePostgres, startCorePostgres, stopCorePostgres } from './postgres-core.mts'
import { postgresInstallationProvider } from './postgres-installation-provider.mts'
import { loadPostgresProjections } from './postgres-projection-entry.mts'
import { assertRelocationMountOwnership, discoverDocker, recreateRegisteredDocker, restartDocker, stopDocker, verifyRelocatedDocker } from './installation-docker.mts'
import type { InstallationLocation } from './installation-files.mts'
import { detachInstallationHostPaths, discoverHost, relocatedInstallationHostPaths, restoreHost } from './installation-host.mts'

type PostgresState = NonNullable<ReturnType<typeof postgresInstallationProvider.discover>>
type PostgresBackup = Awaited<ReturnType<typeof postgresInstallationProvider.backup>>
export type ReplacementSnapshot = Awaited<ReturnType<typeof inspectReplacementSource>>
export type ReplacementProgress = {
  detached?: boolean
  containerMoveStarted?: boolean
  unitMoveStarted?: boolean
  databaseMoved?: boolean
  databaseScratch?: string
  databaseBackup?: PostgresBackup
  databaseRestored?: boolean
}

const postgresCheckpointDirectory = '.hep-previous-postgres'

async function restoreSourcePostgres(source: InstallationLocation, postgres: PostgresState | undefined,
  checkpoint: { backup: PostgresBackup; directory: string } | undefined) {
  if (!postgres) return
  const local = corePostgresPaths(source.dataRoot)
  if (!checkpoint) {
    if (postgres.running) return postgresInstallationProvider.start(source, postgres)
    return stopCorePostgres(local)
  }
  postgresInstallationProvider.verify?.(source, postgres, checkpoint.backup, checkpoint.directory)
  const { restoreAuthoritativePostgres } = await loadPostgresProjections(source.prefix, true)
  startCorePostgres(local)
  await restoreAuthoritativePostgres(source.prefix, source.dataRoot, local.adminUrlFile,
    join(checkpoint.directory, checkpoint.backup.file), corePostgresImage(local), true)
  if (!postgres.running) stopCorePostgres(local)
}

async function inspectReplacementSource(source: InstallationLocation, target: InstallationLocation) {
  const host = discoverHost(source)
  if (host.unit?.active && !host.platform) throw new Error('旧 systemd 单元仍在运行，但无法核对受管平台进程')
  if (existsSync(workspaceLocator()) && !host.locator) throw new Error('安装定位文件指向另一个工作区')
  const docker = await discoverDocker(source)
  assertRelocationMountOwnership(source, docker)
  const postgres = postgresInstallationProvider.discover(source)
  const configuration = loadEnvironment({ root: source.prefix })
  if (configuration.HEP_DATA_ROOT.value !== undefined && configuration.HEP_DATA_ROOT.value !== source.dataRoot) {
    throw new Error('安装级 HEP_DATA_ROOT 与已核对的旧安装路径不同')
  }
  const authorities = ['HEP_INSTANCE_PG_ENABLED', 'HEP_EVALUATION_PG_ENABLED', 'HEP_BUSINESS_CONTROL_PG_ENABLED', 'HEP_MCP_PG_ENABLED'] as const
  const databaseInUse = authorities.some(key => configuration[key].value === true)
  const previousConnection = configuration.HEP_DATABASE_URL_FILE.value
  const databaseConfigured = typeof previousConnection === 'string' && Boolean(previousConnection)
  if (databaseInUse && !databaseConfigured) throw new Error('已启用 PostgreSQL 数据域，迁移需要可用的旧工作区数据库连接')
  const stoppedLocalDatabase = postgres && !postgres.running && previousConnection === corePostgresPaths(source.dataRoot).appUrlFile
  if (databaseConfigured && !stoppedLocalDatabase) {
    await relocatePostgresWorkspace(previousConnection, source.workspaceId, source.dataRoot, target.dataRoot, false,
      { allowUnregistered: !databaseInUse })
  }
  const targetHost = relocatedInstallationHostPaths(source, target, host)
  return { host, docker, postgres, databaseInUse, databaseConfigured, targetHost }
}

async function relocatePostgresBinding(source: InstallationLocation, target: InstallationLocation,
  databaseInUse: boolean, record: (progress: ReplacementProgress) => void) {
  const connection = loadEnvironment({ root: target.prefix }).HEP_DATABASE_URL_FILE.value
  if (typeof connection !== 'string' || !connection) throw new Error('新安装缺少 PostgreSQL 连接文件')
  const projections = databaseInUse ? await loadPostgresProjections(target.prefix, true) : undefined
  const registered = await relocatePostgresWorkspace(connection, source.workspaceId, source.dataRoot, target.dataRoot, false,
    { allowUnregistered: !databaseInUse })
  if (registered && source.dataRoot !== target.dataRoot) {
    record({ databaseMoved: true })
    await relocatePostgresWorkspace(connection, source.workspaceId, source.dataRoot, target.dataRoot, true)
  }
  await projections?.refreshPostgresProjections(target.prefix, target.dataRoot, connection)
}

export async function prepareInstallationReplacement(source: InstallationLocation, target: InstallationLocation, checkpoint?: () => void) {
  return installationReplacement(source, target, await inspectReplacementSource(source, target), {}, checkpoint)
}

function restoreLocator(source: InstallationLocation, target: InstallationLocation, host: ReplacementSnapshot['host']) {
  const path = workspaceLocator()
  const current = lstatSync(path, { throwIfNoEntry: false })
  if (current) {
    if (!current.isFile()) throw new Error('安装定位文件须为普通文件')
    const content = readFileSync(path, 'utf8')
    if (content !== host.locator?.content) {
      const binding = JSON.parse(content)
      if (binding.assetRoot !== target.dataRoot || binding.managerDshHome !== target.home) throw new Error('安装定位文件已由其他工作区占用')
      rmSync(path)
    }
  }
  restoreHost(source, { locator: host.locator, links: [], firewall: [] })
}

async function attachReplacement(source: InstallationLocation, target: InstallationLocation, backup: string,
  { docker, postgres, databaseInUse, databaseConfigured, targetHost }: ReplacementSnapshot, record: (progress: ReplacementProgress) => void) {
  if (postgres) startCorePostgres(corePostgresPaths(target.dataRoot))
  if (databaseConfigured || databaseInUse) await relocatePostgresBinding(source, target, databaseInUse, record)
  record({ unitMoveStarted: true })
  restoreHost(target, targetHost)
  record({ containerMoveStarted: true })
  recreateRegisteredDocker(target, docker, true)
  await verifyRelocatedDocker(source, target, docker, backup)
  if (postgres && !postgres.running && !databaseInUse) stopCorePostgres(corePostgresPaths(target.dataRoot))
  return docker.instances.filter(instance => instance.profile !== 'sdk').map(instance => instance.name)
}

async function detachReplacementTarget(source: InstallationLocation, target: InstallationLocation,
  { postgres, targetHost }: ReplacementSnapshot, progress: ReplacementProgress) {
  if (progress.containerMoveStarted) stopDocker(await discoverDocker(target))
  if (progress.unitMoveStarted) detachInstallationHostPaths(target, targetHost)
  if (progress.databaseMoved && !postgres) {
    const connection = loadEnvironment({ root: target.prefix }).HEP_DATABASE_URL_FILE.value
    if (typeof connection !== 'string') throw new Error('回滚缺少 PostgreSQL 连接文件')
    await relocatePostgresWorkspace(connection, source.workspaceId, target.dataRoot, source.dataRoot, true)
  }
  const local = corePostgresPaths(target.dataRoot, target.workspaceId)
  if (postgres) detachCorePostgres(local)
  else if (existsSync(local.adminSecret)) purgeCorePostgres(local)
}

function replacementDatabasePath(sourceDirectory: string, scratch?: string) {
  if (!scratch) return
  if (!/^\.tmp\/work\/operation-postgres-installation-[a-zA-Z0-9]+$/u.test(scratch)) throw new Error('PostgreSQL 回退点目录无效')
  for (const path of [join(sourceDirectory, scratch), join(sourceDirectory, postgresCheckpointDirectory)]) {
    const entry = lstatSync(path, { throwIfNoEntry: false })
    if (!entry) continue
    if (!entry.isDirectory() || realpathSync(path) !== path) throw new Error('PostgreSQL 回退点须为实体目录')
    return path
  }
}

export function installationReplacement(source: InstallationLocation, target: InstallationLocation, snapshot: ReplacementSnapshot,
  progress: ReplacementProgress, checkpoint = () => {}) {
  const { host, docker, postgres, targetHost } = snapshot
  let sourceDirectory = source.roots[0].path
  const record = (change: ReplacementProgress) => {
    Object.assign(progress, change)
    checkpoint()
  }

  const databasePath = () => replacementDatabasePath(sourceDirectory, progress.databaseScratch)

  return {
    snapshot,
    progress,
    unitEnabled: Boolean(targetHost.unit?.enabled),
    async detach() {
      assertRelocationMountOwnership(source, docker)
      // 在停写后备份本工作区的 PostgreSQL；命名卷由同一个 Docker 项目继续使用。
      record({ detached: true })
      stopDocker(docker)
      if (postgres) {
        const directory = createWorkspaceOperation(sourceDirectory, 'postgres-installation')
        record({ databaseScratch: relative(sourceDirectory, directory) })
        record({ databaseBackup: await postgresInstallationProvider.backup(source, postgres, directory) })
        detachCorePostgres(corePostgresPaths(source.dataRoot))
      }
      detachInstallationHostPaths(source, host)
      assertRelocationMountOwnership(source, docker, true)
    },
    sourceDirectoryMoved(path: string) {
      sourceDirectory = path
    },
    attach: () => attachReplacement(source, target, sourceDirectory, snapshot, record),
    rollbackTarget: () => detachReplacementTarget(source, target, snapshot, progress),
    async restoreSource(installationStarted: boolean) {
      if (!progress.detached) return
      if (!progress.databaseRestored) {
        const directory = databasePath(), backup = progress.databaseBackup
        if (installationStarted && postgres && (!backup || !directory)) throw new Error('缺少原 PostgreSQL 回退点')
        await restoreSourcePostgres(source, postgres, installationStarted && backup && directory ? { backup, directory } : undefined)
        record({ databaseRestored: true })
      }
      restoreLocator(source, target, host)
      restoreHost(source, { unit: host.unit, links: host.links, firewall: [] })
      if (installationStarted) {
        recreateRegisteredDocker(source, docker, true)
        await verifyRelocatedDocker(source, source, docker)
      } else restartDocker(docker)
    },
    retainDatabaseBackup(backup: string) {
      const directory = databasePath()
      if (!directory || !progress.databaseBackup) return
      const target = join(backup, postgresCheckpointDirectory)
      renameSync(directory, target)
      return join(target, progress.databaseBackup.file)
    },
    clearDatabaseBackup() {
      const directory = databasePath()
      if (directory) rmSync(directory, { recursive: true, force: true })
    },
    databaseBackupPath: databasePath,
  }
}
