import assert from 'node:assert/strict'
import test from 'node:test'
import type { Context } from '../../check/types.mts'
import { sqlMigrationsCheck } from '../../check/sql-migrations.mts'

test('已提交的 SQL 迁移允许后续追加，拒绝修改和删除', async () => {
  const committed = 'platform/store/migrations/0001_initial.sql'
  const next = 'platform/store/migrations/0002_next.sql'
  const source = 'SELECT 1;\n'
  const git = (args: string[]) => args[0] === 'ls-tree' ? committed + '\0' : source
  const context = { files: [committed, next], git } as Context
  assert.deepEqual(await sqlMigrationsCheck.run({ ...context, read: () => Buffer.from(source) }), [])
  for (const payload of [Buffer.from('SELECT 2;\n'), undefined]) {
    const findings = await sqlMigrationsCheck.run({ ...context, read: path => path === committed ? payload : Buffer.from(source) })
    assert.deepEqual(findings.map(item => item.path), [committed])
  }
})
