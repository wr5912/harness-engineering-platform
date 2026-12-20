import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { createWorkspaceOperation } from '../../../../host/hep-context/contracts/paths.ts'
import { join } from 'node:path'
import test from 'node:test'
import { randomUUID } from 'node:crypto'
import { corePostgresPaths, corePostgresResources, initializeCorePostgres, purgeCorePostgres, startCorePostgres, stopCorePostgres } from '@harness-engineering-platform/hep-deploy/postgres-core'
import { postgresInstallationProvider as provider } from '@harness-engineering-platform/hep-deploy/postgres-installation-provider'
import { createStore, databaseUrlFile, inspectStore, readDatabaseUrl, sql } from '@harness-engineering-platform/hep-persistence-postgres/postgres-store'

const image = process.env.HEP_TEST_POSTGRES_IMAGE

test('工作区 PostgreSQL 清理保留的专用网络', { skip: !image }, () => {
  const root = mkdtempSync(join(tmpdir(), 'hep-store-core-network-'))
  const local = corePostgresPaths(root, 'workspace-zz-test-postgres-cleanup-' + randomUUID())
  let network
  const inspect = id => spawnSync('docker', ['network', 'inspect', id], { stdio: 'ignore' }).status
  try {
    network = execFileSync('docker', ['network', 'create', '--label', 'com.docker.compose.network=default',
      '--label', `com.docker.compose.project=${local.project}`, '--label', `io.hep.workspace=${local.workspaceId}`,
      '--label', 'io.hep.component=postgres', `${local.project}_default`], { encoding: 'utf8' }).trim()
    assert.deepEqual(corePostgresResources(local), { containers: [], volumes: [] })
    assert.equal(inspect(network), 0)
    purgeCorePostgres(local, image)
    assert.equal(inspect(network), 1)
  } finally {
    if (network && inspect(network) === 0) execFileSync('docker', ['network', 'rm', network])
    rmSync(root, { recursive: true, force: true })
  }
})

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
    const containerId = () => execFileSync('docker', ['container', 'inspect', '--format', '{{.Id}}', resources.containers[0].split(' ')[0]], { encoding: 'utf8' }).trim()
    const originalContainer = containerId()
    assert.equal((await initializeCorePostgres(root, data, image)).address, first.address)
    assert.equal(containerId(), originalContainer)
    stopCorePostgres(local, image)
    assert.equal((await inspectStore(local.appUrlFile)).state, 'unreachable')
    startCorePostgres(local, image)
    assert.equal((await inspectStore(local.appUrlFile)).state, 'ready')
    assert.equal(containerId(), originalContainer)

    const withApp = async operation => {
      const db = createStore(readDatabaseUrl(local.appUrlFile))
      try { return await operation(db) } finally { await db.destroy() }
    }
    await withApp(db => sql`insert into hep.audit_events (id, actor, action, object_kind, object_id, outcome)
      values ('before-install', 'fixture', 'backup', 'workspace', 'test', 'success')`.execute(db))
    const location = { prefix: root, dataRoot: data, home: root, workspaceId: local.workspaceId, roots: [] }
    const state = provider.discover(location)
    assert.equal(state.running, true)
    const backup = createWorkspaceOperation(root, 'postgres-test-backup')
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
