import assert from 'node:assert/strict'
import test from 'node:test'
import type { Context } from './types.mts'
import { sqlMigrationsCheck } from './sql-migrations.mts'

test('已提交的 SQL 迁移允许后续追加，拒绝修改和删除', async () => {
  const committed = 'packages/host/hep-persistence-postgres/resources/migrations/0001_initial.sql'
  const next = 'packages/host/hep-persistence-postgres/resources/migrations/0002_next.sql'
  const source = 'SELECT 1;\n'
  const git = (args: string[]) => args[0] === 'ls-tree' ? committed + '\0' : source
  const context = { allFiles: [committed, next], git } as Context
  assert.deepEqual(await sqlMigrationsCheck.run({ ...context, read: () => Buffer.from(source) }), [])
  for (const payload of [Buffer.from('SELECT 2;\n'), undefined]) {
    const findings = await sqlMigrationsCheck.run({ ...context, read: path => path === committed ? payload : Buffer.from(source) })
    assert.deepEqual(findings.map(item => item.path), [committed])
  }
})

test('已提交的旧路径迁移必须原字节归至 H14，禁止旧位置重入', async () => {
  const legacy = 'packages/tooling/hep-deploy/platform-support/store/migrations/0001_initial.sql'
  const canonical = 'packages/host/hep-persistence-postgres/resources/migrations/0001_initial.sql'
  const source = 'SELECT 1;\n'
  const git = (args: string[]) => args[0] === 'ls-tree' ? legacy + '\0' : source
  const run = (files: Map<string, Buffer>) => sqlMigrationsCheck.run({
    allFiles: [...files.keys()], git, read: path => files.get(path),
  } as Context)
  assert.deepEqual(await run(new Map([[canonical, Buffer.from(source)]])), [])
  assert.deepEqual((await run(new Map())).map(item => item.path), [canonical])
  assert.deepEqual((await run(new Map([[canonical, Buffer.from(source + '\n')]]))).map(item => item.path), [canonical])
  assert.deepEqual((await run(new Map([[canonical, Buffer.from(source)], [legacy, Buffer.from(source)]]))).map(item => item.path), [legacy])
})
