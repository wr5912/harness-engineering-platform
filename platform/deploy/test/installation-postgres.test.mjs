import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import test from 'node:test'
import { backupInstallation, restoreInstallation, uninstallInstallation } from '../installation-engine.mts'
import { corePostgresPaths, corePostgresResources, initializeCorePostgres, purgeCorePostgres } from '../../store/core.mts'
import { createStore, readDatabaseUrl } from '../../store/store.mts'

const image = process.env.HEP_TEST_POSTGRES_IMAGE
const { sql } = createRequire(new URL('../../plugin/package.json', import.meta.url))('kysely')

test('安装引擎实测 PostgreSQL 的备份、清除及恢复', { skip: !image, timeout: 180_000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-install-pg-'))
  const prefix = join(root, 'program'), data = join(root, 'data'), workspaceId = `workspace-install-pg-${randomUUID()}`
  const variables = ['HEP_DATABASE_URL_FILE', 'XDG_CONFIG_HOME']
  const original = Object.fromEntries(variables.map(key => [key, process.env[key]]))
  delete process.env.HEP_DATABASE_URL_FILE
  process.env.XDG_CONFIG_HOME = join(root, 'xdg')
  mkdirSync(join(prefix, '.local'), { recursive: true })
  mkdirSync(data)
  writeFileSync(join(prefix, '.local/installation.json'), JSON.stringify({ schemaVersion: 1, package: { arch: process.arch === 'arm64' ? 'arm64' : 'amd64' }, files: [] }))
  writeFileSync(join(data, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: workspaceId }))
  const local = corePostgresPaths(data, workspaceId)
  t.after(() => {
    try {
      purgeCorePostgres(local, image)
      assert.deepEqual(corePostgresResources(local), { containers: [], volumes: [] })
    } finally {
      for (const key of variables) {
        if (original[key] === undefined) delete process.env[key]
        else process.env[key] = original[key]
      }
      rmSync(root, { recursive: true, force: true })
    }
  })
  const initialized = await initializeCorePostgres(prefix, data, image)
  assert.equal(initialized.status.state, 'ready')
  const dbCall = async query => {
    const handle = createStore(readDatabaseUrl(local.appUrlFile))
    try { return await query.execute(handle) } finally { await handle.destroy() }
  }
  await dbCall(sql`insert into hep.audit_events (id, actor, action, object_kind, object_id, outcome)
    values ('install-engine', 'fixture', 'backup', 'workspace', 'fixture', 'success')`)
  const options = { prefix, dataRoot: data, backupDir: join(root, 'backup-assets'), yes: true }
  const preview = await backupInstallation({ ...options, dryRun: true })
  assert.deepEqual(preview.plan.providers, ['postgres'])
  assert.deepEqual(preview.plan.volumes, [], '数据库卷由 PG 提供者处理')
  const backup = await backupInstallation(options)
  assert.equal(backup.status, 'backed-up')
  assert.deepEqual((await dbCall(sql`select id from hep.audit_events where id='install-engine'`)).rows, [{ id: 'install-engine' }])
  assert.equal((await uninstallInstallation(options)).status, 'uninstalled')
  assert.deepEqual(corePostgresResources(local), { containers: [], volumes: [] })
  assert.equal((await restoreInstallation(backup.backup)).status, 'restored')
  assert.deepEqual((await dbCall(sql`select id from hep.audit_events where id='install-engine'`)).rows, [{ id: 'install-engine' }])
})
