import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { backupInstallation, restoreInstallation, uninstallInstallation } from '../installation-engine.mts'
import { corePostgresPaths, corePostgresResources, initializeCorePostgres, purgeCorePostgres, startCorePostgres, stopCorePostgres } from '@harness-engineering-platform/hep-deploy/postgres-core'
import { createStore, readDatabaseUrl } from '@harness-engineering-platform/hep-persistence-postgres/postgres-store'
import { listWorkspaceAudit, recordWorkspaceAudit } from '@harness-engineering-platform/hep-persistence-postgres/audit'
import { createPostgresRegistry } from '@harness-engineering-platform/hep-instances/postgres-registry'
import { activateFreshDatabase } from '../fresh-database.mts'
import { setEnvironment } from '../../../host/hep-context/contracts/environment.ts'
import { runtimeImageUsage } from '../runtime-image.mts'
import { installationReplacement, prepareInstallationReplacement } from '../installation-relocation.mts'
import { bundlePaths } from '../bundle-layout.mts'
import { workspaceInstallDataPath } from '../workspace.mts'
import { allocateCommandScratch, cleanTmp } from '../layout/temporary-gc.mts'
import { contract, initInstanceWorkspace, workspaceDirectoryLayout } from '../../../host/hep-context/contracts/directory-layout.ts'
import { platformInstallationGeneration } from '../../../host/hep-context/contracts/installed-workspace-identity.ts'

const image = process.env.HEP_TEST_POSTGRES_IMAGE
const dataDirectory = workspaceInstallDataPath(contract.splitWorkspace.version)
const { saveInstance } = createPostgresRegistry(fileURLToPath(new URL('../../../../', import.meta.url)))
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
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: '@harness-engineering-platform/hep-persistence-postgres',
    type: 'module', exports: { './instance-database': './contracts/instance-database.ts' } }))
  const source = new URL('../../../host/hep-persistence-postgres/contracts/instance-database.ts', import.meta.url)
  writeFileSync(join(pkg, 'contracts/instance-database.ts'), `export * from ${JSON.stringify(source.href)}\n`)
}

function deferredCommandEntries(root, owners) {
  const registry = workspaceDirectoryLayout(root).gc.receiptDirectories.workspace
  return owners.flatMap(owner => {
    const scratch = allocateCommandScratch(root, owner, 'workspace', { deferCollection: true })
    writeFileSync(join(scratch.path, 'rebuildable'), '需要由 GC 回收的命令暂存')
    scratch.close()
    const path = relative(root, scratch.path)
    return [path, join(registry, `record-${createHash('sha256').update(path).digest('hex')}.json`)]
  })
}

