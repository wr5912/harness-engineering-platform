import { installCatalogFixture } from '../../support/mcp-catalog.mts'
import assert from 'node:assert/strict'
import { execFile, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { mkdir, readFile, rename, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import { promisify } from 'node:util'
import { setEnvironment } from '../../../packages/host/hep-context/contracts/environment.ts'
import { openMcpContractStore } from '../../../packages/host/hep-persistence-postgres/contracts/mcp-contract-store.ts'
import { mcpCatalogPolicy } from '../../../packages/host/hep-mcp/contracts/contract-catalog.ts'
import { mcpAuthorityProjectionPath } from '@harness-engineering-platform/hep-mcp/credential-projection'
import { loadMcpRegistryWriter, reconcileMcpRegistry, refreshMcpRegistry, saveMcpRegistry } from '@harness-engineering-platform/hep-mcp/postgres-registry'
import { createStore, readDatabaseUrl } from '@harness-engineering-platform/hep-persistence-postgres/postgres-store'
import { isolatedWorkspace } from '../../support/testkit.mts'
import { McpConfigStore } from '../../../packages/host/hep-mcp/contracts/configuration-store.ts'
import { mcpRuntimeCatalogPath } from '../../../packages/host/hep-mcp/contracts/runtime-catalog.ts'
import { readPlatformMcpSharedToken as readMcpSharedToken, platformMcpConfigurationScope } from '@harness-engineering-platform/hep-mcp/mcp-configuration-scope'
import { workspaceIdentity } from '../../../packages/host/hep-context/contracts/workspace.ts'
import { mcpCutoverBackup, seedMcpPredecessors } from './mcp-cutover-fixture.mjs'

const program = fileURLToPath(new URL('../../../', import.meta.url))
const fixtureKey = 'test-local-weather-credential'
const fixtureToken = 'b'.repeat(64)
const service = { id: 'weather', kind: 'openapi', url: 'http://127.0.0.1:1/weather.json', authKind: 'header' }

function callOptions(env) {
  return { cwd: program, env: { ...process.env, ...env }, encoding: 'utf8', timeout: 20000 }
}

function migrationArgs(data, ...args) {
  return [join(program, 'apps/cli/hep.mts'), 'data', 'migrate-domain', 'mcp', '--data-root', data, '--json', ...args]
}

function call(data, env, ...args) {
  return spawnSync(process.execPath, migrationArgs(data, ...args), callOptions(env))
}

function checked(result) {
  assert.equal(result.status, 0, result.error?.message ?? result.stderr)
  return JSON.parse(result.stdout)
}

function blocked(result, pattern) {
  assert.equal(result.status, 1, result.stdout || result.error?.message)
  assert.match(result.stderr, pattern)
}

async function configure(data, value = fixtureKey, bearer = fixtureToken) {
  const document = { schemaVersion: 2, publicationAuth: { bearerToken: bearer }, groups: [],
    servers: [{ id: service.id, specUrl: service.url, enabled: true, tools: { mode: 'all', names: [] },
      auth: { type: 'header', name: 'X-Fixture-Authorization', value } },
    { id: 'calendar', enabled: false, tools: { mode: 'selected', names: [] }, auth: { type: 'none' } }] }
  await mkdir(join(data, 'mcp'), { recursive: true })
  const path = join(data, 'mcp/manager.json')
  await writeFile(path, JSON.stringify(document, null, 2) + '\n', { mode: 0o600 })
  return path
}

test('MCP 迁移预览只公开登记元数据，源配置字节保持一致', async t => {
  const { data, env } = isolatedWorkspace(t, 'hep-mcp-plan-')
  const path = await configure(data)
  const before = await readFile(path)
  const result = call(data, env, '--dry-run')
  assert.equal(result.status, 0, result.stderr)
  const plan = JSON.parse(result.stdout)
  assert.deepEqual(plan.services.map(item => [item.id, item.credential_configured]), [['weather', true], ['calendar', false]])
  assert.equal(plan.publication_configured, true)
  assert.equal(result.stdout.includes(fixtureKey) || result.stdout.includes(fixtureToken), false)
  assert.deepEqual(await readFile(path), before)
})

const urlFile = process.env.HEP_TEST_MCP_REGISTRY_POSTGRES_FILE
const postgresImage = process.env.HEP_TEST_POSTGRES_IMAGE

test('MCP 正式切换核对前序、同一备份及锁后来源', { skip: !urlFile, timeout: 90000 }, async t => {
  const { data, env, program: installed } = isolatedWorkspace(t, 'hep-mcp-cutover-')
  const path = await configure(data)
  const digest = checked(call(data, env, '--dry-run')).source_digest
  const stale = await mcpCutoverBackup(data, urlFile, 'before-predecessors.dump')
  const args = (action, archive) => [action, '--source-digest', digest, '--url-file', urlFile, ...(archive ? ['--backup-file', archive] : [])]
  const change = (action, archive) => call(data, env, ...args(action, archive))
  blocked(change('--apply'), /--backup-file/)
  blocked(change('--apply', stale.archive), /前序域 instances 尚未激活/)
  await seedMcpPredecessors(data, installed, urlFile)
  blocked(change('--apply', stale.archive), /备份开始时尚未确认所需前序域/)
  const backup = await mcpCutoverBackup(data, urlFile)
  const another = await mcpCutoverBackup(data, urlFile, 'another.dump')
  const workspace = workspaceIdentity(data)
  const db = createStore(readDatabaseUrl(urlFile))
  t.after(() => db.destroy())
  const { sql } = createRequire(new URL('../../../packages/tooling/hep-deploy/platform-support/plugin/package.json', import.meta.url))('kysely')
  const receipts = async () => (await sql`select outcome, detail->>'backup_sha256' as sha,
    detail->>'backup_audit_id' as backup_id from hep.audit_events
    where detail->>'workspaceId' = ${workspace.id} and object_kind = 'mcp-domain' order by at, id`.execute(db)).rows
  const domain = async () => (await sql`select activated_at is not null as active from hep.domain_imports
    where workspace_id = ${workspace.id} and domain = 'mcp'`.execute(db)).rows

  let delayed
  await db.transaction().execute(async transaction => {
    await sql`select pg_advisory_xact_lock(hashtextextended(${workspace.id + ':mcp-registry'}, 0))`.execute(transaction)
    delayed = promisify(execFile)(process.execPath, migrationArgs(data, ...args('--apply', backup.archive)), callOptions(env))
      .then(result => result, error => error)
    const started = Date.now()
    let locked = false
    while (!locked && Date.now() - started < 10000) {
      await sql`select pg_stat_clear_snapshot()`.execute(transaction)
      const { rows: [state] } = await sql`select exists(select 1 from pg_stat_activity
        where pid <> pg_backend_pid() and wait_event_type = 'Lock'
        and query like '%pg_advisory_xact_lock(hashtextextended%') as locked`.execute(transaction)
      locked = state.locked
      if (!locked) await wait(40)
    }
    assert.equal(locked, true, '确认操作正在等待实际域锁')
    await configure(data, 'fixture-rotated-while-waiting')
  })
  assert.match((await delayed).stderr, /来源已变化/)
  assert.deepEqual(await domain(), [])
  assert.deepEqual(await receipts(), [])
  await configure(data)
  const applied = checked(change('--apply', backup.archive))
  assert.equal(applied.status, 'imported')
  assert.equal(applied.backup_sha256, backup.sha256)
  blocked(change('--activate', another.archive), /同一份备份/)
  assert.deepEqual(await domain(), [{ active: false }])
  const projection = mcpAuthorityProjectionPath(data)
  await mkdir(projection, { recursive: true })
  blocked(change('--activate', backup.archive), /EISDIR|ENOTDIR/)
  assert.deepEqual(await domain(), [{ active: true }])
  await rm(projection, { recursive: true })
  await rename(path, path + '.legacy')
  const retried = checked(change('--activate', backup.archive))
  assert.equal(retried.backup_audit_id, applied.backup_audit_id)
  assert.equal((await stat(projection)).mode & 0o777, 0o600)
  assert.deepEqual(await receipts(), ['imported', 'activated'].map(outcome => ({ outcome, sha: backup.sha256, backup_id: applied.backup_audit_id })))
})

test('MCP 旧暂存须核对凭据后采用，旧激活仍可直接刷新', { skip: !urlFile, timeout: 90000 }, async t => {
  const { data, env, program: installed } = isolatedWorkspace(t, 'hep-mcp-cutover-staged-')
  await configure(data)
  await seedMcpPredecessors(data, installed, urlFile)
  const digest = checked(call(data, env, '--dry-run')).source_digest
  const { archive } = await mcpCutoverBackup(data, urlFile)
  const change = action => call(data, env, action, '--source-digest', digest, '--url-file', urlFile, '--backup-file', archive)
  const db = createStore(readDatabaseUrl(process.env.HEP_TEST_MCP_CUTOVER_BACKUP_URL_FILE ?? urlFile))
  t.after(() => db.destroy())
  const { sql } = createRequire(new URL('../../../packages/tooling/hep-deploy/platform-support/plugin/package.json', import.meta.url))('kysely')
  const workspace = workspaceIdentity(data).id
  const serviceId = workspace + ':weather'
  const discardEvidence = () => sql`delete from hep.audit_events where detail->>'workspaceId' = ${workspace} and object_kind = 'mcp-domain'`.execute(db)
  const setCredential = value => sql`update hep.mcp_credentials set value = ${value} where service_id = ${serviceId} and kind = 'connection'`.execute(db)
  assert.equal(checked(change('--apply')).status, 'imported')
  await discardEvidence()
  blocked(change('--activate'), /缺少正式导入证据/)
  const original = (await sql`select value from hep.mcp_credentials where service_id = ${serviceId} and kind = 'connection'`.execute(db)).rows[0].value
  await setCredential(original.replace(fixtureKey, 'fixture-changed-staged-credential'))
  blocked(change('--apply'), /服务登记或凭据与旧配置不一致/)
  await setCredential(original)
  assert.equal(checked(change('--apply')).status, 'unchanged')
  assert.equal(checked(change('--activate')).status, 'activated')
  const { rows } = await sql`select outcome from hep.audit_events where detail->>'workspaceId' = ${workspace} and object_kind = 'mcp-domain' order by at, id`.execute(db)
  assert.deepEqual(rows.map(row => row.outcome), ['adopted', 'activated'])
  await discardEvidence()
  blocked(change('--activate'), /已激活的旧版本请使用对账或刷新投影/)
  assert.equal(checked(call(data, env, '--refresh-projection', '--url-file', urlFile)).status, 'projected')
  assert.deepEqual((await reconcileMcpRegistry(data, urlFile)).issues, [])
})

test('PG 显式导入复用 v1 迁移来源摘要，凭据变更使旧计划失效', { skip: !urlFile }, async t => {
  const { data, env, program: installed } = isolatedWorkspace(t, 'hep-mcp-v1-import-')
  await seedMcpPredecessors(data, installed, urlFile)
  const backup = await mcpCutoverBackup(data, urlFile)
  const path = join(data, 'mcp/manager.json'), sidecar = join(data, '.hep/state/mcp/credentials/credentials.json')
  await mkdir(join(data, '.hep/state/mcp/credentials'), { recursive: true, mode: 0o700 })
  const document = JSON.stringify({ schemaVersion: 1, servers: [
    { id: service.id, specUrl: service.url, authType: 'credential', tools: { mode: 'all', names: [] } },
  ], groups: [] })
  await writeFile(path, document, { mode: 0o600 })
  const credentials = token => JSON.stringify({ schemaVersion: 1, sharedToken: fixtureToken, servers: { weather: { apiKey: token } } })
  await writeFile(sidecar, credentials(fixtureKey), { mode: 0o600 })
  assert.throws(() => new McpConfigStore(platformMcpConfigurationScope(data), () => {}).view(), /hep mcp migrate/)
  const first = call(data, env, '--dry-run')
  assert.equal(first.status, 0, first.stderr)
  await writeFile(sidecar, credentials('fixture-rotated-before-import'))
  const stale = call(data, env, '--apply', '--source-digest', JSON.parse(first.stdout).source_digest, '--url-file', urlFile, '--backup-file', backup.archive)
  assert.notEqual(stale.status, 0)
  assert.match(stale.stderr + stale.stdout, /来源已变化/)
  const current = call(data, env, '--dry-run')
  assert.equal(current.status, 0, current.stderr)
  const digest = JSON.parse(current.stdout).source_digest
  assert.notEqual(digest, JSON.parse(first.stdout).source_digest)
  for (const action of ['--apply', '--activate']) {
    const result = call(data, env, action, '--source-digest', digest, '--url-file', urlFile, '--backup-file', backup.archive)
    assert.equal(result.status, 0, result.stderr)
    assert.doesNotMatch(result.stdout, /fixture-rotated-before-import/)
  }
  assert.equal(await readFile(path, 'utf8'), document)
  assert.equal(await readFile(sidecar, 'utf8'), credentials('fixture-rotated-before-import'))
})
test('隔离 PG 导入服务、凭据和 LKG，激活后不读取旧凭据且拒绝跨工作区投影', { skip: !urlFile }, async t => {
  const { data, env, program: installed } = isolatedWorkspace(t, 'hep-mcp-registry-pg-')
  const path = await configure(data)
  const before = await readFile(path)
  await seedMcpPredecessors(data, installed, urlFile)
  const backup = await mcpCutoverBackup(data, urlFile)
  const observation = await openMcpContractStore(program, data, mcpCatalogPolicy, urlFile)
  const observed = await observation.observe(service, { at: '2026-11-22T00:00:00.000Z', latencyMs: 2,
    catalog: { tools: [{ name: 'forecast', fixed: 'fixture-contract' }] } })
  assert.ok(observed.lkgDigest)
  const plan = JSON.parse(call(data, env, '--dry-run').stdout)
  const apply = () => call(data, env, '--apply', '--source-digest', plan.source_digest, '--url-file', urlFile, '--backup-file', backup.archive)
  const imported = apply()
  assert.equal(imported.status, 0, imported.stderr)
  assert.equal(JSON.parse(imported.stdout).status, 'imported')
  assert.equal(JSON.parse(apply().stdout).status, 'unchanged')
  assert.equal(imported.stdout.includes(fixtureKey) || imported.stdout.includes(fixtureToken), false)
  assert.equal((await observation.status([service.id])).get(service.id).lkgDigest, observed.lkgDigest)
  const activated = call(data, env, '--activate', '--source-digest', plan.source_digest, '--url-file', urlFile, '--backup-file', backup.archive)
  assert.equal(activated.status, 0, activated.stderr)
  assert.deepEqual(await readFile(path), before)
  const projection = mcpAuthorityProjectionPath(data)
  assert.equal((await stat(projection)).mode & 0o777, 0o600)
  setEnvironment({ root: installed, entries: ['HEP_INSTANCE_PG_ENABLED=false', 'HEP_BUSINESS_CONTROL_PG_ENABLED=false',
    'HEP_EVALUATION_PG_ENABLED=false', 'HEP_MCP_PG_ENABLED=true', 'HEP_DATABASE_URL_FILE=' + urlFile] })
  const previous = process.env.HEP_ROOT
  process.env.HEP_ROOT = installed
  t.after(() => { if (previous === undefined) delete process.env.HEP_ROOT; else process.env.HEP_ROOT = previous })
  await configure(data, 'older-fixture-file-only', 'd'.repeat(64))
  const config = new McpConfigStore(platformMcpConfigurationScope(data), () => {})
  assert.equal(config.view().value.servers[0].apiKey, fixtureKey)
  assert.equal(readMcpSharedToken(data), fixtureToken)
  config.prepareRuntimeCatalog()
  const projectedRuntime = await readFile(mcpRuntimeCatalogPath(data), 'utf8')
  assert.equal(JSON.parse(projectedRuntime).authority, 'postgres')
  assert.equal(projectedRuntime.includes(fixtureKey), false)
  await rename(projection, projection + '.backup')
  assert.throws(() => config.view(), /PostgreSQL MCP 投影缺失/)
  assert.throws(() => readMcpSharedToken(data), /PostgreSQL MCP 投影缺失/)
  await refreshMcpRegistry(data, urlFile)
  assert.equal(config.view().value.servers[0].apiKey, fixtureKey)
  const initial = config.view()
  const gitBeforeSave = JSON.parse(await readFile(path, 'utf8'))
  const writer = await loadMcpRegistryWriter(program)
  const commit = (revision, value) => writer(data, urlFile, revision, value)
  const rotatedKey = 'rotated-weather-fixture'
  const rotatedToken = 'c'.repeat(64)
  const groups = [{ id: 'weather-group', members: [{ serverId: 'weather', names: ['forecast'] }] }]
  const operations = [{ op: 'set', path: ['servers', '0', 'apiKey'], value: rotatedKey },
    { op: 'set', path: ['sharedToken'], value: rotatedToken }, { op: 'set', path: ['groups'], value: groups }]
  const rotated = await config.save(operations, initial.revision, commit)
  assert.equal(rotated.value.servers[0].apiKey, rotatedKey)
  assert.equal(readMcpSharedToken(data), rotatedToken)
  const gitAfterSave = JSON.parse(await readFile(path, 'utf8'))
  assert.deepEqual(gitAfterSave, { ...gitBeforeSave, groups })
  const runtime = await readFile(mcpRuntimeCatalogPath(data), 'utf8')
  assert.equal(JSON.parse(runtime).publicationAuth.bearerToken, rotatedToken)
  assert.equal(runtime.includes(rotatedKey), false)
  const digest = token => createHash('sha256').update(token).digest('hex')
  const sourcePath = id => ['sourceTokenDigests', id]
  const scopes = { weather: digest('e'.repeat(64)), calendar: digest('f'.repeat(64)) }
  const grant = id => ({ op: 'set', path: sourcePath(id), value: scopes[id] })
  const scoped = await config.save([grant('weather'), grant('calendar')], rotated.revision, commit)
  assert.notEqual(scoped.revision, rotated.revision)
  assert.deepEqual(scoped.value.sourceTokenDigests, scopes)
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), gitAfterSave)
  assert.equal(await readFile(mcpRuntimeCatalogPath(data), 'utf8'), runtime)
  const { sql } = createRequire(new URL('../../../packages/tooling/hep-deploy/platform-support/plugin/package.json', import.meta.url))('kysely')
  const sourceDb = createStore(readDatabaseUrl(urlFile))
  try {
    const workspace = workspaceIdentity(data).id
    const rows = (await sql`select service.service_key as id, credential.value from hep.mcp_credentials credential
      join hep.mcp_services service on service.id = credential.service_id
      where service.workspace_id = ${workspace} and credential.kind = 'publication-digest'`.execute(sourceDb)).rows
    assert.deepEqual(Object.fromEntries(rows.map(row => [row.id, row.value])), scopes)
  } finally { await sourceDb.destroy() }
  await refreshMcpRegistry(data, urlFile)
  assert.deepEqual(config.view().value.sourceTokenDigests, scopes)
  for (const reused of [digest(rotatedToken), scopes.calendar]) {
    await assert.rejects(config.save([{ ...grant('weather'), value: reused }], scoped.revision, commit), /来源凭据摘要无效或重用/)
  }
  const revoked = await config.save([{ op: 'unset', path: sourcePath('weather') }], scoped.revision, commit)
  assert.deepEqual(revoked.value.sourceTokenDigests, { calendar: scopes.calendar })
  const cleared = await config.save([{ op: 'unset', path: sourcePath('calendar') }], revoked.revision, commit)
  assert.equal(cleared.value.sourceTokenDigests, undefined)
  assert.equal(cleared.revision, rotated.revision)
  await assert.rejects(config.save(operations, initial.revision, commit), /配置已变化/)
  const deleteGroup = [{ op: 'deleteGroup', path: ['groups', 'weather-group'] }]
  await assert.rejects(config.save(deleteGroup, rotated.revision, async () => {
    throw new Error('fixture database offline')
  }), /database offline/)
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), gitAfterSave)
  await assert.rejects(config.save(operations, rotated.revision, async () => {
    throw Object.assign(new Error('fixture unknown commit'), { code: 'mcp_commit_unknown' })
  }), /unknown commit/)
  assert.throws(() => config.view(), /PostgreSQL MCP 投影缺失/)
  await refreshMcpRegistry(data, urlFile)
  assert.equal(config.view().revision, rotated.revision)
  assert.deepEqual((await reconcileMcpRegistry(data, urlFile)).issues, [])
  const reconcile = spawnSync(process.execPath, [join(program, 'apps/cli/hep.mts'), 'data', 'reconcile', 'mcp',
    '--data-root', data, '--url-file', urlFile, '--json'], { cwd: program, env: { ...process.env, ...env }, encoding: 'utf8', timeout: 20000 })
  assert.equal(reconcile.status, 0, reconcile.stderr)
  assert.equal(JSON.parse(reconcile.stdout).status, 'reconciled')
  const db = createStore(readDatabaseUrl(urlFile))
  try {
    const serviceKey = workspaceIdentity(data).id + ':weather'
    const old = (await sql`select value from hep.mcp_credentials where service_id = ${serviceKey} and kind = 'connection'`.execute(db)).rows[0]
    await sql`update hep.mcp_credentials set value = ${rotatedKey} where service_id = ${serviceKey} and kind = 'connection'`.execute(db)
    await assert.rejects(refreshMcpRegistry(data, urlFile), error =>
      /PostgreSQL MCP 凭据记录格式无效/.test(error.message) && !error.message.includes(rotatedKey))
    await sql`update hep.mcp_credentials set value = ${old.value} where service_id = ${serviceKey} and kind = 'connection'`.execute(db)
  } finally { await db.destroy() }
  installCatalogFixture(data)
  const doctor = spawnSync(process.execPath,
    [join(program, 'apps/cli/hep.mts'), 'data', 'doctor', '--data-root', data, '--json'], {
      cwd: program, env: { ...process.env, ...env, HEP_PYTHON: join(installed, 'unavailable-python') }, encoding: 'utf8', timeout: 20000,
    })
  assert.equal(doctor.status, 0, doctor.stderr || doctor.stdout)
  assert.equal(JSON.parse(doctor.stdout).value.mcp.services, 2)
  assert.equal(doctor.stdout.includes(rotatedKey) || doctor.stdout.includes(rotatedToken), false)
  const deleted = await config.save(deleteGroup, rotated.revision, commit)
  assert.deepEqual(deleted.value.groups, [])
  const unregistered = await config.save([{ op: 'unset', path: ['servers', '0'] }], deleted.revision, commit)
  assert.deepEqual(unregistered.value.servers.map(item => item.id), ['calendar'])
  assert.equal((await observation.status([service.id])).get(service.id).lkgDigest, observed.lkgDigest)
  const other = isolatedWorkspace(t, 'hep-mcp-registry-other-')
  await configure(other.data, 'other-weather-fixture', 'e'.repeat(64))
  await seedMcpPredecessors(other.data, other.program, urlFile)
  const otherBackup = await mcpCutoverBackup(other.data, urlFile)
  const otherPlan = JSON.parse(call(other.data, other.env, '--dry-run').stdout)
  const otherImport = call(other.data, other.env, '--apply', '--source-digest', otherPlan.source_digest, '--url-file', urlFile, '--backup-file', otherBackup.archive)
  assert.equal(otherImport.status, 0, otherImport.stderr)
  const otherTarget = call(other.data, other.env, '--activate', '--source-digest', otherPlan.source_digest, '--url-file', urlFile, '--backup-file', otherBackup.archive)
  assert.equal(otherTarget.status, 0, otherTarget.stderr)
  const otherStore = new McpConfigStore(platformMcpConfigurationScope(other.data), () => {})
  assert.equal(otherStore.view().value.servers[0].apiKey, 'other-weather-fixture')
  assert.deepEqual(config.view().value.servers.map(item => item.id), ['calendar'])
  await writeFile(mcpAuthorityProjectionPath(other.data), await readFile(projection))
  assert.throws(() => otherStore.view(), /PostgreSQL MCP 投影缺失或无效/)
  await writeFile(join(other.data, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: workspaceIdentity(data).id }))
  assert.throws(() => otherStore.view(), /PostgreSQL MCP 投影缺失或无效/)
  await assert.rejects(refreshMcpRegistry(other.data, urlFile), /工作区与 PostgreSQL 归属不一致/)
})

