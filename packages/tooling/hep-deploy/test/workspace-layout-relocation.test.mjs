import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import test from 'node:test'
import { contract, initInstanceWorkspace, workspaceDirectoryLayout } from '../../../host/hep-context/contracts/directory-layout.ts'
import { loadEnvironment, platformEnvPath, setEnvironment } from '../../../host/hep-context/contracts/environment.ts'
import { allocateTaskTemporaryDirectory, inspectTemporaryRegistration, trackGcDirectory } from '../../../host/hep-context/contracts/temporary-gc.ts'
import { listWorkspaceAudit, recordWorkspaceAudit } from '@harness-engineering-platform/hep-persistence-postgres/audit'
import { activateInstanceDatabase, importInstances } from '@harness-engineering-platform/hep-persistence-postgres/instance-cutover'
import { planInstanceImport } from '@harness-engineering-platform/hep-persistence-postgres/instance-import-source'
import { createStore, readDatabaseUrl, sql } from '@harness-engineering-platform/hep-persistence-postgres/postgres-store'
import { managementCwdCanWrite, managementSessionRoots } from '../../../host/hep-context/contracts/workspace.ts'
import { corePostgresPaths, corePostgresResources, initializeCorePostgres, purgeCorePostgres } from '../postgres-core.mts'
import { relocateSourceWorkspace } from '../workspace-layout-relocation.mts'
import { checkSourceWorkspaceDataRoot, lockSourceWorkspaceLayout, workspaceLayoutJournal } from '../workspace-layout-lock.mts'

const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const read = file => readFileSync(file, 'utf8')
const load = file => JSON.parse(read(file))
function write(file, text) {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, typeof text === 'string' ? text : JSON.stringify(text) + '\n')
}

