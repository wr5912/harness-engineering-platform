import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rename, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { registerHooks } from 'node:module'
import { hostname, tmpdir } from 'node:os'
import { isAbsolute, join, relative } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { setEnvironment } from '@harness-engineering-platform/hep-context/environment'
import { nativeManagementPackages } from '@harness-engineering-platform/hep-context/plugin-catalog'
import { instanceStateRoot } from '@harness-engineering-platform/hep-context/paths'
import { mcpCatalogPolicy } from '@harness-engineering-platform/hep-mcp/contract-catalog'
import { corePostgresPaths, initializeCorePostgres, purgeCorePostgres } from '@harness-engineering-platform/hep-deploy/postgres-core'
import { createStore, inspectStore, readDatabaseUrl, sql } from '@harness-engineering-platform/hep-persistence-postgres/postgres-store'
import { createBusinessRepository } from '../../support/business-workspace.mjs'
import { registerProgramPluginSources } from '../../support/program-plugin-sources.mjs'
import { isolatedWorkspace, overrideProgramRoot } from '../../support/testkit.mts'
import { installPackageContracts, installPostgresContracts } from '../../support/postgres-program-contracts.mjs'

const programRoot = new URL('../../../', import.meta.url)
const platformDependencies = new URL('packages/tooling/hep-deploy/platform-support/plugin/package.json', programRoot).href
const nativeDependencies = registerHooks({
  resolve(name, context, next) {
    if (context.parentURL === import.meta.url && name.startsWith('@deepseek-ai/')) {
      return next(name, { ...context, parentURL: platformDependencies })
    }
    return next(name, context)
  },
})
const programSources = registerProgramPluginSources(programRoot)
test.after(() => {
  programSources.deregister()
  nativeDependencies.deregister()
})
const { Context } = await import('@deepseek-ai/cordis')
const { Loader } = await import('@deepseek-ai/cordis-plugin-loader')
const pluginSources = new Map(nativeManagementPackages(fileURLToPath(programRoot))
  .map(node => [node.name, fileURLToPath(new URL(node.source, programRoot))]))
const image = process.env.HEP_TEST_POSTGRES_IMAGE ?? 'postgres:17-alpine'
const injectedPostgres = process.env.HEP_TEST_PERSISTENCE_PG_DIR

async function until(condition, message) {
  const deadline = Date.now() + 4_000
  while (Date.now() < deadline) {
    if (await condition()) return
    await delay(20)
  }
  assert.fail(message)
}

async function applyInjectedPostgres(directory, local, program) {
  assert.ok(isAbsolute(directory), '测试 PostgreSQL 目录须使用绝对路径')
  const fixture = await realpath(directory)
  const readFixture = async (name, role) => {
    const file = join(fixture, name)
    assert.equal(await realpath(file), file, '凭据文件必须由同批临时目录持有')
    const url = new URL(readDatabaseUrl(file))
    assert.ok(['', 'localhost', '127.0.0.1'].includes(url.hostname), '测试凭据须为本地地址')
    for (const key of url.searchParams.keys()) {
      assert.ok(['host', 'port'].includes(key) && url.searchParams.getAll(key).length === 1, '测试凭据只接受单一 Unix socket 和端口')
    }
    const socket = url.searchParams.get('host')
    assert.ok(socket && isAbsolute(socket), '真 PostgreSQL 夹具必须使用 Unix socket')
    const actual = await realpath(socket)
    const relation = relative(fixture, actual)
    assert.ok(relation && relation !== '..' && !relation.startsWith('../') && !isAbsolute(relation), 'Unix socket 必须归属本批临时目录')
    if (role) assert.equal(url.username, role)
    const port = url.searchParams.get('port') ?? (url.port || '5432')
    assert.ok(/^\d{1,5}$/.test(port) && Number(port) > 0 && Number(port) <= 65535, '测试凭据端口无效')
    url.searchParams.set('host', actual)
    url.searchParams.set('port', port)
    return { url, database: url.pathname, port, socket: actual }
  }
  const { url: admin, ...authority } = await readFixture('admin.url')
  const { url: app, ...application } = await readFixture('app.url', 'hep_runtime')
  assert.deepEqual(application, authority, '管理员与应用凭据必须指向同一临时库')
  await mkdir(local.directory, { recursive: true })
  await writeFile(local.adminUrlFile, admin.href, { mode: 0o600, flag: 'wx' })
  await writeFile(local.appUrlFile, app.href, { mode: 0o600, flag: 'wx' })
  assert.equal((await inspectStore(local.adminUrlFile)).state, 'ready')
  setEnvironment({ root: program, entries: [`HEP_DATABASE_URL_FILE=${local.appUrlFile}`] })
}

