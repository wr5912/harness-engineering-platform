import assert from 'node:assert/strict'
import test from 'node:test'
import { inspectDatabaseWriteSql, supportsDatabaseSql, supportsDatabaseWriteSql } from '../../../packages/host/hep-database-browser/src/store/database-browser-query.mts'

test('工作台 SQL 接受单条只读查询并验证嵌套对象、函数及类型', async () => {
  const objects = [{ schema: 'fixture', name: 'readings' }]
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

test('数据库工作台接受单条平台表数据或结构变更', async () => {
  for (const statement of [
    'INSERT INTO hep.sample(id, label) VALUES (1, DEFAULT), (2, \'样例\');',
    'INSERT INTO hep.sample DEFAULT VALUES',
    'INSERT INTO hep.sample(id) SELECT id FROM hep.other',
    'INSERT INTO hep.sample(id) VALUES (1) ON CONFLICT (id) DO NOTHING',
    'INSERT INTO hep.sample(id) VALUES (1) ON CONFLICT (id) DO UPDATE SET id = excluded.id',
    'UPDATE hep.sample AS a SET label = lower(b.label) FROM hep.other b WHERE a.id = b.id',
    'UPDATE hep.sample SET label = (SELECT max(label) FROM hep.other)',
    'DELETE FROM hep.sample WHERE id IN (1, 2)',
    'WITH finished AS (SELECT id FROM hep.other) DELETE FROM hep.sample USING finished WHERE hep.sample.id = finished.id',
    'CREATE TABLE IF NOT EXISTS hep.sample (id bigserial PRIMARY KEY, label varchar(50) DEFAULT \'样例\' NOT NULL, active boolean DEFAULT true, created_at timestamp DEFAULT CURRENT_TIMESTAMP, CHECK (id > 0))',
    'CREATE TABLE hep."样例表" (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, related integer REFERENCES hep.other(id), data jsonb DEFAULT \'{}\'::jsonb, attributes text[], UNIQUE (related))',
    'ALTER TABLE hep.sample ADD COLUMN label text DEFAULT \'样例\', DROP COLUMN IF EXISTS obsolete',
    'ALTER TABLE hep.sample ALTER COLUMN amount TYPE numeric(14,2) USING amount::numeric, ALTER COLUMN label DROP DEFAULT',
    'ALTER TABLE hep.sample ALTER COLUMN id SET NOT NULL, ADD CONSTRAINT valid_id CHECK (id > 0)',
    'ALTER TABLE hep.sample RENAME COLUMN label TO name',
    'ALTER TABLE hep.sample RENAME TO sample_new',
    'DROP TABLE IF EXISTS hep.sample_new, hep."样例表" RESTRICT',
  ]) assert.equal(await supportsDatabaseWriteSql(statement), true, statement)
})

test('数据库工作台拒绝跨 Schema、级联结构变更和超出表操作范围的语句', async () => {
  for (const statement of [
    '',
    'SELECT 1',
    'UPDATE hep.sample SET label = \'样例\'; SELECT 1',
    'UPDATE sample SET label = \'样例\'',
    'UPDATE public.sample SET label = \'样例\'',
    'UPDATE hep.hep.sample SET label = \'样例\'',
    'INSERT INTO hep.sample(id) SELECT id FROM fixture.other',
    'WITH target AS (SELECT id FROM public.other) DELETE FROM hep.sample USING target WHERE hep.sample.id = target.id',
    'WITH another AS (UPDATE hep.other SET id = 1 RETURNING id) INSERT INTO hep.sample SELECT id FROM another',
    'INSERT INTO hep.sample(id) VALUES (1) RETURNING id',
    'UPDATE hep.sample SET label = public.transform(label)',
    'UPDATE hep.sample SET label = label::public.custom_type',
    'CREATE TABLE hep.sample (v text DEFAULT public.default_value())',
    'CREATE TABLE hep.sample (id integer REFERENCES public.other(id))',
    'CREATE TABLE hep.sample (LIKE public.other INCLUDING ALL)',
    'CREATE TEMP TABLE sample (id integer)',
    'CREATE TABLE hep.sample AS SELECT 1 AS id',
    'CREATE TABLE hep.sample (id integer) TABLESPACE pg_default',
    'ALTER TABLE hep.sample SET SCHEMA public',
    'ALTER TABLE hep.sample OWNER TO postgres',
    'ALTER TABLE hep.sample DROP COLUMN id CASCADE',
    'ALTER TABLE hep.sample DISABLE TRIGGER USER',
    'ALTER VIEW hep.sample RENAME COLUMN id TO number',
    'DROP TABLE hep.sample, public.other',
    'DROP TABLE hep.sample CASCADE',
    'DROP VIEW hep.sample',
    'CREATE SCHEMA fixture',
    'GRANT SELECT ON hep.sample TO PUBLIC',
  ]) assert.equal(await supportsDatabaseWriteSql(statement), false, statement)
})

test('只读 SQL 入口保持原有对象范围并拒绝写入', async () => {
  const relations = [{ schema: 'fixture', name: 'sample' }]
  assert.equal(await supportsDatabaseSql('SELECT id FROM fixture.sample', relations), true)
  assert.equal(await supportsDatabaseSql('SELECT id FROM hep.sample', relations), false)
  assert.equal(await supportsDatabaseSql('UPDATE fixture.sample SET id = 1', relations), false)
})

test('SQL 写入分类返回 PostgreSQL 解析后的目标名称', async () => {
  assert.deepEqual(await inspectDatabaseWriteSql('UPDATE hep.SAMPLE SET label = \'样例\''), {
    operation: 'update', targetNames: ['sample'],
  })
  assert.deepEqual(await inspectDatabaseWriteSql('ALTER TABLE hep."当前表" RENAME TO "新表"'), {
    operation: 'alter', targetNames: ['当前表'],
  })
  assert.deepEqual(await inspectDatabaseWriteSql('DROP TABLE IF EXISTS hep.first, hep."Second"'), {
    operation: 'drop', targetNames: ['first', 'Second'],
  })
})
