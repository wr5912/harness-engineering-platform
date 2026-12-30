import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setEnvironment } from '../../../packages/host/hep-context/contracts/environment.ts'
import { backupWorkspaceDatabase } from '@harness-engineering-platform/hep-deploy/postgres-archive'
import { installationDomainDigest } from '@harness-engineering-platform/hep-context/installed-workspace-identity'
import { planMcpRegistryImport } from '@harness-engineering-platform/hep-deploy/mcp-registry-maintenance'
import { sql } from '@harness-engineering-platform/hep-persistence-postgres/postgres-store'

export async function verifyCutoverCheck({ admin, adminFile, appFile, postgresImage }) {
  const root = mkdtempSync(join(tmpdir(), 'hep-cutover-check-'))
  try {
    const program = join(root, 'program'), data = join(root, 'data')
    const workspace = { id: 'workspace-' + basename(root), root: data }
    mkdirSync(program)
    mkdirSync(join(data, 'mcp'), { recursive: true })
    writeFileSync(join(data, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: workspace.id }))
    writeFileSync(join(data, 'mcp/manager.json'), '{"schemaVersion":2,"servers":[],"groups":[],"publicationAuth":{"bearerToken":""}}')
    const digest = planMcpRegistryImport(data).source_digest
    const env = { ...process.env, HEP_ROOT: program }
    for (const flag of ['HEP_INSTANCE_PG_ENABLED', 'HEP_BUSINESS_CONTROL_PG_ENABLED', 'HEP_EVALUATION_PG_ENABLED']) delete env[flag]
    const check = (archive, source = digest) => {
      const cli = fileURLToPath(new URL('../../../apps/cli/hep.mts', import.meta.url))
      const result = spawnSync(process.execPath, [cli, 'data', 'cutover-check', 'mcp', '--root', program, '--data-root', data,
        '--url-file', appFile, '--backup-file', archive, '--source-digest', source, '--json'], { env, encoding: 'utf8', timeout: 15000 })
      assert.ok(result.stdout, result.error?.message ?? result.stderr)
      return { status: result.status, report: JSON.parse(result.stdout) }
    }
    const blocked = (result, code) => {
      assert.equal(result.status, 1, JSON.stringify(result.report))
      assert.equal(result.report.error.code, code)
    }
    await sql`insert into hep.workspaces (id, root, host) values (${workspace.id}, ${data}, ${hostname()})`.execute(admin)
    const before = await backupWorkspaceDatabase(data, adminFile, join(root, 'before-activation.dump'), postgresImage)
    blocked(check(before.archive), 'cutover_predecessor_inactive')
    for (const [domain, flag] of [['instances', 'HEP_INSTANCE_PG_ENABLED'], ['business-control', 'HEP_BUSINESS_CONTROL_PG_ENABLED'],
      ['evaluation', 'HEP_EVALUATION_PG_ENABLED']]) {
      await sql`insert into hep.domain_imports (workspace_id, domain, source_digest, row_count, activated_at)
        values (${workspace.id}, ${domain}, ${installationDomainDigest(workspace, hostname(), domain)}, 0, clock_timestamp())`.execute(admin)
      setEnvironment({ root: program, entries: [flag + '=true'] })
    }
    blocked(check(before.archive), 'cutover_backup_stale')
    const approved = await backupWorkspaceDatabase(data, adminFile, join(root, 'before-mcp.dump'), postgresImage)
    const ready = check(approved.archive)
    assert.equal(ready.status, 0, JSON.stringify(ready.report))
    assert.equal(ready.report.backup_sha256, approved.sha256)
    assert.deepEqual(ready.report.predecessors.map(row => row.domain), ['instances', 'business-control', 'evaluation'])
    blocked(check(approved.archive, 'f'.repeat(64)), 'cutover_source_changed')
    await sql`update hep.domain_imports set source_digest = ${'a'.repeat(64)}
      where workspace_id = ${workspace.id} and domain = 'instances'`.execute(admin)
    blocked(check(approved.archive), 'cutover_generation_invalid')
    appendFileSync(approved.archive, '错误摘要夹具')
    blocked(check(approved.archive), 'cutover_backup_invalid')
  } finally { rmSync(root, { recursive: true, force: true }) }
}
