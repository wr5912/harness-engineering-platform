import assert from 'node:assert/strict'
import { execFile, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as wait } from 'node:timers/promises'
import test from 'node:test'
import { setEnvironment } from '../../../packages/host/hep-context/contracts/environment.ts'
import { corePostgresPaths, corePostgresResources, initializeCorePostgres, purgeCorePostgres } from '@harness-engineering-platform/hep-deploy/postgres-core'
import { createStore, databaseUrlFile, readDatabaseUrl } from '@harness-engineering-platform/hep-persistence-postgres/postgres-store'
import { gatewayProjectionPath, readGatewayProjection } from '../../../packages/host/hep-instances/contracts/route-projection.ts'

const { sql } = createRequire(new URL('../../../packages/tooling/hep-deploy/platform-support/plugin/package.json', import.meta.url))('kysely')
const cli = fileURLToPath(new URL('../../../apps/cli/hep.mts', import.meta.url))
const instanceIo = fileURLToPath(new URL('../../../apps/cli/instance-io.mts', import.meta.url))

function verifyEvaluationAssetLoad(configuration, data, workspace) {
  const name = 'zz-test-evaluation-receipt', instanceId = 'a'.repeat(32), generation = 'web-generation'
  const registration = { name, asset_root: data, workspace_id: workspace, agent_id: 'fixture-agent', profile: 'web',
    source_id: 'business:fixture-agent', instance_id: instanceId, purpose: 'eval', status: 'running', port: 18221,
    route_ready: true, web_base_path: '/evaluation/', business_control: {
      origin: 'http://127.0.0.1:18221', runtime_generation: generation, source_digest: 'sha256:' + '2'.repeat(64),
      access_mode: 'anonymous', identity_mode: 'development',
    } }
  const receipt = { source_id: registration.source_id, loaded_at: '2026-12-16T00:00:00.000Z' }
  const invoke = (command, input, ...extra) => spawnSync(process.execPath, [instanceIo, command, configuration, data, name, ...extra],
    { input: input && JSON.stringify(input), encoding: 'utf8', timeout: 10_000 })
  const created = invoke('create', registration)
  assert.equal(created.status, 0, created.error?.message || created.stderr)
  const projection = readGatewayProjection(data)
  for (const [id, version] of [[instanceId, 'previous-generation'], ['b'.repeat(32), generation]]) {
    const stale = invoke('record-evaluation-asset-load', { instanceId: id, receipt }, version)
    assert.equal(stale.status, 1, stale.stdout || stale.error?.message)
    assert.match(stale.stderr, /登记或运行代次已变化/)
  }
  const stored = invoke('record-evaluation-asset-load', { instanceId, receipt }, generation)
  assert.equal(stored.status, 0, stored.error?.message || stored.stderr)
  assert.deepEqual(JSON.parse(stored.stdout), { recorded: true })
  const current = invoke('read')
  assert.equal(current.status, 0, current.error?.message || current.stderr)
  assert.deepEqual(JSON.parse(current.stdout), { ...registration, asset_load: receipt })
  assert.deepEqual(readGatewayProjection(data), projection)
}

