import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import test from 'node:test'
import * as plugin from '../src/index.ts'
import { openEngineeringRepository } from '@harness-engineering-platform/hep-persistence-postgres/engineering-operations'
import { McpContractConflict } from '@harness-engineering-platform/hep-persistence-postgres/mcp-contracts'
import { openMcpContractStore } from '@harness-engineering-platform/hep-persistence-postgres/mcp-contract-store'
import { createPlatformPersistence } from '../src/persistence.ts'

const policy = {
  contractDigest: value => createHash('sha256').update(JSON.stringify(value)).digest('hex'),
  compareCatalog: (_previous, candidate) => ({ lkg: candidate, drift: [] }),
}

function workspace(t) {
  const root = mkdtempSync(join(tmpdir(), 'hep-h14-persistence-'))
  const programRoot = join(root, 'program'), dataRoot = join(root, 'data')
  const keys = ['HEP_ROOT', 'HARNESS_PROGRAM_ROOT']
  const previous = keys.map(key => process.env[key])
  t.after(() => {
    keys.forEach((key, i) => {
      if (previous[i] === undefined) delete process.env[key]
      else process.env[key] = previous[i]
    })
    rmSync(root, { recursive: true, force: true })
  })
  mkdirSync(join(programRoot, 'packages/tooling/hep-deploy/platform-support'), { recursive: true })
  mkdirSync(join(programRoot, 'config'))
  mkdirSync(dataRoot)
  symlinkSync(new URL('../../../tooling/hep-deploy/platform-support/store/', import.meta.url), join(programRoot, 'packages/tooling/hep-deploy/platform-support/store'), 'dir')
  symlinkSync(new URL('../../../tooling/hep-deploy/platform-support/plugin/', import.meta.url), join(programRoot, 'packages/tooling/hep-deploy/platform-support/plugin'), 'dir')
  process.env.HEP_ROOT = programRoot
  process.env.HARNESS_PROGRAM_ROOT = fileURLToPath(new URL('../../../../', import.meta.url))
  const configureConnection = file => writeFileSync(join(programRoot, '.hep/state/config/hep-platform.env'), `HEP_DATABASE_URL_FILE=${file}\n`)
  return { dataRoot, programRoot, configureConnection }
}

