import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, rename, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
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
  let admin
  t.after(async () => {
    try {
      await root.fiber.dispose()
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
  await root.plugin(Loader)
  await root.loader.create({ id: 'hep-context', name: new URL('../lib/context.js', import.meta.url).pathname })
  const mount = () => root.loader.create({
    id: 'hep-persistence-postgres', name: new URL('../lib/persistence-postgres.js', import.meta.url).pathname,
  })
  const loaded = await mount()
  await root.loader.await()
  assert.equal(root.loader.resolve(loaded).fiber.state, 2, '数据库未配置时平台仍能装载服务')
  const service = root.platformPersistence
  assert.deepEqual(Object.keys(service).sort(), ['evaluation', 'instances', 'mcpContracts'])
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

  const acquired = Promise.withResolvers(), release = Promise.withResolvers()
  const lock = admin.transaction().execute(async tx => {
    await sql`lock table hep.runs in access exclusive mode`.execute(tx)
    acquired.resolve()
    await release.promise
  })
  let pending
  try {
    await acquired.promise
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
  } finally {
    release.resolve()
    await lock
  }
  assert.equal((await pending)[0].id, 'run-fixture')
  await root.loader.await()
  await until(async () => !(await sessions()).length, '卸载后旧池和轮换池都应断开连接')
  const reloaded = await mount()
  await root.loader.await()
  assert.equal(root.loader.resolve(reloaded).fiber.state, 2)
  assert.equal((await queryRuns(root.platformPersistence))[0].id, 'run-fixture')
  assert.deepEqual((await sessions()).map(row => row.usename), ['hep_rotated_fixture'])
})
