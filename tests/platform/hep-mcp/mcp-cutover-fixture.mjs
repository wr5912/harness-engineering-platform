import { mkdir, symlink } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { hostname } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setEnvironment } from '../../../packages/host/hep-context/contracts/environment.ts'
import { backupWorkspaceDatabase, postgresImage } from '@harness-engineering-platform/hep-deploy/postgres-archive'
import { createStore, readDatabaseUrl } from '@harness-engineering-platform/hep-persistence-postgres/postgres-store'
import { workspaceIdentity } from '../../../packages/host/hep-context/contracts/workspace.ts'
import { installationDomainDigest } from '@harness-engineering-platform/hep-context/installed-workspace-identity'

const { sql } = createRequire(new URL('../../../packages/tooling/hep-deploy/platform-support/plugin/package.json', import.meta.url))('kysely')

export async function seedMcpPredecessors(data, program, urlFile) {
  await mkdir(join(program, 'packages/tooling/hep-deploy/platform-support/plugin'), { recursive: true })
  await symlink(fileURLToPath(new URL('../../../packages/tooling/hep-deploy/platform-support/plugin/node_modules', import.meta.url)), join(program, 'packages/tooling/hep-deploy/platform-support/plugin/node_modules'))
  const workspace = workspaceIdentity(data)
  const db = createStore(readDatabaseUrl(urlFile))
  try {
    await db.transaction().execute(async transaction => {
      await sql`insert into hep.workspaces (id, root, host) values (${workspace.id}, ${workspace.root}, ${hostname()})
        on conflict (id) do nothing`.execute(transaction)
      for (const domain of ['instances', 'business-control', 'evaluation']) {
        await sql`insert into hep.domain_imports (workspace_id, domain, source_digest, row_count, activated_at)
          values (${workspace.id}, ${domain}, ${installationDomainDigest(workspace, hostname(), domain)}, 0, clock_timestamp())
          on conflict (workspace_id, domain) do nothing`.execute(transaction)
      }
    })
    setEnvironment({ root: program, entries: ['HEP_INSTANCE_PG_ENABLED=true', 'HEP_BUSINESS_CONTROL_PG_ENABLED=true', 'HEP_EVALUATION_PG_ENABLED=true'] })
  } finally { await db.destroy() }
}

export function mcpCutoverBackup(data, urlFile, name = 'mcp-cutover.dump') {
  return backupWorkspaceDatabase(data, process.env.HEP_TEST_MCP_CUTOVER_BACKUP_URL_FILE ?? urlFile, join(data, name),
    process.env.HEP_TEST_POSTGRES_IMAGE ?? postgresImage)
}
