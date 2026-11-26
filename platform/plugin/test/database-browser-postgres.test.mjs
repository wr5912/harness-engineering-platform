import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { chmod, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { setEnvironment } from '../../env/config.mts'
import { runDatabaseBrowser } from '../../store/database-browser.mts'
import { supportsDatabaseSql } from '../../store/database-browser-query.mts'
import { corePostgresPaths, initializeCorePostgres, purgeCorePostgres, startCorePostgres, stopCorePostgres } from '../../store/core.mts'
import { createStore, readDatabaseUrl } from '../../store/store.mts'
import { isolatedWorkspace } from '../../testkit/index.mts'

const { sql } = createRequire(import.meta.url)('kysely')
const objects = [{ schema: 'fixture', name: 'readings' }]

test('工作台 SQL 接受单条只读查询并验证嵌套对象、函数及类型', async () => {
  for (const query of [
    'SELECT 1;', 'SELECT count(*) FROM fixture.readings',
    'WITH view_rows AS (SELECT id FROM fixture.readings) SELECT * FROM view_rows ORDER BY id',
    'SELECT a.id, avg(b.id) FROM fixture.readings a JOIN fixture.readings b ON a.id = b.id GROUP BY a.id',
    'SELECT id::integer FROM fixture.readings WHERE id IN (SELECT id FROM fixture.readings)',
    'SELECT $$有分号;仍是一个值$$', 'SELECT 1 UNION ALL SELECT 2', 'SELECT CURRENT_DATE',
  ]) assert.equal(await supportsDatabaseSql(query, objects), true, query)
  for (const query of [
    'SELECT FROM', 'SELECT FROM fixture.readings; SELECT 1', 'SELECT * FROM readings',
    'SELECT * FROM fixture.readings FOR UPDATE', 'SELECT * INTO fixture.another FROM fixture.readings',
    'WITH input AS (UPDATE fixture.readings SET id = 1 RETURNING id) SELECT * FROM input',
    'SELECT * FROM fixture.readings UNION ALL SELECT * FROM fixture.other',
    'SELECT count(*) FROM pg_catalog.pg_class', 'SELECT fixture.count(1)',
    'SELECT pg_catalog.pg_sleep(1)', 'SELECT 1::fixture.custom_type', 'SELECT * FROM generate_series(1, 2)',
  ]) assert.equal(await supportsDatabaseSql(query, objects), false, query)
})

const pgImage = process.env.HEP_TEST_POSTGRES_IMAGE ?? 'postgres:17-alpine'
const cachedPostgres = spawnSync('docker', ['image', 'inspect', pgImage], { stdio: 'ignore', timeout: 2000 }).status === 0

test('隔离 PostgreSQL 按专用账号授权执行读取与变更，失败后回滚并恢复', {
  skip: !cachedPostgres && '本地缺少 PostgreSQL 测试镜像', timeout: 60_000,
}, async t => {
  const { data, program } = isolatedWorkspace(t, 'hep-database-browser-')
  const workspaceId = 'workspace-zz-test-database-' + randomUUID()
  await writeFile(join(data, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: workspaceId }))
  const call = (endpoint, payload = {}, signal = new AbortController().signal) => runDatabaseBrowser(program, endpoint, payload, signal)
  await assert.rejects(call('catalog'), { code: 'database_unconfigured' })
  const local = corePostgresPaths(data, workspaceId)
  t.after(() => purgeCorePostgres(local, pgImage))
  const initialized = await initializeCorePostgres(program, data, pgImage)
  assert.equal(initialized.status.state, 'ready')
  const admin = createStore(readDatabaseUrl(local.adminUrlFile))
  t.after(() => admin.destroy())

  await sql.raw(`create role hep_browser_fixture login password 'reader-fixture-only';
    create schema fixture;
    create table fixture.readings (id bigint primary key, label text);
    create table fixture.other (id bigint primary key);
    create view fixture."latest readings" as select '天气'::text as kind, id from fixture.readings where id >= 204 order by id desc;
    insert into fixture.readings select n, case when n = 2 then '云%晴' when n = 3 then null else '晴' end
      from generate_series(1, 205) n;
    grant usage on schema fixture to hep_browser_fixture;
    grant select on fixture.readings, fixture."latest readings" to hep_browser_fixture`).execute(admin)

  const reader = new URL(readDatabaseUrl(local.appUrlFile))
  reader.username = 'hep_browser_fixture'
  reader.password = 'reader-fixture-only'
  const readerPath = join(program, 'reader.url')
  const selectCredential = file => setEnvironment({ root: program, entries: ['HEP_DATABASE_BROWSER_URL_FILE=' + file] })
  await writeFile(readerPath, reader.href, { mode: 0o600 })
  selectCredential(readerPath)

  assert.deepEqual(await call('catalog'), {
    relations: [{ schema: 'fixture', name: 'latest readings', kind: 'view' }, { ...objects[0], kind: 'table' }],
    writable: false,
  })
  await assert.rejects(call('execute', { sql: 'CREATE TABLE hep.browser_write_fixture (id integer)' }), { code: 'database_write_disabled' })
  assert.deepEqual((await call('columns', objects[0])).columns, [
    { name: 'id', type: 'bigint', nullable: false, primaryKey: true },
    { name: 'label', type: 'text', nullable: true, primaryKey: false },
  ])
  assert.deepEqual(await call('rows', { ...objects[0], limit: 2, offset: 1 }), {
    fields: ['id', 'label'], rows: [['2', '云%晴'], ['3', null]], hasMore: true,
  })
  assert.deepEqual((await call('rows', { ...objects[0], limit: 2, sort: { column: 'id', direction: 'desc' } })).rows,
    [['205', '晴'], ['204', '晴']])
  assert.deepEqual((await call('rows', { ...objects[0], filter: { column: 'label', value: '%' } })).rows, [['2', '云%晴']])
  const view = { schema: 'fixture', name: 'latest readings', limit: 1, sort: { column: 'kind', direction: 'asc' } }
  assert.deepEqual((await call('rows', view)).rows, [['天气', '204']])
  assert.deepEqual((await call('rows', { ...view, offset: 1 })).rows, [['天气', '205']])
  await assert.rejects(call('rows', { schema: 'fixture', name: 'other' }), { code: 'database_relation_unavailable' })
  assert.deepEqual(await call('query', { sql: 'SELECT count(*) AS value, max(id) AS value FROM fixture.readings;' }), {
    fields: ['value', 'value'], rows: [['205', '205']], truncated: false,
  })
  const bounded = await call('query', { sql: 'SELECT id FROM fixture.readings ORDER BY id' })
  assert.equal(bounded.rows.length, 200)
  assert.equal(bounded.truncated, true)
  await assert.rejects(call('query', { sql: 'SELECT * FROM fixture.other' }), { code: 'database_sql_unsupported' })

  await sql`revoke select on fixture.readings from hep_browser_fixture`.execute(admin)
  assert.equal((await call('catalog')).relations.length, 1)
  await assert.rejects(call('query', { sql: 'SELECT id FROM fixture.readings' }), { code: 'database_sql_unsupported' })
  await sql`grant select on fixture.readings to hep_browser_fixture`.execute(admin)
  await sql`grant update (id) on fixture.readings to hep_browser_fixture`.execute(admin)
  await assert.rejects(call('catalog'), { code: 'database_config_invalid' })
  await sql`revoke update (id) on fixture.readings from hep_browser_fixture`.execute(admin)

  await admin.transaction().execute(async transaction => {
    await sql`lock table fixture.readings in access exclusive mode`.execute(transaction)
    await assert.rejects(call('rows', objects[0]), { code: 'database_timeout' })
    const controller = new AbortController()
    const pending = assert.rejects(call('rows', objects[0], controller.signal), { code: 'aborted' })
    await delay(80)
    controller.abort()
    await pending
  })
  assert.equal((await call('rows', objects[0])).rows.length, 50)

  await sql`update fixture.readings set label = repeat('晴', 2000)`.execute(admin)
  const preview = await call('query', { sql: 'SELECT label FROM fixture.readings ORDER BY id' })
  assert.ok(preview.rows.length > 0 && preview.rows.length < 200)
  assert.equal(preview.truncated, true)
  assert.ok(Buffer.byteLength(JSON.stringify(preview)) <= 1024 * 1024)
  await sql`update fixture.readings set label = repeat('晴', 800000) where id = 1`.execute(admin)
  await assert.rejects(call('query', { sql: 'SELECT label FROM fixture.readings WHERE id = 1' }), { code: 'database_result_too_large' })
  assert.equal((await call('catalog')).relations.length, 2)

  await chmod(readerPath, 0o644)
  await assert.rejects(call('catalog'), { code: 'database_config_invalid' })
  await chmod(readerPath, 0o600)
  selectCredential(local.appUrlFile)
  await assert.rejects(call('catalog'), { code: 'database_config_invalid' })
  selectCredential(local.adminUrlFile)
  await assert.rejects(call('catalog'), { code: 'database_config_invalid' })
  selectCredential(readerPath)

  await sql.raw(`grant usage, create on schema hep to hep_browser_fixture;
    create table hep.browser_write_constraint (id integer primary key deferrable initially deferred);
    alter table hep.browser_write_constraint owner to hep_browser_fixture;
    create view hep.browser_write_view as select id from hep.browser_write_constraint;
    alter view hep.browser_write_view owner to hep_browser_fixture`).execute(admin)
  assert.equal((await call('catalog')).writable, true)
  const execute = source => call('execute', { sql: source })
  const relation = { schema: 'hep', name: 'browser_write_fixture' }
  assert.deepEqual(await execute('CREATE TABLE hep.browser_write_fixture (id integer primary key, label text)'), {
    command: 'CREATE', affectedRows: null,
  })
  assert.ok((await call('catalog')).relations.some(row => row.schema === relation.schema && row.name === relation.name))
  assert.deepEqual(await execute("INSERT INTO hep.browser_write_fixture VALUES (1, '晴'), (2, '云')"), {
    command: 'INSERT', affectedRows: 2,
  })
  assert.deepEqual(await execute("UPDATE hep.browser_write_fixture SET label = '多云' WHERE id = 2"), {
    command: 'UPDATE', affectedRows: 1,
  })
  assert.deepEqual(await execute('DELETE FROM hep.browser_write_fixture WHERE id = 1'), {
    command: 'DELETE', affectedRows: 1,
  })
  await execute('ALTER TABLE hep.browser_write_fixture ADD COLUMN priority integer')
  await execute('ALTER TABLE hep.browser_write_fixture RENAME COLUMN label TO weather')
  assert.deepEqual(await call('rows', relation), {
    fields: ['id', 'weather', 'priority'], rows: [['2', '多云', null]], hasMore: false,
  })
  await assert.rejects(execute("UPDATE fixture.readings SET label = '阴' WHERE id = 1"), { code: 'database_sql_unsupported' })
  await assert.rejects(execute('INSERT INTO hep.browser_write_view VALUES (1)'), { code: 'database_sql_unsupported' })
  await assert.rejects(call('query', { sql: 'DELETE FROM hep.browser_write_fixture WHERE id = 2' }), { code: 'database_sql_unsupported' })
  await assert.rejects(execute('INSERT INTO hep.browser_write_constraint VALUES (1), (1)'), { code: 'database_execute_failed' })
  assert.deepEqual((await call('rows', { schema: 'hep', name: 'browser_write_constraint' })).rows, [])
  await sql.raw(`create function fixture.wait_for_commit() returns trigger language plpgsql as
      $$ begin perform pg_catalog.pg_sleep(3); return new; end $$;
    create constraint trigger browser_wait_for_commit after insert on hep.browser_write_constraint
      deferrable initially deferred for each row execute function fixture.wait_for_commit()`).execute(admin)
  const disconnect = new AbortController()
  const unknown = assert.rejects(call('execute', { sql: 'INSERT INTO hep.browser_write_constraint VALUES (3)' }, disconnect.signal),
    { code: 'database_execute_unknown' })
  try {
    const deadline = AbortSignal.timeout(2000)
    let committing = false
    while (!committing) {
      deadline.throwIfAborted()
      const { rows } = await sql`select exists (select 1 from pg_stat_activity where application_name =
        'hep-database-browser' and state = 'active' and query = 'commit') as committing`.execute(admin)
      committing = rows[0].committing
      if (!committing) await delay(25, undefined, { signal: deadline })
    }
  } finally {
    disconnect.abort()
    await unknown
  }
  await admin.transaction().execute(async transaction => {
    await sql`lock table hep.browser_write_fixture in access exclusive mode`.execute(transaction)
    await assert.rejects(execute('DELETE FROM hep.browser_write_fixture WHERE id = 2'), { code: 'database_timeout' })
    const controller = new AbortController()
    const pending = assert.rejects(call('execute', { sql: 'DELETE FROM hep.browser_write_fixture WHERE id = 2' }, controller.signal), { code: 'aborted' })
    await delay(80)
    controller.abort()
    await pending
  })
  assert.deepEqual((await call('rows', relation)).rows, [['2', '多云', null]])
  assert.deepEqual(await execute('DROP TABLE hep.browser_write_fixture'), { command: 'DROP', affectedRows: null })
  assert.ok(!(await call('catalog')).relations.some(row => row.schema === relation.schema && row.name === relation.name))
  await sql.raw(`drop view hep.browser_write_view; drop table hep.browser_write_constraint`).execute(admin)

  stopCorePostgres(local, pgImage)
  await assert.rejects(call('catalog'), { code: 'database_unavailable' })
  startCorePostgres(local, pgImage)
  const current = new URL(readDatabaseUrl(local.appUrlFile))
  if (reader.port !== current.port) {
    await assert.rejects(call('catalog'), { code: 'database_config_invalid' })
    reader.port = current.port
    await writeFile(readerPath, reader.href)
  }
  assert.equal((await call('catalog')).relations.length, 2)
})
