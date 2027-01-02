import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { dirname, join } from 'node:path'
import { workspaceIdentity } from '../../packages/host/hep-context/contracts/workspace.ts'
import { sql } from '../../packages/host/hep-persistence-postgres/contracts/postgres-store.ts'

const program = new URL('../../', import.meta.url)

export function installPackageContracts(root, name, contracts, snapshotLog) {
  const source = new URL(`packages/host/${name}/`, program)
  const directory = join(root, 'packages', 'host', name)
  const manifest = JSON.parse(readFileSync(new URL('package.json', source), 'utf8'))
  const exports = {}
  for (const contract of contracts) {
    const target = manifest.exports[contract]
    const path = join(directory, target)
    const selected = JSON.stringify(new URL(target, source).href)
    const replacement = snapshotLog && contract === './business-authority-store' ? `
        import { writeFileSync } from 'node:fs'
        import { withBusinessAuthoritySnapshot as withSnapshot } from ${selected}
        export function withBusinessAuthoritySnapshot(data, file, read) {
          return withSnapshot(data, file, (snapshot, db, workspace) => {
            writeFileSync(${JSON.stringify(snapshotLog)}, JSON.stringify([data, file, workspace.id]))
            return read(snapshot, db, workspace)
          })
        }
      ` : ''
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, `export * from ${selected}\n${replacement}`)
    exports[contract] = target
  }
  writeFileSync(join(directory, 'package.json'), JSON.stringify({ type: 'module', exports }))
}

export function installPostgresContracts(root, contracts) {
  installPackageContracts(root, 'hep-persistence-postgres', contracts)
}

export function installRegistryPackages(root, snapshotLog) {
  installPackageContracts(root, 'hep-instances', ['./postgres-registry'])
  installPackageContracts(root, 'hep-persistence-postgres', ['./instance-database', './business-authority-store', './business-permission-audit'], snapshotLog)
}

export async function seedInstanceAuthority(db, dataRoot) {
  const { id, root } = workspaceIdentity(dataRoot)
  await db.transaction().execute(async transaction => {
    await sql`insert into hep.workspaces (id, root, host) values (${id}, ${root}, ${hostname()})`.execute(transaction)
    await sql`insert into hep.domain_imports (workspace_id, domain, source_digest, row_count, activated_at)
      values (${id}, 'instances', ${'0'.repeat(64)}, 0, clock_timestamp())`.execute(transaction)
  })
}

export async function seedBusinessAuthority(db, dataRoot, restrictionVersion = 0) {
  const { id } = workspaceIdentity(dataRoot)
  await db.transaction().execute(async transaction => {
    await sql`insert into hep.business_control_epochs (workspace_id, restriction_version)
      values (${id}, ${restrictionVersion})`.execute(transaction)
    await sql`insert into hep.domain_imports (workspace_id, domain, source_digest, row_count, activated_at,
      external_access_imported, external_management_imported, external_audit_imported)
      values (${id}, 'business-control', ${'b'.repeat(64)}, 0, clock_timestamp(), true, true, true)`.execute(transaction)
  })
}
