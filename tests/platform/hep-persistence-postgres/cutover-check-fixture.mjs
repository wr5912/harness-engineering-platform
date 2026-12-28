import assert from 'node:assert/strict'
import { execFile, spawnSync } from 'node:child_process'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { hostname, tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as wait } from 'node:timers/promises'
import { setEnvironment } from '../../../packages/host/hep-context/contracts/environment.ts'

const { sql } = createRequire(new URL('../../../packages/tooling/hep-deploy/platform-support/plugin/package.json', import.meta.url))('kysely')
const cli = fileURLToPath(new URL('../../../apps/cli/hep.mts', import.meta.url))

async function verifyReadLock(admin, workspace, instance, launch) {
  const before = () => sql`select
    (select to_jsonb(i) from hep.instances i where id = ${instance}) as instance,
    (select count(*) from hep.domain_imports where workspace_id = ${workspace}) as imports,
    (select count(*) from hep.audit_events where detail->>'workspaceId' = ${workspace}) as audits`.execute(admin)
  const snapshot = await before()
  let result
  let waitedForInstance = false
  await admin.transaction().execute(async transaction => {
    const { rows: [holder] } = await sql`select pg_backend_pid() as pid from hep.instances where id = ${instance} for update`.execute(transaction)
    result = launch()
    for (let attempt = 0; attempt < 150 && !waitedForInstance; attempt++) {
      const { rows } = await sql`select pid from pg_stat_activity where wait_event_type = 'Lock'
        and ${holder.pid} = any(pg_blocking_pids(pid)) and query like '%deleted_at is null for share%'`.execute(admin)
      waitedForInstance = rows.length > 0
      if (!waitedForInstance) await wait(20)
    }
  })
  const checked = await result
  assert.equal(waitedForInstance, true, '业务预检应等待实例绑定行锁')
  assert.equal(checked.status, 0, JSON.stringify(checked.body))
  assert.deepEqual((await before()).rows, snapshot.rows)
}