test('MCP 旧运行源归档后，正式数据库恢复及刷新均重建运行目录', { skip: !urlFile || !postgresImage }, async t => {
  const { data, env, program: installed } = isolatedWorkspace(t, 'hep-mcp-registry-restore-')
  const { program: implicit } = isolatedWorkspace(t, 'hep-mcp-registry-disabled-')
  const explicitRoot = { ...env, HEP_ROOT: implicit, HARNESS_PROGRAM_ROOT: implicit }
  const path = await configure(data)
  await seedMcpPredecessors(data, installed, urlFile)
  const cutoverBackup = await mcpCutoverBackup(data, urlFile)
  const plan = call(data, env, '--dry-run')
  assert.equal(plan.status, 0, plan.stderr)
  const digest = JSON.parse(plan.stdout).source_digest
  for (const action of ['--apply', '--activate']) {
    const result = call(data, env, action, '--source-digest', digest, '--url-file', urlFile, '--backup-file', cutoverBackup.archive)
    assert.equal(result.status, 0, result.stderr)
  }
  const runtime = mcpRuntimeCatalogPath(data)
  await assert.rejects(stat(runtime), { code: 'ENOENT' }, '激活开关关闭时只准备私有切换投影')
  setEnvironment({ root: installed, entries: ['HEP_INSTANCE_PG_ENABLED=false', 'HEP_BUSINESS_CONTROL_PG_ENABLED=false', 'HEP_EVALUATION_PG_ENABLED=false'] })
  await mkdir(join(implicit, 'packages/tooling/hep-deploy/platform-support/plugin'), { recursive: true })
  await symlink(join(program, 'packages/tooling/hep-deploy/platform-support/plugin/node_modules'), join(implicit, 'packages/tooling/hep-deploy/platform-support/plugin/node_modules'))
  setEnvironment({ root: installed, entries: ['HEP_MCP_PG_ENABLED=true', 'HEP_DATABASE_URL_FILE=' + urlFile] })
  const groups = [{ id: 'weather-group', members: [{ serverId: 'weather', names: ['forecast'] }] }]
  const git = JSON.stringify({ schemaVersion: 2, groups }, null, 2) + '\n'
  await rename(path, join(data, '.hep/state', 'archived-legacy-mcp.json'))
  await writeFile(path, git)
  const prepare = spawnSync(process.execPath, [join(program, 'packages/tooling/hep-deploy/mcp-store-prepare.mts'), data], {
    cwd: data, env: { ...process.env, ...env }, encoding: 'utf8', timeout: 20000,
  })
  assert.equal(prepare.status, 0, prepare.stderr)
  const previous = process.env.HEP_ROOT
  process.env.HEP_ROOT = installed
  t.after(() => { if (previous === undefined) delete process.env.HEP_ROOT; else process.env.HEP_ROOT = previous })
  const store = new McpConfigStore(platformMcpConfigurationScope(data), () => {})
  const originalRuntime = await readFile(runtime, 'utf8')
  assert.deepEqual(JSON.parse(originalRuntime).groups, groups)
  const backupConnection = process.env.HEP_TEST_MCP_CUTOVER_BACKUP_URL_FILE ?? urlFile
  const db = (action, archive) => spawnSync(process.execPath, [join(program, 'apps/cli/hep.mts'), 'db', action,
    '--data-root', data, '--root', installed, '--file', archive, '--url-file', backupConnection, '--postgres-image', postgresImage, '--json'], {
    cwd: data, env: { ...process.env, ...explicitRoot }, encoding: 'utf8', timeout: 30000,
  })
  const archive = join(data, '.hep/state', 'registry.dump')
  const backup = db('backup', archive)
  assert.equal(backup.status, 0, backup.stderr)
  const nextToken = 'f'.repeat(64)
  await store.save([{ op: 'set', path: ['sharedToken'], value: nextToken }], store.view().revision,
    (revision, value) => saveMcpRegistry(data, urlFile, revision, value))
  assert.equal(JSON.parse(await readFile(runtime, 'utf8')).publicationAuth.bearerToken, nextToken)
  const restored = db('restore', archive)
  assert.equal(restored.status, 0, restored.stderr)
  assert.equal(JSON.parse(restored.stdout).sha256, JSON.parse(backup.stdout).sha256)
  assert.equal(readMcpSharedToken(data), fixtureToken)
  assert.equal(await readFile(runtime, 'utf8'), originalRuntime)
  const document = JSON.parse(originalRuntime)
  assert.equal(document.authority, 'postgres')
  assert.equal(document.servers.some(row => row.id === 'weather'), true)
  assert.equal(originalRuntime.includes(fixtureKey), false)
  assert.equal((await stat(runtime)).mode & 0o777, 0o600)
  assert.equal(await readFile(path, 'utf8'), git)
  assert.doesNotMatch(restored.stdout + restored.stderr, new RegExp(fixtureKey + '|' + fixtureToken + '|' + nextToken))

  await rename(runtime, runtime + '.fixture-archive')
  const refreshed = call(data, explicitRoot, '--root', installed, '--refresh-projection', '--url-file', urlFile)
  assert.equal(refreshed.status, 0, refreshed.stderr)
  assert.equal(await readFile(runtime, 'utf8'), originalRuntime)
  assert.equal(await readFile(path, 'utf8'), git)
  const { issues } = await reconcileMcpRegistry(data, urlFile)
  assert.deepEqual(issues, [])
})
