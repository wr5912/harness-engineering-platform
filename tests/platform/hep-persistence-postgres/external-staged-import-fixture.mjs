import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createStore, readDatabaseUrl } from '@harness-engineering-platform/hep-persistence-postgres/postgres-store'
import { backupWorkspaceDatabase } from '@harness-engineering-platform/hep-deploy/postgres-archive'
import { setEnvironment } from '../../../packages/host/hep-context/contracts/environment.ts'

const { sql } = createRequire(new URL('../../../packages/tooling/hep-deploy/platform-support/plugin/package.json', import.meta.url))('kysely')
const cli = fileURLToPath(new URL('../../../apps/cli/hep.mts', import.meta.url))
const sha256 = value => createHash('sha256').update(value).digest('hex')

export async function verifyExternalStagedImport(adminFile, appFile, image) {
  const root = mkdtempSync(join(tmpdir(), 'hep-external-staged-'))
  const admin = createStore(readDatabaseUrl(adminFile))
  try {
    const workspace = 'workspace-staged-' + randomUUID()
    const stateDirectory = join(root, '.hep/state/business-control')
    const externalDirectory = join(root, '.hep/state/external-instances')
    mkdirSync(stateDirectory, { recursive: true })
    mkdirSync(externalDirectory)
    writeFileSync(join(root, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: workspace }))
    const restriction = { id: 'unpublished-restriction-' + randomUUID(), scope: { workspaceId: workspace }, active: true,
      deniedActions: ['session:prompt'], reason: '固定接入测试' }
    const sourceFile = join(stateDirectory, 'state.json')
    const sourceBytes = JSON.stringify({ schemaVersion: 1, restrictionVersion: 1, sessions: {}, restrictions: { [restriction.id]: restriction } })
    const originalDigest = sha256(sourceBytes)
    writeFileSync(sourceFile, sourceBytes)
    await sql`insert into hep.workspaces (id, root, host) values (${workspace}, ${root}, ${hostname()})`.execute(admin)
    await sql`insert into hep.domain_imports (workspace_id, domain, source_digest, row_count)
      values (${workspace}, 'instances', ${'a'.repeat(64)}, 0),
             (${workspace}, 'business-control', ${originalDigest}, 1)`.execute(admin)
    await sql`update hep.domain_imports set activated_at = now() where workspace_id = ${workspace} and domain = 'instances'`.execute(admin)
    await sql`insert into hep.business_control_epochs (workspace_id, restriction_version) values (${workspace}, 1)`.execute(admin)
    await sql`insert into hep.restrictions (id, workspace_id, kind, scope, payload)
      values (${restriction.id}, ${workspace}, 'denied-actions', ${JSON.stringify(restriction.scope)}::jsonb,
        ${JSON.stringify(restriction)}::jsonb)`.execute(admin)
    const externalFile = join(externalDirectory, 'sessions.json')
    const externalBytes = JSON.stringify({ schemaVersion: 1, requests: [], sessions: [{ id: 'weather-probe',
      instanceId: 'weather-instance', subjectId: 'weather-reader', nativeId: 'weather-session',
      bindingDigest: 'b'.repeat(64), createdAt: '2026-11-23T00:00:00Z' }] })
    writeFileSync(externalFile, externalBytes)
    const command = (...flags) => {
      const result = spawnSync(process.execPath, [cli, 'data', 'migrate-domain', 'business-control',
        '--data-root', root, '--root', root, '--url-file', appFile, ...flags], { timeout: 15000, encoding: 'utf8' })
      return { status: result.status, output: result.stdout ? JSON.parse(result.stdout) : null, error: result.stderr }
    }
    const preview = command('--dry-run')
    assert.equal(preview.status, 0, preview.error)
    const { source_digest: digest, instance_binding_digest: bindingDigest,
      original_source_digest: prior, original_row_count: oldCount } = preview.output
    assert.notEqual(digest, originalDigest)
    assert.equal(prior, originalDigest)
    assert.equal(oldCount, 1)
    const receipt = async () => {
      const { rows: [row] } = await sql`select source_digest, row_count, imported_at, activated_at, staged_upgrade_source_digest,
        staged_upgrade_row_count from hep.domain_imports where workspace_id = ${workspace} and domain = 'business-control'`.execute(admin)
      return row
    }
    const original = await receipt()
    const backup = await backupWorkspaceDatabase(root, adminFile, join(root, 'before-upgrade.dump'), image)
    setEnvironment({ root, entries: ['HEP_INSTANCE_PG_ENABLED=true'] })
    const evidence = ['--instance-binding-digest', bindingDigest, '--backup-file', backup.archive]
    const apply = (source = digest) => command('--apply', '--source-digest', source, ...evidence)
    const activate = () => command('--activate', '--source-digest', digest, ...evidence)
    const rawActivate = activate()
    assert.equal(rawActivate.status, 1, rawActivate.error)
    assert.match(rawActivate.error, /先对账并应用/)
    assert.equal(apply(originalDigest).status, 1)

    const bump = version => sql`update hep.business_control_epochs set restriction_version = ${version}
      where workspace_id = ${workspace}`.execute(admin)
    await bump(2)
    const moved = command('--dry-run')
    assert.equal(moved.status, 1)
    assert.match(moved.output.issues[0]?.reason ?? '', /业务版本已变化/)
    assert.equal(apply().status, 1)
    assert.deepEqual(await receipt(), original)
    await bump(1)

    const applied = apply()
    assert.equal(applied.status, 0, applied.error)
    assert.equal(applied.output.status, 'staged-upgraded')
    assert.deepEqual(await receipt(), { ...original, staged_upgrade_source_digest: digest, staged_upgrade_row_count: 2 })
    assert.equal(apply().output.status, 'unchanged')
    const { rows: [archive] } = await sql`select legacy_id, payload from hep.business_control_archive
      where workspace_id = ${workspace}`.execute(admin)
    assert.equal(archive.legacy_id, 'weather-probe')
    assert.equal(archive.payload.nativeId, 'weather-session')
    const { rows: [preserved] } = await sql`select payload from hep.restrictions where id = ${restriction.id}`.execute(admin)
    assert.deepEqual(preserved.payload, restriction)

    writeFileSync(externalFile, externalBytes + '\n')
    assert.equal(activate().status, 1)
    writeFileSync(externalFile, externalBytes)
    const requestId = 'weather-in-progress'
    await sql`insert into hep.external_invocations (workspace_id, request_id, instance_id, subject_id, binding_digest,
      request_digest, reservation_id, state, operation) values (${workspace}, ${requestId}, 'weather-instance',
      'weather-reader', ${'b'.repeat(64)}, ${'c'.repeat(64)}, ${randomUUID()}::uuid, 'dispatching', 'session:create')`.execute(admin)
    const dispatch = activate()
    assert.equal(dispatch.status, 1)
    assert.match(dispatch.error, /已有新的外接调用/)
    assert.equal((await receipt()).activated_at, null)
    const { rows: [invocation] } = await sql`select state from hep.external_invocations where workspace_id = ${workspace}
      and request_id = ${requestId}`.execute(admin)
    assert.equal(invocation.state, 'dispatching')
    await sql`delete from hep.external_invocations where workspace_id = ${workspace} and request_id = ${requestId}`.execute(admin)

    const activated = activate()
    assert.equal(activated.status, 0, activated.error)
    assert.deepEqual(activated.output, { status: 'activated', workspace_id: workspace, row_count: 2, source_digest: digest,
      backup_sha256: backup.sha256, backup_audit_id: applied.output.backup_audit_id, instance_binding_digest: bindingDigest })
    assert.ok((await receipt()).activated_at instanceof Date)
    const { rows: [audit] } = await sql`select count(*)::int as count from hep.audit_events where detail->>'workspaceId' = ${workspace}
      and action = 'upgrade-staged-import' and detail->>'originalSourceDigest' = ${originalDigest}`.execute(admin)
    assert.equal(audit.count, 1)
    assert.equal(readFileSync(sourceFile, 'utf8'), sourceBytes)
    assert.equal(readFileSync(externalFile, 'utf8'), externalBytes)
  } finally {
    await admin.destroy()
    rmSync(root, { recursive: true, force: true })
  }
}