export async function verifyCutoverCheck({ admin, adminFile, appFile, postgresImage }) {
  const root = mkdtempSync(join(tmpdir(), 'hep-cutover-check-'))
  try {
    const program = join(root, 'program')
    mkdirSync(program)
    const workspace = suffix => {
      const data = join(root, suffix)
      const id = 'workspace-' + basename(root) + '-' + suffix
      mkdirSync(data)
      writeFileSync(join(data, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id }))
      return { data, id }
    }
    const current = workspace('current'), other = workspace('other')
    const childOptions = data => {
      const env = { ...process.env, HEP_ROOT: program, HARNESS_INSTANCE_STATE_ROOT: join(data, '.hep/state/instances') }
      for (const key of ['HEP_INSTANCE_PG_ENABLED', 'HEP_BUSINESS_CONTROL_PG_ENABLED', 'HEP_EVALUATION_PG_ENABLED', 'HEP_MCP_PG_ENABLED']) {
        delete env[key]
      }
      return { encoding: 'utf8', timeout: 10000, env }
    }
    const childArgs = (data, args) => [cli, ...args, '--data-root', data, '--json']
    const command = (data, ...args) => {
      const result = spawnSync(process.execPath, childArgs(data, args), childOptions(data))
      assert.ok(result.stdout, result.error?.message || result.stderr)
      return { status: result.status, body: JSON.parse(result.stdout) }
    }
    const preview = domain => command(current.data, 'data', 'migrate-domain', domain, '--dry-run').body.source_digest
    const backup = (data, file) => {
      const result = command(data, 'db', 'backup', '--file', file, '--url-file', adminFile, '--postgres-image', postgresImage)
      assert.equal(result.status, 0, JSON.stringify(result.body))
      return result.body
    }
    const checkArgs = (domain, digest, file, binding) => ['data', 'cutover-check', domain,
      ...(digest ? ['--source-digest', digest] : []), ...(file ? ['--backup-file', file] : []),
      ...(binding ? ['--instance-binding-digest', binding] : []), '--url-file', appFile]
    const check = (...args) => command(current.data, ...checkArgs(...args))
    let bindingDigest = 'e'.repeat(64)
    const checkBusiness = (digest, file) => check('business-control', digest, file, bindingDigest)
    const businessPreview = (data = current.data) => command(data, 'data', 'migrate-domain', 'business-control',
      '--dry-run', '--url-file', appFile).body
    const blocked = (result, code) => {
      assert.equal(result.status, 1, JSON.stringify(result.body))
      assert.equal(result.body.status, 'blocked')
      assert.equal(result.body.error.code, code)
    }
    const instanceDigest = preview('instances')
    const archive = join(root, 'before-instances.dump')
    blocked(check('instances', instanceDigest), 'cutover_backup_missing')
    blocked(check('instances', undefined, archive), 'cutover_report_missing')
    blocked(check('instances', instanceDigest, archive), 'cutover_backup_invalid')
    const otherArchive = backup(other.data, join(root, 'other.dump'))
    blocked(check('instances', instanceDigest, otherArchive.archive), 'cutover_backup_unrecorded')
    const ownArchive = backup(current.data, archive)
    const ready = check('instances', instanceDigest, archive)
    assert.equal(ready.status, 0, JSON.stringify(ready.body))
    assert.equal(ready.body.status, 'checked')
    assert.equal(ready.body.workspace_id, current.id)
    assert.equal(ready.body.backup_sha256, ownArchive.sha256)
    assert.deepEqual(ready.body.predecessors, [])
    assert.match(ready.body.backup_started_at, /\.\d{6}Z$/)
    assert.ok(ready.body.backup_started_at < ready.body.backup_recorded_at)
    const { rows: [{ detail: backupDetail }] } = await sql`select detail from hep.audit_events
      where id = ${ready.body.backup_audit_id}`.execute(admin)
    const replaceBackupDetail = detail => sql`update hep.audit_events set detail = ${JSON.stringify(detail)}::jsonb
      where id = ${ready.body.backup_audit_id}`.execute(admin)
    const { backup_host: omittedHost, ...withoutHost } = backupDetail
    await replaceBackupDetail(withoutHost)
    blocked(check('instances', instanceDigest, archive), 'cutover_backup_installation_missing')
    await replaceBackupDetail({ ...backupDetail, backup_host: omittedHost + '-other' })
    blocked(check('instances', instanceDigest, archive), 'cutover_backup_installation_mismatch')
    await replaceBackupDetail({ ...backupDetail, backup_data_root: other.data })
    blocked(check('instances', instanceDigest, archive), 'cutover_backup_installation_mismatch')
    await replaceBackupDetail(backupDetail)
    await sql`update hep.audit_events set detail = detail - 'started_at'
      where action = 'backup' and object_id = ${ownArchive.sha256}`.execute(admin)
    const legacy = check('instances', instanceDigest, archive)
    blocked(legacy, 'cutover_backup_start_missing')
    assert.match(legacy.body.error.message, /hep db backup.*重新备份/)
    await sql`update hep.audit_events set detail = jsonb_set(detail, '{started_at}', to_jsonb(${ready.body.backup_started_at}::text))
      where action = 'backup' and object_id = ${ownArchive.sha256}`.execute(admin)
    blocked(check('instances', 'f'.repeat(64), archive), 'cutover_source_changed')
    blocked(checkBusiness('f'.repeat(64), archive), 'cutover_predecessor_inactive')

    await sql`insert into hep.workspaces (id, root, host) values (${current.id}, ${current.data}, ${hostname()})`.execute(admin)
    await sql`insert into hep.domain_imports (workspace_id, domain, source_digest, row_count, activated_at)
      values (${current.id}, 'instances', ${instanceDigest}, 0, now())`.execute(admin)
    blocked(checkBusiness('f'.repeat(64), archive), 'cutover_predecessor_filesystem')
    setEnvironment({ root: program, entries: ['HEP_INSTANCE_PG_ENABLED=true'] })
    blocked(checkBusiness('f'.repeat(64), archive), 'cutover_backup_stale')
    const instance = current.id + '-instance'
    await sql`insert into hep.instances (id, workspace_id, name, agent_id, mode, status, payload)
      values (${instance}, ${current.id}, 'fixture-instance', 'fixture-agent', 'managed', 'stopped',
      '{"business_control":{"runtime_generation":"fixture-v1"}}'::jsonb)`.execute(admin)
    const control = join(current.data, '.hep/state/business-control')
    mkdirSync(control, { recursive: true })
    const identity = { workspaceId: current.id, instanceId: 'fixture-instance', agentId: 'fixture-agent' }
    const session = { ...identity, sessionId: 'fixture-session', subjectId: 'fixture-subject', subject: { id: 'fixture-subject' },
      runtimeGeneration: 'fixture-v1', createdAt: '2026-11-22T00:00:00Z' }
    writeFileSync(join(control, 'state.json'), JSON.stringify({ schemaVersion: 1, restrictionVersion: 0,
      instances: { [identity.instanceId]: identity }, sessions: { [session.sessionId]: session }, restrictions: {}, events: [] }))
    const review = businessPreview()
    assert.deepEqual([review.sessions, review.archived_sessions], [1, 0])
    const businessDigest = review.source_digest
    bindingDigest = review.instance_binding_digest
    assert.match(bindingDigest, /^[a-f0-9]{64}$/)
    const next = backup(current.data, join(root, 'before-business.dump'))
    blocked(check('business-control', businessDigest, next.archive), 'cutover_report_missing')
    const admitted = checkBusiness(businessDigest, next.archive)
    assert.equal(admitted.status, 0, JSON.stringify(admitted.body))
    assert.equal(admitted.body.instance_binding_digest, bindingDigest)
    assert.deepEqual(admitted.body.predecessors.map(row => row.domain), ['instances'])
    await sql`update hep.instances set payload = jsonb_set(payload, '{business_control,runtime_generation}', '"fixture-v2"')
      where id = ${instance}`.execute(admin)
    const newReview = businessPreview()
    assert.equal(newReview.source_digest, businessDigest)
    assert.notEqual(newReview.instance_binding_digest, bindingDigest)
    assert.deepEqual([newReview.sessions, newReview.archived_sessions], [0, 1])
    blocked(checkBusiness(businessDigest, next.archive), 'cutover_instance_binding_changed')
    bindingDigest = newReview.instance_binding_digest
    assert.equal(checkBusiness(businessDigest, next.archive).status, 0)
    const point = admitted.body.predecessors[0].activated_at
    const setStartedAt = (digest, time) => sql`update hep.audit_events
      set detail = jsonb_set(detail, '{started_at}', to_jsonb(${time}::text))
      where object_id = ${digest} and action = 'backup'`.execute(admin)
    const rowTime = point.slice(0, -4) + '500Z'
    await sql`update hep.domain_imports set activated_at = ${rowTime}::timestamptz
      where workspace_id = ${current.id} and domain = 'instances'`.execute(admin)
    const stable = backup(current.data, join(root, 'after-clock-adjustment.dump'))
    const stableResult = checkBusiness(businessDigest, stable.archive).body
    assert.equal(stableResult.status, 'checked')
    assert.equal(stableResult.predecessors[0].activated_at, rowTime)
    await setStartedAt(stable.sha256, rowTime.slice(0, -4) + '499Z')
    blocked(checkBusiness(businessDigest, stable.archive), 'cutover_backup_stale')
    await setStartedAt(stable.sha256, rowTime)
    blocked(checkBusiness(businessDigest, stable.archive), 'cutover_backup_stale')
    await setStartedAt(stable.sha256, rowTime.slice(0, -4) + '501Z')
    assert.equal(checkBusiness(businessDigest, stable.archive).status, 0)
    await setStartedAt(ownArchive.sha256, stableResult.backup_started_at)
    blocked(checkBusiness(businessDigest, archive), 'cutover_backup_start_missing')
    await setStartedAt(stable.sha256, stableResult.backup_started_at)
    const workspacePath = join(current.data, 'workspace.json')
    const declaration = readFileSync(workspacePath)
    await verifyReadLock(admin, current.id, instance, () => new Promise((resolve, reject) => {
      const args = checkArgs('business-control', businessDigest, stable.archive, bindingDigest)
      execFile(process.execPath, childArgs(current.data, args), childOptions(current.data), (error, stdout) => {
        if (error) reject(error)
        else resolve({ status: 0, body: JSON.parse(stdout) })
      })
    }))
    assert.deepEqual(readFileSync(workspacePath), declaration)

    const uncommitted = workspace('uncommitted')
    const overlapping = await admin.transaction().execute(async transaction => {
      await sql`insert into hep.workspaces (id, root, host) values
        (${uncommitted.id}, ${uncommitted.data}, ${hostname()})`.execute(transaction)
      await sql`insert into hep.domain_imports (workspace_id, domain, source_digest, row_count, activated_at)
        values (${uncommitted.id}, 'instances', ${instanceDigest}, 0, now())`.execute(transaction)
      return backup(uncommitted.data, join(root, 'before-activation-commit.dump'))
    })
    const { rows: [overlap] } = await sql`select a.detail->'active_domains' as active_domains,
      (a.detail->>'started_at')::timestamptz > d.activated_at as clock_passes
      from hep.audit_events a join hep.domain_imports d on d.workspace_id = a.detail->>'workspaceId'
      where a.object_id = ${overlapping.sha256} and d.domain = 'instances'`.execute(admin)
    assert.deepEqual(overlap, { active_domains: [], clock_passes: true })
    const afterCommit = businessPreview(uncommitted.data)
    blocked(command(uncommitted.data, ...checkArgs('business-control', afterCommit.source_digest, overlapping.archive, afterCommit.instance_binding_digest)),
      'cutover_backup_stale')
    blocked(check('evaluation', preview('evaluation'), next.archive), 'cutover_predecessor_inactive')
    await sql`insert into hep.domain_imports (workspace_id, domain, source_digest, row_count, activated_at)
      values (${current.id}, 'mcp', ${'a'.repeat(64)}, 0, now())`.execute(admin)
    blocked(checkBusiness(businessDigest, next.archive), 'cutover_order_invalid')
    appendFileSync(next.archive, 'fixture checksum mismatch')
    blocked(checkBusiness(businessDigest, next.archive), 'cutover_backup_invalid')
    const { rows } = await sql`select domain from hep.domain_imports where workspace_id = ${current.id} order by domain`.execute(admin)
    assert.deepEqual(rows, [{ domain: 'instances' }, { domain: 'mcp' }])
    await sql`delete from hep.domain_imports where workspace_id = ${current.id} and domain = 'mcp'`.execute(admin)

    mkdirSync(join(current.data, 'mcp'))
    writeFileSync(join(current.data, 'mcp/manager.json'),
      '{"schemaVersion":2,"servers":[],"groups":[],"publicationAuth":{"bearerToken":""}}')
    let auditArchive
    for (const [predecessor, domain, flag, digest] of [
      ['business-control', 'evaluation', 'HEP_BUSINESS_CONTROL_PG_ENABLED', businessDigest],
      ['evaluation', 'mcp', 'HEP_EVALUATION_PG_ENABLED', preview('evaluation')],
      ['mcp', 'audit', 'HEP_MCP_PG_ENABLED', preview('mcp')],
    ]) {
      await sql`insert into hep.domain_imports (workspace_id, domain, source_digest, row_count, activated_at)
        values (${current.id}, ${predecessor}, ${digest}, 0, now())`.execute(admin)
      setEnvironment({ root: program, entries: [flag + '=true'] })
      const { archive } = backup(current.data, join(root, 'before-' + domain + '.dump'))
      const ready = check(domain, preview(domain), archive)
      assert.equal(ready.status, 0, JSON.stringify(ready.body))
      assert.equal(ready.body.predecessors.at(-1).domain, predecessor)
      if (domain === 'audit') auditArchive = archive
    }
    const audit = await sql`select 1 from hep.domain_imports where workspace_id = ${current.id} and domain = 'audit'`.execute(admin)
    assert.deepEqual(audit.rows, [])
    const auditFile = join(control, 'state.json')
    const legacyAudit = JSON.parse(readFileSync(auditFile, 'utf8'))
    legacyAudit.events = [{ id: 'fixture-cutover-event', at: '2026-11-23T00:00:00Z', action: 'inspect',
      outcome: 'completed', subjectId: 'fixture-user' }]
    writeFileSync(auditFile, JSON.stringify(legacyAudit))
    const auditDigest = preview('audit')
    const submitAudit = (file, digest = auditDigest) => {
      const args = ['data', 'migrate-domain', 'audit', '--apply', '--source-digest', digest,
        '--url-file', appFile, ...(file ? ['--backup-file', file] : [])]
      return spawnSync(process.execPath, childArgs(current.data, args), childOptions(current.data))
    }
    const missingBackup = submitAudit()
    assert.equal(missingBackup.status, 1)
    assert.match(missingBackup.stderr, /--backup-file/)
    const staleBackup = submitAudit(stable.archive)
    assert.equal(staleBackup.status, 1)
    assert.match(staleBackup.stderr, /前序域已激活/)
    const changed = submitAudit(auditArchive, 'f'.repeat(64))
    assert.equal(changed.status, 1)
    assert.match(changed.stderr, /摘要已变化/)
    const performed = submitAudit(auditArchive)
    assert.equal(performed.status, 0, performed.stderr)
    const report = JSON.parse(performed.stdout)
    assert.deepEqual([report.status, report.count, report.source_digest], ['imported', 1, auditDigest])
    assert.match(report.backup_sha256, /^[a-f0-9]{64}$/)
    assert.ok(report.backup_audit_id)
    const otherBackup = backup(current.data, join(root, 'after-audit.dump'))
    const different = submitAudit(otherBackup.archive)
    assert.equal(different.status, 1)
    assert.match(different.stderr, /重试需要原备份/)
    renameSync(auditFile, auditFile + '.frozen')
    const replayed = submitAudit(auditArchive)
    assert.equal(replayed.status, 0, replayed.stderr)
    assert.deepEqual(JSON.parse(replayed.stdout), { ...report, status: 'unchanged' })
    const retained = command(current.data, 'data', 'reconcile', 'audit', '--url-file', appFile)
    assert.equal(retained.status, 0)
    assert.deepEqual([retained.body.status, retained.body.active, retained.body.database_count, retained.body.legacy_source],
      ['reconciled', true, 1, 'absent'])
    const { rows: [receipt] } = await sql`select
      count(*)::int as count, max(detail->>'backup_audit_id') as "backup"
      from hep.audit_events where detail->>'workspaceId' = ${current.id} and object_kind = 'audit-domain'
      and action = 'cutover' and outcome = 'imported-and-activated'`.execute(admin)
    assert.deepEqual(receipt, { count: 1, backup: report.backup_audit_id })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}
