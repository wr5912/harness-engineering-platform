import assert from 'node:assert/strict'
import { cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { backupInstallation, restoreInstallation, uninstallInstallation } from '../installation-engine.mts'
import { corePostgresPaths, corePostgresResources, initializeCorePostgres, purgeCorePostgres, startCorePostgres, stopCorePostgres } from '@harness-engineering-platform/hep-deploy/postgres-core'
import { createStore, readDatabaseUrl } from '@harness-engineering-platform/hep-persistence-postgres/postgres-store'
import { createPostgresRegistry } from '@harness-engineering-platform/hep-instances/postgres-registry'
import { importInstances } from '@harness-engineering-platform/hep-persistence-postgres/instance-cutover'
import { planInstanceImport } from '@harness-engineering-platform/hep-persistence-postgres/instance-import-source'
import { setEnvironment } from '../../../host/hep-context/contracts/environment.ts'
import { runtimeImageUsage } from '../runtime-image.mts'
import { prepareInstallationRelocation } from '../installation-relocation.mts'
import { bundlePaths } from '../bundle-layout.mts'

const image = process.env.HEP_TEST_POSTGRES_IMAGE
const { activateInstanceDatabase, saveInstance } = createPostgresRegistry(fileURLToPath(new URL('../../../../', import.meta.url)))
const { sql } = createRequire(new URL('../platform-support/plugin/package.json', import.meta.url))('kysely')

function stagePostgresProjections(prefix) {
  const tool = join(prefix, 'packages/tooling/hep-deploy')
  mkdirSync(tool, { recursive: true })
  writeFileSync(join(tool, 'package.json'), JSON.stringify({ exports: { './postgres-projections': './postgres-projections.mts' } }))
  writeFileSync(join(tool, 'postgres-projections.mts'), `export * from ${JSON.stringify(new URL('../postgres-projections.mts', import.meta.url).href)}\n`)
}

function stagePostgresInstanceDatabase(prefix) {
  const pkg = join(prefix, 'packages/host/hep-persistence-postgres')
  mkdirSync(join(pkg, 'contracts'), { recursive: true })
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({ type: 'module', exports: { './instance-database': './contracts/instance-database.ts' } }))
  const source = new URL('../../../host/hep-persistence-postgres/contracts/instance-database.ts', import.meta.url)
  writeFileSync(join(pkg, 'contracts/instance-database.ts'), `export * from ${JSON.stringify(source.href)}\n`)
}

test('安装引擎实测 PostgreSQL 的备份、清除及恢复', { skip: !image, timeout: 180_000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-install-pg-'))
  const installed = join(root, 'installed')
  const prefix = join(installed, bundlePaths.program), data = join(installed, bundlePaths.data)
  const workspaceId = `workspace-install-pg-${randomUUID()}`
  const variables = ['HEP_DATABASE_URL_FILE', 'XDG_CONFIG_HOME']
  const original = Object.fromEntries(variables.map(key => [key, process.env[key]]))
  delete process.env.HEP_DATABASE_URL_FILE
  process.env.XDG_CONFIG_HOME = join(root, 'xdg')
  for (const directory of [join(prefix, '.hep/state'), data, join(installed, bundlePaths.managerHome),
    join(installed, bundlePaths.business)]) mkdirSync(directory, { recursive: true })
  writeFileSync(join(dirname(data), '.manager-workspace'), 'fixture')
  const commit = 'a'.repeat(40), origin = name => `https://example.invalid/${name}.git`
  writeFileSync(join(prefix, '.hep/state/installation.json'), JSON.stringify({
    schemaVersion: 1, package: { arch: process.arch === 'arm64' ? 'arm64' : 'amd64', commit }, files: [],
    data: { commit }, source: { programOrigin: origin('program'), dataOrigin: origin('data') },
    workspace: { repositories: [['control', '.'], ['manager-home', bundlePaths.managerHome], ['business', bundlePaths.business]]
      .map(([name, path]) => ({ name, path, origin: origin(name), commit })) },
  }))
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
  stagePostgresProjections(prefix)
  stagePostgresInstanceDatabase(prefix)
  const { source_digest: digest } = planInstanceImport(data)
  await importInstances(data, local.appUrlFile, digest)
  await activateInstanceDatabase(data, local.appUrlFile, digest)
  setEnvironment({ root: prefix, entries: ['HEP_INSTANCE_PG_ENABLED=true'] })
  const imageId = 'sha256:' + 'a'.repeat(64)
  await saveInstance(data, local.appUrlFile, { name: 'registered-fixture', agent_id: 'fixture', asset_root: data, workspace_id: workspaceId,
    source_id: 'business:fixture', image_id: imageId, status: 'stopped', port: 18291 })
  const legacy = join(data, '.hep/state/instances/legacy-fixture')
  mkdirSync(legacy, { recursive: true })
  writeFileSync(join(legacy, 'instance.json'), JSON.stringify({ name: 'legacy-fixture', image_id: imageId }))
  const usage = () => runtimeImageUsage(data, imageId, prefix)
  assert.deepEqual((await usage()).instances, [{ name: 'registered-fixture', image_id: imageId, image_tag: undefined }])
  stopCorePostgres(local, image)
  await assert.rejects(usage(), error => ['ECONNREFUSED', '57P01'].includes(error.code))
  startCorePostgres(local, image)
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
  for (const file of [local.adminUrlFile, local.appUrlFile, local.imageReference]) {
    assert.equal(statSync(file).mode & 0o777, 0o600)
  }
  assert.deepEqual(readdirSync(join(data, '.tmp/work')), [])
  assert.deepEqual((await dbCall(sql`select id from hep.audit_events where id='install-engine'`)).rows, [{ id: 'install-engine' }])
  assert.deepEqual((await usage()).instances.map(instance => instance.name), ['registered-fixture'])
})

