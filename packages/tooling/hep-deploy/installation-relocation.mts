import { existsSync, renameSync, rmSync } from 'node:fs'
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

async function restoreSourcePostgres(source: InstallationLocation, postgres: PostgresState | undefined,
  checkpoint: { backup: PostgresBackup; directory: string } | undefined) {
  if (!postgres) return
  if (!checkpoint) return postgresInstallationProvider.start(source, postgres)
  const local = corePostgresPaths(source.dataRoot)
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
  if (databaseInUse) {
    if (typeof previousConnection !== 'string' || !previousConnection) throw new Error('已启用 PostgreSQL 数据域，迁移需要可用的旧工作区数据库连接')
    await relocatePostgresWorkspace(previousConnection, source.workspaceId, source.dataRoot, target.dataRoot)
  }
  const targetHost = relocatedInstallationHostPaths(source, target, host)
  return { host, docker, postgres, databaseInUse, targetHost }
}

async function relocatePostgresBinding(source: InstallationLocation, target: InstallationLocation) {
  const connection = loadEnvironment({ root: target.prefix }).HEP_DATABASE_URL_FILE.value
  if (typeof connection !== 'string' || !connection) throw new Error('新安装缺少 PostgreSQL 连接文件')
  const { refreshPostgresProjections } = await loadPostgresProjections(target.prefix, true)
  await relocatePostgresWorkspace(connection, source.workspaceId, source.dataRoot, target.dataRoot, true)
  return { connection, refreshPostgresProjections }
}

export async function prepareInstallationReplacement(source: InstallationLocation, target: InstallationLocation) {
  const { host, docker, postgres, databaseInUse, targetHost } = await inspectReplacementSource(source, target)
  let detached = false
  let containerMoveStarted = false
  let unitMoveStarted = false
  let databaseMoved = false
  let databaseScratch: string | undefined
  let sourceDirectory = source.roots[0].path
  let databaseBackup: PostgresBackup | undefined

  return {
    unitEnabled: Boolean(targetHost.unit?.enabled),
    async detach() {
      assertRelocationMountOwnership(source, docker)
      // 在停写后备份本工作区的 PostgreSQL；命名卷由同一个 Docker 项目继续使用。
      detached = true
      stopDocker(docker)
      if (postgres) {
        databaseScratch = createWorkspaceOperation(sourceDirectory, 'postgres-installation')
        databaseBackup = await postgresInstallationProvider.backup(source, postgres, databaseScratch)
        detachCorePostgres(corePostgresPaths(source.dataRoot))
      }
      detachInstallationHostPaths(source, host)
      assertRelocationMountOwnership(source, docker, true)
    },
    sourceDirectoryMoved(path: string) {
      if (databaseScratch) databaseScratch = join(path, relative(sourceDirectory, databaseScratch))
      sourceDirectory = path
    },
    async attach() {
      if (postgres) startCorePostgres(corePostgresPaths(target.dataRoot))
      if (databaseInUse) {
        const { connection, refreshPostgresProjections } = await relocatePostgresBinding(source, target)
        databaseMoved = source.dataRoot !== target.dataRoot
        await refreshPostgresProjections(target.prefix, target.dataRoot, connection)
      }
      unitMoveStarted = true
      restoreHost(target, targetHost)
      containerMoveStarted = true
      recreateRegisteredDocker(target, docker, true)
      await verifyRelocatedDocker(source, target, docker, sourceDirectory)
      if (postgres && !postgres.running && !databaseInUse) stopCorePostgres(corePostgresPaths(target.dataRoot))
      return docker.instances.filter(instance => instance.profile !== 'sdk').map(instance => instance.name)
    },
    async rollbackTarget() {
      if (containerMoveStarted) stopDocker(await discoverDocker(target))
      if (unitMoveStarted) detachInstallationHostPaths(target, targetHost)
      if (databaseMoved && !postgres) {
        const connection = loadEnvironment({ root: target.prefix }).HEP_DATABASE_URL_FILE.value
        if (typeof connection !== 'string') throw new Error('回滚缺少 PostgreSQL 连接文件')
        await relocatePostgresWorkspace(connection, source.workspaceId, target.dataRoot, source.dataRoot, true)
      }
      const local = corePostgresPaths(target.dataRoot, target.workspaceId)
      if (postgres) detachCorePostgres(local)
      else if (existsSync(local.adminSecret)) purgeCorePostgres(local)
    },
    async restoreSource(installationStarted: boolean) {
      if (!detached) return
      const database = installationStarted && databaseBackup && databaseScratch
        ? { backup: databaseBackup, directory: databaseScratch } : undefined
      await restoreSourcePostgres(source, postgres, database)
      restoreHost(source, { unit: host.unit, links: host.links, firewall: [] })
      if (installationStarted) {
        recreateRegisteredDocker(source, docker, true)
        await verifyRelocatedDocker(source, source, docker)
      } else restartDocker(docker)
    },
    retainDatabaseBackup(backup: string) {
      if (!databaseScratch || !databaseBackup) return
      const target = join(backup, '.hep-previous-postgres')
      renameSync(databaseScratch, target)
      databaseScratch = target
      return join(target, databaseBackup.file)
    },
    clearDatabaseBackup() {
      if (databaseScratch) rmSync(databaseScratch, { recursive: true, force: true })
    },
    databaseBackupPath: () => databaseScratch,
  }
}