export async function verifyInstanceCutover({ admin, adminFile, appFile, postgresImage }) {
  const root = mkdtempSync(join(tmpdir(), 'hep-instance-cutover-'))
  try {
    const workspace = (suffix, port, id = 'workspace-' + basename(root) + '-' + suffix) => {
      const data = join(root, suffix)
      const instances = join(data, '.hep/state/instances')
      const name = 'fixture-' + suffix
      mkdirSync(join(instances, name), { recursive: true })
      writeFileSync(join(data, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id }))
      writeFileSync(join(instances, name, 'instance.json'), JSON.stringify({
        name, asset_root: data, workspace_id: id, agent_id: 'fixture-agent', port, status: 'stopped',
      }))
      return { data, id, instances, name }
    }
    const options = ws => ({ encoding: 'utf8', timeout: 15000,
      env: { ...process.env, HEP_ROOT: root, HARNESS_INSTANCE_STATE_ROOT: ws.instances } })
    const cliArgs = (ws, ...args) => [cli, ...args, '--data-root', ws.data, '--json']
    const invoke = (ws, ...args) => spawnSync(process.execPath, cliArgs(ws, ...args), options(ws))
    const success = result => {
      assert.equal(result.status, 0, result.error?.message || result.stderr)
      return JSON.parse(result.stdout)
    }
    const blocked = (result, pattern) => {
      assert.equal(result.status, 1, result.stdout || result.error?.message)
      assert.match(result.stderr, pattern)
    }
    const migration = (ws, ...args) => invoke(ws, 'data', 'migrate-domain', 'instances', ...args)
    const backup = (ws, file) => success(invoke(ws, 'db', 'backup', '--file', join(root, file),
      '--url-file', adminFile, '--postgres-image', postgresImage))
    const preview = ws => success(migration(ws, '--dry-run')).source_digest
    const approvalArgs = (phase, digest, archive) => [phase, '--source-digest', digest,
      '--url-file', appFile, ...(archive ? ['--backup-file', archive] : [])]
    const change = (ws, ...args) => migration(ws, ...approvalArgs(...args))
    const state = async ws => (await sql`select
      exists(select 1 from hep.workspaces where id = ${ws.id}) as registered,
      (select count(*)::int from hep.instances where workspace_id = ${ws.id}) as instances,
      (select activated_at is not null from hep.domain_imports where workspace_id = ${ws.id} and domain = 'instances') as active`.execute(admin)).rows[0]
    const migrationEvents = async ws => (await sql`select outcome, detail->>'backup_sha256' as sha, detail->>'backup_audit_id' as backup
      from hep.audit_events where detail->>'workspaceId' = ${ws.id} and action = 'migrate' and object_kind = 'instance-domain'
      order by at, id`.execute(admin)).rows

    const current = workspace('current', 18212)
    const foreign = workspace('foreign', 18213)
    const digest = preview(current)
    const foreignArchive = backup(foreign, 'foreign.dump')
    const priorVersion = backup(current, 'prior-version.dump')
    await sql`update hep.audit_events set detail = detail - 'backup_data_root' - 'backup_host'
      where action = 'backup' and object_id = ${priorVersion.sha256}`.execute(admin)
    const priorVersionCheck = invoke(current, 'data', 'cutover-check', 'instances', '--source-digest', digest,
      '--backup-file', priorVersion.archive, '--url-file', appFile)
    assert.equal(priorVersionCheck.status, 1, priorVersionCheck.stdout || priorVersionCheck.stderr)
    assert.equal(JSON.parse(priorVersionCheck.stdout).error.code, 'cutover_backup_installation_missing')
    blocked(change(current, '--apply', digest, priorVersion.archive), /缺少安装身份/)
    const own = backup(current, 'before-import.dump')
    const other = backup(current, 'other-own.dump')
    blocked(change(current, '--apply', digest), /--backup-file/)
    blocked(change(current, '--apply', digest, foreignArchive.archive), /目标库没有本工作区/)
    const copiedInstallation = workspace('copied', 18217, current.id)
    blocked(change(copiedInstallation, '--apply', preview(copiedInstallation), own.archive), /宿主或数据根与当前安装不符/)
    assert.deepEqual(await state(current), { registered: false, instances: 0, active: null })

    const alias = join(root, 'alias.dump')
    copyFileSync(own.archive, alias)
    copyFileSync(own.archive + '.sha256', alias + '.sha256')
    appendFileSync(alias, '损坏的归档')
    blocked(change(current, '--apply', digest, alias), /校验不一致/)
    copyFileSync(own.archive, alias)
    assert.equal(success(change(current, '--apply', digest, own.archive)).status, 'imported')
    assert.equal(success(change(current, '--apply', digest, alias)).status, 'unchanged')
    await sql`update hep.instances set port = 18218 where workspace_id = ${current.id}`.execute(admin)
    blocked(change(current, '--apply', digest, alias), /暂存与复核登记不一致/)
    await sql`update hep.instances set port = 18212 where workspace_id = ${current.id}`.execute(admin)
    blocked(change(current, '--activate', digest, other.archive), /同一份备份/)
    assert.deepEqual(await state(current), { registered: true, instances: 1, active: false })
    await sql`insert into hep.domain_imports (workspace_id, domain, source_digest, row_count, activated_at)
      values (${current.id}, 'evaluation', ${'2'.repeat(64)}, 0, now())`.execute(admin)
    blocked(change(current, '--activate', digest, alias), /后序域 evaluation 已激活/)
    assert.deepEqual(await state(current), { registered: true, instances: 1, active: false })
    await sql`delete from hep.domain_imports where workspace_id = ${current.id} and domain = 'evaluation'`.execute(admin)
    const operationDir = join(current.data, '.hep/state/instance-operations')
    mkdirSync(operationDir, { recursive: true })
    const writeOperation = (id, status, ok = true) => {
      const time = '2026-12-16T00:00:00.000Z'
      writeFileSync(join(operationDir, id + '.json'), JSON.stringify({ operation_id: id, workspace_id: current.id,
        name: current.name, operation: 'stop', request_sha256: 'a'.repeat(64), state: status, created_at: time, updated_at: time,
        ...(status === 'responded' ? { result: { name: current.name, operation: 'stop', ok } } : {}) }))
    }
    const firstOperation = randomUUID(), laterOperation = randomUUID()
    writeOperation(firstOperation, 'running')
    blocked(change(current, '--activate', digest, alias), /尚未确认终态/)
    assert.equal((await state(current)).active, false)
    writeOperation(firstOperation, 'responded')
    const projection = gatewayProjectionPath(current.data)
    mkdirSync(projection, { recursive: true })
    blocked(change(current, '--activate', digest, alias), /EISDIR|ENOTEMPTY/)
    assert.equal((await state(current)).active, true)
    rmSync(projection, { recursive: true })
    assert.equal(success(change(current, '--activate', digest, alias)).status, 'activated')
    const restored = JSON.parse(readFileSync(projection, 'utf8'))
    assert.deepEqual([restored.schema, restored.workspace, restored.root, restored.cache, restored.routes],
      [1, current.id, current.data, true, []])
    const events = await migrationEvents(current)
    assert.deepEqual(events.map(event => event.outcome), ['imported', 'activated'])
    assert.equal(events[0].sha, own.sha256)
    assert.ok(events[0].backup)
    assert.deepEqual(events[1], { ...events[0], outcome: 'activated' })

    const operationPreview = () => migration(current, '--operation-history', '--url-file', appFile)
    const operationCount = async () => (await sql`select count(*)::int as n from hep.instance_operations
      where workspace_id = ${current.id}`.execute(admin)).rows[0].n
    assert.deepEqual(success(operationPreview()).missing, [])
    assert.equal(await operationCount(), 1)
    writeOperation(laterOperation, 'responded')
    const recoveryArchive = backup(current, 'before-operation-history-recovery.dump')
    const plan = success(operationPreview())
    assert.deepEqual(plan.missing, [laterOperation])
    assert.deepEqual(plan.conflicts, [])
    const report = invoke(current, 'data', 'reconcile', 'instances', '--url-file', appFile)
    assert.equal(report.status, 1, report.stderr)
    assert.match(JSON.parse(report.stdout).issues[0].reason, /旧实例操作回执与 PostgreSQL 不一致/)
    const recover = sourceDigest => migration(current, '--operation-history', '--apply', '--source-digest', sourceDigest,
      '--backup-file', recoveryArchive.archive, '--url-file', adminFile)
    writeOperation(firstOperation, 'responded', false)
    const conflict = operationPreview()
    assert.equal(conflict.status, 1, conflict.stderr)
    const conflicting = JSON.parse(conflict.stdout)
    assert.deepEqual(conflicting.conflicts, [firstOperation])
    blocked(recover(plan.source_digest), /回执.*变化.*冲突/)
    blocked(recover(conflicting.source_digest), /回执.*变化.*冲突/)
    assert.equal(await operationCount(), 1)
    writeOperation(firstOperation, 'responded')
    assert.equal(success(recover(plan.source_digest)).imported, 1)
    assert.equal(await operationCount(), 2)
    assert.equal(success(recover(success(operationPreview()).source_digest)).status, 'unchanged')
    assert.equal(success(invoke(current, 'data', 'reconcile', 'instances', '--url-file', appFile)).status, 'reconciled')
    const recoveryEvents = await sql`select object_id from hep.audit_events where detail->>'workspaceId' = ${current.id}
      and action = 'migrate' and object_kind = 'instance-operation-history'`.execute(admin)
    assert.deepEqual(recoveryEvents.rows.map(event => event.object_id), [plan.source_digest])

    const legacy = workspace('legacy', 18214)
    const oldDigest = preview(legacy)
    const store = import.meta.resolve('@harness-engineering-platform/hep-persistence-postgres/instance-cutover')
    const oldImport = spawnSync(process.execPath, ['--input-type=module', '-e',
      'const [mod, data, url, digest] = process.argv.slice(1); await (await import(mod)).importInstances(data, url, digest)',
      store, legacy.data, appFile, oldDigest], options(legacy))
    assert.equal(oldImport.status, 0, oldImport.stderr)
    const fresh = backup(legacy, 'adopt.dump')
    blocked(change(legacy, '--activate', oldDigest, fresh.archive), /先用相同来源和备份执行 --apply/)
    await sql`update hep.instances set port = 18215 where workspace_id = ${legacy.id}`.execute(admin)
    blocked(change(legacy, '--apply', oldDigest, fresh.archive), /暂存与复核登记不一致/)
    await sql`update hep.instances set port = 18214 where workspace_id = ${legacy.id}`.execute(admin)
    assert.equal(success(change(legacy, '--apply', oldDigest, fresh.archive)).status, 'unchanged')
    assert.equal(success(change(legacy, '--activate', oldDigest, fresh.archive)).status, 'activated')
    assert.deepEqual((await migrationEvents(legacy)).map(event => event.outcome), ['imported', 'adopted', 'activated'])

    const race = workspace('race', 18216)
    const raceDigest = preview(race)
    const raceBackup = backup(race, 'race.dump')
    const bad = join(race.instances, 'unreviewed')
    let pending
    await admin.transaction().execute(async transaction => {
      const { rows: [holder] } = await sql`select pg_backend_pid() as pid,
        pg_advisory_xact_lock(hashtextextended(${'hep:import:instances:' + race.id}, 0))`.execute(transaction)
      pending = new Promise(resolve => execFile(process.execPath, cliArgs(race, 'data', 'migrate-domain', 'instances',
        ...approvalArgs('--apply', raceDigest, raceBackup.archive)), options(race), (error, stdout, stderr) =>
        resolve({ status: error?.code ?? 0, stdout, stderr })))
      for (let attempt = 0; attempt < 150; attempt++) {
        const { rows } = await sql`select 1 from pg_stat_activity where wait_event_type = 'Lock'
          and ${holder.pid} = any(pg_blocking_pids(pid))`.execute(admin)
        if (rows.length) {
          // 无效额外登记不会改变有效记录的摘要。
          symlinkSync(join(race.instances, race.name), bad)
          return
        }
        await wait(20)
      }
      assert.fail('实例导入未等待既有事务锁')
    })
    blocked(await pending, /对账报告包含错误或已变化/)
    unlinkSync(bad)
    assert.deepEqual(await state(race), { registered: false, instances: 0, active: null })

    await sql.raw(`create function hep.fixture_fail_instance_approval() returns trigger language plpgsql as $$
      begin if new.object_kind = 'instance-domain' and new.detail ? 'backup_audit_id' then
        raise exception 'fixture approval failure'; end if; return new; end $$`).execute(admin)
    try {
      await sql.raw(`create trigger fixture_fail_instance_approval before insert on hep.audit_events
        for each row execute function hep.fixture_fail_instance_approval()`).execute(admin)
      blocked(change(race, '--apply', raceDigest, raceBackup.archive), /fixture approval failure/)
      assert.deepEqual(await state(race), { registered: false, instances: 0, active: null })
      assert.deepEqual(await migrationEvents(race), [])
    } finally {
      await sql.raw('drop trigger if exists fixture_fail_instance_approval on hep.audit_events').execute(admin)
      await sql.raw('drop function hep.fixture_fail_instance_approval()').execute(admin)
    }
    setEnvironment({ root, entries: ['HEP_DATABASE_URL_FILE=' + appFile, 'HEP_INSTANCE_PG_ENABLED=true'] })
    verifyEvaluationAssetLoad(root, current.data, current.id)
    return { workspace: current.id, sourceDigest: digest, backupSha256: own.sha256, backupAuditId: events[0].backup,
      auditOutcomes: events.map(event => event.outcome), recoveredProjection: restored.cache }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

if (import.meta.main) test('真实 CLI 绑定同批备份，锁后复核实例来源并恢复激活投影', { timeout: 120_000 }, async t => {
  const postgresImage = process.env.HEP_TEST_POSTGRES_IMAGE ?? 'postgres:17-alpine'
  if (spawnSync('docker', ['image', 'inspect', postgresImage], { stdio: 'ignore' }).status !== 0) {
    return t.skip('本机缺少用于隔离验收的 PostgreSQL 镜像')
  }
  const root = mkdtempSync(join(tmpdir(), 'hep-instance-cutover-db-')), data = join(root, 'data')
  mkdirSync(data)
  const workspace = 'workspace-zz-test-' + randomUUID()
  writeFileSync(join(data, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: workspace }))
  const local = corePostgresPaths(data)
  t.diagnostic(JSON.stringify({ workspace, project: local.project, image: postgresImage }))
  let admin
  try {
    setEnvironment({ root, entries: ['HEP_DATABASE_URL_FILE=' + local.appUrlFile] })
    assert.equal(databaseUrlFile(root), local.appUrlFile)
    assert.equal((await initializeCorePostgres(root, data, postgresImage)).status.state, 'ready')
    admin = createStore(readDatabaseUrl(local.adminUrlFile))
    const result = await verifyInstanceCutover({ admin, adminFile: local.adminUrlFile, appFile: local.appUrlFile, postgresImage })
    t.diagnostic(JSON.stringify(result))
  } finally {
    try {
      await admin?.destroy()
      purgeCorePostgres(local, postgresImage)
      assert.deepEqual(corePostgresResources(local), { containers: [], volumes: [] })
    } finally { rmSync(root, { recursive: true, force: true }) }
  }
})