test('五仓迁移使用同一 PostgreSQL 卷并回滚新 schema 对象及工作区归属', { skip: !image, timeout: 180_000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-relocate-pg-'))
  const workspaceId = `workspace-relocate-pg-${randomUUID()}`
  const placement = name => {
    const path = join(root, name)
    return { prefix: join(path, 'program'), dataRoot: join(path, 'data'), home: join(path, 'home'), workspaceId,
      roots: [{ id: 'workspace', path }] }
  }
  const source = placement('old'), target = placement('new')
  const originalConfig = process.env.XDG_CONFIG_HOME
  process.env.XDG_CONFIG_HOME = join(root, 'xdg')
  mkdirSync(join(source.prefix, '.hep/state'), { recursive: true })
  mkdirSync(source.dataRoot)
  const descriptor = join(source.dataRoot, 'workspace.json')
  writeFileSync(descriptor, JSON.stringify({ schemaVersion: 1, id: workspaceId }))
  writeFileSync(join(source.prefix, '.hep/state/installation.json'), JSON.stringify({ schemaVersion: 1,
    package: { arch: process.arch === 'arm64' ? 'arm64' : 'amd64' }, files: [] }))
  const database = corePostgresPaths(source.dataRoot), relocatedDatabase = corePostgresPaths(target.dataRoot, workspaceId)
  t.after(() => {
    try { purgeCorePostgres(database, image) }
    finally {
      if (originalConfig === undefined) delete process.env.XDG_CONFIG_HOME
      else process.env.XDG_CONFIG_HOME = originalConfig
      rmSync(root, { recursive: true, force: true })
    }
  })
  assert.equal((await initializeCorePostgres(source.prefix, source.dataRoot, image)).status.state, 'ready')
  stagePostgresProjections(source.prefix)
  mkdirSync(join(source.prefix, 'packages/tooling/hep-deploy/platform-support'))
  symlinkSync(fileURLToPath(new URL('../platform-support/store', import.meta.url)), join(source.prefix, 'packages/tooling/hep-deploy/platform-support/store'), 'dir')
  const { source_digest: digest } = planInstanceImport(source.dataRoot)
  await importInstances(source.dataRoot, database.appUrlFile, digest)
  await activateInstanceDatabase(source.dataRoot, database.appUrlFile, digest)
  setEnvironment({ root: source.prefix, entries: ['HEP_INSTANCE_PG_ENABLED=true', 'HEP_DATA_ROOT=' + source.dataRoot] })
  await saveInstance(source.dataRoot, database.appUrlFile, { name: 'pg-retained', agent_id: 'fixture', asset_root: source.dataRoot,
    workspace_id: workspaceId, source_id: 'business:fixture', status: 'stopped', port: 18292 })
  const volumes = corePostgresResources(database).volumes
  const operation = await prepareInstallationRelocation(source, target)
  await operation.detach()
  cpSync(source.roots[0].path, target.roots[0].path, { recursive: true, verbatimSymlinks: true })
  writeFileSync(join(target.dataRoot, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: workspaceId, legacyRoots: [source.dataRoot] }))
  setEnvironment({ root: target.prefix, entries: ['HEP_DATA_ROOT=' + target.dataRoot, 'HEP_DATABASE_URL_FILE=' + relocatedDatabase.appUrlFile] })
  await operation.attach()
  assert.deepEqual(corePostgresResources(relocatedDatabase).volumes, volumes)
  const query = async (path, statement) => {
    const db = createStore(readDatabaseUrl(path))
    try { return (await statement.execute(db)).rows }
    finally { await db.destroy() }
  }
  const registered = sql`select root from hep.workspaces where id=${workspaceId}`
  assert.deepEqual(await query(relocatedDatabase.appUrlFile, registered), [{ root: target.dataRoot }])
  await query(relocatedDatabase.adminUrlFile, sql`create table hep.new_version_fixture (id integer)`)
  await operation.rollbackTarget()
  await operation.restoreSource(true)
  assert.deepEqual(await query(database.appUrlFile, registered), [{ root: source.dataRoot }])
  assert.deepEqual(await query(database.appUrlFile, sql`select to_regclass('hep.new_version_fixture') as name`), [{ name: null }])
  assert.deepEqual(await query(database.appUrlFile, sql`select name from hep.instances where workspace_id=${workspaceId}`), [{ name: 'pg-retained' }])
  operation.clearDatabaseBackup()
})
