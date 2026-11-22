import assert from 'node:assert/strict'
import { statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { isolatedWorkspace, mockJsonServer, readReplay, temporaryPgSchema } from '../testkit/index.mts'

test('隔离工作区和本地回放仅使用固定样本', async t => {
  const workspace = isolatedWorkspace(t, 'hep-testkit-')
  assert.equal(statSync(workspace.home).mode & 0o777, 0o700)
  assert.ok(workspace.env.XDG_CONFIG_HOME.startsWith(workspace.root + '/'))
  const file = join(workspace.root, 'fixture.json')
  writeFileSync(file, JSON.stringify({ 'POST /sample': { status: 201, body: { label: 'sample' } } }))
  const origin = await mockJsonServer(t, readReplay(file))
  const matching = await fetch(origin + '/sample', { method: 'POST', body: 'input' })
  assert.equal(matching.status, 201)
  assert.deepEqual(await matching.json(), { label: 'sample' })
  const unknown = await fetch(origin + '/new')
  assert.equal(unknown.status, 404)
  assert.deepEqual(await unknown.json(), { code: 'sample_not_found' })
})

test('PostgreSQL 样本只清理由当前测试生成的 schema', async () => {
  const cleanup = [], statements = []
  const schema = await temporaryPgSchema({ after: operation => cleanup.push(operation) }, { query: async statement => statements.push(statement) })
  assert.match(schema, /^hep_test_[0-9a-f]{32}$/)
  await cleanup[0]()
  assert.deepEqual(statements, [`CREATE SCHEMA ${schema}`, `DROP SCHEMA ${schema} CASCADE`])
})