async function verifyInterruptedFusion(eng, business, program, data) {
  const donorPath = 'dsh-home/AGENTS.md'
  const changes = ['partial-first.md', 'partial-second.md', 'partial-third.md'].map(file => 'dsh-home/' + file)
  const [first, second, third] = changes.map(path => join(business.agent, path))
  const originalFirst = '等待融合的工作树文件'
  const originalSecond = '用户原有的未提交内容'
  await writeFile(first, originalFirst)
  await writeFile(second, originalSecond)
  const prepared = await eng.prepareFusion({ operation_id: 'fusion-interrupted', target: 'business:alpha',
    donor: 'business:alpha@' + business.commit, files: changes.map(path => ({ donor_path: donorPath, path })) })
  const input = { operation_id: prepared.operation_id, expected_plan_sha256: prepared.plan_sha256 }
  const run = mode => spawnSync(process.execPath, ['--input-type=module', '-e', `
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { basename, dirname, join } from 'node:path'
import { registerProgramPluginSources } from './tests/support/program-plugin-sources.mjs'
registerProgramPluginSources(new URL('./', import.meta.url))
const [program, data, first, second, input, mode] = process.argv.slice(1)
const rename = fs.renameSync
let publishedFirst = false
fs.renameSync = (temporary, target) => {
  rename(temporary, target)
  if (!publishedFirst && basename(target) === basename(first) && join(fs.realpathSync(dirname(target)), basename(target)) === first) {
    publishedFirst = true
    if (mode === 'crash') process.kill(process.pid, 'SIGKILL')
    fs.writeFileSync(second, '首份发布后的并发保存')
  }
}
syncBuiltinESMExports()
const { createAssetOperations } = await import('@harness-engineering-platform/hep-assets/assets')
const { createEngineeringOperations } = await import('@harness-engineering-platform/hep-engineering')
const { openEngineeringRepository } = await import('@harness-engineering-platform/hep-persistence-postgres/engineering-operations')
const signal = new AbortController().signal
const assets = createAssetOperations(() => data, signal)
try {
  await createEngineeringOperations(data, () => assets, signal, {
    repository: () => openEngineeringRepository(program, data),
  }).applyFusion(JSON.parse(input))
} catch (error) {
  if (mode !== 'edit' || error.code !== 'conflict') throw error
  console.log(error.code)
}
`, program, data, first, second, JSON.stringify(input), mode], { cwd: fileURLToPath(programRoot), encoding: 'utf8', timeout: 15_000 })
  const concurrent = run('edit')
  assert.equal(concurrent.status, 0, concurrent.stderr)
  assert.equal(concurrent.stdout.trim(), 'conflict')
  assert.equal(await readFile(first, 'utf8'), originalFirst, '同一批中已发布的文件需要恢复')
  assert.equal(await readFile(second, 'utf8'), '首份发布后的并发保存')
  await assert.rejects(stat(third), { code: 'ENOENT' })
  await writeFile(second, originalSecond)
  const result = run('crash')
  assert.equal(result.signal, 'SIGKILL', result.stderr)
  assert.equal((await eng.readEngineeringOperation(prepared.operation_id)).state, 'applying')
  const donor = await readFile(join(business.agent, donorPath), 'utf8'), firstInode = (await stat(first)).ino
  assert.equal(await readFile(first, 'utf8'), donor)
  assert.equal(await readFile(second, 'utf8'), originalSecond)
  await writeFile(second, '中断后新增的并发修改')
  await assert.rejects(eng.applyFusion(input), { code: 'conflict' })
  assert.equal(await readFile(second, 'utf8'), '中断后新增的并发修改')
  await assert.rejects(stat(third), { code: 'ENOENT' })
  await writeFile(second, originalSecond)
  assert.equal((await eng.applyFusion(input)).state, 'applied')
  assert.equal((await stat(first)).ino, firstInode)
  for (const path of [first, second, third]) assert.equal(await readFile(path, 'utf8'), donor)
}

