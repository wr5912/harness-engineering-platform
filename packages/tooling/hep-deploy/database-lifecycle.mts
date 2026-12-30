import { chmodSync, constants, copyFileSync, lstatSync, readFileSync, writeFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { join, resolve } from 'node:path'
import { loadEnvironment } from '@harness-engineering-platform/hep-context/environment'
import { workspaceIdentity } from '@harness-engineering-platform/hep-context/workspace'
import { recordWorkspaceAudit } from '@harness-engineering-platform/hep-persistence-postgres/audit'
import { requireInstalledPlatformGeneration } from '../../host/hep-context/contracts/installed-workspace-identity.ts'
import { allocatePublicationScratch } from '../../host/hep-context/contracts/migration-file.ts'
import { withWorkspaceRestoreAuthority } from '@harness-engineering-platform/hep-persistence-postgres/installation-authority'
import { databaseUrlFile, readDatabaseUrl } from '@harness-engineering-platform/hep-persistence-postgres/postgres-store'
import { verifyWorkspaceArchive } from './postgres-archive.mts'

export { backupWorkspaceDatabase } from './postgres-archive.mts'
export {
  corePostgresImage, corePostgresPaths, corePostgresResources, initializeCorePostgres, purgeCorePostgres,
  startCorePostgres, stopCorePostgres, type CorePostgresPaths,
} from './postgres-core.mts'

export async function restoreWorkspacePostgres(program: string, data: string, urlFile: string, archive: string, image: string) {
  requireInstalledPlatformGeneration(program, data)
  const workspace = workspaceIdentity(data), host = hostname()
  const environment = loadEnvironment({ root: program })
  const source = resolve(archive), sidecar = source + '.sha256', configured = databaseUrlFile(program)
  if (!lstatSync(source, { throwIfNoEntry: false })?.isFile() || !lstatSync(sidecar, { throwIfNoEntry: false })?.isFile()
    || lstatSync(sidecar).size > 128) throw new Error('PostgreSQL 归档或校验和文件缺失或不符合要求')
  const scratch = allocatePublicationScratch(data)
  try {
    const targetUrl = join(scratch.path, 'restore.url'), applicationUrl = join(scratch.path, 'application.url')
    writeFileSync(targetUrl, readDatabaseUrl(urlFile) + '\n', { mode: 0o400 })
    if (configured) writeFileSync(applicationUrl, readDatabaseUrl(configured) + '\n', { mode: 0o400 })
    const input = join(scratch.path, 'restore.dump')
    writeFileSync(input + '.sha256', readFileSync(sidecar), { mode: 0o400 })
    copyFileSync(source, input, constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL)
    chmodSync(input, 0o400)
    const approved = verifyWorkspaceArchive(input, image, workspace, host, environment.HEP_MCP_PG_ENABLED.value === true)
    return await withWorkspaceRestoreAuthority(workspace, host, targetUrl, configured ? applicationUrl : undefined, async () => {
      const { loadPostgresProjections } = await import('./postgres-projection-entry.mts')
      const projections = await loadPostgresProjections(program, true)
      await projections.restoreAuthoritativePostgres(program, data, targetUrl, input, image, false, approved)
      await recordWorkspaceAudit(data, targetUrl, { actor: 'local-operator', action: 'restore',
        objectKind: 'postgres-archive', objectId: approved, outcome: 'succeeded' })
      return { archive: source, sha256: approved }
    })
  } finally { scratch.close() }
}
