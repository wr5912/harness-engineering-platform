import { installCatalogFixture } from '../../support/mcp-catalog.mts'
import { overrideProgramRoot } from '../../support/testkit.mts'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs, { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { hostname, tmpdir } from 'node:os'
import { basename, dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import { createStore, databaseUrlFile, inspectStore, migrateStore, readDatabaseUrl, sql } from '@harness-engineering-platform/hep-persistence-postgres/postgres-store'
import { corePostgresPaths, corePostgresResources, initializeCorePostgres, purgeCorePostgres } from '@harness-engineering-platform/hep-deploy/postgres-core'
import { backupDatabase, backupWorkspaceDatabase, restoreDatabase } from '@harness-engineering-platform/hep-deploy/postgres-archive'
import { createPostgresRegistry } from '@harness-engineering-platform/hep-instances/postgres-registry'
import { listInstances } from '@harness-engineering-platform/hep-persistence-postgres/instance-database'
import { readInstanceRegistration } from '@harness-engineering-platform/hep-persistence-postgres/instance-registration'
import { invalidateBusinessAuthorityProjection, readBusinessAuthorityProjection } from '@harness-engineering-platform/hep-business-control/authority-projection'
import { loadBusinessAuthorityStore } from '@harness-engineering-platform/hep-business-control/postgres-authority'
import { gatewayProjectionPath, readGatewayProjection } from '../../../packages/host/hep-instances/contracts/route-projection.ts'
import { activateBusinessControl, importBusinessControl, planBusinessControlImport, reconcileBusinessAuthority }
  from '@harness-engineering-platform/hep-business-control/postgres-maintenance'
import { setEnvironment } from '../../../packages/host/hep-context/contracts/environment.ts'
import { instanceStateRoot, workspaceLocalPath } from '../../../packages/host/hep-context/contracts/paths.ts'
import { businessAccess, updateGatewayRegistration } from '@harness-engineering-platform/hep-instances/gateway-registration'
import { importAudit, listWorkspaceAudit, planAuditImport, recordWorkspaceAudit } from '@harness-engineering-platform/hep-persistence-postgres/audit'
import { restoreAuthoritativePostgres } from '@harness-engineering-platform/hep-deploy/postgres-projections'
import { useNativeScheduleAdmission } from '@harness-engineering-platform/hep-persistence-postgres/native-schedule'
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
import { installRegistryPackages } from '../../support/postgres-program-contracts.mjs'

const image = process.env.HEP_TEST_POSTGRES_IMAGE
const program = fileURLToPath(new URL('../../../', import.meta.url))
const instanceIo = new URL('../../../apps/cli/instance-io.mts', import.meta.url)
const registry = createPostgresRegistry(program)
const { loadBusinessAuthority, persistBusinessRestriction, persistBusinessSessions, refreshBusinessProjection } =
  await loadBusinessAuthorityStore(program)

function sameProjectionPath(path, destination) {
  return typeof path === 'string' && basename(path) === basename(destination) && realpathSync(dirname(path)) === dirname(destination)
}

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
    const command = (...args) => spawnSync(process.execPath, [new URL('../../../apps/cli/hep.mts', import.meta.url).pathname,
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

test('历史三参数实例删除后端拒绝 finish-delete，保留普通 delete', t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-instance-legacy-delete-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const directory = join(root, 'packages/tooling/hep-deploy/platform-support', 'store'), data = join(root, 'data')
  const app = join(root, 'apps', 'cli'), cli = join(app, 'instance-io.mts')
  const calls = join(data, 'delete-calls.jsonl'), legacy = join(directory, 'instance-io-cli.mts')
  mkdirSync(directory, { recursive: true })
  mkdirSync(app, { recursive: true })
  mkdirSync(data)
  symlinkSync(join(program, 'node_modules'), join(root, 'node_modules'), 'dir')
  copyFileSync(instanceIo, cli)
  writeFileSync(legacy, `import { runInstanceIO } from ${JSON.stringify(relative(directory, cli))}\n\nawait runInstanceIO()\n`)
  const configuration = join(root, 'command-configuration'), file = join(configuration, 'fixture-only.url')
  setEnvironment({ root: configuration, entries: ['HEP_DATABASE_URL_FILE=' + file, 'HEP_INSTANCE_PG_ENABLED=true'] })
  writeFileSync(join(directory, 'instances.mts'), `
    import { appendFileSync } from 'node:fs'
    export function deleteInstanceRegistration(dataRoot, urlFile, name) {
      appendFileSync(${JSON.stringify(calls)}, JSON.stringify([dataRoot, urlFile, name]) + '\\n')
      return { deleted: true }
    }
  `)
  const name = 'zz-test-reused-name'
  for (const script of [cli, legacy]) {
    writeFileSync(calls, '')
    const invoke = operation => spawnSync(process.execPath, [script, operation, configuration, data, name],
      { encoding: 'utf8', timeout: 5000 })
    const finish = invoke('finish-delete')
    assert.equal(finish.status, 1, finish.error?.message || finish.stdout)
    assert.equal(finish.stdout, '')
    assert.match(finish.stderr, /公开入口未声明.*postgres-registry/)
    assert.equal(readFileSync(calls, 'utf8'), '')
    const create = invoke('create')
    assert.equal(create.status, 1, create.stdout)
    assert.match(create.stderr, /公开入口未声明.*postgres-registry/)
    const replaceSdk = invoke('replace-sdk')
    assert.equal(replaceSdk.status, 1, replaceSdk.stdout)
    assert.match(replaceSdk.stderr, /公开入口未声明.*postgres-registry/)

    const remove = invoke('delete')
    assert.equal(remove.status, 0, remove.error?.message || remove.stderr)
    assert.deepEqual(JSON.parse(remove.stdout), { deleted: true })
    assert.deepEqual(JSON.parse(readFileSync(calls, 'utf8')), [data, file, name])
  }
})

async function assertStaleBusinessSnapshotRejected(db, workspace, changeGeneration) {
  await assert.rejects(db.transaction().setIsolationLevel('repeatable read').execute(async old => {
    await sql`select restriction_version from hep.business_control_epochs where workspace_id = ${workspace}`.execute(old)
    await changeGeneration()
    // 与 H04 发布业务快照使用相同的共享行锁，旧快照不能覆盖已提交世代的会话投影。
    await sql`select restriction_version from hep.business_control_epochs where workspace_id = ${workspace} for share`.execute(old)
  }), { code: '40001' })
}

async function verifyBusinessRestrictionRollback(t, authority, db, data, file, workspace) {
  const original = { id: randomUUID(), active: true, scope: { workspaceId: workspace }, deniedActions: ['write'], reason: '测试限制' }
  const released = { ...original, active: false }
  assert.equal(await authority.persistBusinessRestriction(data, file, original), 2)
  assert.equal(readBusinessAuthorityProjection(data), undefined)
  assert.equal(await authority.persistBusinessRestriction(data, file, released, original), 3)
  const snapshot = await authority.loadBusinessAuthority(data, file, true)
  assert.equal(snapshot.restrictionVersion, 3)
  assert.deepEqual(snapshot.restrictions, [released])
  await assert.rejects(authority.persistBusinessRestriction(data, file, released, original), /限制已变化/)
  assert.deepEqual(readBusinessAuthorityProjection(data), snapshot)

  const destination = workspaceLocalPath(data, 'platform-service', 'business-control.cache.json'), unlink = fs.rmSync
  const fault = t.mock.method(fs, 'rmSync', (path, options) => {
    unlink(path, options)
    if (path === destination) throw new Error('投影已失效，模拟提交前中断')
  })
  syncBuiltinESMExports()
  try { await assert.rejects(authority.persistBusinessRestriction(data, file, original, released), /投影已失效/) }
  finally { fault.mock.restore(); syncBuiltinESMExports() }
  assert.equal(readBusinessAuthorityProjection(data), undefined)
  assert.deepEqual(await authority.loadBusinessAuthority(data, file), snapshot)
  const audits = await sql`select count(*)::int as count from hep.audit_events
    where object_kind = 'business-restriction' and object_id = ${original.id}`.execute(db)
  assert.equal(audits.rows[0].count, 2)
  await authority.refreshBusinessProjection(data, file)
  assert.deepEqual(readBusinessAuthorityProjection(data), snapshot)
}

async function verifyFirstSdkRegistration(data, file, cli, configuration, db) {
  const name = 'zz-test-sdk-enrollment'
  const initial = subject => ({ name, asset_root: data, agent_id: 'zz-test-example', profile: 'sdk', status: 'stopped',
    business_control: { sdk_machine_subject_id: subject }, sdk_registration_pending: true })
  const create = (record, destination = name) => spawnSync(process.execPath, [cli, 'create', configuration, data, destination], {
    encoding: 'utf8', input: JSON.stringify(record), timeout: 10_000,
  })
  const mismatch = create(initial('wrong-name'), 'zz-test-different')
  assert.equal(mismatch.status, 1, mismatch.stderr)
  assert.match(mismatch.stderr, /实例名称与登记内容不一致/)
  const subjects = ['first-machine', 'second-machine']
  const attempts = await Promise.allSettled(subjects.map(subject => registry.createInstance(data, file, initial(subject))))
  const winner = attempts.findIndex(attempt => attempt.status === 'fulfilled')
  assert.notEqual(winner, -1)
  assert.equal(attempts[1 - winner].status, 'rejected')
  assert.match(attempts[1 - winner].reason.message, /同名实例已经登记/)
  const original = { id: attempts[winner].value.id, payload: initial(subjects[winner]) }
  const duplicate = create(initial('attempted-replacement'))
  assert.equal(duplicate.status, 1, duplicate.stderr)
  assert.match(duplicate.stderr, /同名实例已经登记/)
  assert.deepEqual(await listInstances(data, file, name), [original])
  const { rows } = await sql`select kind from hep.instance_events where instance_id = ${original.id}`.execute(db)
  assert.deepEqual(rows.map(row => row.kind), ['registration_saved'])
  const fresh = create({ ...initial('separate-machine'), name: 'zz-test-different' }, 'zz-test-different')
  assert.equal(fresh.status, 0, fresh.error?.message || fresh.stderr)
  assert.equal((await listInstances(data, file, 'zz-test-different'))[0].id, JSON.parse(fresh.stdout).id)
}

async function verifySdkRebinding(data, workspace, file, cli, configuration, db) {
  const name = 'zz-test-sdk-rebind', providerRevision = suffix => 'sha256:' + suffix.repeat(64)
  const original = { name, asset_root: data, workspace_id: workspace, agent_id: 'zz-test-example',
    profile: 'sdk', status: 'completed', instance_id: 'sdk-rebind-instance', sdk_operation_id: 'sdk-run-before-rebind',
    home_directory: join(instanceStateRoot(data), name, 'dsh-home'), last_session_id: 'sdk-session-preserved',
    business_control: { access_mode: 'authenticated', identity_mode: 'published', sdk_machine_subject_id: 'sdk-machine',
      runtime_generation: 'sdk-run-before-rebind', provider_bindings: { authentication: 'sdk-auth', identityTrust: 'sdk-trust' },
      sdk_provider_binding_revision: providerRevision('a') } }
  const replacement = (suffix, authorizer, base = original) => {
    const { sdk_operation_id, business_control, ...instance } = base
    const { runtime_generation, ...control } = business_control
    return { ...instance, business_control: { ...control, provider_bindings: { ...control.provider_bindings, accessAuthorization: authorizer },
      sdk_provider_binding_revision: providerRevision(suffix) } }
  }
  const invoke = (expected, next) => spawnSync(process.execPath, [cli, 'replace-sdk', configuration, data, name], {
    encoding: 'utf8', input: JSON.stringify({ expected, replacement: next }), timeout: 10_000,
  })
  const proposed = replacement('b', 'sdk-policy-second')
  const absent = invoke(original, proposed)
  assert.equal(absent.status, 1, absent.stderr)
  assert.match(absent.stderr, /登记已变化或已删除/)
  assert.deepEqual(await listInstances(data, file, name), [])
  const { id } = await registry.createInstance(data, file, original)
  const latest = { ...original, last_session_id: 'sdk-session-updated-in-same-generation' }
  await registry.saveInstance(data, file, latest, original.sdk_operation_id)
  const changed = invoke(original, proposed)
  assert.equal(changed.status, 1, changed.stderr)
  assert.match(changed.stderr, /登记已变化或已删除/)
  assert.deepEqual(await listInstances(data, file, name), [{ id, payload: latest }])

  const rebound = [replacement('b', 'sdk-policy-second', latest), replacement('c', 'sdk-policy-third', latest)]
  const projectionBefore = readGatewayProjection(data)
  const attempts = await Promise.allSettled(rebound.map(payload => registry.replaceSdkInstance(data, file, name, latest, payload)))
  const winner = attempts.findIndex(attempt => attempt.status === 'fulfilled')
  assert.notEqual(winner, -1)
  assert.deepEqual(attempts[winner].value, { id })
  assert.equal(attempts[1 - winner].status, 'rejected')
  assert.match(attempts[1 - winner].reason.message, /登记已变化或已删除/)
  const previous = rebound[winner]
  const invalid = invoke(previous, { ...rebound[1 - winner], home_directory: '/tmp/other-sdk-home' })
  assert.equal(invalid.status, 1, invalid.stderr)
  assert.match(invalid.stderr, /只能替换提供方绑定/)
  const success = invoke(previous, rebound[1 - winner])
  assert.equal(success.status, 0, success.error?.message || success.stderr)
  assert.deepEqual(JSON.parse(success.stdout), { id })
  const active = rebound[1 - winner]
  assert.deepEqual(await listInstances(data, file, name), [{ id, payload: active }])
  assert.deepEqual(readGatewayProjection(data), projectionBefore)
  const { rows } = await sql`select action from hep.audit_events where object_id = ${id}
    and action = 'provider-rebind'`.execute(db)
  assert.equal(rows.length, 2)
  assert.deepEqual(await registry.deleteInstanceRegistration(data, file, name), { deleted: true })
  const stale = invoke(active, previous)
  assert.equal(stale.status, 1, stale.stderr)
  assert.match(stale.stderr, /登记已变化或已删除/)
  assert.deepEqual(await listInstances(data, file, name), [])
}

test('实例登记事务回滚、提交后路由恢复及同名新实例保护', { timeout: 90_000 }, async t => {
  const selectedImage = image ?? 'postgres:17-alpine'
  if (spawnSync('docker', ['image', 'inspect', selectedImage], { stdio: 'ignore' }).status !== 0) {
    return t.skip('本机缺少用于隔离验收的 PostgreSQL 镜像')
  }
  const root = mkdtempSync(join(tmpdir(), 'hep-instance-mutation-')), data = join(root, 'data')
  const workspace = 'workspace-zz-test-' + randomUUID()
  mkdirSync(data)
  writeFileSync(join(data, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: workspace }))
  const local = corePostgresPaths(data), file = local.appUrlFile
  t.diagnostic(JSON.stringify({ workspace, project: local.project, image: selectedImage }))
  let db, admin
  t.after(async () => {
    try {
      await db?.destroy()
      await admin?.destroy()
      purgeCorePostgres(local, selectedImage)
      assert.deepEqual(corePostgresResources(local), { containers: [], volumes: [] })
    } finally { rmSync(root, { force: true, recursive: true }) }
  })
  setEnvironment({ root, entries: ['HEP_DATABASE_URL_FILE=' + file, 'HEP_INSTANCE_PG_ENABLED=true', 'HEP_BUSINESS_CONTROL_PG_ENABLED=true'] })
  assert.equal(databaseUrlFile(root), file)
  assert.equal((await initializeCorePostgres(root, data, selectedImage)).status.state, 'ready')
  db = createStore(readDatabaseUrl(file))
  admin = createStore(readDatabaseUrl(local.adminUrlFile))
  await sql`insert into hep.workspaces (id, root, host) values (${workspace}, ${data}, ${hostname()})`.execute(db)
  await sql`insert into hep.domain_imports (workspace_id, domain, source_digest, row_count, activated_at)
    values (${workspace}, 'instances', ${'1'.repeat(64)}, 0, now())`.execute(db)

  await sql`insert into hep.domain_imports (workspace_id, domain, source_digest, row_count, activated_at,
    external_access_imported, external_management_imported, external_audit_imported)
    values (${workspace}, 'business-control', ${'2'.repeat(64)}, 0, now(), true, true, true)`.execute(db)
  await sql`insert into hep.business_control_epochs (workspace_id, restriction_version) values (${workspace}, 1)`.execute(db)
  const authority = await loadBusinessAuthorityStore(program)
  const name = 'zz-test-instance', cache = gatewayProjectionPath(data)
  const record = generation => ({ name, asset_root: data, agent_id: 'zz-test-example', profile: 'web', port: 18001,
    status: 'running', route_ready: true, source_id: 'business:zz-test-example', workspace_id: workspace,
    web_base_path: `/agents/zz-test-example/instances/${name}/`,
    business_control: { origin: 'http://127.0.0.1:18001', access_mode: 'anonymous', identity_mode: 'development',
      runtime_generation: generation, source_digest: 'sha256:' + '2'.repeat(64) } })
  const save = generation => registry.saveInstance(data, file, record(generation))
  const current = async () => (await sql`select i.id, i.payload->'business_control'->>'runtime_generation' as generation, i.status,
    (select count(*)::int from hep.instance_events e where e.instance_id = i.id) as events,
    (select count(*)::int from hep.audit_events a where a.object_id = i.id) as audits
    from hep.instances i where i.workspace_id = ${workspace} and i.name = ${name} and i.deleted_at is null`.execute(db)).rows[0]
  async function failCacheWrite(method, pathIndex, mutation, expected) {
    const original = fs[method]
    const failure = t.mock.method(fs, method, (...args) => {
      if (sameProjectionPath(args[pathIndex], cache)) throw new Error('合成路由文件操作失败')
      return original(...args)
    })
    syncBuiltinESMExports()
    try { await assert.rejects(mutation, expected) }
    finally { failure.mock.restore(); syncBuiltinESMExports() }
  }

  const first = await save('one'), original = await current()
  assert.equal(original.id, first.id)
  const session = { workspaceId: workspace, agentId: 'zz-test-example', instanceId: name, runtimeGeneration: 'one',
    sourceDigest: 'sha256:' + '2'.repeat(64), sessionId: 'prior-session', subjectId: 'operator', createdAt: new Date().toISOString() }
  await authority.persistBusinessSessions(data, file, session, [session])
  await authority.refreshBusinessProjection(data, file)
  await verifyBusinessRestrictionRollback(t, authority, db, data, file, workspace)
  await sql`create role hep_test_restore_acl nologin`.execute(admin)
  await sql`grant usage on schema hep to hep_test_restore_acl`.execute(admin)
  const backup = backupDatabase(local.adminUrlFile, join(root, 'generation-one.dump'), selectedImage)
  await sql`revoke usage on schema hep from hep_test_restore_acl`.execute(admin)
  await sql`drop role hep_test_restore_acl`.execute(admin)
  for (const mutation of [() => save('two'), () => registry.confirmInstanceLifecycle(data, file, name, 'stopped', 'one'),
    () => registry.deleteInstanceRegistration(data, file, name)]) {
    await failCacheWrite('rmSync', 0, mutation, /合成路由文件操作失败/)
    assert.deepEqual(await current(), original)
    assert.equal(readGatewayProjection(data)[0].business_control.runtime_generation, 'one')
    assert.deepEqual(readBusinessAuthorityProjection(data).sessions.map(item => item.sessionId), [session.sessionId])
  }

  await assertStaleBusinessSnapshotRejected(db, workspace, () =>
    failCacheWrite('renameSync', 1, () => save('two'), /事务已提交.*网关路由/))
  assert.deepEqual(await current(), { ...original, generation: 'two', events: original.events + 1 })
  assert.deepEqual(readGatewayProjection(data), [])
  await assert.rejects(registry.confirmInstanceLifecycle(data, file, name, 'stopped', 'one'), /登记已变化/)
  await assert.rejects(authority.persistBusinessSessions(data, file, session, [session]), /运行代次/)
  assert.deepEqual(readBusinessAuthorityProjection(data).sessions, [])
  await registry.refreshInstanceGatewayProjection(data, file)
  assert.equal(readGatewayProjection(data)[0].business_control.runtime_generation, 'two')

  assert.deepEqual(await registry.deleteInstanceRegistration(data, file, name), { deleted: true })
  const finishThroughCli = () => spawnSync(process.execPath, [fileURLToPath(instanceIo),
    'finish-delete', root, data, name], { encoding: 'utf8', timeout: 10_000 })
  const finished = finishThroughCli()
  assert.equal(finished.status, 0, finished.error?.message || finished.stderr)
  assert.deepEqual(JSON.parse(finished.stdout), { deleted: false })
  const replacement = await save('three'), beforeFinish = await current()
  assert.notEqual(replacement.id, first.id)
  assert.equal(beforeFinish.id, replacement.id)
  const staleFinish = finishThroughCli()
  assert.equal(staleFinish.status, 1, staleFinish.stdout)
  assert.match(staleFinish.stderr, /同名实例已重新登记/)
  assert.deepEqual(await current(), beforeFinish)
  assert.equal(readGatewayProjection(data)[0].business_control.runtime_generation, 'three')

  const selectedApp = join(root, 'apps', 'cli'), called = join(root, 'authority-refresh.json')
  mkdirSync(selectedApp, { recursive: true })
  installRegistryPackages(root, called)
  symlinkSync(join(program, 'node_modules'), join(root, 'node_modules'), 'dir')
  const selectedCli = join(selectedApp, 'instance-io.mts')
  copyFileSync(instanceIo, selectedCli)
  const config = join(root, 'command-configuration')
  setEnvironment({ root: config, entries: ['HEP_DATABASE_URL_FILE=' + file, 'HEP_INSTANCE_PG_ENABLED=true'] })
  await verifyFirstSdkRegistration(data, file, selectedCli, config, db)
  await verifySdkRebinding(data, workspace, file, selectedCli, config, db)
  const write = spawnSync(process.execPath, [selectedCli, 'write', config, data], {
    encoding: 'utf8', input: JSON.stringify(record('four')), timeout: 10_000,
  })
  assert.equal(write.status, 0, write.error?.message || write.stderr)
  assert.deepEqual(JSON.parse(write.stdout), replacement)
  assert.deepEqual(JSON.parse(readFileSync(called, 'utf8')), [data, file, workspace])
  assert.deepEqual(readBusinessAuthorityProjection(data).sessions, [])

  const gatewayInput = { agentId: 'zz-test-example', instanceId: name, sourceId: 'business:zz-test-example',
    sourceDigest: record('four').business_control.source_digest, accessMode: 'anonymous', identityMode: 'development' }
  const gatewayFile = join(data, 'config/business-access.json')
  mkdirSync(join(data, 'config'), { recursive: true })
  const stored = JSON.stringify({ schemaVersion: 1, enabled: true, agents: [], gateway: {
    host: '127.0.0.1', port: 58081, publicOrigin: 'http://127.0.0.1:58081', instances: [],
  } })
  writeFileSync(gatewayFile, stored)
  const restoreProgram = overrideProgramRoot(root)
  try {
    assert.equal((await businessAccess(data)).gateway.instances[0].sourceDigest, gatewayInput.sourceDigest)
    let applied = 0
    const apply = async () => { applied++ }
    await updateGatewayRegistration(data, gatewayInput, false, undefined, apply)
    await assert.rejects(updateGatewayRegistration(data, { ...gatewayInput, agentId: 'wrong-agent' }, false, undefined, apply), /同名实例/)
    await assert.rejects(updateGatewayRegistration(data, gatewayInput, false, undefined, apply, AbortSignal.abort()), { name: 'AbortError' })
    assert.equal(applied, 1)
    assert.equal(readFileSync(gatewayFile, 'utf8'), stored)
    assert.equal(readGatewayProjection(data)[0].business_control.runtime_generation, 'four')
  } finally { restoreProgram() }

  const beforeRestore = await current()
  assert.throws(() => restoreDatabase(local.adminUrlFile, backup.archive, selectedImage, undefined, true), /SQLSTATE 42704/)
  assert.deepEqual(await current(), beforeRestore)
  assert.equal(readGatewayProjection(data)[0].business_control.runtime_generation, 'four')
  await sql`create role hep_test_restore_acl nologin`.execute(admin)
  assert.deepEqual(await restoreAuthoritativePostgres(root, data, local.adminUrlFile, backup.archive, selectedImage, true), backup)
  assert.deepEqual(await current(), original)
  assert.equal(readGatewayProjection(data)[0].business_control.runtime_generation, 'one')
  const restored = readBusinessAuthorityProjection(data)
  assert.deepEqual(restored.sessions.map(item => item.sessionId), [session.sessionId])
  invalidateBusinessAuthorityProjection(data)
  assert.equal(readBusinessAuthorityProjection(data), undefined)
  const refreshed = spawnSync(join(program, 'packages/tooling/hep-deploy/platform-support/hep'), ['data', 'migrate-domain', 'business-control',
    '--refresh-projection', '--root', root, '--data-root', data, '--url-file', file, '--json'], {
    cwd: program, encoding: 'utf8', timeout: 15000,
  })
  assert.equal(refreshed.status, 0, refreshed.error?.message || refreshed.stderr)
  assert.deepEqual(JSON.parse(refreshed.stdout), { status: 'projected', sessions: 1, restrictions: 1 })
  assert.deepEqual(readBusinessAuthorityProjection(data), restored)
})

test('PostgreSQL 迁移、并发端口约束、审计授权和停库降级', { skip: !image }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-store-'))
  const { activateInstanceDatabase, confirmInstanceLifecycle, deleteInstanceRegistration,
    importInstances, planInstanceImport, reconcileInstanceRegistrations, saveInstance } = registry
  const container = 'hep-store-test-' + process.pid + '-' + Date.now()
  const network = container + '-network'
  const run = (...args) => {
    const result = spawnSync('docker', args, { encoding: 'utf8', timeout: 20000 })
    assert.equal(result.status, 0, result.stderr)
    return result.stdout.trim()
  }
  const fixture = 'test-local-only'
  let app
  let admin
  let created = false
  let networkCreated = false
  try {
    run('network', 'create', '--label', 'io.hep.retention=ephemeral', network)
    networkCreated = true
    run('create', '--pull', 'never', '--name', container, '--network', network, '-p', '127.0.0.1::5432',
      '--label', 'io.hep.retention=ephemeral', '-e', 'POSTGRES_PASSWORD=' + fixture, image)
    created = true
    run('start', container)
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
      const result = spawnSync(process.execPath, [new URL('../../../apps/cli/hep.mts', import.meta.url).pathname, 'data',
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
    const businessPath = join(data, '.hep/state/business-control/state.json')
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
    const released = { ...prior, active: false }
    const releasedVersion = await persistBusinessRestriction(data, appFile, released, prior)
    assert.equal(releasedVersion, 16)
    await assert.rejects(persistBusinessRestriction(data, appFile, prior, prior), /限制已变化/)
    const session = authority.sessions[0]
    await t.test('原生投递仅接受当前权限、实例代次和可信回执', async () => {
      const taskId = 'schedule-e66e81f0-2708-4d33-8d12-e7a30c61e122'
      const ruleDigest = 'a'.repeat(64)
      const start = Date.now()
      const at = milliseconds => new Date(start + milliseconds).toISOString()
      const request = (occurrence, next, messageId) => ({ kind: 'admit', taskId, ruleDigest,
        occurrenceAt: at(occurrence), deliveredAt: at(occurrence + 10), revision: at(occurrence + 10), nextAt: at(next), messageId })
      let restrictionVersion = releasedVersion
      const admission = (value, owner = session.subjectId, target = session.sessionId, binding = session) =>
        useNativeScheduleAdmission(data, appFile, binding, target, owner, restrictionVersion, value)
      const register = { kind: 'register', taskId, revision: at(0), nextAt: at(100), ruleDigest }
      assert.equal(await admission(register), true)
      const first = request(100, 200, 'first')
      let pending
      const revoked = { ...prior, deniedActions: ['session:prompt'] }
      const blockedOnRevocation = await app.transaction().execute(async transaction => {
        const { rows: [{ pid }] } = await sql`update hep.business_control_epochs
          set restriction_version = restriction_version + 1 where workspace_id = ${workspace}
          returning pg_backend_pid() as pid`.execute(transaction)
        await sql`update hep.restrictions set resolved_at = null, payload = ${JSON.stringify(revoked)}::jsonb
          where workspace_id = ${workspace} and id = ${revoked.id}`.execute(transaction)
        pending = admission(first)
        const deadline = Date.now() + 3000
        while (Date.now() < deadline) {
          const { rows: [{ waiting }] } = await sql`select exists (
            select 1 from pg_stat_activity where ${pid} = any(pg_blocking_pids(pid))) as waiting`.execute(admin)
          if (waiting) return true
          await wait(20)
        }
        return false
      })
      assert.equal(await pending, false)
      assert.equal(blockedOnRevocation, true)
      assert.equal(await admission({ kind: 'check' }), false)
      assert.equal(await admission({ ...register, kind: 'lookup' }), false)
      restrictionVersion = await persistBusinessRestriction(data, appFile, released, revoked)

      const setGeneration = generation => sql`update hep.instances
        set payload = jsonb_set(payload, '{business_control,runtime_generation}', to_jsonb(${generation}::text))
        where workspace_id = ${workspace} and name = ${session.instanceId}`.execute(app)
      await setGeneration('next-generation')
      assert.equal(await admission(first), false)
      await setGeneration(session.runtimeGeneration)
      assert.equal(await admission(first, session.subjectId, session.sessionId, { ...session, sourceDigest: 'sha256:' + 'c'.repeat(64) }), false)
      assert.equal(await admission(first), true)
      const resumed = request(400, 500, 'resumed')
      assert.equal(await admission(resumed, 'different-owner'), false)
      assert.equal(await admission(resumed, session.subjectId, 'different-session'), false)
      assert.equal(await admission(resumed, session.subjectId, session.sessionId, { ...session, runtimeGeneration: 'different-generation' }), false)
      assert.equal(await admission({ ...resumed, ruleDigest: 'b'.repeat(64) }), false)
      assert.deepEqual((await Promise.all([admission(resumed), admission(resumed)])).sort(), [false, true])
      assert.equal(await admission(request(300, 400, 'missed')), false)
      assert.equal(await admission(request(450, 600, 'native-before-observed-next')), false)
      const registered = { taskId, ruleDigest, revision: at(0), nextAt: at(100) }
      assert.equal(await admission({ ...registered, kind: 'lookup' }), true)
      assert.equal(await admission({ ...registered, kind: 'lookup', nextAt: at(500) }), false)
      const mutation = { ...registered, mutationId: 'e66e81f0-2708-4d33-8d12-e7a30c61e125' }
      assert.equal(await admission({ ...mutation, kind: 'fence', revision: resumed.revision }), true)
      assert.equal(await admission({ ...registered, kind: 'lookup' }), false)
      assert.equal(await admission({ ...mutation, kind: 'restore', revision: resumed.revision }), true)
      await wait(15)
      assert.equal(await admission(request(500, 600, 'next')), true)
      assert.equal(await admission(resumed), false)

      const secondTask = 'schedule-e66e81f0-2708-4d33-8d12-e7a30c61e123'
      const thirdTask = 'schedule-e66e81f0-2708-4d33-8d12-e7a30c61e124'
      for (const batchTask of [secondTask, thirdTask]) {
        assert.equal(await admission({ kind: 'register', taskId: batchTask, revision: at(0), nextAt: at(100), ruleDigest }), true)
      }
      const occurrence = (taskId, digest = ruleDigest) => ({
        taskId, ruleDigest: digest, occurrenceAt: at(100), deliveredAt: at(110), revision: at(110), nextAt: at(300),
      })
      const batch = { kind: 'admit-batch', messageId: 'batch', occurrences: [occurrence(secondTask), occurrence(thirdTask)] }
      assert.equal(await admission({ ...batch, occurrences: [occurrence(secondTask), occurrence(thirdTask, 'b'.repeat(64))] }), false)
      assert.deepEqual((await Promise.all([admission(batch), admission(batch)])).sort(), [false, true])
      const observed = await sql`select task_id from hep.native_schedule_occurrences where message_id = 'batch' order by task_id`.execute(app)
      assert.deepEqual(observed.rows.map(row => row.task_id), [secondTask, thirdTask])
      assert.equal(await admission({ ...request(230, 300, 'batch'), taskId: secondTask }), false)
      const withoutMessage = sql`insert into hep.native_schedule_occurrences
        (workspace_id, instance_id, runtime_generation, task_id, message_id, scheduled_at)
        values (${session.workspaceId}, ${session.instanceId}, ${session.runtimeGeneration}, ${secondTask}, 'unreserved-message', ${at(300)}::timestamptz)
        on conflict do nothing returning task_id`.execute(app)
      await assert.rejects(withoutMessage, { code: '23503' })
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
    const legacyState = JSON.parse(before)
    writeFileSync(businessPath, JSON.stringify({ ...legacyState, restrictionVersion: 99 }, null, 2) + '\n')
    assert.notEqual(planAuditImport(data).source_digest, auditPreview.source_digest)
    assert.deepEqual(dataCommand('reconcile', 'audit').json, importedAudit.json)
    assert.equal(dataCommand('doctor').status, 0)
    const changedEvents = [{ ...legacyState.events[0], outcome: 'changed-source' }]
    const addedEvents = [...legacyState.events, { ...legacyState.events[0], id: 'additional-legacy-event' }]
    for (const events of [changedEvents, addedEvents, []]) {
      writeFileSync(businessPath, JSON.stringify({ ...legacyState, events }))
      const changedSource = dataCommand('doctor')
      assert.equal(changedSource.status, 1)
      assert.equal(changedSource.json.error.code, 'audit_reconcile_failed')
      assert.deepEqual(changedSource.json.audit.issues.map(issue => issue.code), ['audit_source_changed'])
      assert.deepEqual(changedSource.json.domains.audit, { authority: 'postgres', status: 'discrepancy' })
    }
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
    mkdirSync(join(root, 'packages/tooling/hep-deploy/platform-support', 'store'), { recursive: true })
    installRegistryPackages(root)
    writeFileSync(join(root, 'packages/tooling/hep-deploy/platform-support', 'store', 'business-control.mts'), "throw new Error('当前程序根不应选择历史业务权威入口')\n")
    assert.equal((await readInstanceRegistration(root, data, 'saved-instance')).status, 'running')
    const duplicatePort = spawnSync(process.execPath, [fileURLToPath(instanceIo), 'write', root, data], {
      input: JSON.stringify({ ...JSON.parse(raw), name: 'competing-port' }), encoding: 'utf8',
    })
    assert.equal(duplicatePort.status, 73, duplicatePort.stderr)
    const projected = { ...JSON.parse(raw), source_id: 'business:demo-agent',
      web_base_path: '/agents/demo-agent/instances/saved-instance/', business_control: {
      origin: 'http://127.0.0.1:18001', runtime_generation: 'first', source_digest: 'sha256:' + 'a'.repeat(64),
      access_mode: 'anonymous', identity_mode: 'development', private_fixture: 'excluded',
    } }
    await saveInstance(data, appFile, projected)
    const routeCache = gatewayProjectionPath(data)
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
    await assert.rejects(confirmInstanceLifecycle(data, appFile, 'saved-instance', 'creating'), /无效的实例生命周期回执/)
    await assert.rejects(confirmInstanceLifecycle(data, appFile, 'saved-instance', 'creating', 'first'), /登记已变化/)
    await confirmInstanceLifecycle(data, appFile, 'saved-instance', 'creating', 'second')
    assert.deepEqual(readGatewayProjection(data), [])
    const hidden = await readInstanceRegistration(root, data, 'saved-instance')
    assert.equal(hidden.status, 'creating')
    assert.equal(hidden.route_ready, false)
    await confirmInstanceLifecycle(data, appFile, 'saved-instance', 'running', 'second')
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
      const rename = fs.renameSync, destination = workspaceLocalPath(data, 'platform-service', 'business-control.cache.json')
      async function writeFailure(operation) {
        const fault = t.mock.method(fs, 'renameSync', (from, to) => {
          if (sameProjectionPath(to, destination)) throw new Error('合成投影写入失败')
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
      await assertStaleBusinessSnapshotRejected(app, workspace, () => save('changing-fixture', 'three'))
      await assertCache(['stable'])
      await joinSession('changing-fixture', 'three', 'last')
      await refreshBusinessProjection(data, appFile)
      await writeFailure(() => remove('changing-fixture'))
      const finish = name => deleteInstanceRegistration(data, appFile, name, { alreadyCommitted: true })
      assert.deepEqual(await finish('changing-fixture'), { deleted: false })
      await assertCache(['stable'])
      await assert.rejects(finish('stable-fixture'), /同名实例已重新登记/)
      assert.equal((await listInstances(data, appFile, 'stable-fixture')).length, 1)
      const sessionRouteCache = gatewayProjectionPath(data)
      rmSync(sessionRouteCache, { force: true })
      assert.deepEqual(await finish('changing-fixture'), { deleted: false })
      assert.equal(JSON.parse(readFileSync(sessionRouteCache, 'utf8')).cache, true)
      const deleted = await sql`select count(*)::integer as count from hep.instance_events e join hep.instances i on i.id = e.instance_id
        where i.workspace_id = ${workspace} and i.name = 'changing-fixture' and e.kind = 'registration_deleted'`.execute(app)
      assert.equal(deleted.rows[0].count, 1)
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
    try {
      await app?.destroy()
      await admin?.destroy()
      if (created) run('rm', '--force', '-v', container)
    } finally {
      try { if (networkCreated) run('network', 'rm', network) }
      finally { rmSync(root, { recursive: true, force: true }) }
    }
  }
})