test('融合写入中断后按 PostgreSQL 原计划续跑并保留并发修改', { timeout: 90_000 }, async t => {
  if (spawnSync('docker', ['image', 'inspect', image], { stdio: 'ignore', timeout: 2000 }).status !== 0) {
    return t.skip('本地缺少 PostgreSQL 测试镜像')
  }
  const { data, program } = isolatedWorkspace(t, 'hep-fusion-recovery-')
  const keys = ['HARNESS_ASSET_ROOT', 'HARNESS_BUSINESS_AGENTS_ROOT', 'HARNESS_MANAGER_DSH_HOME']
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]))
  const workspaceId = 'workspace-fusion-' + randomUUID()
  await writeFile(join(data, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: workspaceId }))
  const local = corePostgresPaths(data)
  t.after(() => {
    try { purgeCorePostgres(local, image) }
    finally {
      for (const key of keys) {
        if (previous[key] === undefined) delete process.env[key]
        else process.env[key] = previous[key]
      }
    }
  })
  assert.equal((await initializeCorePostgres(program, data, image)).status.state, 'ready')
  const store = createStore(readDatabaseUrl(local.adminUrlFile))
  try { await sql`insert into hep.workspaces (id, root, host) values (${workspaceId}, ${data}, ${hostname()})`.execute(store) }
  finally { await store.destroy() }
  const business = createBusinessRepository(data)
  const { createAssetOperations } = await import('@harness-engineering-platform/hep-assets/assets')
  const { createEngineeringOperations } = await import('@harness-engineering-platform/hep-engineering')
  const { openEngineeringRepository } = await import('@harness-engineering-platform/hep-persistence-postgres/engineering-operations')
  const signal = new AbortController().signal
  const assets = createAssetOperations(() => data, signal)
  const eng = createEngineeringOperations(data, () => assets, signal, { repository: () => openEngineeringRepository(program, data) })
  await verifyInterruptedFusion(eng, business, program, data)
})

