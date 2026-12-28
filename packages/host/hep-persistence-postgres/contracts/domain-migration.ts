import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { loadProgramInstanceBackend } from './instance-registration.ts'

type AuditMigration = Pick<typeof import('./audit.ts'), 'planAuditImport' | 'importAudit' | 'reconcileAudit'>

export function domainMigration(programRoot: string) {
  return {
    audit: (): Promise<AuditMigration> => import(pathToFileURL(join(programRoot,
      'packages/host/hep-persistence-postgres/contracts/audit.ts')).href),
    instances: () => loadProgramInstanceBackend(programRoot, 'registry'),
    async databaseUrlFile(configRoot: string) { return (await import('./postgres-store.ts')).databaseUrlFile(configRoot) },
    async allowsSourceDigest(value: string) { return (await import('./cutover-evidence.ts')).digestPattern.test(value) },
  }
}