test('安装引擎实测 PostgreSQL 的备份、清除及恢复', { skip: !image, timeout: 180_000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-install-pg-'))
  const installed = join(root, 'installed')
  const prefix = join(installed, bundlePaths.program), data = join(installed, dataDirectory)
  const workspaceId = `workspace-install-pg-${randomUUID()}`
  const variables = ['HEP_DATABASE_URL_FILE', 'XDG_CONFIG_HOME']
  const original = Object.fromEntries(variables.map(key => [key, process.env[key]]))
  delete process.env.HEP_DATABASE_URL_FILE
  process.env.XDG_CONFIG_HOME = join(root, 'xdg')
  for (const directory of [join(prefix, '.hep/state'), data, join(installed, bundlePaths.managerHome),
    join(installed, bundlePaths.business)]) mkdirSync(directory, { recursive: true })
  writeFileSync(join(installed, dirname(bundlePaths.business), '.manager-workspace'), 'fixture')
  const commit = 'a'.repeat(40), origin = name => `https://example.invalid/${name}.git`
  const installation = join(prefix, '.hep/state/installation.json')
  const receipt = {
    schemaVersion: 1, package: { arch: process.arch === 'arm64' ? 'arm64' : 'amd64', commit }, files: [],
    data: { commit, workspaceId }, source: { programOrigin: origin('program'), dataOrigin: origin('data') },
    workspace: { directoryLayoutVersion: contract.splitWorkspace.version,
      repositories: [['control', '.'], ['manager-home', bundlePaths.managerHome], ['business', bundlePaths.business]]
      .map(([name, path]) => ({ name, path, origin: origin(name), commit })) },
  }
  writeFileSync(installation, JSON.stringify({ ...receipt, installationGeneration: platformInstallationGeneration }))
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
  assert.equal((await activateFreshDatabase(prefix, data, image)).status, 'activated')
  const imageId = 'sha256:' + 'a'.repeat(64)
  await saveInstance(data, local.appUrlFile, { name: 'registered-fixture', agent_id: 'fixture', asset_root: data, workspace_id: workspaceId,
    source_id: 'business:fixture', image_id: imageId, status: 'stopped', port: 18291 })
  const legacy = initInstanceWorkspace(installed, 'legacy-fixture')
  writeFileSync(join(legacy.instanceRoot, 'instance.json'), JSON.stringify({ name: 'legacy-fixture', image_id: imageId }))
  const task = join(legacy.projectWorkspace, 'draft.txt')
  writeFileSync(task, '持久任务文件')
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
  const deferred = deferredCommandEntries(installed, [installed, prefix, data])
  const { receipt: gcReceipt } = cleanTmp(installed, { apply: true, inspectOccupancy: () => () => false })
  const receiptBytes = readFileSync(join(installed, gcReceipt))
  const options = { prefix, dataRoot: data, backupDir: join(root, 'backup-assets'), yes: true }
  const originalResources = corePostgresResources(local)
  const legacyReceipt = JSON.stringify(receipt)
  writeFileSync(installation, legacyReceipt)
  await assert.rejects(backupInstallation(options), /旧版或无法识别的安装代际/)
  await assert.rejects(uninstallInstallation(options), /旧版或无法识别的安装代际/)
  assert.equal(readFileSync(installation, 'utf8'), legacyReceipt)
  assert.equal(existsSync(options.backupDir), false)
  assert.deepEqual(corePostgresResources(local), originalResources)
  writeFileSync(installation, JSON.stringify({ ...receipt, installationGeneration: platformInstallationGeneration }))
  const preview = await backupInstallation({ ...options, dryRun: true })
  assert.deepEqual(preview.plan.providers, ['postgres'])
  assert.deepEqual(preview.plan.volumes, [], '数据库卷由 PG 提供者处理')
  const backup = await backupInstallation(options)
  assert.equal(backup.status, 'backed-up')
  const { files } = JSON.parse(readFileSync(join(backup.backup, 'backup-manifest.json'), 'utf8'))
  const contents = execFileSync('tar', ['--list', '--file', join(backup.backup, files[0].file)], { encoding: 'utf8' }).split('\n')
  for (const path of deferred) assert.ok(!contents.some(item => item === `./${path}` || item.startsWith(`./${path}/`)), path)
  assert.deepEqual((await dbCall(sql`select id from hep.audit_events where id='install-engine'`)).rows, [{ id: 'install-engine' }])
  assert.equal((await uninstallInstallation(options)).status, 'uninstalled')
  assert.deepEqual(corePostgresResources(local), { containers: [], volumes: [] })
  const backupRecord = join(backup.backup, 'backup-manifest.json')
  const originalBackup = readFileSync(backupRecord)
  const wrong = JSON.parse(originalBackup)
  wrong.installation.dataRoot = join(installed, bundlePaths.data)
  writeFileSync(backupRecord, JSON.stringify(wrong))
  await assert.rejects(restoreInstallation(backup.backup), /备份文件根与安装归属不一致/)
  assert.equal(existsSync(installed), false)
  writeFileSync(backupRecord, originalBackup)
  assert.equal((await restoreInstallation(backup.backup, true)).installation.dataRoot, data)
  assert.equal((await restoreInstallation(backup.backup)).status, 'restored')
  assert.equal(existsSync(join(installed, bundlePaths.data)), false)
  for (const file of [local.adminUrlFile, local.appUrlFile, local.imageReference]) {
    assert.equal(statSync(file).mode & 0o777, 0o600)
  }
  for (const path of deferred) assert.equal(existsSync(join(installed, path)), false, path)
  assert.equal(readFileSync(task, 'utf8'), '持久任务文件')
  assert.deepEqual(readFileSync(join(installed, gcReceipt)), receiptBytes)
  assert.deepEqual((await dbCall(sql`select id from hep.audit_events where id='install-engine'`)).rows, [{ id: 'install-engine' }])
  assert.deepEqual((await usage()).instances.map(instance => instance.name), ['registered-fixture'])
})