function fixture(t, linked = false, beforeRemove) {
  const temporary = mkdtempSync(join(tmpdir(), 'hep-workspace-relocate-'))
  const root = join(temporary, 'workspace'), prefix = join(root, contract.repositories.program)
  const from = join(root, contract.repositories.data), to = join(root, contract.splitWorkspace.data)
  t.after(() => {
    try { beforeRemove?.({ from, to, root }) }
    finally { rmSync(temporary, { recursive: true, force: true }) }
  })
  const ids = ['data', 'business-agents', 'harness-engineering-platform', 'platform-manager-dsh-home']
  const init = path => {
    mkdirSync(path, { recursive: true })
    git(path, 'init', '-b', 'main', '--template=')
    git(path, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-m', 'fixture')
  }
  for (const dir of [root, prefix, join(root, contract.repositories.managerHome), join(root, contract.repositories.business)]) init(dir)
  write(join(root, 'tools/hep-lab'), '')
  const sources = join(root, '.hep/sources.json')
  const lock = join(root, '.hep/workspace.lock.yaml')
  write(sources, { schema_version: 1, repositories: {} })
  write(lock, { repositories: { data: { path: contract.repositories.data, commit: 'pre-migration' } } })
  write(join(root, '.hep/state/manifest.json'), { repositories: { data: { path: contract.repositories.data, commit: 'unchanged' } } })
  write(join(root, '.hep/state/hep-lab.yaml'), { repositories: { data: { path: from, commit: 'unchanged' } } })
  write(join(root, 'manager-workspace/.manager-workspace'), '')
  const task = join(root, 'manager-workspace/.tmp/12345678-1234-4abc-8def-123456789abc/tmp/draft.md')
  write(task, 'unfinished')
  const session = join(root, contract.repositories.managerHome, 'sessions/session-fixture.json')
  write(session, { cwd: from, turns: ['原会话'] })
  const primary = join(temporary, 'main-data')
  init(linked ? primary : from)
  if (linked) git(primary, 'worktree', 'add', '-b', 'draft', from)
  write(join(from, 'workspace.json'), { schemaVersion: 1, id: 'workspace-kept', legacyRoots: ['/older/data'] })
  write(join(from, 'config/assistant-workspace.json'), {
    schemaVersion: 1, kind: 'platform-assistant-business-workspace', defaultRepositoryId: 'manager-workspace',
    businessRepositoryId: 'business-agents', allowedRepositoryIds: ids.slice(0, 2), excludedRepositoryIds: ids.slice(2),
    roles: Object.fromEntries(ids.map(id => [id, id])), workspaceRoot: '..',
  })
  write(join(from, 'config/repositories.json'), { schemaVersion: 1, repositories: [{ id: 'business-agents', path: '../business-agents', ref: 'draft' }] })
  write(join(from, 'config/deployment.yaml'), 'staged definition')
  git(from, 'add', 'config/deployment.yaml')
  write(join(from, 'config/deployment.yaml'), 'staged definition plus working draft')
  return { root, prefix, sources, lock, from, to, primary, task, session, options: { prefix, dryRun: false, resume: false } }
}

function registeredInstanceTemporary(f) {
  const { projectWorkspace } = initInstanceWorkspace(f.root, 'zz-test-relocation-gc')
  const entry = allocateTaskTemporaryDirectory(f.root, relative(f.root, join(projectWorkspace, '.tmp')))
  const from = relative(f.root, entry.path), to = relative(f.root, join(f.to, relative(f.from, entry.path)))
  return { from, to, registration: inspectTemporaryRegistration(f.root, from) }
}

test('源码数据根切换保留实体 Git 工作树、索引、任务和历史会话', async t => {
  const f = fixture(t, true)
  const before = read(f.sources), lock = read(f.lock)
  const inode = statSync(f.from).ino
  const localFile = join(f.from, 'config/test-model-ref')
  const externalFile = join(dirname(f.root), 'model-endpoint')
  setEnvironment({ root: f.prefix, entries: [`HEP_DATA_ROOT=${f.from}`, 'HEP_LLM_API_KEY_PROVIDER=deepseek-official',
    `HEP_LLM_API_KEY_FILE=${localFile}`, `HEP_LLM_BASE_URL_FILE=${externalFile}`] })
  const preview = await relocateSourceWorkspace({ ...f.options, dryRun: true })
  assert.equal(preview.status, 'planned')
  assert.equal(existsSync(f.to), false)
  assert.equal(read(f.sources), before)
  assert.equal((await relocateSourceWorkspace(f.options)).status, 'completed')
  assert.equal(load(f.sources).directory_layout_version, 3)
  assert.equal(read(f.lock), lock)
  assert.equal(existsSync(f.from), false)
  assert.equal(statSync(f.to).ino, inode)
  assert.match(git(f.primary, 'worktree', 'list', '--porcelain'), new RegExp(`worktree ${f.to}\n`))
  assert.equal(git(f.to, 'show', ':config/deployment.yaml'), 'staged definition')
  assert.equal(read(join(f.to, 'config/deployment.yaml')), 'staged definition plus working draft')
  assert.deepEqual(load(join(f.to, 'config/repositories.json')).repositories[0],
    { id: 'business-agents', path: '../manager-workspace/business-agents', ref: 'draft' })
  assert.deepEqual(load(join(f.to, 'config/assistant-workspace.json')).allowedRepositoryIds, ['business-agents'])
  assert.equal(load(join(f.root, '.hep/state/manifest.json')).repositories.data.path, contract.splitWorkspace.data)
  assert.equal(load(join(f.root, '.hep/state/hep-lab.yaml')).repositories.data.path, f.to)
  assert.equal(read(f.task), 'unfinished')
  assert.deepEqual(load(f.session), { cwd: f.from, turns: ['原会话'] })
  assert.ok(managementSessionRoots(f.to).includes(f.from))
  assert.equal(managementCwdCanWrite(f.to, f.from), false)
  assert.equal(managementCwdCanWrite(f.to, f.to), false)
  assert.throws(() => checkSourceWorkspaceDataRoot(f.prefix, f.from), /数据根已不属于/)
  const config = loadEnvironment({ root: f.prefix })
  assert.equal(config.HEP_DATA_ROOT.value, f.to)
  assert.equal(config.HEP_LLM_API_KEY_FILE.value, join(f.to, 'config/test-model-ref'))
  assert.equal(config.HEP_LLM_BASE_URL_FILE.value, externalFile)
  assert.equal((await relocateSourceWorkspace(f.options)).status, 'already-completed')
})

function instanceCli(prefix) {
  // 保留实际 CLI 的共享锁入口，不能让临时工作区的 hep 直接转发到 Compose。
  for (const file of ['hep.mts', 'retired-instance.mts']) {
    write(join(prefix, 'apps/cli', file), read(new URL('../../../../apps/cli/' + file, import.meta.url)))
  }
  const deploy = join(prefix, 'packages/tooling/hep-deploy')
  write(join(deploy, 'workspace-layout-lock.mts'), `export * from ${JSON.stringify(new URL('../workspace-layout-lock.mts', import.meta.url).href)}\n`)
  const hep = join(deploy, 'platform-support/hep')
  write(hep, `#!${process.execPath}\nimport('../../../../apps/cli/hep.mts')\n`)
  chmodSync(hep, 0o700)
  return hep
}

test('目录占用、迁移目标冲突和并发启停均在写入前停止', async t => {
  const f = fixture(t)
  const original = read(f.sources)
  const child = spawn(process.execPath, ['-e', "console.log('ready'); setInterval(() => {}, 1000)"], { cwd: f.from })
  const exited = once(child, 'exit')
  try {
    await once(child.stdout, 'data')
    const preview = await relocateSourceWorkspace({ ...f.options, dryRun: true })
    assert.equal(preview.status, 'blocked')
    assert.match(preview.blockers.join(' '), /宿主进程或文件系统挂载/)
    await assert.rejects(relocateSourceWorkspace(f.options), /数据根迁移已停止/)
  } finally {
    child.kill()
    await exited
  }
  const unlock = lockSourceWorkspaceLayout(f.root, 'use')
  try { await assert.rejects(relocateSourceWorkspace(f.options), /正在执行其他操作或迁移/) }
  finally { unlock() }
  const hep = instanceCli(f.prefix)
  const release = lockSourceWorkspaceLayout(f.root, 'migrate')
  try {
    const blocked = spawnSync(hep, ['instance', '--repo', f.from, 'compose', 'zz-test-relocate', '--', 'ps'],
      { encoding: 'utf8', timeout: 10_000 })
    assert.equal(blocked.status, 1)
    assert.match(blocked.stderr, /正在执行其他操作或迁移/)
  } finally { release() }
  mkdirSync(f.to)
  await assert.rejects(relocateSourceWorkspace(f.options), /只允许当前合同登记的数据根/)
  assert.deepEqual(readdirSync(f.to), [])
  assert.equal(read(f.sources), original)
  assert.equal(existsSync(join(f.root, workspaceLayoutJournal)), false)
})

test('连接文件不可用时 PostgreSQL 审计工作区的迁移预检与执行均停止', async t => {
  const f = fixture(t)
  const original = read(f.sources)
  const connection = join(dirname(f.root), 'audit-db.url')
  setEnvironment({ root: f.prefix, entries: [`HEP_DATABASE_URL_FILE=${connection}`] })
  const preview = await relocateSourceWorkspace({ ...f.options, dryRun: true })
  assert.equal(preview.status, 'blocked')
  assert.match(preview.blockers.join(' '), /连接|ENOENT/)
  await assert.rejects(relocateSourceWorkspace(f.options), /数据根迁移已停止/)
  assert.equal(existsSync(f.from), true)
  assert.equal(existsSync(f.to), false)
  assert.equal(read(f.sources), original)
  assert.equal(existsSync(join(f.root, workspaceLayoutJournal)), false)
})

function interruptRelocation(f, before, resume = false) {
  const failure = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import fs from 'node:fs'
    import { syncBuiltinESMExports } from 'node:module'
    const journal = ${JSON.stringify(join(f.root, workspaceLayoutJournal))}
    const method = ${JSON.stringify(before === 'sources' ? 'renameSync' : 'rmSync')}
    const original = fs[method]
    fs[method] = (file, target) => {
      const reached = method === 'renameSync' ? target.endsWith('/sources.json') : file === journal
      if (reached) process.kill(process.pid, 'SIGKILL')
      return original(file, target)
    }
    syncBuiltinESMExports()
    const { relocateSourceWorkspace } = await import(${JSON.stringify(new URL('../workspace-layout-relocation.mts', import.meta.url).href)})
    await relocateSourceWorkspace(${JSON.stringify({ ...f.options, resume })})
  `], { encoding: 'utf8', timeout: 120_000 })
  assert.equal(failure.signal, 'SIGKILL', failure.stderr)
}

test('数据仓和平台配置已切换时发生中断，可恢复原布局后再次迁移', async t => {
  const f = fixture(t)
  const config = 'config/assistant-workspace.json'
  const original = read(join(f.from, config))
  setEnvironment({ root: f.prefix, entries: [`HEP_DATA_ROOT=${f.from}`] })
  const originalEnvironment = read(platformEnvPath(f.prefix))
  interruptRelocation(f, 'sources')
  assert.equal(existsSync(f.from), false)
  assert.notEqual(read(join(f.to, config)), original)
  assert.equal(loadEnvironment({ root: f.prefix }).HEP_DATA_ROOT.value, f.to)
  const journal = join(f.root, workspaceLayoutJournal)
  assert.equal(statSync(journal).mode & 0o777, 0o600)
  assert.throws(() => lockSourceWorkspaceLayout(f.root, 'use'), /数据根迁移待恢复/)
  await assert.rejects(relocateSourceWorkspace(f.options), /上次迁移待恢复/)
  const stagedScope = read(join(f.to, config))
  write(join(f.to, config), 'modified by another client')
  await assert.rejects(relocateSourceWorkspace({ ...f.options, resume: true }), /迁移期间配置已被修改/)
  assert.equal(read(join(f.to, config)), 'modified by another client')
  assert.equal(existsSync(journal), true)
  write(join(f.to, config), stagedScope)
  assert.equal((await relocateSourceWorkspace({ ...f.options, resume: true })).status, 'rolled-back')
  assert.equal(existsSync(f.to), false)
  assert.equal(existsSync(journal), false)
  assert.ok(!readdirSync(join(f.root, '.tmp/work')).some(name => name.startsWith('operation-data-relocation-')))
  assert.equal(read(join(f.from, config)), original)
  assert.equal(read(platformEnvPath(f.prefix)), originalEnvironment)
  assert.equal(git(f.from, 'show', ':config/deployment.yaml'), 'staged definition')
  assert.equal((await relocateSourceWorkspace(f.options)).status, 'completed')
})

test('数据根迁移和中断回退沿用同一实例暂存的活动登记', async t => {
  const f = fixture(t), { from, to, registration } = registeredInstanceTemporary(f)
  interruptRelocation(f, 'journal')
  assert.deepEqual(inspectTemporaryRegistration(f.root, to), { ...registration, path: to })
  assert.equal((await relocateSourceWorkspace({ ...f.options, resume: true })).status, 'rolled-back')
  assert.deepEqual(inspectTemporaryRegistration(f.root, from), registration)
  assert.equal((await relocateSourceWorkspace(f.options)).status, 'completed')
  assert.deepEqual(inspectTemporaryRegistration(f.root, to), { ...registration, path: to })
  trackGcDirectory(f.root, to, { state: 'terminal', references: [], requireTracked: true })
  assert.equal(inspectTemporaryRegistration(f.root, to).state, 'terminal')
})

test('重新核对已迁移的工作区可恢复原数据根留下的同一实例暂存登记', async t => {
  const f = fixture(t), { from, to, registration } = registeredInstanceTemporary(f)
  await relocateSourceWorkspace(f.options)
  const registry = join(f.root, workspaceDirectoryLayout(f.root).gc.receiptDirectories.workspace)
  const record = path => join(registry, 'record-' + createHash('sha256').update(path).digest('hex') + '.json')
  const original = load(record(to))
  writeFileSync(record(from), JSON.stringify({ ...original, path: from }) + '\n', { mode: 0o600, flag: 'wx' })
  rmSync(record(to))
  assert.equal((await relocateSourceWorkspace({ ...f.options, dryRun: true })).status, 'already-completed')
  assert.equal(inspectTemporaryRegistration(f.root, to), undefined)
  assert.equal((await relocateSourceWorkspace(f.options)).status, 'already-completed')
  assert.deepEqual(inspectTemporaryRegistration(f.root, to), { ...registration, path: to })
  assert.equal(existsSync(record(from)), false)
})

const postgresImage = process.env.HEP_TEST_POSTGRES_IMAGE
const runtimeImage = process.env.HARNESS_TEST_DSH_IMAGE

test('源码切换对账 PostgreSQL 审计、实例登记和命名卷，中断后原址回退并重试', { skip: !postgresImage, timeout: 240_000 }, async t => {
  const id = 'workspace-source-pg-' + randomUUID()
  const f = fixture(t, false, ({ from, to }) => {
    const location = [from, to].map(root => corePostgresPaths(root, id)).find(local => existsSync(local.adminSecret))
    if (location) purgeCorePostgres(location, postgresImage)
  })
  write(join(f.from, 'workspace.json'), { schemaVersion: 1, id, legacyRoots: [] })
  const source = corePostgresPaths(f.from, id), target = corePostgresPaths(f.to, id)
  assert.equal((await initializeCorePostgres(f.prefix, f.from, postgresImage)).status.state, 'ready')
  const name = 'zz-test-registered'
  const homeFor = root => join(root, '.hep/state/instances', name, 'dsh-home')
  const projectFor = root => join(dirname(homeFor(root)), 'project-workspace')
  write(join(homeFor(f.from), 'session.txt'), 'registered session')
  write(join(projectFor(f.from), 'task.txt'), 'registered task')
  write(join(dirname(homeFor(f.from)), 'instance.json'), { name, agent_id: 'fixture', asset_root: f.from, workspace_id: id,
    source_id: 'business:fixture', status: 'stopped', port: 18740, home_directory: homeFor(f.from), project_workspace_host: projectFor(f.from) })
  const digest = planInstanceImport(f.from).source_digest
  await importInstances(f.from, source.appUrlFile, digest)
  await activateInstanceDatabase(f.from, source.appUrlFile, digest, () => 0)
  const oldPayload = createStore(readDatabaseUrl(source.appUrlFile))
  try {
    await sql`update hep.instances set payload = payload || '{"legacy_counter":9223372036854775807}'::jsonb
      where workspace_id = ${id} and name = ${name}`.execute(oldPayload)
  } finally { await oldPayload.destroy() }
  const database = join(f.prefix, 'packages/host/hep-persistence-postgres')
  write(join(database, 'package.json'), { name: '@harness-engineering-platform/hep-persistence-postgres', type: 'module',
    exports: { './instance-database': './contracts/instance-database.ts' } })
  const instanceDatabase = new URL('../../../host/hep-persistence-postgres/contracts/instance-database.ts', import.meta.url)
  write(join(database, 'contracts/instance-database.ts'), `export * from ${JSON.stringify(instanceDatabase.href)}\n`)
  setEnvironment({ root: f.prefix, entries: ['HEP_INSTANCE_PG_ENABLED=true'] })
  const event = { actor: 'source-relocation-fixture', action: 'account/password-change', objectKind: 'platform-account', objectId: 'test-account' }
  await recordWorkspaceAudit(f.from, source.appUrlFile, { ...event, outcome: 'before' })
  const outcomes = async local => (await listWorkspaceAudit(local.dataRoot, local.appUrlFile))
    .filter(value => value.actor === event.actor).map(value => value.outcome)
  async function registeredRoot(local) {
    const db = createStore(readDatabaseUrl(local.appUrlFile))
    try {
      const state = db.withSchema('hep')
      const row = await state.selectFrom('workspaces').select('root').where('id', '=', id).executeTakeFirstOrThrow()
      const instance = await state.selectFrom('instances').select(['id', 'payload']).where('workspace_id', '=', id).where('name', '=', name)
        .executeTakeFirstOrThrow()
      const { rows: [counter] } = await sql`select payload->>'legacy_counter' as value from hep.instances where id = ${instance.id}`.execute(db)
      assert.equal(counter.value, '9223372036854775807')
      assert.equal(instance.payload.home_directory, homeFor(local.dataRoot))
      assert.equal(instance.payload.project_workspace_host, projectFor(local.dataRoot))
      assert.equal(instance.payload.asset_root, local.dataRoot)
      return { root: row.root, instanceId: instance.id }
    } finally { await db.destroy() }
  }
  const resources = corePostgresResources(source)
  assert.ok(resources.volumes.length > 0)
  const original = await registeredRoot(source)
  assert.equal(original.root, f.from)

  const orphan = execFileSync('docker', ['create', '--network', 'none', '--pull', 'never', '--entrypoint', '/bin/true',
    '--label', `io.hep.workspace=${id}`, '--mount', `type=bind,source=${f.from},target=/fixture,readonly`, postgresImage],
  { encoding: 'utf8' }).trim()
  try {
    const blocked = await relocateSourceWorkspace({ ...f.options, dryRun: true })
    assert.equal(blocked.status, 'blocked')
    assert.match(blocked.blockers.join(' '), /缺少该数据根的实例登记/)
    assert.deepEqual(corePostgresResources(source), resources)
  } finally { execFileSync('docker', ['rm', orphan]) }

  const planned = await relocateSourceWorkspace({ ...f.options, dryRun: true })
  assert.equal(planned.status, 'planned')
  assert.deepEqual(planned.resources.postgres, { configured: true, local: true, authorities: true })
  const journal = join(f.root, workspaceLayoutJournal)
  interruptRelocation(f, 'journal')
  assert.equal(existsSync(f.from), false)
  assert.deepEqual(await registeredRoot(target), { ...original, root: f.to })
  assert.deepEqual(corePostgresResources(target).volumes, resources.volumes)
  assert.equal(loadEnvironment({ root: f.prefix }).HEP_DATABASE_URL_FILE.value, target.appUrlFile)
  await recordWorkspaceAudit(f.to, target.appUrlFile, { ...event, outcome: 'after-cutover' })

  assert.equal((await relocateSourceWorkspace({ ...f.options, resume: true })).status, 'rolled-back')
  assert.deepEqual(await registeredRoot(source), original)
  assert.equal(loadEnvironment({ root: f.prefix }).HEP_DATABASE_URL_FILE.value, source.appUrlFile)
  assert.deepEqual(await outcomes(source), ['before'])
  assert.equal(existsSync(journal), false)

  assert.equal((await relocateSourceWorkspace(f.options)).status, 'completed')
  assert.deepEqual(await registeredRoot(target), { ...original, root: f.to })
  assert.deepEqual(await outcomes(target), ['before'])
  assert.deepEqual(corePostgresResources(target).volumes, resources.volumes)
  assert.ok(!readdirSync(join(f.root, '.tmp/work')).some(name => name.startsWith('operation-postgres-installation-')))
})

function installComposeAdapter(f) {
  const adapter = new URL('../../../runtime/hep-business-runtime/adapter/managed-instance-compose.mts', import.meta.url)
  const observer = new URL('managed-instance-load-receipt.mts', adapter)
  const observations = join(dirname(f.root), 'reattach.jsonl')
  const runtime = join(f.prefix, 'packages/runtime/hep-business-runtime')
  write(join(runtime, 'package.json'), { name: '@harness-engineering-platform/hep-business-runtime' })
  const context = `
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { lockSourceWorkspaceLayout } from '../../../tooling/hep-deploy/workspace-layout-lock.mts'
const env = { ...process.env, HEP_TEST_INSTANCE_REGISTRY: 'file', HARNESS_INSTANCE_STATE_ROOT: '', HARNESS_PLATFORM_SERVICE_ROOT: '' }
function checkLock(dataRoot) {
  assert.equal(process.cwd(), ${JSON.stringify(f.prefix)})
  assert.equal(process.env.HEP_DATA_ROOT, dataRoot)
  assert.throws(() => lockSourceWorkspaceLayout(${JSON.stringify(f.root)}, 'inspect'), /正在执行其他操作或迁移/)
}
`
  write(join(runtime, 'adapter/managed-instance-compose.mts'), context + `
const args = process.argv.slice(2)
if (args.includes('--force-recreate')) checkLock(args[1])
const result = spawnSync(process.execPath, [${JSON.stringify(adapter.pathname)}, ...args], { stdio: 'inherit', env })
if (result.error) throw result.error
process.exit(result.status ?? 1)
`)
  write(join(runtime, 'adapter/managed-instance-load-receipt.mts'), context + `
import { appendFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
const input = readFileSync(0, 'utf8'), request = JSON.parse(input)
checkLock(request.dataRoot)
const workspace = JSON.parse(readFileSync(join(request.dataRoot, 'workspace.json'), 'utf8'))
const id = execFileSync('docker', ['ps', '-q', '--no-trunc', '--filter', 'label=io.hep.workspace=' + workspace.id,
  '--filter', 'label=io.hep.instance=' + request.name], { encoding: 'utf8' }).trim()
const result = execFileSync(process.execPath, [${JSON.stringify(observer.pathname)}], { input, env, encoding: 'utf8' })
appendFileSync(${JSON.stringify(observations)}, JSON.stringify({ request, id, result: JSON.parse(result) }) + '\\n')
process.stdout.write(result)
`)
  return observations
}

test('源码切换持有独占锁时经受管 Compose 重挂，回退中断后保留 HOME、任务和命名卷', { skip: !runtimeImage, timeout: 240_000 }, async t => {
  const workspaceId = 'workspace-source-runtime-' + randomUUID()
  const name = 'zz-test-relocate', project = `hep-${workspaceId}-${name}`
  const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8', timeout: 60_000 }).trim()
  const label = `io.hep.workspace=${workspaceId}`, volume = 'zz-test-relocate-' + randomUUID()
  const owned = () => docker('ps', '-aq', '--no-trunc', '--filter', 'label=' + label).split('\n').filter(Boolean)
  const f = fixture(t, false, () => {
    for (const container of owned()) docker('rm', '-f', container)
    if (docker('volume', 'ls', '-q', '--filter', 'label=' + label) === volume) docker('volume', 'rm', volume)
  })
  write(join(f.from, 'workspace.json'), { schemaVersion: 1, id: workspaceId, legacyRoots: [] })
  const pathFor = (root, ...parts) => join(root, '.hep/state/instances', name, ...parts)
  const home = pathFor(f.from, 'dsh-home'), projectFiles = pathFor(f.from, 'project-workspace')
  const hep = instanceCli(f.prefix)
  const observations = installComposeAdapter(f)
  write(join(home, 'session.txt'), 'retained by data relocation')
  write(join(projectFiles, 'retained.txt'), 'project work')
  write(pathFor(f.from, 'instance.json'), { name, project, workspace_id: workspaceId, asset_root: f.from, source_id: 'business:fixture',
    image_tag: runtimeImage, home_directory: home, agent_id: 'fixture', profile: 'web' })
  write(pathFor(f.from, 'compose.yaml'), { services: { dsh: {
    image: '${DSH_IMAGE_TAG}', network_mode: 'none', entrypoint: ['/bin/sleep'], command: ['240'], stop_grace_period: '1s',
    labels: { 'io.hep.workspace': workspaceId, 'io.hep.instance': name },
    volumes: ['${DSH_HOME_HOST}:/fixture:ro', `${projectFiles}:/task:ro`, 'retained:/retained'],
  } }, volumes: { retained: { name: volume, external: true } } })
  docker('volume', 'create', '--label', label, volume)
  execFileSync(hep, ['instance', '--repo', f.from, 'compose', name, '--', 'up', '-d', '--pull', 'never'], { timeout: 90_000 })
  const [original] = owned()
  assert.ok(original)
  docker('exec', '--user', '0:0', original, '/bin/sh', '-c', 'printf original >/retained/marker')
  const image = docker('inspect', '--format', '{{.Image}}', original)
  function checkReplacement(root) {
    const instances = owned()
    assert.equal(instances.length, 1)
    const [current] = instances
    assert.equal(docker('inspect', '--format', '{{.Image}}', current), image)
    assert.equal(docker('inspect', '--format', '{{index .Config.Labels "com.docker.compose.project.config_files"}}', current), pathFor(root, 'compose.yaml'))
    const mounts = JSON.parse(docker('inspect', '--format', '{{json .Mounts}}', current))
    const binds = mounts.filter(mount => mount.Type === 'bind')
    assert.deepEqual(binds.map(mount => mount.Source).sort(), [pathFor(root, 'dsh-home'), pathFor(root, 'project-workspace')].sort())
    assert.equal(mounts.find(mount => mount.Destination === '/retained')?.Name, volume)
    assert.equal(docker('exec', current, 'cat', '/retained/marker'), 'original')
    assert.equal(docker('exec', current, 'cat', '/fixture/session.txt'), 'retained by data relocation')
    assert.equal(docker('exec', current, 'cat', '/task/retained.txt'), 'project work')
    return current
  }

  interruptRelocation(f, 'journal')
  const interim = checkReplacement(f.to)
  // 原目录已恢复，但尚未回收绑定新目录的已停止容器。
  interruptRelocation(f, 'sources', true)
  assert.equal(existsSync(f.to), false)
  assert.deepEqual(owned(), [interim])
  assert.equal(docker('inspect', '--format', '{{.State.Running}}', interim), 'false')
  assert.equal((await relocateSourceWorkspace({ ...f.options, resume: true })).status, 'rolled-back')
  const restored = checkReplacement(f.from)
  const result = await relocateSourceWorkspace(f.options)
  assert.equal(result.status, 'completed')
  assert.deepEqual(result.resources.instances, [{ name, profile: 'web', running: true }])
  const current = checkReplacement(f.to)
  assert.equal(new Set([original, interim, restored, current]).size, 4)
  const observed = (dataRoot, id) => ({ request: { action: 'reattach', name, dataRoot }, id, result: { status: 'unverified' } })
  assert.deepEqual(read(observations).trim().split('\n').map(line => JSON.parse(line)),
    [observed(f.to, interim), observed(f.from, restored), observed(f.to, current)])
  assert.equal(existsSync(f.from), false)
})