test('H14 在真实 Loader 中共享并轮换 PostgreSQL 池，卸载后收尾并拒绝旧句柄', { timeout: 60_000 }, async t => {
  if (!injectedPostgres && spawnSync('docker', ['image', 'inspect', image], { stdio: 'ignore', timeout: 2000 }).status !== 0) {
    return t.skip('本地缺少 PostgreSQL 测试镜像')
  }
  const { data, program } = isolatedWorkspace(t, 'hep-persistence-')
  const restore = overrideProgramRoot(program)
  const originalAssetRoot = process.env.HARNESS_ASSET_ROOT
  process.env.HARNESS_ASSET_ROOT = data
  const root = new Context()
  const id = 'workspace-persistence-' + randomUUID()
  const local = corePostgresPaths(data, id)
  t.diagnostic(JSON.stringify({ workspace: id, postgresProject: local.project }))
  let admin, external
  t.after(async () => {
    try {
      await root.fiber.dispose()
      await external?.destroy()
      await admin?.destroy()
      if (!injectedPostgres) purgeCorePostgres(local, image)
    } finally {
      restore()
      if (originalAssetRoot === undefined) delete process.env.HARNESS_ASSET_ROOT
      else process.env.HARNESS_ASSET_ROOT = originalAssetRoot
    }
  })
  await writeFile(join(data, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id }))
  await mkdir(join(program, 'packages/tooling/hep-deploy/platform-support'), { recursive: true })
  await symlink(fileURLToPath(new URL('packages/tooling/hep-deploy/platform-support/plugin', programRoot)), join(program, 'packages/tooling/hep-deploy/platform-support/plugin'))
  installPackageContracts(program, 'hep-compute-variants', ['./training-provider'])
  await root.plugin(Loader)
  const mountPlugin = id => {
    const name = pluginSources.get(id)
    assert.ok(name, `程序未登记插件 ${id}`)
    return root.loader.create({ id, name })
  }
  await mountPlugin('hep-context')
  const mount = () => mountPlugin('hep-persistence-postgres')
  const loaded = await mount()
  await root.loader.await()
  assert.equal(root.loader.resolve(loaded).fiber.state, 2, '数据库未配置时平台仍能装载服务')
  await mountPlugin('hep-assets')
  const owner = { principal: { kind: 'owner' } }, signal = new AbortController().signal
  const variants = await mountPlugin('hep-compute-variants')
  await root.loader.await()
  assert.equal(root.loader.resolve(variants).fiber.state, 2)
  assert.equal(typeof root.platformComputeVariants.forManagement(owner, signal).training, 'function')
  await assert.rejects(root.platformComputeVariants.forManagement(owner, signal).training('status', {'request-id':'unknown'}), {code:'postgres_unconfigured'})
  const mountFeedback = () => mountPlugin('hep-feedback')
  const feedbackEntry = await mountFeedback()
  await root.loader.await()
  const feedback = root.platformFeedback
  assert.equal((await feedback.management('feedback/list', {}, signal, { principal: { kind: 'guest' } })).error.code, 'forbidden')
  assert.equal((await feedback.management('feedback/list', {}, signal, owner)).error.code, 'feedback_store_unavailable')
  assert.throws(() => feedback.receive({ workspaceId: 'workspace-wrong' }, 'business:fixture-agent', {}, {}), /不属于当前管理工作区/)
  const service = root.platformPersistence
  assert.deepEqual(Object.keys(service).sort(), ['engineeringOperations', 'evaluation', 'feedback', 'instances', 'mcpContracts', 'saveMcpRegistry', 'trainingRequests'])
  await assert.rejects(async () => service.instances.check(), { code: 'postgres_unconfigured' })
  await assert.rejects(service.saveMcpRegistry('fixture', { servers: [], groups: [], sharedToken: '' }, () => assert.fail('无连接时不得加载写入器')),
    /缺少本工作区 MCP PostgreSQL 连接文件/)

  if (injectedPostgres) await applyInjectedPostgres(injectedPostgres, local, program)
  else assert.equal((await initializeCorePostgres(program, data, image)).status.state, 'ready')
  setEnvironment({ root: program, entries: ['HEP_EVALUATION_PG_ENABLED=true'] })
  admin = createStore(readDatabaseUrl(local.adminUrlFile))
  await sql`insert into hep.workspaces (id, root, host) values (${id}, ${data}, ${hostname()})`.execute(admin)
  await sql`insert into hep.domain_imports (workspace_id, domain, source_digest, row_count, activated_at)
    values (${id}, 'instances', ${'a'.repeat(64)}, 1, now()), (${id}, 'evaluation', ${'b'.repeat(64)}, 1, now())`.execute(admin)
  await sql`insert into hep.instances (id, workspace_id, name, agent_id, mode, status, payload)
    values ('fixture-instance', ${id}, 'fixture', 'fixture-agent', 'explicit', 'stopped',
      '{"name":"fixture","agent_id":"fixture-agent"}'::jsonb)`.execute(admin)
  await sql`insert into hep.runs (id, agent_id, dataset_ref, status, workspace_id, run_key, manifest)
    values ('fixture-run', 'fixture-agent', '{}'::jsonb, 'completed', ${id}, 'run-fixture',
      '{"source_id":"business:fixture-agent","created_at":"2026-11-10T00:00:00Z"}'::jsonb)`.execute(admin)
  await t.test('托管 H04 经实际 Loader 和 H14 从所选程序根刷新业务权威', async () => {
    const config = join(program, '.hep/state/config/hep-platform.env')
    const original = await readFile(config)
    setEnvironment({ root: program, entries: ['HEP_INSTANCE_PG_ENABLED=true', 'HEP_BUSINESS_CONTROL_PG_ENABLED=true'] })
    installPostgresContracts(program, ['./business-authority-store'])
    await sql`insert into hep.domain_imports (workspace_id, domain, source_digest, row_count, activated_at)
      values (${id}, 'business-control', ${'c'.repeat(64)}, 0, now())`.execute(admin)
    await sql`insert into hep.business_control_epochs (workspace_id, restriction_version) values (${id}, 7)`.execute(admin)
    const instanceEntry = await mountPlugin('hep-instances')
    const controlEntry = await mountPlugin('hep-business-control')
    try {
      await root.loader.await()
      assert.equal(root.loader.resolve(controlEntry).fiber.state, 2)
      const { authority } = root.platformBusinessControl
      await authority.refreshAuthority()
      assert.equal(authority.status().restrictionVersion, 7)
      const manifest = join(program, 'packages/host/hep-persistence-postgres/package.json')
      await rename(manifest, manifest + '.fixture')
      try {
        await assert.rejects(authority.refreshAuthority(), { code: 'postgres_unavailable' })
        assert.equal(authority.status().restrictionVersion, 7)
      } finally {
        await rename(manifest + '.fixture', manifest)
      }
    } finally {
      await root.loader.remove(controlEntry)
      await root.loader.remove(instanceEntry)
      await root.loader.await()
      await writeFile(config, original)
    }
    assert.equal(root.get('platformBusinessControl'), undefined)
  })
  const { value: feedbackList } = await feedback.management('feedback/list', { agent_id: 'fixture-agent' }, signal, owner)
  assert.deepEqual(feedbackList.items, [])
  const binding = { workspaceId: id, agentId: 'fixture-agent', instanceId: 'fixture-instance',
    runtimeGeneration: 'fixture-generation', sourceDigest: 'sha256:' + 'a'.repeat(64) }
  const request = { session_id: 'fixture-session', message_id: 'fixture-reply', turn_count: 1,
    native_version: 'fixture-version', expected_selection_sha256: 'sha256:' + 'b'.repeat(64) }
  const packet = { selection_sha256: request.expected_selection_sha256, tool_evidence_digest: 'sha256:' + 'c'.repeat(64),
    turns: [{ id: 'fixture-turn', inputs: [], replies: [], tools: [] }],
    item: { messageId: request.message_id, version: request.native_version, rating: 'positive', createdAt: 1, updatedAt: 1 } }
  const receive = () => feedback.receive(binding, 'business:fixture-agent', request, packet)
  const feedbackReceipt = await receive()
  assert.equal(feedbackReceipt.status, 'received')
  const repeated = await receive()
  assert.equal(repeated.status, 'duplicate')
  assert.equal(repeated.feedback.id, feedbackReceipt.feedback.id)
  await root.loader.remove(feedbackEntry)
  await root.loader.await()
  assert.equal((await feedback.management('feedback/list', {}, signal, owner)).error.code, 'unavailable')
  assert.equal(root.get('platformFeedback'), undefined)
  await mountFeedback()
  await root.loader.await()
  const persisted = await root.platformFeedback.management('feedback/list', { agent_id: binding.agentId }, signal, owner)
  assert.equal(persisted.ok, true)
  assert.deepEqual(persisted.value.items.map(item => item.id), [feedbackReceipt.feedback.id])
  const revision = (await sql`select name, sha256 from hep.schema_revisions order by name desc limit 1`.execute(admin)).rows[0]
  const setRevision = sha256 => sql`update hep.schema_revisions set sha256 = ${sha256} where name = ${revision.name}`.execute(admin)
  await setRevision('0'.repeat(64))
  await assert.rejects(() => service.instances.check(), { code: 'postgres_schema_mismatch' })
  await setRevision(revision.sha256)
  const queryRuns = repository => repository.evaluation.recent(['fixture-agent'], 10)
  assert.equal((await queryRuns(service))[0].id, 'run-fixture')
  assert.deepEqual(await service.instances.list(), [{ name: 'fixture', agent_id: 'fixture-agent' }])
  const contracts = service.mcpContracts(mcpCatalogPolicy)
  assert.equal((await contracts.status(['fixture-missing'])).size, 0)
  const upstream = { id: 'zz-test-notices', kind: 'mcp', url: 'http://localhost/mcp', authKind: 'none' }
  const observe = fixed => contracts.observe(upstream, { at: new Date().toISOString(), latencyMs: 1, catalog: {
    tools: [{ name: 'read', fixed }], protocolVersion: '2025-06-18' } })
  const currentChange = async () => (await contracts.status([upstream.id], true)).get(upstream.id).change
  await observe('before')
  assert.equal(await currentChange(), undefined)
  const pendingContract = await observe('after')
  const change = await currentChange()
  assert.equal(change.action, 'mcp_contract_review')
  assert.deepEqual(change.changedTools, ['read'])
  assert.equal(change.current, pendingContract.pendingDigest)
  await observe('after')
  assert.deepEqual(await currentChange(), change)
  await observe('before')
  assert.equal(await currentChange(), undefined)
  const engineering = service.engineeringOperations(), operationId = 'fixture-engineering'
  const planText = JSON.stringify({ kind: 'improvement', goal: '整理示例资料' })
  assert.equal(await engineering.read(operationId), undefined)
  const preparedEngineering = await engineering.prepare(operationId, planText)
  assert.deepEqual(await engineering.prepare(operationId, planText), preparedEngineering)
  await assert.rejects(engineering.prepare(operationId, '{}'), /ENGINEERING_REQUEST_INPUT_CONFLICT/)
  await assert.rejects(engineering.mark(operationId, preparedEngineering.plan_sha256, 'applied'), /ENGINEERING_OPERATION_CHANGED/)
  await engineering.mark(operationId, preparedEngineering.plan_sha256, 'applying')
  await engineering.mark(operationId, preparedEngineering.plan_sha256, 'applied')
  const applied = await engineering.read(operationId)
  assert.equal(applied.plan_text, planText)
  assert.ok(applied.applying_at && applied.applied_at)
  await setRevision('1'.repeat(64))
  await assert.rejects(queryRuns(service), { code: 'postgres_schema_mismatch' }, '同一连接也会重新核对结构')
  await setRevision(revision.sha256)
  const sessions = async () => (await sql`select pid, usename, wait_event_type from pg_stat_activity
    where usename in ('hep_runtime', 'hep_rotated_fixture') order by usename`.execute(admin)).rows
  const [initial, ...other] = await sessions()
  assert.equal(initial.usename, 'hep_runtime')
  assert.deepEqual(other, [], '同作用域的评测、实例和 MCP 查询共用一个应用角色连接')

  const tables = async () => (await sql`select tablename from pg_tables where schemaname = 'hep' order by tablename`.execute(admin)).rows
  const beforeTables = await tables()
  external = createStore(readDatabaseUrl(local.adminUrlFile))
  const acquired = Promise.withResolvers(), release = Promise.withResolvers()
  const lock = admin.transaction().execute(async tx => {
    await sql`lock table hep.runs in access exclusive mode`.execute(tx)
    await sql`select pg_advisory_xact_lock(41010)`.execute(tx)
    acquired.resolve()
    await release.promise
  })
  let pending, externalJob, externalPid
  try {
    await acquired.promise
    const ready = Promise.withResolvers()
    externalJob = external.transaction().execute(async tx => {
      ready.resolve((await sql`select pg_backend_pid() as pid`.execute(tx)).rows[0].pid)
      await sql`select pg_advisory_xact_lock_shared(41010)`.execute(tx)
      return (await sql`select count(*)::int as records from hep.runs`.execute(tx)).rows[0].records
    })
    externalPid = await Promise.race([ready.promise, externalJob.then(() => { throw Error('外部作业提前结束') })])
    const externalWaits = async () => (await sql`select wait_event_type from pg_stat_activity where pid = ${externalPid}`.execute(admin)).rows[0]?.wait_event_type === 'Lock'
    await until(externalWaits, '独立事务已在数据库等待，卸载前应能观察其工作进程')
    pending = queryRuns(service)
    await until(async () => (await sessions()).some(row => row.pid === initial.pid && row.wait_event_type === 'Lock'),
      '旧池的真实评测读取须等待锁定中的表')

    await sql`create role hep_rotated_fixture login password 'fixture-rotation-only'`.execute(admin)
    await sql`grant hep_app to hep_rotated_fixture`.execute(admin)
    const next = new URL(readDatabaseUrl(local.appUrlFile))
    next.username = 'hep_rotated_fixture'
    next.password = 'fixture-rotation-only'
    await writeFile(local.appUrlFile + '.new', next.href, { mode: 0o600 })
    await rename(local.appUrlFile + '.new', local.appUrlFile)
    await service.instances.check()
    assert.deepEqual((await sessions()).map(row => row.usename), ['hep_rotated_fixture', 'hep_runtime'])

    root.loader.remove(loaded)
    await until(() => !root.platformPersistence, '卸载应停止提供 H14')
    await assert.rejects(async () => service.instances.check(), { code: 'persistence_closed' })
    assert.ok((await sessions()).some(row => row.pid === initial.pid), '已受理的旧查询在卸载期间仍能收尾')
    assert.ok(await externalWaits(), 'H14 卸载期间保留不属于该服务的工作进程')
  } finally {
    release.resolve()
    await lock
  }
  assert.equal((await pending)[0].id, 'run-fixture')
  assert.ok(await externalJob >= 1, '外部事务解除等待后实际完成工作')
  await root.loader.await()
  await until(async () => !(await sessions()).length, '卸载后旧池和轮换池都应断开连接')
  const reloaded = await mount()
  await root.loader.await()
  assert.equal(root.loader.resolve(reloaded).fiber.state, 2)
  assert.equal((await queryRuns(root.platformPersistence))[0].id, 'run-fixture')
  assert.deepEqual(await root.platformPersistence.engineeringOperations().read(operationId), applied)
  await assert.rejects(engineering.read(operationId), { code: 'persistence_closed' })
  await assert.rejects(async () => queryRuns(service), { code: 'persistence_closed' }, '重装后旧服务仍拒绝新的读取')
  assert.deepEqual(await tables(), beforeTables, '卸载与重装保留全部 hep 表')
  t.diagnostic(JSON.stringify({ workspace: id, previousPoolPid: initial.pid, externalJobPid: externalPid,
    schemaTables: beforeTables.length, oldHandleAfterReload: 'persistence_closed', recoveredRun: 'run-fixture' }))
  assert.deepEqual((await sessions()).map(row => row.usename), ['hep_rotated_fixture'])
  await assert.rejects(root.platformComputeVariants.forManagement(owner, signal).training('restore', {'request-id':'unknown'}), /TRAINING_REQUEST_NOT_PREPARED/)
  const requests = root.platformPersistence.trainingRequests()
  const admitted = await requests.prepare('training-unit', '{"source":"fixture"}')
  assert.deepEqual(await requests.prepare('training-unit', '{"source":"fixture"}'), admitted)
  await assert.rejects(requests.prepare('training-unit', '{"source":"changed"}'), /TRAINING_REQUEST_INPUT_CONFLICT/)
  assert.deepEqual((await Promise.all([requests.admit('training-unit', admitted.binding_sha256), requests.admit('training-unit', admitted.binding_sha256)])).sort(), [false, true])
  const receipt = { job_id: admitted.job_id, sha256: 'a'.repeat(64) }
  await requests.freezeArtifact('training-unit', 'head.pt', receipt)
  await requests.freezeArtifact('training-unit', 'head.pt', receipt)
  await assert.rejects(requests.freezeArtifact('training-unit', 'head.pt', { ...receipt, sha256: 'b'.repeat(64) }), /TRAINING_ARTIFACT_CHANGED/)

  const previousBusiness = process.env.HARNESS_BUSINESS_AGENTS_ROOT, previousHome = process.env.HARNESS_MANAGER_DSH_HOME
  t.after(() => {
    if (previousBusiness === undefined) delete process.env.HARNESS_BUSINESS_AGENTS_ROOT
    else process.env.HARNESS_BUSINESS_AGENTS_ROOT = previousBusiness
    if (previousHome === undefined) delete process.env.HARNESS_MANAGER_DSH_HOME
    else process.env.HARNESS_MANAGER_DSH_HOME = previousHome
  })
  const business = createBusinessRepository(data)
  const engFiber = await mountPlugin('hep-engineering')
  await root.loader.await()
  assert.equal(root.loader.resolve(engFiber).fiber.state, 2)
  assert.throws(() => root.platformEngineering.forManagement({principal:{kind:'guest'}}, signal), {code:'forbidden'})
  const eng = root.platformEngineering.forManagement(owner, signal)
  const evidence = await root.platformPersistence.feedback().receive({
    idempotency_key: 'engineering-evidence', agent_id: 'alpha', source_id: 'business:alpha@' + business.commit,
    source_digest: (await root.platformAssets.forManagement(owner, signal).readAgent('business:alpha@' + business.commit)).digest,
    instance_id: 'engineering-fixture', runtime_generation: 'generation-1', session_id: 'session-1', message_id: 'message-1',
    selected_turn_ids: ['turn-1'], rating: 'negative', native_version: '1', note: '检查表格小计',
  })
  const improvement = { operation_id: 'improvement-1', target: 'business:alpha', feedback_id: evidence.feedback.id, goal: '纠正小计格式' }
  const prepared = await eng.prepareImprovement(improvement)
  assert.equal(prepared.plan.feedback_digest, evidence.feedback.source_digest)
  assert.equal(prepared.state, 'prepared')
  assert.deepEqual(await eng.prepareImprovement(improvement), prepared)
  assert.equal((await root.platformPersistence.feedback().get(evidence.feedback.id)).state, 'received')
  const selection = {operation_id:'fusion-1', target:'business:alpha', donor:'business:alpha@'+business.commit,
    files:[{donor_path:'dsh-home/AGENTS.md',path:'dsh-home/fused.md'}]}
  const original = await eng.prepareFusion(selection)
  assert.equal(original.state, 'prepared')
  await assert.rejects(eng.applyFusion({operation_id:'fusion-1',expected_plan_sha256:'a'.repeat(64)}), {code:'conflict'})
  const targetFile = join(business.agent,'dsh-home/fused.md')
  await writeFile(targetFile,'并行编辑')
  await assert.rejects(eng.applyFusion({operation_id:'fusion-1',expected_plan_sha256:original.plan_sha256}), {code:'conflict'})
  assert.equal(await readFile(targetFile,'utf8'),'并行编辑')
  await rm(targetFile)
  const applyInput = {operation_id:'fusion-1',expected_plan_sha256:original.plan_sha256}
  assert.deepEqual((await Promise.all([eng.applyFusion(applyInput), eng.applyFusion(applyInput)])).map(result => result.state), ['applied','applied'])
  assert.equal((await eng.prepareFusion(selection)).state, 'applied')
  assert.equal((await eng.applyFusion(applyInput)).state, 'applied')
  assert.equal(await readFile(targetFile,'utf8'), await readFile(join(business.agent,'dsh-home/AGENTS.md'),'utf8'))
  const inspected = await eng.inspectMigration({source:{kind:'text',filename:'note.md',text:'迁入测试材料'}})
  const input = {operation_id:'migration-1',target:'business:alpha',donor:inspected.source_id,fingerprint:inspected.fingerprint,
    files:[{donor_path:inspected.entries[0].path,path:'dsh-home/imported.md'}]}
  await assert.rejects(eng.prepareMigration({ ...input, operation_id:'invalid-evaluation',
    files:[{donor_path:inspected.entries[0].path,path:'evaluation.md'}] }), {code:'invalid_request'})
  const migration = await eng.prepareMigration(input)
  assert.equal((await eng.applyMigration({operation_id:input.operation_id,expected_plan_sha256:migration.plan_sha256})).state,'applied')
  assert.equal(await readFile(join(business.agent,'dsh-home/imported.md'),'utf8'),'迁入测试材料')
  root.loader.remove(engFiber)
  await root.loader.await()
  await assert.rejects(eng.readEngineeringOperation('fusion-1'), {code:'unavailable'})
  await assert.rejects(root.platformComputeVariants.forManagement(owner, signal).training('restore',{'request-id':'another-request'}), /TRAINING_REQUEST_NOT_PREPARED/)

})