function postgresSecretMount(local) {
  const [container] = corePostgresResources(local).containers
  assert.ok(container)
  const { id, mounts } = JSON.parse(execFileSync('docker', ['container', 'inspect', '--format',
    '{"id":{{json .Id}},"mounts":{{json .Mounts}}}', container.split(' ')[0]], { encoding: 'utf8' }))
  assert.ok(mounts.some(mount => mount.Type === 'bind' && mount.RW === false && mount.Source === local.adminSecret), 'PostgreSQL 未只读绑定本数据根下的凭据文件')
  return id
}

async function verifyPostgresReplacement(t, { authority = true, hasRegistration = true, stopped = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'hep-relocate-pg-'))
  const workspaceId = `workspace-relocate-pg-${randomUUID()}`
  const installed = join(root, 'installed')
  const location = {
    prefix: join(installed, bundlePaths.program), dataRoot: join(installed, dataDirectory),
    home: join(installed, bundlePaths.managerHome), workspaceId,
    roots: [{ id: 'workspace', path: installed }],
  }
  const backup = join(root, 'previous-installation')
  const originalConfig = process.env.XDG_CONFIG_HOME
  process.env.XDG_CONFIG_HOME = join(root, 'xdg')
  mkdirSync(join(location.prefix, '.hep/state'), { recursive: true })
  mkdirSync(location.dataRoot, { recursive: true })
  const descriptor = join(location.dataRoot, 'workspace.json')
  writeFileSync(descriptor, JSON.stringify({ schemaVersion: 1, id: workspaceId }))
  const database = corePostgresPaths(location.dataRoot)
  t.after(() => {
    try {
      purgeCorePostgres(database, image)
      assert.deepEqual(corePostgresResources(database), { containers: [], volumes: [] })
    }
    finally {
      if (originalConfig === undefined) delete process.env.XDG_CONFIG_HOME
      else process.env.XDG_CONFIG_HOME = originalConfig
      rmSync(root, { recursive: true, force: true })
    }
  })
  assert.equal((await initializeCorePostgres(location.prefix, location.dataRoot, image)).status.state, 'ready')
  stagePostgresProjections(location.prefix)
  stagePostgresInstanceDatabase(location.prefix)
  if (hasRegistration) {
    assert.equal((await activateFreshDatabase(location.prefix, location.dataRoot, image)).status, 'activated')
    await saveInstance(location.dataRoot, database.appUrlFile, { name: 'pg-retained', agent_id: 'fixture', asset_root: location.dataRoot,
      workspace_id: workspaceId, source_id: 'business:fixture', status: 'stopped', port: 18292 })
  }
  setEnvironment({ root: location.prefix, entries: [`HEP_INSTANCE_PG_ENABLED=${authority}`, 'HEP_DATA_ROOT=' + location.dataRoot] })
  const auditEvent = { actor: 'local-fixture', action: 'account/password-change', objectKind: 'platform-account', objectId: 'test-account' }
  const auditOutcomes = async (data, file) => (await listWorkspaceAudit(data, file))
    .filter(event => event.actor === auditEvent.actor).map(event => event.outcome)
  await recordWorkspaceAudit(location.dataRoot, database.appUrlFile, { ...auditEvent, outcome: 'before-move' })
  const volumes = corePostgresResources(database).volumes
  assert.ok(volumes.length > 0)
  const originalContainer = postgresSecretMount(database)
  const other = corePostgresPaths(join(root, 'not-the-current-data-root'), workspaceId)
  cpSync(database.directory, other.directory, { recursive: true })
  assert.throws(() => startCorePostgres(other, image), /仍在使用另一数据根的凭据/)
  assert.equal(postgresSecretMount(database), originalContainer)
  if (stopped) stopCorePostgres(database, image)
  const operation = await prepareInstallationReplacement(location, location)
  await operation.detach()
  assert.deepEqual(corePostgresResources(database), { containers: [], volumes })
  renameSync(installed, backup)
  operation.sourceDirectoryMoved(backup)
  cpSync(join(backup, bundlePaths.program), location.prefix, { recursive: true, verbatimSymlinks: true })
  cpSync(join(backup, dataDirectory), location.dataRoot, { recursive: true, verbatimSymlinks: true })
  await operation.attach()
  assert.deepEqual(corePostgresResources(database).volumes, volumes)
  const migratedContainer = postgresSecretMount(database)
  assert.notEqual(migratedContainer, originalContainer)
  if (stopped) {
    assert.match(corePostgresResources(database).containers[0], / exited$/)
    startCorePostgres(database, image)
  }
  const query = async (path, statement) => {
    const db = createStore(readDatabaseUrl(path))
    try { return (await statement.execute(db)).rows }
    finally { await db.destroy() }
  }
  const registered = sql`select root from hep.workspaces where id=${workspaceId}`
  await recordWorkspaceAudit(location.dataRoot, database.appUrlFile, { ...auditEvent, outcome: 'after-move' })
  assert.deepEqual(await auditOutcomes(location.dataRoot, database.appUrlFile), ['after-move', 'before-move'])
  assert.deepEqual(await query(database.appUrlFile, registered), hasRegistration ? [{ root: location.dataRoot }] : [])
  await query(database.adminUrlFile, sql`create table hep.new_version_fixture (id integer)`)
  const saved = JSON.parse(JSON.stringify({ snapshot: operation.snapshot, progress: operation.progress }))
  const recovery = installationReplacement(location, location, saved.snapshot, saved.progress)
  await recovery.rollbackTarget()
  assert.deepEqual(corePostgresResources(database), { containers: [], volumes })
  rmSync(installed, { recursive: true })
  renameSync(backup, installed)
  await recovery.restoreSource(true)
  const originalRestored = postgresSecretMount(database)
  assert.notEqual(originalRestored, migratedContainer)
  if (stopped) {
    assert.match(corePostgresResources(database).containers[0], / exited$/)
    startCorePostgres(database, image)
  }
  assert.deepEqual(corePostgresResources(database).volumes, volumes)
  assert.deepEqual(await query(database.appUrlFile, registered), hasRegistration ? [{ root: location.dataRoot }] : [])
  assert.deepEqual(await query(database.appUrlFile, sql`select to_regclass('hep.new_version_fixture') as name`), [{ name: null }])
  assert.deepEqual(await query(database.appUrlFile, sql`select name from hep.instances where workspace_id=${workspaceId}`),
    hasRegistration ? [{ name: 'pg-retained' }] : [])
  assert.deepEqual(await auditOutcomes(location.dataRoot, database.appUrlFile), ['before-move'])
  const retry = installationReplacement(location, location, saved.snapshot, JSON.parse(JSON.stringify(recovery.progress)))
  await retry.restoreSource(true)
  assert.equal(postgresSecretMount(database), originalRestored)
  retry.clearDatabaseBackup()
}

test('同代际更新复用 PostgreSQL 卷，回退时还原数据和 schema', { skip: !image, timeout: 180_000 },
  t => verifyPostgresReplacement(t))
test('只使用 PostgreSQL 审计的已登记工作区更新后仍可写入账号审计', { skip: !image, timeout: 180_000 },
  t => verifyPostgresReplacement(t, { authority: false }))
test('未登记工作区更新和回退保留审计记录与原停机状态', { skip: !image, timeout: 180_000 },
  t => verifyPostgresReplacement(t, { authority: false, hasRegistration: false, stopped: true }))
