import { installCatalogFixture } from '../../testkit/mcp-catalog.mts'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs, { appendFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { createRequire, syncBuiltinESMExports } from 'node:module'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import { createStore, inspectStore, migrateStore, readDatabaseUrl } from '../store.mts'
import { backupDatabase, backupWorkspaceDatabase, restoreDatabase } from '../backup.mts'
import { activateInstanceDatabase, confirmInstanceLifecycle, deleteInstanceRegistration, importInstances, listInstances, planInstanceImport, reconcileInstanceRegistrations, saveInstance } from '../instances.mts'
import { readInstanceRegistration } from '../registration.mts'
import { readBusinessAuthorityProjection } from '../../plugin/src/business-control/authority.ts'
import { readGatewayProjection } from '../../plugin/src/business-control/route-projection.ts'
import { activateBusinessControl, importBusinessControl, loadBusinessAuthority, persistBusinessRestriction,
  persistBusinessSessions, planBusinessControlImport, reconcileBusinessAuthority, refreshBusinessProjection } from '../business-control.mts'
import { setEnvironment } from '../../env/config.mts'
import { instanceStateRoot } from '../../paths.mts'
import { businessAccess, updateGatewayRegistration } from '../../plugin/src/business-control/registration.ts'
import { importAudit, listWorkspaceAudit, planAuditImport, recordWorkspaceAudit } from '../audit.mts'
import { restoreAuthoritativePostgres } from '../restore-authorities.mts'
import { useNativeScheduleAdmission } from '../native-schedule.mts'
import { verifyExternalSessionCreate } from './external-session-create-fixture.mjs'
import { verifyExternalLegacyImport } from './external-legacy-import-fixture.mjs'
import { verifyExternalInvocations } from './external-invocations-fixture.mjs'
import { verifyExternalRoute } from './external-route-fixture.mjs'
import { verifyExternalStagedImport } from './external-staged-import-fixture.mjs'
import { verifyCutoverCheck } from './cutover-check-fixture.mjs'
import { verifyInstanceCutover } from './instance-cutover-fixture.mjs'
import { verifyBusinessControlCutover } from './business-cutover-fixture.mjs'
import { verifyBusinessPermissionAudit } from './business-permission-audit-fixture.mjs'
import { verifyRuntimeAuditBacklog } from './runtime-audit-backlog-fixture.mjs'

const { sql } = createRequire(new URL('../../plugin/package.json', import.meta.url))('kysely')
const image = process.env.HEP_TEST_POSTGRES_IMAGE

test('实例域缺少数据库连接时仅能预览文件登记', () => {
  const root = mkdtempSync(join(tmpdir(), 'hep-instance-reconcile-'))
  try {
    const data = join(root, 'data')
    const directory = join(instanceStateRoot(data), 'fixture-instance')
    mkdirSync(directory, { recursive: true })
    writeFileSync(join(data, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: 'workspace-no-database' }))
    const registration = join(directory, 'instance.json')
    const source = JSON.stringify({ name: 'fixture-instance', asset_root: data, agent_id: 'demo-agent', port: 18001 })
    writeFileSync(registration, source)
    const env = { ...process.env, HEP_ROOT: root }
    delete env.HEP_DATABASE_URL_FILE
    const command = (...args) => spawnSync(process.execPath, [new URL('../../hep.mts', import.meta.url).pathname,
      'data', ...args, '--data-root', data, '--json'], { env, timeout: 10000, encoding: 'utf8' })

    const withoutConnection = command('reconcile', 'instances')
    assert.equal(withoutConnection.status, 1, withoutConnection.stdout)
    assert.match(withoutConnection.stderr, /缺少实例域 PostgreSQL 连接文件/)
    assert.equal(withoutConnection.stdout, '')
    const preview = command('migrate-domain', 'instances', '--dry-run')
    assert.equal(preview.status, 0, preview.stderr)
    const report = JSON.parse(preview.stdout)
    assert.equal(report.status, 'planned')
    assert.deepEqual(report.issues, [])
    assert.equal(readFileSync(registration, 'utf8'), source)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('PostgreSQL 迁移、并发端口约束、审计授权和停库降级', { skip: !image }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-store-'))
  const container = 'hep-store-test-' + process.pid + '-' + Date.now()
  const run = (...args) => {
    const result = spawnSync('docker', args, { encoding: 'utf8', timeout: 20000 })
    assert.equal(result.status, 0, result.stderr)
    return result.stdout.trim()
  }
  const fixture = 'test-local-only'
  let app
  let admin
  let created = false
  try {
    run('run', '-d', '--pull', 'never', '--name', container, '-p', '127.0.0.1::5432',
      '--label', 'io.hep.retention=ephemeral', '-e', 'POSTGRES_PASSWORD=' + fixture, image)
    created = true
    const port = run('port', container, '5432/tcp').split(':').at(-1)
    const urlFile = join(root, 'admin')
    writeFileSync(urlFile, `postgresql://postgres:${fixture}@127.0.0.1:${port}/postgres\n`, { mode: 0o600 })
    let status = await inspectStore(urlFile)
    for (let attempt = 0; status.state === 'unreachable' && attempt < 36; attempt++) {
      await wait(250)
      status = await inspectStore(urlFile)
    }
    assert.equal(status.state, 'schema_mismatch')
    assert.deepEqual(status.expected.slice(0, 3), ['0001_initial', '0002_instance_payload', '0003_business_control_payload'])
    assert.deepEqual(await migrateStore(urlFile), status.expected)
    assert.deepEqual(await migrateStore(urlFile), [])
    assert.equal((await inspectStore(urlFile)).state, 'ready')

    admin = createStore(readDatabaseUrl(urlFile))
    await sql.raw("CREATE ROLE hep_fixture LOGIN PASSWORD 'test-app-local-only'; GRANT hep_app TO hep_fixture").execute(admin)
    const appFile = join(root, 'app')
    writeFileSync(appFile, `postgresql://hep_fixture:test-app-local-only@127.0.0.1:${port}/postgres\n`, { mode: 0o600 })
    assert.equal((await inspectStore(appFile)).state, 'ready')
    app = createStore(readDatabaseUrl(appFile))
    await t.test('已借出的连接在查询间断开，当前调用失败并可从池中重新取得连接', async () => {
      let disconnectedPid
      await app.connection().execute(async connection => {
        const { rows: [backend] } = await sql`select pg_backend_pid() as pid`.execute(connection)
        disconnectedPid = backend.pid
        const { rows: [result] } = await sql`select pg_terminate_backend(${backend.pid}, 3000) as stopped`.execute(admin)
        assert.equal(result.stopped, true)
        await assert.rejects(sql`select 1`.execute(connection))
      })
      const { rows: [replacement] } = await sql`select pg_backend_pid() as pid`.execute(app)
      assert.notEqual(replacement.pid, disconnectedPid)
    })
    await sql`insert into hep.workspaces (id, root, host) values ('workspace-1', '/fixture/data', 'fixture-host')`.execute(app)
    const provision = id => sql`insert into hep.instances (id, workspace_id, name, agent_id, port, mode, status)
      values (${id}, 'workspace-1', ${id}, 'demo-agent', 19501, 'managed', 'creating')`.execute(app)
    const results = await Promise.allSettled([provision('instance-a'), provision('instance-b')])
    assert.equal(results.filter(row => row.status === 'fulfilled').length, 1)
    assert.equal(results.find(row => row.status === 'rejected')?.reason?.code, '23505')
    await sql`insert into hep.audit_events (id, actor, action, object_kind, object_id, outcome)
      values ('audit-1', 'test-user', 'create', 'instance', 'instance-a', 'success')`.execute(app)
    assert.equal((await sql`select id from hep.audit_events`.execute(app)).rows.length, 1)
    await assert.rejects(sql`delete from hep.audit_events`.execute(app), { code: '42501' })
    await assert.rejects(sql`update hep.audit_events set outcome = 'other'`.execute(app), { code: '42501' })
    const data = join(root, 'data')
    mkdirSync(data)
    const workspace = 'workspace-import-fixture'
    writeFileSync(join(data, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: workspace }))
    const dataCommand = (...args) => {
      const result = spawnSync(process.execPath, [new URL('../../hep.mts', import.meta.url).pathname, 'data',
        ...args, '--data-root', data, '--json'], { env: { ...process.env, HEP_ROOT: root }, timeout: 10000, encoding: 'utf8' })
      return { status: result.status, json: result.stdout ? JSON.parse(result.stdout) : null, stderr: result.stderr }
    }
    const legacy = name => {
      const directory = join(instanceStateRoot(data), name)
      mkdirSync(directory, { recursive: true })
      const file = join(directory, 'instance.json')
      writeFileSync(file, JSON.stringify({ name, asset_root: data, agent_id: 'demo-agent', port: 18001, profile: 'web',
        model_policy: { source: 'fixture' }, business_control: { runtime_generation: 'legacy-1', source_digest: 'sha256:' + 'b'.repeat(64) } }))
      return file
    }
    const savedFile = legacy('saved-instance')
    const raw = readFileSync(savedFile, 'utf8')
    const duplicate = legacy('z-duplicate')
    const conflicting = planInstanceImport(data)
    assert.equal(conflicting.issues.length, 1)
    await assert.rejects(importInstances(data, appFile, conflicting.source_digest), /对账/)
    unlinkSync(duplicate)
    const preview = planInstanceImport(data)
    assert.deepEqual(preview.instances, [{ name: 'saved-instance', port: 18001, mode: 'explicit', status: 'unknown' }])
    const beforeImport = dataCommand('reconcile', 'instances', '--url-file', appFile)
    assert.equal(beforeImport.status, 1, beforeImport.stderr || JSON.stringify(beforeImport.json))
    assert.equal(beforeImport.json.status, 'not_imported')
    assert.equal(beforeImport.json.database_count, null)
    const pending = await sql`select domain from hep.domain_imports where workspace_id = ${workspace}`.execute(app)
    assert.deepEqual(pending.rows, [])
    await assert.rejects(importInstances(data, appFile, '0'.repeat(64)), /已变化/)
    assert.equal((await importInstances(data, appFile, preview.source_digest)).status, 'imported')
    assert.equal((await importInstances(data, appFile, preview.source_digest)).status, 'unchanged')
    const imported = await sql`select payload from hep.instances where workspace_id = ${workspace}`.execute(app)
    assert.deepEqual(imported.rows[0].payload.model_policy, { source: 'fixture' })
    assert.deepEqual((await reconcileInstanceRegistrations(data, appFile)).issues, [])
    const staged = dataCommand('reconcile', 'instances', '--url-file', appFile)
    assert.equal(staged.status, 0, staged.stderr || JSON.stringify(staged.json))
    assert.equal(staged.json.authority, 'staged')
    assert.equal(staged.json.database_count, 1)
    await sql`update hep.instances set payload = payload || '{"status":"staged-change"}'::jsonb where workspace_id = ${workspace}`.execute(app)
    assert.match((await reconcileInstanceRegistrations(data, appFile)).issues[0].reason, /暂存内容不一致/)
    await assert.rejects(activateInstanceDatabase(data, appFile, preview.source_digest), /暂存内容与旧登记不一致/)
    await sql`update hep.instances set payload = ${JSON.stringify(imported.rows[0].payload)}::jsonb where workspace_id = ${workspace}`.execute(app)
    await assert.rejects(listInstances(data, appFile), /尚未激活/)
    const stagedPreview = dataCommand('migrate-domain', 'business-control', '--dry-run', '--url-file', appFile)
    assert.equal(stagedPreview.status, 1)
    assert.match(stagedPreview.stderr, /实例权威尚未激活/)
    await assert.rejects(activateInstanceDatabase(data, appFile, '0'.repeat(64)), /已变化/)
    assert.equal((await activateInstanceDatabase(data, appFile, preview.source_digest)).status, 'activated')
    const businessPath = join(data, '.local/business-control/state.json')
    mkdirSync(join(businessPath, '..'), { recursive: true })
    const legacyBusiness = { schemaVersion: 1, restrictionVersion: 15,
      events: [{ id: 'legacy-read', at: '2026-01-01T00:00:00Z', subjectId: 'sample-owner', action: 'read', outcome: 'completed' }],
      sessions: {
      'fixture-session': { sessionId: 'fixture-session', workspaceId: workspace, instanceId: 'saved-instance',
        runtimeGeneration: 'legacy-1', agentId: 'demo-agent', sourceDigest: 'sha256:' + 'b'.repeat(64), subjectId: 'sample-owner',
        createdAt: '2026-01-01T00:00:00Z', subject: { id: 'sample-owner' } },
      'older-session': { sessionId: 'older-session', workspaceId: workspace, instanceId: 'saved-instance',
        runtimeGeneration: 'old-generation', agentId: 'demo-agent', subjectId: 'sample-owner',
        createdAt: '2026-01-01T00:00:00Z', subject: { id: 'sample-owner' } },
    }, instances: {
      'saved-instance': { workspaceId: workspace, instanceId: 'saved-instance', agentId: 'demo-agent', runtimeGeneration: 'legacy-1' },
    }, restrictions: { 'fixture-restriction': { id: 'fixture-restriction', active: true, reason: 'fixture',
      scope: { workspaceId: workspace, agentId: 'demo-agent' }, deniedActions: ['fixture:summary'] } } }
    const orphan = structuredClone(legacyBusiness)
    orphan.sessions['fixture-session'].instanceId = 'historical-instance'
    writeFileSync(businessPath, JSON.stringify(orphan))
    const mismatched = planBusinessControlImport(data)
    assert.equal(mismatched.issues.length, 1)
    await assert.rejects(importBusinessControl(data, appFile, mismatched.source_digest), /未解决/)
    const before = JSON.stringify(legacyBusiness)
    writeFileSync(businessPath, before)
    const business = planBusinessControlImport(data)
    assert.deepEqual(business.issues, [])
    assert.equal(business.archived_sessions, 1)
    writeFileSync(savedFile, raw + '\n')
    const changedInstanceSource = dataCommand('reconcile', 'instances', '--url-file', appFile)
    assert.equal(changedInstanceSource.status, 1)
    assert.match(changedInstanceSource.json.issues[0].reason, /旧登记与已导入的来源摘要不一致/)
    writeFileSync(savedFile, raw)
    const archivedInstance = savedFile + '.fixture-archive'
    renameSync(savedFile, archivedInstance)
    const archivedReconcile = dataCommand('reconcile', 'instances', '--url-file', appFile)
    assert.equal(archivedReconcile.status, 0, archivedReconcile.stderr || JSON.stringify(archivedReconcile.json))
    assert.deepEqual(archivedReconcile.json, { status: 'reconciled', workspace_id: workspace, source_digest: preview.source_digest,
      legacy_count: 0, legacy_source: 'absent', database_count: 1, authority: 'postgres', issues: [] })
    const businessPlan = dataCommand('migrate-domain', 'business-control', '--dry-run', '--url-file', appFile)
    assert.equal(businessPlan.status, 0, businessPlan.stderr)
    assert.equal(businessPlan.json.instance_authority, 'postgres')
    assert.deepEqual([businessPlan.json.sessions, businessPlan.json.archived_sessions], [1, 1])
    assert.equal(businessPlan.json.source_digest, business.source_digest)
    const businessBackup = await backupWorkspaceDatabase(data, urlFile, join(root, 'before-business.dump'), image)
    setEnvironment({ root, entries: ['HEP_INSTANCE_PG_ENABLED=true'] })
    const proof = ['--source-digest', businessPlan.json.source_digest, '--url-file', appFile,
      '--instance-binding-digest', businessPlan.json.instance_binding_digest, '--backup-file', businessBackup.archive]
    const applied = dataCommand('migrate-domain', 'business-control', '--apply', ...proof)
    assert.equal(applied.status, 0, applied.stderr)
    assert.equal(applied.json.status, 'imported')
    assert.deepEqual([applied.json.sessions, applied.json.archived_sessions], [1, 1])
    assert.equal((await importBusinessControl(data, appFile, business.source_digest)).status, 'unchanged')
    const owners = await sql`select owner, payload->>'sessionId' as session from hep.business_sessions`.execute(app)
    assert.deepEqual(owners.rows, [{ owner: 'sample-owner', session: 'fixture-session' }])
    const archived = await sql`select legacy_id, legacy_instance_name from hep.business_control_archive`.execute(app)
    assert.deepEqual(archived.rows, [{ legacy_id: 'older-session', legacy_instance_name: 'saved-instance' }])
    await assert.rejects(sql`delete from hep.business_control_archive`.execute(app), { code: '42501' })
    const restrictions = await sql`select workspace_id, instance_id, resolved_at from hep.restrictions`.execute(app)
    assert.deepEqual(restrictions.rows, [{ workspace_id: workspace, instance_id: null, resolved_at: null }])
    assert.equal(readFileSync(businessPath, 'utf8'), before)
    await assert.rejects(loadBusinessAuthority(data, appFile), /尚未激活/)
    await assert.rejects(activateBusinessControl(data, appFile, '0'.repeat(64)), /状态已变化/)
    await assert.rejects(activateBusinessControl(data, appFile, business.source_digest), /需要使用原备份/)
    await sql`update hep.restrictions set payload = payload || '{"active":false}'::jsonb
      where workspace_id = ${workspace} and id = 'fixture-restriction'`.execute(app)
    assert.match(dataCommand('migrate-domain', 'business-control', '--activate', ...proof).stderr, /激活前发生变化/)
    await sql`update hep.restrictions set payload = payload || '{"active":true}'::jsonb
      where workspace_id = ${workspace} and id = 'fixture-restriction'`.execute(app)
    const activated = dataCommand('migrate-domain', 'business-control', '--activate', ...proof)
    assert.equal(activated.status, 0, activated.stderr)
    assert.equal(activated.json.status, 'activated')
    const authority = await loadBusinessAuthority(data, appFile)
    assert.equal(authority.restrictionVersion, 15)
    assert.equal(authority.sessions[0].sessionId, 'fixture-session')
    const prior = authority.restrictions[0]
    assert.equal(await persistBusinessRestriction(data, appFile, { ...prior, active: false }, prior), 16)
    await assert.rejects(persistBusinessRestriction(data, appFile, prior, prior), /限制已变化/)
    const session = authority.sessions[0]
    await t.test('只用原生回执确认触发时间，拒绝跨归属调用和重放', async () => {
      const taskId = 'schedule-e66e81f0-2708-4d33-8d12-e7a30c61e122'
      const promptDigest = 'a'.repeat(64)
      const start = Date.now()
      const at = milliseconds => new Date(start + milliseconds).toISOString()
      const request = (occurrence, next, messageId) => ({ kind: 'admit', taskId, promptDigest,
        occurrenceAt: at(occurrence), deliveredAt: at(occurrence + 10), revision: at(occurrence + 10), nextAt: at(next), messageId })
      const admission = (value, owner = session.subjectId, target = session.sessionId, binding = session) =>
        useNativeScheduleAdmission(data, appFile, binding, target, owner, value)
      assert.equal(await admission({ kind: 'register', taskId, revision: at(0), nextAt: at(100), promptDigest }), true)
      await wait(550)
      assert.equal(await admission(request(100, 200, 'first')), true)
      const resumed = request(400, 500, 'resumed')
      assert.equal(await admission(resumed, 'different-owner'), false)
      assert.equal(await admission(resumed, session.subjectId, 'different-session'), false)
      assert.equal(await admission(resumed, session.subjectId, session.sessionId, { ...session, runtimeGeneration: 'different-generation' }), false)
      assert.equal(await admission({ ...resumed, promptDigest: 'b'.repeat(64) }), false)
      assert.deepEqual((await Promise.all([admission(resumed), admission(resumed)])).sort(), [false, true])
      assert.equal(await admission(request(300, 400, 'missed')), false)
      assert.equal(await admission(request(450, 600, 'native-before-observed-next')), true)
      assert.equal(await admission(resumed), false)

      const secondTask = 'schedule-e66e81f0-2708-4d33-8d12-e7a30c61e123'
      const thirdTask = 'schedule-e66e81f0-2708-4d33-8d12-e7a30c61e124'
      for (const batchTask of [secondTask, thirdTask]) {
        assert.equal(await admission({ kind: 'register', taskId: batchTask, revision: at(0), nextAt: at(100), promptDigest }), true)
      }
      const occurrence = (taskId, digest = promptDigest) => ({
        taskId, promptDigest: digest, occurrenceAt: at(100), deliveredAt: at(110), revision: at(110), nextAt: at(300),
      })
      const batch = { kind: 'admit-batch', messageId: 'batch', occurrences: [occurrence(secondTask), occurrence(thirdTask)] }
      assert.equal(await admission({ ...batch, occurrences: [occurrence(secondTask), occurrence(thirdTask, 'b'.repeat(64))] }), false)
      assert.deepEqual((await Promise.all([admission(batch), admission(batch)])).sort(), [false, true])
      const observed = await sql`select task_id from hep.native_schedule_occurrences where message_id = 'batch' order by task_id`.execute(app)
      assert.deepEqual(observed.rows.map(row => row.task_id), [secondTask, thirdTask])
      assert.equal(await admission({ ...request(230, 300, 'batch'), taskId: secondTask }), false)
      const legacyInsert = task => sql`insert into hep.native_schedule_occurrences
        (workspace_id, instance_id, runtime_generation, task_id, message_id, scheduled_at)
        values (${session.workspaceId}, ${session.instanceId}, ${session.runtimeGeneration}, ${task}, 'legacy-message', ${at(300)}::timestamptz)
        on conflict do nothing returning task_id`.execute(app)
      assert.deepEqual((await legacyInsert(secondTask)).rows, [{ task_id: secondTask }])
      assert.deepEqual((await legacyInsert(thirdTask)).rows, [])
    })
    await persistBusinessSessions(data, appFile, session, [{ ...session, sessionId: 'recorded-session' }])
    const activeBusiness = await loadBusinessAuthority(data, appFile)
    assert.deepEqual(activeBusiness.sessions.map(row => row.sessionId), ['fixture-session', 'recorded-session'])
    assert.equal(activeBusiness.restrictions[0].active, false)
    assert.equal((await reconcileBusinessAuthority(data, appFile)).issues.length, 1)
    assert.deepEqual(await refreshBusinessProjection(data, appFile), { status: 'projected', sessions: 2, restrictions: 1 })
    assert.deepEqual((await reconcileBusinessAuthority(data, appFile)).issues, [])
    assert.equal(readFileSync(businessPath, 'utf8'), before)
    const auditPreview = planAuditImport(data)
    assert.equal(auditPreview.count, 1)
    setEnvironment({ root, entries: ['HEP_DATABASE_URL_FILE=' + appFile] })
    mkdirSync(join(data, 'mcp'))
    writeFileSync(join(data, 'mcp', 'manager.json'), '{"schemaVersion":2,"servers":[],"groups":[]}')
    installCatalogFixture(data)
    const pendingAudit = dataCommand('reconcile', 'audit')
    assert.equal(pendingAudit.status, 1)
    assert.equal(pendingAudit.json?.status, 'not_imported', pendingAudit.stderr)
    const pendingDoctor = dataCommand('doctor')
    assert.equal(pendingDoctor.status, 0, pendingDoctor.stderr)
    assert.equal(pendingDoctor.json?.value.audit.active, false)
    assert.deepEqual(pendingDoctor.json.value.domains.audit, { authority: 'unverified', status: 'pending' })
    await assert.rejects(importAudit(data, appFile, '0'.repeat(64)), /摘要已变化/)
    assert.equal((await importAudit(data, appFile, auditPreview.source_digest)).status, 'imported')
    assert.equal((await importAudit(data, appFile, auditPreview.source_digest)).status, 'unchanged')
    await recordWorkspaceAudit(data, appFile, { actor: 'fixture', action: 'read', objectKind: 'workspace',
      objectId: workspace, outcome: 'succeeded' })
    const importedAudit = dataCommand('reconcile', 'audit')
    assert.equal(importedAudit.status, 0, importedAudit.stderr)
    assert.deepEqual(importedAudit.json, { status: 'reconciled', workspace_id: workspace, active: true,
      source_digest: auditPreview.source_digest, imported_count: 1, database_count: 1, legacy_source: 'matched', issues: [] })
    const healthyDoctor = dataCommand('doctor')
    assert.equal(healthyDoctor.status, 0, healthyDoctor.stderr)
    assert.deepEqual(healthyDoctor.json.value.audit.issues, [])
    writeFileSync(businessPath, before + '\n')
    const changedSource = dataCommand('doctor')
    assert.equal(changedSource.status, 1)
    assert.equal(changedSource.json.error.code, 'audit_reconcile_failed')
    assert.deepEqual(changedSource.json.audit.issues.map(issue => issue.code), ['audit_source_changed'])
    assert.deepEqual(changedSource.json.domains.audit, { authority: 'postgres', status: 'discrepancy' })
    writeFileSync(businessPath, before)
    await sql`update hep.audit_events set outcome = 'modified-fixture' where detail->>'workspaceId' = ${workspace}
      and object_id = 'legacy-read'`.execute(admin)
    const changedEvent = dataCommand('reconcile', 'audit')
    assert.equal(changedEvent.status, 1)
    assert.deepEqual(changedEvent.json.issues.map(issue => issue.code), ['audit_event_mismatch'])
    await sql`update hep.audit_events set outcome = 'completed' where detail->>'workspaceId' = ${workspace}
      and object_id = 'legacy-read'`.execute(admin)
    await sql`update hep.domain_imports set row_count = 2 where workspace_id = ${workspace} and domain = 'audit'`.execute(admin)
    const changedCount = dataCommand('reconcile', 'audit')
    assert.equal(changedCount.status, 1)
    assert.deepEqual(changedCount.json.issues.map(issue => issue.code), ['audit_count_mismatch'])
    await sql`update hep.domain_imports set row_count = 1 where workspace_id = ${workspace} and domain = 'audit'`.execute(admin)
    const testArchive = businessPath + '.fixture-archive'
    renameSync(businessPath, testArchive)
    const archivedAudit = dataCommand('reconcile', 'audit')
    assert.equal(archivedAudit.status, 0, archivedAudit.stderr)
    assert.equal(archivedAudit.json.legacy_source, 'absent')
    assert.deepEqual(archivedAudit.json.issues, [])
    renameSync(testArchive, businessPath)
    await saveInstance(data, appFile, { ...JSON.parse(raw), status: 'running' })
    assert.throws(() => readFileSync(savedFile, 'utf8'), { code: 'ENOENT' })
    assert.equal(readFileSync(archivedInstance, 'utf8'), raw)
    assert.equal((await listInstances(data, appFile))[0].payload.status, 'running')
    const input = { name: 'sdk-fixture', asset_root: data, agent_id: 'demo-agent', port: null, profile: 'sdk',
      status: 'starting', sdk_operation_id: 'new-generation' }
    await assert.rejects(saveInstance(data, appFile, input, 'new-generation'), /代次/)
    await saveInstance(data, appFile, input)
    await assert.rejects(saveInstance(data, appFile, input, 'previous-generation'), /代次/)
    await saveInstance(data, appFile, { ...input, status: 'stopped' }, input.sdk_operation_id)
    assert.equal((await listInstances(data, appFile, 'sdk-fixture'))[0].payload.status, 'stopped')
    assert.deepEqual(await deleteInstanceRegistration(data, appFile, 'sdk-fixture'), { deleted: true })
    assert.deepEqual(await listInstances(data, appFile, 'sdk-fixture'), [])
    setEnvironment({ root, entries: ['HEP_DATABASE_URL_FILE=' + appFile, 'HEP_INSTANCE_PG_ENABLED=true'] })
    const configuredPreview = dataCommand('migrate-domain', 'business-control', '--dry-run')
    assert.equal(configuredPreview.status, 0, configuredPreview.stderr)
    assert.equal(configuredPreview.json.instance_authority, 'postgres')
    mkdirSync(join(root, 'platform', 'store'), { recursive: true })
    symlinkSync(new URL('../instances.mts', import.meta.url), join(root, 'platform', 'store', 'instances.mts'))
    assert.equal((await readInstanceRegistration(root, data, 'saved-instance')).status, 'running')
    const duplicatePort = spawnSync(process.execPath, [new URL('../instance-io-cli.mts', import.meta.url).pathname, 'write', root, data], {
      input: JSON.stringify({ ...JSON.parse(raw), name: 'competing-port' }), encoding: 'utf8',
    })
    assert.equal(duplicatePort.status, 73, duplicatePort.stderr)
    const projected = { ...JSON.parse(raw), source_id: 'business:demo-agent',
      web_base_path: '/agents/demo-agent/instances/saved-instance/', business_control: {
      origin: 'http://127.0.0.1:18001', runtime_generation: 'first', source_digest: 'sha256:' + 'a'.repeat(64),
      access_mode: 'anonymous', identity_mode: 'development', private_fixture: 'excluded',
    } }
    await saveInstance(data, appFile, projected)
    const routeCache = join(data, '.local/cache/gateway-routes.json')
    assert.equal(statSync(routeCache).mode & 0o777, 0o400)
    assert.equal(JSON.parse(readFileSync(routeCache, 'utf8')).cache, true)
    assert.equal(readGatewayProjection(data)[0].business_control.runtime_generation, 'first')
    assert.equal(readGatewayProjection(data)[0].business_control.private_fixture, undefined)
    await saveInstance(data, appFile, { ...projected, business_control: { ...projected.business_control, runtime_generation: 'second' } })
    assert.equal(readGatewayProjection(data)[0].business_control.runtime_generation, 'second')
    await assert.rejects(confirmInstanceLifecycle(data, appFile, 'saved-instance', 'stopped', 'first'), /登记已变化/)
    await confirmInstanceLifecycle(data, appFile, 'saved-instance', 'stopped', 'second')
    assert.deepEqual(readGatewayProjection(data), [])
    await confirmInstanceLifecycle(data, appFile, 'saved-instance', 'running', 'second')
    assert.equal(readGatewayProjection(data)[0].business_control.runtime_generation, 'second')
    const configFile = join(data, 'config/business-access.json')
    mkdirSync(join(configFile, '..'), { recursive: true })
    const stale = JSON.stringify({ schemaVersion: 1, enabled: true, agents: [], gateway: {
      host: '127.0.0.1', port: 58081, publicOrigin: 'http://127.0.0.1:58081',
      instances: [{ instanceId: 'saved-instance', agentId: 'demo-agent', identityMode: 'published', accessMode: 'authenticated' }],
    } })
    writeFileSync(configFile, stale)
    const programBefore = process.env.HEP_ROOT
    process.env.HEP_ROOT = root
    try {
      const access = await businessAccess(data)
      assert.equal(access.gateway.instances.length, 1)
      assert.equal(access.gateway.instances[0].accessMode, 'anonymous')
      await updateGatewayRegistration(data, { agentId: 'demo-agent', instanceId: 'saved-instance',
        sourceId: projected.source_id, sourceDigest: projected.business_control.source_digest,
        accessMode: 'anonymous', identityMode: 'development' })
      assert.equal(readFileSync(configFile, 'utf8'), stale)
    } finally {
      if (programBefore === undefined) delete process.env.HEP_ROOT
      else process.env.HEP_ROOT = programBefore
    }
    await saveInstance(data, appFile, { ...input, status: 'creating' })
    await sql`update hep.instances set updated_at = now() - interval '11 minutes'
      where workspace_id = ${workspace} and name = 'sdk-fixture' and deleted_at is null`.execute(app)
    assert.match((await reconcileInstanceRegistrations(data, appFile)).issues[0].reason, /停留在 creating/)
    await deleteInstanceRegistration(data, appFile, 'sdk-fixture')
    const reconciled = await reconcileInstanceRegistrations(data, appFile)
    assert.equal(reconciled.authority, 'postgres')
    assert.deepEqual(reconciled.issues, [])
    renameSync(routeCache, routeCache + '.fixture-archive')
    const missingProjection = dataCommand('reconcile', 'instances')
    assert.equal(missingProjection.status, 1)
    assert.match(missingProjection.json.issues[0].reason, /路由投影与当前 PostgreSQL 登记不同/)
    const refresh = dataCommand('migrate-domain', 'instances', '--refresh-projection')
    assert.equal(refresh.status, 0, refresh.stderr)
    assert.equal(readGatewayProjection(data)[0].business_control.runtime_generation, 'second')
    const scopedAudit = await listWorkspaceAudit(data, appFile)
    for (const event of [['read', 'legacy-read'], ['migrate', preview.source_digest],
      ['migrate', business.source_digest], ['release', 'fixture-restriction']]) {
      assert.ok(scopedAudit.some(row => row.action === event[0] && row.object_id === event[1]))
    }
    for (const action of ['create', 'start', 'stop', 'delete']) {
      assert.ok(scopedAudit.some(row => row.action === action && row.object_kind === 'instance'))
    }
    assert.ok(scopedAudit.every(row => row.id !== 'audit-1' && !Object.hasOwn(row, 'detail')))
    await t.test('外接创建会话用 PostgreSQL 预约、保存结果并禁止不确定请求重复派发',
      { timeout: 20000 }, () => verifyExternalSessionCreate(urlFile, appFile))
    setEnvironment({ root, entries: ['HEP_BUSINESS_CONTROL_PG_ENABLED=true'] })
    const backup = backupDatabase(urlFile, join(root, 'state.dump'), image)
    assert.equal(statSync(backup.archive).mode & 0o777, 0o600)
    assert.match(backup.sha256, /^[a-f0-9]{64}$/)
    await sql.raw('DROP SCHEMA hep CASCADE').execute(admin)
    assert.equal((await inspectStore(urlFile)).state, 'schema_mismatch')
    assert.deepEqual(await restoreAuthoritativePostgres(root, data, urlFile, backup.archive, image), backup)
    assert.equal((await inspectStore(appFile)).state, 'ready')
    assert.equal((await sql`select id from hep.audit_events`.execute(app)).rows.length, scopedAudit.length + 1)
    assert.deepEqual((await reconcileBusinessAuthority(data, appFile)).issues, [])
    assert.deepEqual((await reconcileInstanceRegistrations(data, appFile)).issues, [])
    assert.deepEqual(dataCommand('reconcile', 'audit').json, importedAudit.json)
    const restoredDoctor = dataCommand('doctor')
    assert.equal(restoredDoctor.status, 0, restoredDoctor.stderr || JSON.stringify(restoredDoctor.json))
    assert.equal(restoredDoctor.json.value?.instances.legacy_source, 'absent')
    assert.deepEqual(restoredDoctor.json.value.domains, {
      instances: { authority: 'postgres', status: 'reconciled' },
      business_control: { authority: 'postgres', status: 'reconciled' },
      evaluation: { authority: 'filesystem', status: 'pending' },
      mcp: { authority: 'filesystem', status: 'pending' },
      audit: { authority: 'postgres', status: 'reconciled' },
    })
    appendFileSync(backup.archive, 'changed fixture')
    assert.throws(() => restoreDatabase(urlFile, backup.archive, image), /校验和不一致/)
    const beforeBadRestore = readFileSync(routeCache, 'utf8')
    await assert.rejects(restoreAuthoritativePostgres(root, data, urlFile, backup.archive, image), /校验和不一致/)
    assert.equal(readFileSync(routeCache, 'utf8'), beforeBadRestore)
    await t.test('业务控制迁移保留旧外接记录并校验重放身份',
      { timeout: 30000 }, () => verifyExternalLegacyImport(urlFile, appFile, image))
    await t.test('外接创建及提示共享预约、状态回读和会话绑定',
      { timeout: 20000 }, () => verifyExternalInvocations(urlFile, appFile))
    await t.test('真实外接 RPC、HTTP 和 SSE 使用同一 PostgreSQL 会话权威',
      { timeout: 75000 }, () => verifyExternalRoute(urlFile, appFile, image))
    await t.test('旧已导入未激活的业务控制回执以公开 CLI 对账升级并单独激活',
      { timeout: 40000 }, () => verifyExternalStagedImport(urlFile, appFile, image))
    await t.test('正式切换预检与审计事务复核源摘要、实例代次、备份回执和逐域权威顺序',
      { timeout: 120000 }, () => verifyCutoverCheck({ admin, adminFile: urlFile, appFile, postgresImage: image }))
    await t.test('实例正式切换在事务内校验证据、旧暂存和锁后登记',
      { timeout: 60000 }, () => verifyInstanceCutover({ admin, adminFile: urlFile, appFile, postgresImage: image }))
    await t.test('业务控制正式切换在事务内绑定备份和锁后的运行代次',
      { timeout: 60000 }, () => verifyBusinessControlCutover({ admin, adminFile: urlFile, appFile, postgresImage: image }))
    await t.test('实例换代和删除同步业务会话投影，缓存写失败可按原操作重试', async t => {
      const workspace = 'workspace-session-projection', data = join(root, 'session-projection'), agent = 'fixture-agent'
      mkdirSync(data)
      writeFileSync(join(data, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: workspace }))
      await sql`insert into hep.workspaces (id, root, host) values (${workspace}, ${data}, ${hostname()})`.execute(app)
      await sql`insert into hep.domain_imports (workspace_id, domain, source_digest, row_count, activated_at)
        values (${workspace}, 'instances', ${'1'.repeat(64)}, 0, now()), (${workspace}, 'business-control', ${'2'.repeat(64)}, 0, null)`.execute(app)
      await sql`insert into hep.business_control_epochs (workspace_id, restriction_version) values (${workspace}, 7)`.execute(app)
      const row = (name, generation) => ({ name, asset_root: data, agent_id: agent, profile: 'sdk', route_ready: false,
        business_control: { runtime_generation: generation, source_digest: 'sha256:' + '3'.repeat(64) } })
      const save = (name, gen) => saveInstance(data, appFile, row(name, gen))
      const remove = name => deleteInstanceRegistration(data, appFile, name)
      const joinSession = async (name, gen, id) => {
        const binding = { workspaceId: workspace, agentId: agent, instanceId: name, runtimeGeneration: gen,
          sourceDigest: row(name, gen).business_control.source_digest, sessionId: id, subjectId: 'operator', createdAt: new Date().toISOString() }
        await persistBusinessSessions(data, appFile, binding, [binding])
      }
      const cached = () => readBusinessAuthorityProjection(data)
      await save('staged-fixture', 'one')
      await save('staged-fixture', 'two')
      assert.equal((await remove('staged-fixture')).deleted, true)
      assert.equal(cached(), undefined)
      await sql`update hep.domain_imports set activated_at = now(), external_access_imported = true,
        external_management_imported = true, external_audit_imported = true where workspace_id = ${workspace}
        and domain = 'business-control'`.execute(app)

      const assertCache = async ids => {
        assert.deepEqual(cached().sessions.map(s => s.sessionId), ids)
        assert.equal(cached().restrictionVersion, 7)
        assert.deepEqual((await reconcileBusinessAuthority(data, appFile)).issues, [])
      }
      const rename = fs.renameSync, destination = join(data, '.local/cache/business-control.cache.json')
      async function writeFailure(operation) {
        const fault = t.mock.method(fs, 'renameSync', (from, to) => {
          if (to === destination) throw new Error('合成投影写入失败')
          return rename(from, to)
        })
        syncBuiltinESMExports()
        try { await assert.rejects(operation, /事务已提交.*业务会话投影/) }
        finally { fault.mock.restore(); syncBuiltinESMExports() }
        assert.equal(cached(), undefined)
      }

      await save('stable-fixture', 'one')
      await save('changing-fixture', 'one')
      await joinSession('stable-fixture', 'one', 'stable')
      await joinSession('changing-fixture', 'one', 'old')
      await refreshBusinessProjection(data, appFile)
      await assertCache(['old', 'stable'])
      await writeFailure(() => save('changing-fixture', 'two'))
      await assert.rejects(joinSession('changing-fixture', 'one', 'stale'), /运行代次/)
      await save('changing-fixture', 'two')
      await assertCache(['stable'])
      await joinSession('changing-fixture', 'two', 'new')
      await refreshBusinessProjection(data, appFile)
      await assertCache(['new', 'stable'])
      await assert.rejects(app.transaction().setIsolationLevel('repeatable read').execute(async old => {
        await sql`select restriction_version from hep.business_control_epochs where workspace_id = ${workspace}`.execute(old)
        await save('changing-fixture', 'three')
        // 与业务快照使用同一行级锁；较早的快照此时不能再发布旧会话。
        await sql`select restriction_version from hep.business_control_epochs where workspace_id = ${workspace} for share`.execute(old)
      }), { code: '40001' })
      await assertCache(['stable'])
      await joinSession('changing-fixture', 'three', 'last')
      await refreshBusinessProjection(data, appFile)
      await writeFailure(() => remove('changing-fixture'))
      assert.equal((await remove('changing-fixture')).deleted, false)
      await assertCache(['stable'])
      assert.deepEqual((await sql`select session_id from hep.business_sessions s join hep.instances i on i.id = s.instance_id
        where i.workspace_id = ${workspace} order by session_id`.execute(app)).rows.map(s => s.session_id), ['last', 'new', 'old', 'stable'])
    })
    await app.destroy()
    app = undefined
    await t.test('已验证运行端观察按原事件保存审计，断库保持重试和身份隔离',
      { timeout: 20000 }, () => verifyBusinessPermissionAudit(admin, appFile))
    await t.test('Runtime 审计留存窗口只读核对本机待传、绑定和 PostgreSQL 原事件',
      { timeout: 60_000 }, () => verifyRuntimeAuditBacklog({ admin, appFile }))
    await admin.destroy()
    admin = undefined
    run('stop', container)
    assert.equal((await inspectStore(appFile)).state, 'unreachable')
    const offlineDoctor = dataCommand('doctor')
    assert.equal(offlineDoctor.status, 1, offlineDoctor.stderr)
    assert.equal(offlineDoctor.json.error.code, 'postgres_unavailable')
    for (const domain of ['instances', 'business_control', 'audit']) {
      assert.deepEqual(offlineDoctor.json.domains[domain], { authority: 'unverified', status: 'unavailable' })
    }
    const offlineAudit = dataCommand('reconcile', 'audit')
    assert.equal(offlineAudit.status, 1)
    assert.equal(offlineAudit.json, null)
    renameSync(archivedInstance, savedFile)
    assert.equal(readFileSync(savedFile, 'utf8'), raw)
    const offlinePreview = dataCommand('migrate-domain', 'business-control', '--dry-run')
    assert.equal(offlinePreview.status, 1)
    assert.equal(offlinePreview.json, null)
    await assert.rejects(readInstanceRegistration(root, data, 'saved-instance'))
    assert.equal(readGatewayProjection(data)[0].business_control.runtime_generation, 'second')
  } finally {
    await app?.destroy()
    await admin?.destroy()
    if (created) run('rm', '--force', '-v', container)
    rmSync(root, { recursive: true, force: true })
  }
})
