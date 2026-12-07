import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { createBusinessRepository } from './fixtures/business-workspace.mjs'
import { hostname } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import { Loader } from '@deepseek-ai/cordis-plugin-loader'
import { setEnvironment } from '../../env/config.mts'
import { corePostgresPaths, initializeCorePostgres, purgeCorePostgres } from '../../store/core.mts'
import { createStore, readDatabaseUrl } from '../../store/store.mts'
import { isolatedWorkspace, overrideProgramRoot } from '../../testkit/index.mts'

const { sql } = createRequire(import.meta.url)('kysely')
const image = process.env.HEP_TEST_POSTGRES_IMAGE ?? 'postgres:17-alpine'
const cached = spawnSync('docker', ['image', 'inspect', image], { stdio: 'ignore', timeout: 2000 }).status === 0

async function until(condition, message) {
  const deadline = Date.now() + 4_000
  while (Date.now() < deadline) {
    if (await condition()) return
    await delay(20)
  }
  assert.fail(message)
}

test('H14 在真实 Loader 中共享并轮换 PostgreSQL 池，卸载后收尾并拒绝旧句柄', {
  skip: !cached && '本地缺少 PostgreSQL 测试镜像', timeout: 60_000,
}, async t => {
  const { data, program } = isolatedWorkspace(t, 'hep-persistence-')
  const restore = overrideProgramRoot(program)
  const originalAssetRoot = process.env.HARNESS_ASSET_ROOT
  process.env.HARNESS_ASSET_ROOT = data
  const root = new Context()
  const id = 'workspace-persistence-' + randomUUID()
  const local = corePostgresPaths(data, id)
  let admin, external
  t.after(async () => {
    try {
      await root.fiber.dispose()
      await external?.destroy()
      await admin?.destroy()
      purgeCorePostgres(local, image)
    } finally {
      restore()
      if (originalAssetRoot === undefined) delete process.env.HARNESS_ASSET_ROOT
      else process.env.HARNESS_ASSET_ROOT = originalAssetRoot
    }
  })
  await writeFile(join(data, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id }))
  await mkdir(join(program, 'platform'))
  await symlink(new URL('../../store', import.meta.url).pathname, join(program, 'platform/store'))
  await symlink(new URL('..', import.meta.url).pathname, join(program, 'platform/plugin'))
  await symlink(new URL('../../../runtime', import.meta.url).pathname, join(program, 'runtime'))
  await root.plugin(Loader)
  await root.loader.create({ id: 'hep-context', name: new URL('../lib/context.js', import.meta.url).pathname })
  const mount = () => root.loader.create({
    id: 'hep-persistence-postgres', name: new URL('../lib/persistence-postgres.js', import.meta.url).pathname,
  })
  const loaded = await mount()
  await root.loader.await()
  assert.equal(root.loader.resolve(loaded).fiber.state, 2, '数据库未配置时平台仍能装载服务')
  await root.loader.create({ id: 'hep-assets', name: new URL('../lib/assets.js', import.meta.url).pathname })
  const owner = { principal: { kind: 'owner' } }, signal = new AbortController().signal
  const variants = await root.loader.create({ id: 'hep-compute-variants', name: new URL('../lib/compute-variants.js', import.meta.url).pathname })
  await root.loader.await()
  assert.equal(root.loader.resolve(variants).fiber.state, 2)
  assert.equal(typeof root.platformComputeVariants.forManagement(owner, signal).training, 'function')
  await assert.rejects(root.platformComputeVariants.forManagement(owner, signal).training('status', {'request-id':'unknown'}), {code:'postgres_unconfigured'})
  const mountFeedback = () => root.loader.create({ id: 'hep-feedback', name: new URL('../lib/feedback.js', import.meta.url).pathname })
  const feedbackEntry = await mountFeedback()
  await root.loader.await()
  const feedback = root.platformFeedback
  assert.equal((await feedback.management('feedback/list', {}, signal, { principal: { kind: 'guest' } })).error.code, 'forbidden')
  assert.equal((await feedback.management('feedback/list', {}, signal, owner)).error.code, 'feedback_store_unavailable')
  assert.throws(() => feedback.receive({ workspaceId: 'workspace-wrong' }, 'business:fixture-agent', {}, {}), /不属于当前管理工作区/)
  const service = root.platformPersistence
  assert.deepEqual(Object.keys(service).sort(), ['engineeringOperations', 'evaluation', 'feedback', 'instances', 'mcpContracts', 'trainingRequests'])
  await assert.rejects(async () => service.instances.check(), { code: 'postgres_unconfigured' })

  const initialized = await initializeCorePostgres(program, data, image)
  assert.equal(initialized.status.state, 'ready')
  setEnvironment({ root: program, entries: ['HEP_EVALUATION_PG_ENABLED=true'] })
  admin = createStore(readDatabaseUrl(local.adminUrlFile))
  await sql`insert into hep.workspaces (id, root, host) values (${id}, ${data}, ${hostname()})`.execute(admin)
  await sql`insert into hep.domain_imports (workspace_id, domain, source_digest, row_count, activated_at)
    values (${id}, 'instances', ${'a'.repeat(64)}, 1, now()), (${id}, 'evaluation', ${'b'.repeat(64)}, 1, now())`.execute(admin)
  await sql`insert into hep.instances (id, workspace_id, name, agent_id, mode, status, payload)
    values ('fixture-instance', ${id}, 'fixture', 'fixture-agent', 'explicit', 'stopped',
      '{"name":"fixture","agent_id":"fixture-agent"}'::jsonb)`.execute(admin)
  await sql`insert into hep.runs (id, agent_id, dataset_ref, status, workspace_id, run_key, manifest)
    values ('fixture-run', 'fixture-agent', '{}'::jsonb, 'completed', ${id}, 'run-fixture',
      '{"source_id":"business:fixture-agent","created_at":"2026-11-10T00:00:00Z"}'::jsonb)`.execute(admin)
  const { value: feedbackList } = await feedback.management('feedback/list', { agent_id: 'fixture-agent' }, signal, owner)
  assert.deepEqual(feedbackList.items, [])
  await root.loader.remove(feedbackEntry)
  await root.loader.await()
  assert.equal((await feedback.management('feedback/list', {}, signal, owner)).error.code, 'unavailable')
  assert.equal(root.get('platformFeedback'), undefined)
  await mountFeedback()
  await root.loader.await()
  assert.equal((await root.platformFeedback.management('feedback/list', {}, signal, owner)).ok, true)
  const revision = (await sql`select name, sha256 from hep.schema_revisions order by name desc limit 1`.execute(admin)).rows[0]
  const setRevision = sha256 => sql`update hep.schema_revisions set sha256 = ${sha256} where name = ${revision.name}`.execute(admin)
  await setRevision('0'.repeat(64))
  await assert.rejects(() => service.instances.check(), { code: 'postgres_schema_mismatch' })
  await setRevision(revision.sha256)
  const queryRuns = repository => repository.evaluation.recent(['fixture-agent'], 10)
  assert.equal((await queryRuns(service))[0].id, 'run-fixture')
  assert.deepEqual(await service.instances.list(), [{ name: 'fixture', agent_id: 'fixture-agent' }])
  assert.equal((await service.mcpContracts().status(['fixture-missing'])).size, 0)
  await setRevision('1'.repeat(64))
  await assert.rejects(queryRuns(service), { code: 'postgres_schema_mismatch' }, '同一连接也会重新核对结构')
  await setRevision(revision.sha256)
  const sessions = async () => (await sql`select pid, usename, wait_event_type from pg_stat_activity
    where usename in ('hep_runtime', 'hep_rotated_fixture') order by usename`.execute(admin)).rows
  const [initial, ...other] = await sessions()
  assert.equal(initial.usename, 'hep_runtime')
  assert.deepEqual(other, [], '同作用域的评测、实例和 MCP 查询共用一个应用角色连接')

  const tables = async () => (await sql`select tablename from pg_tables where schemaname = 'hep' order by tablename`.execute(admin)).rows
  const beforeTables = await tables()
  external = createStore(readDatabaseUrl(local.adminUrlFile))
  const acquired = Promise.withResolvers(), release = Promise.withResolvers()
  const lock = admin.transaction().execute(async tx => {
    await sql`lock table hep.runs in access exclusive mode`.execute(tx)
    await sql`select pg_advisory_xact_lock(41010)`.execute(tx)
    acquired.resolve()
    await release.promise
  })
  let pending, externalJob, externalPid
  try {
    await acquired.promise
    const ready = Promise.withResolvers()
    externalJob = external.transaction().execute(async tx => {
      ready.resolve((await sql`select pg_backend_pid() as pid`.execute(tx)).rows[0].pid)
      await sql`select pg_advisory_xact_lock_shared(41010)`.execute(tx)
      return (await sql`select count(*)::int as records from hep.runs`.execute(tx)).rows[0].records
    })
    externalPid = await Promise.race([ready.promise, externalJob.then(() => { throw Error('外部作业提前结束') })])
    const externalWaits = async () => (await sql`select wait_event_type from pg_stat_activity where pid = ${externalPid}`.execute(admin)).rows[0]?.wait_event_type === 'Lock'
    await until(externalWaits, '独立事务已在数据库等待，卸载前应能观察其工作进程')
    pending = queryRuns(service)
    await until(async () => (await sessions()).some(row => row.pid === initial.pid && row.wait_event_type === 'Lock'),
      '旧池的真实评测读取须等待锁定中的表')

    await sql`create role hep_rotated_fixture login password 'fixture-rotation-only'`.execute(admin)
    await sql`grant hep_app to hep_rotated_fixture`.execute(admin)
    const next = new URL(readDatabaseUrl(local.appUrlFile))
    next.username = 'hep_rotated_fixture'
    next.password = 'fixture-rotation-only'
    await writeFile(local.appUrlFile + '.new', next.href, { mode: 0o600 })
    await rename(local.appUrlFile + '.new', local.appUrlFile)
    await service.instances.check()
    assert.deepEqual((await sessions()).map(row => row.usename), ['hep_rotated_fixture', 'hep_runtime'])

    root.loader.remove(loaded)
    await until(() => !root.platformPersistence, '卸载应停止提供 H14')
    await assert.rejects(async () => service.instances.check(), { code: 'persistence_closed' })
    assert.ok((await sessions()).some(row => row.pid === initial.pid), '已受理的旧查询在卸载期间仍能收尾')
    assert.ok(await externalWaits(), 'H14 卸载期间保留不属于该服务的工作进程')
  } finally {
    release.resolve()
    await lock
  }
  assert.equal((await pending)[0].id, 'run-fixture')
  assert.ok(await externalJob >= 1, '外部事务解除等待后实际完成工作')
  await root.loader.await()
  await until(async () => !(await sessions()).length, '卸载后旧池和轮换池都应断开连接')
  const reloaded = await mount()
  await root.loader.await()
  assert.equal(root.loader.resolve(reloaded).fiber.state, 2)
  assert.equal((await queryRuns(root.platformPersistence))[0].id, 'run-fixture')
  await assert.rejects(async () => queryRuns(service), { code: 'persistence_closed' }, '重装后旧服务仍拒绝新的读取')
  assert.deepEqual(await tables(), beforeTables, '卸载与重装保留全部 hep 表')
  t.diagnostic(JSON.stringify({ workspace: id, previousPoolPid: initial.pid, externalJobPid: externalPid,
    schemaTables: beforeTables.length, oldHandleAfterReload: 'persistence_closed', recoveredRun: 'run-fixture' }))
  assert.deepEqual((await sessions()).map(row => row.usename), ['hep_rotated_fixture'])
  await assert.rejects(root.platformComputeVariants.forManagement(owner, signal).training('restore', {'request-id':'unknown'}), /TRAINING_REQUEST_NOT_PREPARED/)
  const requests = root.platformPersistence.trainingRequests()
  const admitted = await requests.prepare('training-unit', '{"source":"fixture"}')
  assert.deepEqual(await requests.prepare('training-unit', '{"source":"fixture"}'), admitted)
  await assert.rejects(requests.prepare('training-unit', '{"source":"changed"}'), /TRAINING_REQUEST_INPUT_CONFLICT/)
  assert.deepEqual((await Promise.all([requests.admit('training-unit', admitted.binding_sha256), requests.admit('training-unit', admitted.binding_sha256)])).sort(), [false, true])
  const receipt = { job_id: admitted.job_id, sha256: 'a'.repeat(64) }
  await requests.freezeArtifact('training-unit', 'head.pt', receipt)
  await requests.freezeArtifact('training-unit', 'head.pt', receipt)
  await assert.rejects(requests.freezeArtifact('training-unit', 'head.pt', { ...receipt, sha256: 'b'.repeat(64) }), /TRAINING_ARTIFACT_CHANGED/)

  const previousBusiness = process.env.HARNESS_BUSINESS_AGENTS_ROOT, previousHome = process.env.HARNESS_MANAGER_DSH_HOME
  t.after(() => {
    if (previousBusiness === undefined) delete process.env.HARNESS_BUSINESS_AGENTS_ROOT
    else process.env.HARNESS_BUSINESS_AGENTS_ROOT = previousBusiness
    if (previousHome === undefined) delete process.env.HARNESS_MANAGER_DSH_HOME
    else process.env.HARNESS_MANAGER_DSH_HOME = previousHome
  })
  const business = createBusinessRepository(data)
  const engFiber = await root.loader.create({ id: 'hep-engineering', name: new URL('../lib/engineering.js', import.meta.url).pathname })
  await root.loader.await()
  assert.equal(root.loader.resolve(engFiber).fiber.state, 2)
  assert.throws(() => root.platformEngineering.forManagement({principal:{kind:'guest'}}, signal), {code:'forbidden'})
  const eng = root.platformEngineering.forManagement(owner, signal)
  const evidence = await root.platformPersistence.feedback().receive({
    idempotency_key: 'engineering-evidence', agent_id: 'alpha', source_id: 'business:alpha@' + business.commit,
    source_digest: (await root.platformAssets.forManagement(owner, signal).readAgent('business:alpha@' + business.commit)).digest,
    instance_id: 'engineering-fixture', runtime_generation: 'generation-1', session_id: 'session-1', message_id: 'message-1',
    selected_turn_ids: ['turn-1'], rating: 'negative', native_version: '1', note: '检查表格小计',
  })
  const improvement = { operation_id: 'improvement-1', target: 'business:alpha', feedback_id: evidence.feedback.id, goal: '纠正小计格式' }
  const prepared = await eng.prepareImprovement(improvement)
  assert.equal(prepared.plan.feedback_digest, evidence.feedback.source_digest)
  assert.equal(prepared.state, 'prepared')
  assert.deepEqual(await eng.prepareImprovement(improvement), prepared)
  assert.equal((await root.platformPersistence.feedback().get(evidence.feedback.id)).state, 'received')
  const selection = {operation_id:'fusion-1', target:'business:alpha', donor:'business:alpha@'+business.commit,
    files:[{donor_path:'dsh/workspace/AGENTS.md',path:'dsh/workspace/fused.md'}]}
  const original = await eng.prepareFusion(selection)
  assert.equal(original.state, 'prepared')
  await assert.rejects(eng.applyFusion({operation_id:'fusion-1',expected_plan_sha256:'a'.repeat(64)}), {code:'conflict'})
  const targetFile = join(business.agent,'dsh/workspace/fused.md')
  await writeFile(targetFile,'并行编辑')
  await assert.rejects(eng.applyFusion({operation_id:'fusion-1',expected_plan_sha256:original.plan_sha256}), {code:'conflict'})
  assert.equal(await readFile(targetFile,'utf8'),'并行编辑')
  await rm(targetFile)
  const applyInput = {operation_id:'fusion-1',expected_plan_sha256:original.plan_sha256}
  assert.deepEqual((await Promise.all([eng.applyFusion(applyInput), eng.applyFusion(applyInput)])).map(result => result.state), ['applied','applied'])
  assert.equal((await eng.prepareFusion(selection)).state, 'applied')
  assert.equal((await eng.applyFusion(applyInput)).state, 'applied')
  assert.equal(await readFile(targetFile,'utf8'), await readFile(join(business.agent,'dsh/workspace/AGENTS.md'),'utf8'))
  const inspected = await eng.inspectMigration({source:{kind:'text',filename:'note.md',text:'迁入测试材料'}})
  const input = {operation_id:'migration-1',target:'business:alpha',donor:inspected.source_id,fingerprint:inspected.fingerprint,
    files:[{donor_path:inspected.entries[0].path,path:'dsh/workspace/imported.md'}]}
  await assert.rejects(eng.prepareMigration({ ...input, operation_id:'invalid-evaluation',
    files:[{donor_path:inspected.entries[0].path,path:'evaluation.md'}] }), {code:'invalid_request'})
  const migration = await eng.prepareMigration(input)
  assert.equal((await eng.applyMigration({operation_id:input.operation_id,expected_plan_sha256:migration.plan_sha256})).state,'applied')
  assert.equal(await readFile(join(business.agent,'dsh/workspace/imported.md'),'utf8'),'迁入测试材料')
  root.loader.remove(engFiber)
  await root.loader.await()
  await assert.rejects(eng.readEngineeringOperation('fusion-1'), {code:'unavailable'})
  await assert.rejects(root.platformComputeVariants.forManagement(owner, signal).training('restore',{'request-id':'another-request'}), /TRAINING_REQUEST_NOT_PREPARED/)

})