test('H14 从当前包读取存储合同并按调用方程序根解析配置', t => {
  const { dataRoot, programRoot, configureConnection } = workspace(t)
  configureConnection(join(dataRoot, 'missing-fixture-connection'))
  appendFileSync(join(programRoot, '.hep/state/config/hep-platform.env'), 'HEP_EVALUATION_PG_ENABLED=true\n')
  const program = new URL('../src/persistence.ts', import.meta.url).href
  const coldMcp = new URL('../contracts/mcp-contract-store.ts', import.meta.url).href
  const coldEngineering = new URL('../contracts/engineering-operations.ts', import.meta.url).href
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict'
    import { registerHooks } from 'node:module'
    const [program, coldMcp, coldEngineering, programRoot, dataRoot] = process.argv.slice(1)
    registerHooks({ resolve(specifier, context, next) {
      const resolution = next(specifier, context)
      assert.doesNotMatch(resolution.url, /\\/platform\\/store\\/(?:audit|compute-training|evaluation(?:-registration)?|feedback|instances|store|read-pool)\\.mts$/)
      return resolution
    } })
    const { createPlatformPersistence } = await import(program)
    const { openMcpContractStore } = await import(coldMcp)
    const { openEngineeringRepository } = await import(coldEngineering)
    const persistence = await createPlatformPersistence(() => ({ programRoot, dataRoot }))
    try {
      const policy = { contractDigest() {}, compareCatalog() {} }
      assert.ok(await openMcpContractStore(programRoot, dataRoot, policy))
      const repository = await openEngineeringRepository(programRoot, dataRoot)
      await assert.rejects(repository.read('fixture'), /数据库凭据须为权限 0600/)
      await assert.rejects(persistence.service.engineeringOperations().read('fixture'), /数据库凭据须为权限 0600/)
      await assert.rejects(persistence.service.instances.list('not/an-instance'), /实例名无效/)
      await assert.rejects(persistence.service.instances.check(), /数据库凭据须为权限 0600/)
      await assert.rejects(persistence.service.evaluation.recent(['fixture'], 1), /数据库凭据须为权限 0600/)
      await assert.rejects(persistence.service.feedback().get('fixture'), /数据库凭据须为权限 0600/)
      await assert.rejects(persistence.service.trainingRequests().get('fixture'), /数据库凭据须为权限 0600/)
    } finally {
      await persistence.close()
    }
  `, program, coldMcp, coldEngineering, programRoot, dataRoot], { encoding: 'utf8' })
  assert.ifError(child.error)
  assert.equal(child.status, 0, child.stderr)
})

test('持久化服务跟随原生插件生命周期并在卸载后停止使用连接池', async t => {
  const { dataRoot, programRoot } = workspace(t)
  const context = new Context()
  t.after(() => context.fiber.dispose())
  context.provide('platformContext', { describe: () => ({ dataRoot, programRoot }) })
  const scope = context.plugin(plugin)
  await scope.await()
  const service = context.get('platformPersistence')
  assert.deepEqual(Object.keys(service).sort(), ['engineeringOperations', 'evaluation', 'feedback', 'instances',
    'mcpContracts', 'saveMcpRegistry', 'trainingRequests'])
  await assert.rejects(async () => service.instances.check(), { code: 'postgres_unconfigured' })
  await scope.dispose()
  assert.equal(context.get('platformPersistence'), undefined)
  assert.throws(() => service.mcpContracts(policy), { code: 'persistence_closed' })
  const reloaded = context.plugin(plugin)
  await reloaded.await()
  assert.notEqual(context.get('platformPersistence'), service)
  assert.throws(() => service.mcpContracts(policy), { code: 'persistence_closed' })
  await reloaded.dispose()
})

test('H14 存储拒绝无效 MCP 合同，异常与公开合同使用同一构造器', async t => {
  const { dataRoot, programRoot, configureConnection } = workspace(t)
  configureConnection(join(dataRoot, 'absent-fixture-connection'))
  const persistence = await createPlatformPersistence(() => ({ dataRoot, programRoot }))
  t.after(() => persistence.close())
  const store = persistence.service.mcpContracts(policy)
  assert.ok(store)
  const service = { id: 'inventory', kind: 'mcp', authKind: 'none', url: 'https://inventory.example.test/mcp' }
  const observation = { at: '2026-12-08T00:00:00.000Z', latencyMs: 0, error: 'unreachable', stage: 'transport' }
  const coldStore = await openMcpContractStore(programRoot, dataRoot, policy)
  assert.ok(coldStore)
  for (const handle of [store, coldStore]) {
    await assert.rejects(handle.accept(service, observation, 'a'.repeat(64), 'owner'), McpContractConflict)
  }
})

test('H14 MCP 登记动作在未配置 PostgreSQL 或卸载后明确拒绝', async t => {
  const { dataRoot, programRoot } = workspace(t)
  const persistence = await createPlatformPersistence(() => ({ dataRoot, programRoot }))
  t.after(() => persistence.close())
  const draft = { servers: [], groups: [], sharedToken: '' }
  const loadWriter = () => assert.fail('无连接或卸载时不得加载 MCP 登记写入器')
  assert.equal(persistence.service.mcpContracts(policy), undefined)
  await assert.rejects(persistence.service.saveMcpRegistry('fixture', draft, loadWriter), /缺少本工作区 MCP PostgreSQL 连接文件/)
  await persistence.close()
  await assert.rejects(persistence.service.saveMcpRegistry('fixture', draft, loadWriter), { code: 'persistence_closed' })
})

test('H14 等待 MCP 登记写入器期间工作区、连接文件或服务变化即拒绝旧请求', async t => {
  const { dataRoot, programRoot, configureConnection } = workspace(t)
  const file = join(dataRoot, 'first-fixture-connection')
  const otherFile = join(dataRoot, 'other-fixture-connection')
  writeFileSync(otherFile, 'postgresql://fixture@127.0.0.1:1/other\n', { mode: 0o600 })
  const draft = { servers: [], groups: [], sharedToken: '' }
  for (const change of ['workspace', 'connection', 'rotation', 'close']) {
    writeFileSync(file, 'postgresql://fixture@127.0.0.1:1/original\n', { mode: 0o600 })
    configureConnection(file)
    let current = { dataRoot, programRoot }
    const persistence = await createPlatformPersistence(() => current)
    t.after(() => persistence.close())
    const started = Promise.withResolvers()
    const ready = Promise.withResolvers()
    let writes = 0
    const pending = persistence.service.saveMcpRegistry('fixture', draft, async root => {
      assert.equal(root, programRoot)
      started.resolve()
      await ready.promise
      return async () => { writes++ }
    })
    try {
      await Promise.race([started.promise, pending])
      if (change === 'workspace') current = { ...current, dataRoot: join(dataRoot, 'another-workspace') }
      if (change === 'connection') configureConnection(otherFile)
      if (change === 'rotation') writeFileSync(file, 'postgresql://fixture@127.0.0.1:1/rotated\n')
      if (change === 'close') await persistence.close()
    } finally {
      ready.resolve()
    }
    await assert.rejects(pending, change === 'close' ? { code: 'persistence_closed' } : /工作区或 PostgreSQL 连接已变化/)
    assert.equal(writes, 0, change)
  }
})

test('H14 实例回执在工作区切换后拒绝旧句柄，连接文件尚未读取', async t => {
  const { dataRoot, programRoot, configureConnection } = workspace(t)
  configureConnection(join(dataRoot, 'absent-fixture-connection'))
  let current = { dataRoot, programRoot }
  const persistence = await createPlatformPersistence(() => current)
  t.after(() => persistence.close())
  const receipts = persistence.service.instances.operationReceipts()
  current = { ...current, dataRoot: join(dataRoot, 'another-workspace') }
  await assert.rejects(async () => receipts.read('11111111-1111-4111-8111-111111111111'), /实例操作回执的工作区已变化/)
})

test('H14 工程仓库从指定程序根读取配置并保留连接的惰性及关闭行为', async t => {
  const { programRoot, dataRoot, configureConnection } = workspace(t)
  await assert.rejects(openEngineeringRepository(programRoot, dataRoot), { code: 'postgres_unconfigured' })
  const missing = join(dataRoot, 'missing-fixture-connection')
  configureConnection(missing)
  const direct = await openEngineeringRepository(programRoot, dataRoot)
  const managed = await createPlatformPersistence(() => ({ dataRoot, programRoot }))
  t.after(() => managed.close())
  const repository = managed.service.engineeringOperations()
  for (const handle of [direct, repository]) {
    assert.deepEqual(Object.keys(handle).sort(), ['mark', 'prepare', 'read'])
    await assert.rejects(handle.read('fixture'), /数据库凭据须为权限 0600 的 PostgreSQL 连接文件/)
  }
  await managed.close()
  await assert.rejects(repository.read('fixture'), { code: 'persistence_closed' })
})