test('SDK 机器身份使用 PostgreSQL 当前代次，旧文件登记无法恢复许可', { timeout: 45_000 }, async t => {
  if (spawnSync('docker', ['image', 'inspect', image], { stdio: 'ignore', timeout: 2000 }).status !== 0) {
    return t.skip('本地缺少 PostgreSQL 测试镜像')
  }
  const scratch = await mkdtemp(join(tmpdir(), 'hep-sdk-machine-pg-'))
  const data = join(scratch, 'data'), program = join(scratch, 'program')
  await Promise.all([mkdir(data), mkdir(program)])
  const restore = overrideProgramRoot(program)
  const root = new Context()
  const id = 'workspace-sdk-machine-pg-' + randomUUID(), local = corePostgresPaths(data, id)
  let admin
  t.after(async () => {
    try {
      await root.fiber.dispose()
      await admin?.destroy()
      purgeCorePostgres(local, image)
    } finally {
      restore()
      await rm(scratch, { recursive: true, force: true })
    }
  })
  await writeFile(join(data, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id }))
  assert.equal((await initializeCorePostgres(program, data, image)).status.state, 'ready')
  setEnvironment({ root: program, entries: ['HEP_INSTANCE_PG_ENABLED=true'] })
  installPostgresContracts(program, ['./instance-database'])
  admin = createStore(readDatabaseUrl(local.adminUrlFile))
  await sql`insert into hep.workspaces (id, root, host) values (${id}, ${data}, ${hostname()})`.execute(admin)
  await sql`insert into hep.domain_imports (workspace_id, domain, source_digest, row_count, activated_at)
    values (${id}, 'instances', ${'a'.repeat(64)}, 1, now())`.execute(admin)
  const { payload, subject } = await prepareMachineRegistration(data, id)
  await sql`insert into hep.instances (id, workspace_id, name, agent_id, mode, status, payload)
    values (${payload.instance_id}, ${id}, ${payload.name}, ${payload.agent_id}, 'verification', 'starting', ${JSON.stringify(payload)}::jsonb)`.execute(admin)

  const secret = randomBytes(32).toString('base64url')
  root.provide('platformContext', { dataRoot: data, describe: () => ({ dataRoot: data, programRoot: program }) })
  root.provide('credentials', { async resolve(ref) { assert.equal(ref, subject.credentialRef); return { value: secret } } })
  await root.plugin(Loader)
  for (const pluginId of ['hep-persistence-postgres', 'hep-instances', 'hep-business-control', 'hep-identity-provider']) {
    const name = pluginSources.get(pluginId)
    assert.ok(name)
    await root.loader.create({ id: pluginId, name })
  }
  await root.loader.await()
  const control = root.platformBusinessControl, signal = new AbortController().signal
  const identity = await control.issueSdkMachineIdentity(payload.name, payload.sdk_operation_id, signal)
  assert.equal(identity.evidence.scope.runtimeInstanceId, payload.instance_id)
  assert.equal(identity.subject.kind, 'service')
  assert.equal(JSON.stringify(identity).includes(secret), false)
  await sql`update hep.instances set status = 'stopped', payload = ${JSON.stringify({ ...payload, status: 'stopped' })}::jsonb
    where workspace_id = ${id} and name = ${payload.name}`.execute(admin)
  await assert.rejects(control.verifySdkMachineIdentity(identity.evidence, signal), { code: 'sdk_machine_registration_unavailable' })
})

