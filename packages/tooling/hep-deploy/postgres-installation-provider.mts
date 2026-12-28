import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { sha256File } from '@harness-engineering-platform/hep-context/sha256-file'
import type { InstallationLocation } from './installation-files.mts'
import type { InstallationStateProvider } from './installation-provider.mts'
import { backupDatabase } from './postgres-archive.mts'
import {
  corePostgresImage, corePostgresPaths, corePostgresResources, initializeCorePostgres, purgeCorePostgres,
  startCorePostgres, stopCorePostgres,
} from './postgres-core.mts'

const databaseArchive = 'postgres.dump'
type PostgresState = { project: string; running: boolean }
type PostgresReceipt = { file: typeof databaseArchive; sha256: string }

function ownedPostgres(location: InstallationLocation, state: PostgresState) {
  const local = existsSync(join(location.dataRoot, 'workspace.json'))
    ? corePostgresPaths(location.dataRoot) : corePostgresPaths(location.dataRoot, location.workspaceId)
  if (local.workspaceId !== location.workspaceId || local.project !== state.project) {
    throw new Error('PostgreSQL 状态提供者的工作区归属不一致')
  }
  return local
}

function checkedArchive(receipt: PostgresReceipt, directory: string) {
  const archive = join(directory, databaseArchive)
  const checksum = archive + '.sha256'
  if (receipt?.file !== databaseArchive || !lstatSync(archive).isFile() || !lstatSync(checksum).isFile()
    || sha256File(archive) !== receipt.sha256 || readFileSync(checksum, 'utf8').trim() !== receipt.sha256) {
    throw new Error('PostgreSQL 安装备份摘要不匹配')
  }
  return archive
}

export const postgresInstallationProvider: InstallationStateProvider<PostgresState, PostgresReceipt> = {
  id: 'postgres',
  discover(location) {
    const local = corePostgresPaths(location.dataRoot)
    const resources = corePostgresResources(local)
    if (!resources.containers.length && !resources.volumes.length) return
    if (!existsSync(local.adminSecret) || !existsSync(local.appSecret)) throw new Error('已存在 PostgreSQL 资源，须先恢复本工作区的凭据文件')
    return { project: local.project, running: resources.containers.some(row => row.endsWith(' running')) }
  },
  stop() {
    // 安装引擎先停止平台和业务 Docker。保留数据库连接供 pg_dump 使用。
  },
  backup(location, state, directory) {
    const local = ownedPostgres(location, state)
    if (!state.running) startCorePostgres(local)
    try {
      const result = backupDatabase(local.adminUrlFile, join(directory, databaseArchive), corePostgresImage(local),
        { owner: location.dataRoot, operationDirectory: directory })
      return { file: databaseArchive, sha256: result.sha256 }
    } finally {
      if (!state.running) stopCorePostgres(local)
    }
  },
  purge(location, state) {
    purgeCorePostgres(ownedPostgres(location, state))
  },
  verify(location, state, receipt, directory) {
    ownedPostgres(location, state)
    checkedArchive(receipt, directory)
  },
  async restore(location, state, receipt, directory) {
    const local = ownedPostgres(location, state)
    const archive = checkedArchive(receipt, directory)
    const { loadPostgresProjections } = await import('./postgres-projection-entry.mts')
    const { restoreAuthoritativePostgres } = await loadPostgresProjections(location.prefix)
    await initializeCorePostgres(location.prefix, location.dataRoot)
    try {
      await restoreAuthoritativePostgres(location.prefix, location.dataRoot, local.adminUrlFile, archive, corePostgresImage(local))
    } finally {
      if (!state.running) stopCorePostgres(local)
    }
  },
  start(location, state) {
    if (state.running) startCorePostgres(ownedPostgres(location, state))
  },
}
