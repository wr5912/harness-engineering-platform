import assert from 'node:assert/strict'
import { execFile, spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as wait } from 'node:timers/promises'
import { nativeScheduleAuthorityStore } from '@harness-engineering-platform/hep-business-control/postgres-authority'
import { installPostgresContracts } from '../../support/postgres-program-contracts.mjs'
import { setEnvironment } from '../../../packages/host/hep-context/contracts/environment.ts'
import { overrideProgramRoot } from '../../support/testkit.mts'

const { sql } = createRequire(new URL('../../../packages/tooling/hep-deploy/platform-support/plugin/package.json', import.meta.url))('kysely')
const cli = fileURLToPath(new URL('../../../apps/cli/hep.mts', import.meta.url))

export async function verifyBusinessControlCutover({ admin, adminFile, appFile, postgresImage }) {
  const root = mkdtempSync(join(tmpdir(), 'hep-business-cutover-'))
  try {
    const data = join(root, 'data')
    const workspace = 'workspace-business-cutover-' + randomUUID()
    const instance = randomUUID()
    const control = join(data, '.hep/state/business-control')
    const source = join(control, 'state.json')
    const session = { sessionId: 'cutover-fixture', workspaceId: workspace, instanceId: 'fixture-instance',
      agentId: 'fixture-agent', runtimeGeneration: 'fixture-v1', subjectId: 'fixture-reader',
      subject: { id: 'fixture-reader' }, createdAt: '2026-11-24T00:00:00Z' }
    const restriction = { id: randomUUID(), scope: { workspaceId: workspace }, active: true,
      deniedActions: ['session:prompt'], reason: '固定迁移测试' }
    const bytes = JSON.stringify({ schemaVersion: 1, restrictionVersion: 4,
      sessions: { [session.sessionId]: session }, restrictions: { [restriction.id]: restriction },
      instances: { [session.instanceId]: { instanceId: session.instanceId, agentId: session.agentId, workspaceId: workspace } } })
    const digest = createHash('sha256').update(bytes).digest('hex')
    mkdirSync(control, { recursive: true })
    writeFileSync(join(data, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: workspace }))
    writeFileSync(source, bytes)
    const insertInstance = (db, id, name) => sql`insert into hep.instances (id, workspace_id, name, agent_id, mode, status, payload)
      values (${id}, ${workspace}, ${name}, ${session.agentId}, 'managed', 'stopped',
        '{"business_control":{"runtime_generation":"fixture-v1"}}'::jsonb)`.execute(db)
    await sql`insert into hep.workspaces (id, root, host) values (${workspace}, ${data}, ${hostname()})`.execute(admin)
    await insertInstance(admin, instance, session.instanceId)
    await sql`insert into hep.domain_imports (workspace_id, domain, source_digest, row_count)
      values (${workspace}, 'instances', ${'a'.repeat(64)}, 1)`.execute(admin)

    const opts = { encoding: 'utf8', timeout: 15000, env: { ...process.env, HEP_ROOT: root } }
    const args = (...flags) => [cli, ...flags, '--data-root', data, '--json']
    const invoke = (...flags) => spawnSync(process.execPath, args(...flags), opts)
    const success = result => {
      assert.equal(result.status, 0, result.error?.message || result.stderr)
      return JSON.parse(result.stdout)
    }
    const blocked = (result, message) => {
      assert.equal(result.status, 1, result.error?.message || result.stdout)
      assert.match(result.stderr, message)
    }
    const backup = name => success(invoke('db', 'backup', '--file', join(root, name),
      '--url-file', adminFile, '--postgres-image', postgresImage))
    const migrate = (...flags) => ['data', 'migrate-domain', 'business-control', '--url-file', appFile, ...flags]
    const preview = () => success(invoke(...migrate('--dry-run')))
    const phase = (mode, report, archive) => migrate(mode, '--source-digest', report.source_digest,
      '--instance-binding-digest', report.instance_binding_digest, ...(archive ? ['--backup-file', archive] : []))
    const run = (mode, report, archive) => invoke(...phase(mode, report, archive))
    const publicPhase = (mode, report, archive) => success(spawnSync(fileURLToPath(new URL('../../../packages/tooling/hep-deploy/platform-support/hep', import.meta.url)),
      [...phase(mode, report, archive), '--root', root, '--data-root', data, '--json'], opts))
    const outcome = async () => (await sql`select
      (select activated_at is not null from hep.domain_imports where workspace_id = ${workspace}
        and domain = 'business-control') as active,
      (select count(*)::int from hep.business_control_epochs where workspace_id = ${workspace}) as epochs,
      (select count(*)::int from hep.business_sessions where instance_id = ${instance}) as sessions,
      (select count(*)::int from hep.restrictions where workspace_id = ${workspace}) as restrictions`.execute(admin)).rows[0]
    const events = async () => (await sql`select outcome, detail->>'backup_sha256' as sha,
      detail->>'backup_audit_id' as backup, detail->>'instance_binding_digest' as binding
      from hep.audit_events where detail->>'workspaceId' = ${workspace}
        and action = 'migrate' and object_kind = 'business-control-domain' and detail ? 'backup_audit_id'
      order by at, id`.execute(admin)).rows

    const stale = backup('before-instance-activation.dump')
    await sql`update hep.domain_imports set activated_at = clock_timestamp()
      where workspace_id = ${workspace} and domain = 'instances'`.execute(admin)
    const plan = preview()
    assert.equal(plan.source_digest, digest)
    const checked = backup('current.dump')
    blocked(run('--apply', plan, checked.archive), /实例|instances/)
    setEnvironment({ root, entries: ['HEP_INSTANCE_PG_ENABLED=true'] })
    blocked(run('--apply', plan), /--backup-file/)
    blocked(invoke(...migrate('--apply', '--source-digest', digest, '--backup-file', checked.archive)), /--instance-binding-digest/)
    blocked(run('--apply', plan, stale.archive), /备份开始时尚未确认/)
    const preflight = success(invoke('data', 'cutover-check', 'business-control', '--url-file', appFile,
      '--backup-file', checked.archive, '--source-digest', digest, '--instance-binding-digest', plan.instance_binding_digest))
    assert.equal(preflight.status, 'checked')

    const added = randomUUID()
    let writerWaiting
    let announceLock
    const lockHeld = new Promise(resolve => { announceLock = resolve })
    const writer = admin.transaction().execute(async tx => {
      try {
        await sql`select pg_advisory_xact_lock(hashtextextended(${'hep:gateway-projection:' + workspace},0))`.execute(tx)
        announceLock()
        writerWaiting = new Promise(resolve => execFile(process.execPath, args(...phase('--apply', plan, checked.archive)), opts,
          (error, stdout, stderr) => resolve({ status: error?.code ?? 0, stdout, stderr })))
        for (let attempt = 0; attempt < 125; attempt++) {
          const { rows: [state] } = await sql`select exists(select 1 from pg_locks own
            join pg_locks pending using (locktype, database, classid, objid, objsubid)
            where own.locktype = 'advisory' and own.pid = pg_backend_pid() and own.granted and not pending.granted) as waiting`.execute(tx)
          if (state.waiting) {
            await insertInstance(tx, added, 'fixture-added')
            return
          }
          await wait(50)
        }
        assert.fail('导入未等待实例路由事务释放工作区锁')
      } finally { announceLock() }
    })
    await lockHeld
    await writer
    blocked(await writerWaiting, /当前实例绑定或运行代次已变化/)
    assert.deepEqual(await outcome(), { active: null, epochs: 0, sessions: 0, restrictions: 0 })
    const updated = preview()
    assert.equal(updated.source_digest, digest)
    assert.notEqual(updated.instance_binding_digest, plan.instance_binding_digest)

    const oldImport = await import('../../../packages/tooling/hep-deploy/platform-support/store/business-control.mts')
    const current = await import('@harness-engineering-platform/hep-business-control/postgres-maintenance')
    assert.equal(oldImport.importBusinessControl, current.importBusinessControl)
    assert.equal(oldImport.activateBusinessControl, current.activateBusinessControl)
    assert.equal((await oldImport.importBusinessControl(data, appFile, digest)).status, 'imported')
    blocked(run('--activate', updated, checked.archive), /先对账并应用/)
    await sql`update hep.business_sessions set owner = 'wrong-owner' where instance_id = ${instance}`.execute(admin)
    blocked(run('--apply', updated, checked.archive), /暂存业务控制内容与当前对账不符/)
    await sql`update hep.business_sessions set owner = ${session.subjectId} where instance_id = ${instance}`.execute(admin)
    const adopted = publicPhase('--apply', updated, checked.archive)
    assert.equal(adopted.status, 'unchanged')
    assert.equal(adopted.backup_audit_id, preflight.backup_audit_id)
    assert.equal(success(run('--apply', updated, checked.archive)).backup_audit_id, adopted.backup_audit_id)
    const different = backup('other.dump')
    assert.notEqual(different.sha256, checked.sha256)
    blocked(run('--activate', updated, different.archive), /同一份备份/)
    await sql`update hep.instances set payload = jsonb_set(payload, '{business_control,runtime_generation}', '"fixture-v2"')
      where id = ${instance}`.execute(admin)
    blocked(run('--activate', updated, checked.archive), /当前实例绑定或运行代次已变化/)
    blocked(run('--activate', preview(), checked.archive), /同一实例绑定摘要/)
    await sql`update hep.instances set payload = jsonb_set(payload, '{business_control,runtime_generation}', '"fixture-v1"')
      where id = ${instance}`.execute(admin)
    writeFileSync(source, bytes + '\n')
    blocked(run('--activate', updated, checked.archive), /激活前发生变化/)
    writeFileSync(source, bytes)

    assert.deepEqual(await outcome(), { active: false, epochs: 1, sessions: 1, restrictions: 1 })
    const activated = publicPhase('--activate', updated, checked.archive)
    assert.equal(activated.status, 'activated')
    assert.equal(activated.backup_audit_id, adopted.backup_audit_id)
    renameSync(source, source + '.frozen')
    assert.deepEqual(success(run('--activate', updated, checked.archive)), activated)
    assert.equal(success(run('--apply', updated, checked.archive)).status, 'unchanged')
    assert.deepEqual(await outcome(), { active: true, epochs: 1, sessions: 1, restrictions: 1 })
    const expected = { sha: checked.sha256, backup: adopted.backup_audit_id, binding: updated.instance_binding_digest }
    assert.deepEqual(await events(), [{ ...expected, outcome: 'adopted' }, { ...expected, outcome: 'activated' }])

    const binding = { workspaceId: workspace, instanceId: instance, runtimeGeneration: session.runtimeGeneration }
    setEnvironment({ root, entries: ['HEP_DATABASE_URL_FILE=' + appFile] })
    installPostgresContracts(root, ['./native-schedule'])
    const restoreProgramRoot = overrideProgramRoot(root)
    const { store, url } = await nativeScheduleAuthorityStore().finally(restoreProgramRoot)
    assert.equal(url, appFile)
    const admission = (request, target = session.sessionId, subject = session.subjectId) =>
      store.useNativeScheduleAdmission(data, url, binding, target, subject, request)
    const taskId = 'schedule-' + randomUUID()
    const revision = new Date().toISOString()
    const firstAt = new Date(Date.now() + 1000).toISOString()
    const nextAt = new Date(Date.now() + 2500).toISOString()
    assert.equal(await admission({ kind: 'check' }), true)
    const promptDigest = 'a'.repeat(64)
    const registration = { kind: 'register', taskId, revision, nextAt: firstAt, promptDigest }
    assert.equal(await admission(registration), true)
    assert.equal(await admission(registration), false)
    await wait(Math.max(0, Date.parse(firstAt) - Date.now() + 10))
    const laterRevision = new Date(Date.parse(firstAt) + 1).toISOString()
    const first = { kind: 'admit', taskId, occurrenceAt: firstAt, deliveredAt: firstAt, revision: laterRevision, nextAt, messageId: 'first-message', promptDigest }
    assert.equal(await admission({ ...first, promptDigest: 'b'.repeat(64) }), false)
    assert.equal(await admission(first, 'other-session'), false)
    assert.equal(await admission(first, session.sessionId, 'other-subject'), false)
    assert.equal(await admission({ ...first, revision }), false)
    assert.deepEqual((await Promise.all([admission(first), admission(first)])).sort(), [false, true])
    assert.equal(await admission({ ...first, messageId: 'duplicate-delivery' }), false)
    await wait(Math.max(0, Date.parse(nextAt) - Date.now() + 10))
    const last = { ...first, occurrenceAt: nextAt, deliveredAt: nextAt, revision: nextAt, nextAt: null }
    assert.equal(await admission(last), false)
    assert.equal(await admission({ ...last, messageId: 'last-message' }), true)
    assert.equal(await admission({ ...last, messageId: 'replayed' }), false)

    const tasks = ['schedule-' + randomUUID(), 'schedule-' + randomUUID()]
    for (const id of tasks) assert.equal(await admission({ ...registration, taskId: id }), true)
    const occurrences = tasks.map(id => ({ taskId: id, occurrenceAt: firstAt, deliveredAt: firstAt, revision: laterRevision, nextAt, promptDigest }))
    const batch = { kind: 'admit-batch', messageId: 'cutover-batch', occurrences }
    const recorded = async () => (await sql`select task_id from hep.native_schedule_occurrences
      where workspace_id = ${workspace} and message_id = ${batch.messageId} order by task_id`.execute(admin)).rows.map(row => row.task_id)
    assert.equal(await admission({ ...batch, occurrences: [occurrences[0], { ...occurrences[1], promptDigest: 'b'.repeat(64) }] }), false)
    assert.deepEqual(await recorded(), [])
    assert.equal(await admission(batch), true)
    assert.deepEqual(await recorded(), tasks.sort())
    assert.equal(await admission(batch), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}