async function prepareMachineRegistration(data, workspaceId) {
  const agent = 'fixture-agent', instance = 'fixture-sdk-machine', operation = 'fixture-sdk-operation'
  const subject = { id: 'fixture-pg-machine', kind: 'service', credentialRef: 'HEP_CONTROL_IDENTITY_PG_MACHINE', credentialVersion: 'v1' }
  const settings = { audience: `${agent}/${instance}`, subjects: [subject] }
  const provider = { providerPluginId: 'hep-identity-provider', providerMode: 'local', implementationVersion: '1.0.0', settings }
  const access = { schemaVersion: 1, enabled: true, agents: [{ agentId: agent, enabled: true, subjects: [subject.id], actions: ['read'] }],
    gateway: { instances: [], providerRegistrations: [
      { ...provider, id: 'sdk-machine-auth', kind: 'authentication' }, { ...provider, id: 'sdk-machine-trust', kind: 'identityTrust' },
    ] } }
  await mkdir(join(data, 'config'), { recursive: true })
  await writeFile(join(data, 'config', 'business-access.json'), JSON.stringify(access))
  const payload = { name: instance, workspace_id: workspaceId, asset_root: data, agent_id: agent, profile: 'sdk', status: 'starting',
    instance_id: 'pg-sdk-incarnation', sdk_operation_id: operation, source_id: `business:${agent}`, source_ref: `git:${'a'.repeat(40)}`,
    business_control: { access_mode: 'authenticated', identity_mode: 'published', runtime_generation: operation,
      source_digest: `sha256:${'b'.repeat(64)}`, sdk_machine_subject_id: subject.id,
      provider_bindings: { authentication: 'sdk-machine-auth', identityTrust: 'sdk-machine-trust' } } }
  const legacy = join(instanceStateRoot(data), instance)
  await mkdir(legacy, { recursive: true })
  await writeFile(join(legacy, 'instance.json'), JSON.stringify({ ...payload, instance_id: 'different-file-incarnation' }))
  return { payload, subject }
}
