import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { corePostgresPaths, corePostgresResources, initializeCorePostgres, purgeCorePostgres, startCorePostgres, stopCorePostgres } from '../core.mts'
import { postgresInstallationProvider as provider } from '../installation-provider.mts'
import { createStore, databaseUrlFile, inspectStore, readDatabaseUrl } from '../store.mts'

const image = process.env.HEP_TEST_POSTGRES_IMAGE
const { sql } = createRequire(new URL('../../plugin/package.json', import.meta.url))('kysely')

test('工作区 PostgreSQL 自动就绪、局部停启和资源隔离', { skip: !image }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'hep-store-core-'))
  const data = join(root, 'data')
  mkdirSync(data)
  writeFileSync(join(data, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: 'workspace-' + randomUUID() }))
  const local = corePostgresPaths(data)
  try {
    const first = await initializeCorePostgres(root, data, image)
    assert.equal(first.status.state, 'ready')
    assert.match(first.address, /^127\.0\.0\.1:\d+$/)
    assert.equal(databaseUrlFile(root), local.appUrlFile)
    const resources = corePostgresResources(local)
    assert.equal(resources.containers.length, 1)
    assert.equal(resources.volumes.length, 1)
    assert.match(resources.containers[0], / running$/)
    assert.equal((await initializeCorePostgres(root, data, image)).address, first.address)
    stopCorePostgres(local, image)
    assert.equal((await inspectStore(local.appUrlFile)).state, 'unreachable')
    startCorePostgres(local, image)
    assert.equal((await inspectStore(local.appUrlFile)).state, 'ready')

    const withApp = async operation => {
      const db = createStore(readDatabaseUrl(local.appUrlFile))
      try { return await operation(db) } finally { await db.destroy() }
    }
    await withApp(db => sql`insert into hep.audit_events (id, actor, action, object_kind, object_id, outcome)
      values ('before-install', 'fixture', 'backup', 'workspace', 'test', 'success')`.execute(db))
    const location = { prefix: root, dataRoot: data, home: root, workspaceId: local.workspaceId, roots: [] }
    const state = provider.discover(location)
    assert.equal(state.running, true)
    const backup = join(root, 'backup')
    mkdirSync(backup)
    const receipt = provider.backup(location, state, backup)
    provider.purge(location, state)
    assert.deepEqual(corePostgresResources(local), { containers: [], volumes: [] })
    await provider.restore(location, state, receipt, backup)
    assert.equal((await withApp(db => sql`select count(*) as count from hep.audit_events`.execute(db))).rows[0].count, '1')
  } finally {
    purgeCorePostgres(local, image)
    assert.deepEqual(corePostgresResources(local), { containers: [], volumes: [] })
    rmSync(root, { recursive: true, force: true })
  }
})
