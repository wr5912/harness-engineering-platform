import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { applyMcpSchemaMigration, mcpSchemaMigrationPaths, planMcpSchemaMigration } from '../mcp-schema-migration.mts'
import { McpConfigStore } from '../../../host/hep-mcp/contracts/configuration-store.ts'
import { platformMcpConfigurationScope } from '@harness-engineering-platform/hep-mcp/mcp-configuration-scope'
import { platformEnvPath, setEnvironment } from '../../../host/hep-context/contracts/environment.ts'
import { mcpAuthorityProjectionPath, writeMcpAuthorityProjection } from '@harness-engineering-platform/hep-mcp/credential-projection'

const manager = 'mcp/manager.json'
const legacyManager = 'config/mcp-manager.json'
const current = '.hep/state/mcp/credentials/credentials.json'
const old = '.local/credentials/mcp-manager/credentials.json'
const alias = '.local/credentials/mcp-manager.json'
const credentials = marker => ({ schemaVersion: 1, servers: {}, sharedToken: marker })

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'hep-mcp-v1-migrate-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const write = (path, value) => {
    const file = join(root, path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify(value) + '\n', { mode: 0o600 })
  }
  write(manager, { schemaVersion: 1, servers: [], groups: [] })
  write(current, credentials('present-fixture-token'))
  write(old, credentials('different-old-fixture-token'))
  symlinkSync('mcp-manager/credentials.json', join(root, alias))
  return { root, write }
}

test('显式迁移使用实际 v1 布局的凭据，旧副本和链接移至私有恢复目录', t => {
  const { root } = fixture(t)
  const plan = planMcpSchemaMigration(root)
  assert.deepEqual(mcpSchemaMigrationPaths(plan), [manager, current, old, alias])
  assert.ok(existsSync(join(root, current)), '只读计划不改变配置')
  const recovery = applyMcpSchemaMigration(plan, join(root, 'fixture-program'))
  const canonical = JSON.parse(readFileSync(join(root, manager)))
  assert.deepEqual(canonical, { schemaVersion: 2, servers: [], groups: [], publicationAuth: { bearerToken: 'present-fixture-token' } })
  assert.equal(JSON.parse(readFileSync(join(recovery, old))).sharedToken, 'different-old-fixture-token')
  assert.equal(readlinkSync(join(recovery, alias)), 'mcp-manager/credentials.json')
  for (const path of [current, old, alias]) assert.equal(existsSync(join(root, path)), false)
  const projected = JSON.parse(readFileSync(join(root, '.hep/state/mcp/cache/host/manager.json')))
  assert.equal(projected.publicationAuth.bearerToken, 'present-fixture-token')
  assert.deepEqual(mcpSchemaMigrationPaths(planMcpSchemaMigration(root)), [])
})

test('并行修改和挂锁拒绝覆盖，保持原凭据', t => {
  const { root, write } = fixture(t)
  const plan = planMcpSchemaMigration(root)
  write(current, credentials('changed-fixture-token'))
  assert.throws(() => applyMcpSchemaMigration(plan), /来源已变化/)
  assert.equal(JSON.parse(readFileSync(join(root, manager))).schemaVersion, 1)
  assert.equal(JSON.parse(readFileSync(join(root, current))).sharedToken, 'changed-fixture-token')
  write('mcp/manager.json.lock', {})
  assert.throws(() => planMcpSchemaMigration(root), /正在保存/)
})

test('未发现现行凭据时保持配置，避免回退到与该布局无关的凭据', t => {
  const { root } = fixture(t)
  rmSync(join(root, current))
  assert.throws(() => planMcpSchemaMigration(root), /当前布局凭据缺失/)
  assert.ok(existsSync(join(root, old)))
})

test('只保存了公开配置时可升级空授权，由管理员按需补齐', t => {
  const { root } = fixture(t)
  for (const path of [current, old, alias]) rmSync(join(root, path))
  applyMcpSchemaMigration(planMcpSchemaMigration(root))
  assert.equal(JSON.parse(readFileSync(join(root, manager))).publicationAuth.bearerToken, '')
  assert.equal(existsSync(join(root, current)), false)
})

test('旧路径已经使用 v2 时原字节迁入正式路径，重复准备不再查旧位置', t => {
  const { root, write } = fixture(t)
  rmSync(join(root, manager))
  write(legacyManager, { schemaVersion: 2, servers: [], groups: [], publicationAuth: { bearerToken: 'legacy-v2-fixture-token' } })
  const original = readFileSync(join(root, legacyManager))
  const plan = planMcpSchemaMigration(root)
  assert.deepEqual(mcpSchemaMigrationPaths(plan), [manager, legacyManager, current, old, alias])
  assert.equal(existsSync(join(root, manager)), false)
  const recovery = applyMcpSchemaMigration(plan, join(root, 'fixture-program'))
  assert.deepEqual(readFileSync(join(root, manager)), original)
  assert.deepEqual(readFileSync(join(recovery, legacyManager)), original)
  assert.equal(existsSync(join(root, legacyManager)), false)
  assert.equal(existsSync(join(root, `${legacyManager}.lock`)), false)
  assert.equal(JSON.parse(readFileSync(join(root, '.hep/state/mcp/cache/host/manager.json'))).publicationAuth.bearerToken, 'legacy-v2-fixture-token')
  assert.equal(applyMcpSchemaMigration(planMcpSchemaMigration(root)), undefined)
})

test('旧布局 v1 只接受所属的凭据文件，归档原始字节后生成 v2', t => {
  const { root, write } = fixture(t)
  rmSync(join(root, manager))
  write(legacyManager, { schemaVersion: 1, servers: [], groups: [] })
  const original = readFileSync(join(root, legacyManager))
  const plan = planMcpSchemaMigration(root)
  const recovery = applyMcpSchemaMigration(plan)
  assert.equal(JSON.parse(readFileSync(join(root, manager))).publicationAuth.bearerToken, 'different-old-fixture-token')
  assert.deepEqual(readFileSync(join(recovery, legacyManager)), original)
  assert.equal(existsSync(join(root, legacyManager)), false)
  assert.equal(JSON.parse(readFileSync(join(recovery, current))).sharedToken, 'present-fixture-token')
})

test('旧布局的两份实体凭据内容不同会拒绝迁移，保持源文件原状', t => {
  const { root, write } = fixture(t)
  rmSync(join(root, manager))
  rmSync(join(root, alias))
  write(legacyManager, { schemaVersion: 1, servers: [], groups: [] })
  write(alias, credentials('different-alias-fixture-token'))
  assert.throws(() => planMcpSchemaMigration(root), /两份凭据文件/)
  assert.equal(existsSync(join(root, manager)), false)
  assert.equal(JSON.parse(readFileSync(join(root, alias))).sharedToken, 'different-alias-fixture-token')
})

test('旧路径同字节的两份凭据一并归档，当前授权仍只有 v2 来源', t => {
  const { root, write } = fixture(t)
  rmSync(join(root, manager))
  rmSync(join(root, alias))
  write(legacyManager, { schemaVersion: 1, servers: [], groups: [] })
  const original = readFileSync(join(root, old))
  writeFileSync(join(root, alias), original, { mode: 0o600 })
  const recovery = applyMcpSchemaMigration(planMcpSchemaMigration(root))
  assert.equal(JSON.parse(readFileSync(join(root, manager))).publicationAuth.bearerToken, 'different-old-fixture-token')
  for (const path of [old, alias]) {
    assert.equal(existsSync(join(root, path)), false)
    assert.deepEqual(readFileSync(join(recovery, path)), original)
  }
})

test('旧凭据目录链接在规划时拒绝，保留外部目录和管理文件', t => {
  const { root } = fixture(t)
  const outward = join(root, 'unrelated')
  mkdirSync(outward)
  const oldDir = dirname(join(root, old))
  rmSync(oldDir, { recursive: true })
  symlinkSync(outward, oldDir, 'dir')
  const original = readFileSync(join(root, manager))
  assert.throws(() => planMcpSchemaMigration(root), /实体目录/)
  assert.deepEqual(readFileSync(join(root, manager)), original)
  assert.equal(readlinkSync(oldDir), outward)
  assert.equal(existsSync(join(outward, 'credentials.lock')), false)
})

test('PG 接管状态下普通读取与 prepare 都先拒绝 v1 管理文件', t => {
  const { root } = fixture(t)
  const program = join(root, 'installed-program')
  mkdirSync(program)
  setEnvironment({ root: program, entries: ['HEP_MCP_PG_ENABLED=true'] })
  const original = readFileSync(join(root, manager))
  const store = new McpConfigStore(platformMcpConfigurationScope(root, program), () => {})
  assert.throws(() => store.view(), /hep mcp migrate/)
  const prepare = fileURLToPath(new URL('../mcp-store-prepare.mts', import.meta.url))
  const prepared = spawnSync(process.execPath, [prepare, root], {
    encoding: 'utf8', env: { ...process.env, HEP_ROOT: program },
  })
  assert.notEqual(prepared.status, 0)
  assert.match(prepared.stderr, /hep mcp migrate/)
  assert.deepEqual(readFileSync(join(root, manager)), original)
  assert.equal(existsSync(join(root, '.hep/state/mcp/cache/host/manager.json')), false)
})

test('PG 已接管时只换文件格式，原投影字节由登记流程保留', t => {
  const { root, write } = fixture(t)
  const program = join(root, 'installed-program')
  mkdirSync(program)
  setEnvironment({ root: program, entries: ['HEP_MCP_PG_ENABLED=true'] })
  const projection = '.hep/state/mcp/cache/host/manager.json'
  write(projection, { schemaVersion: 'runtime', authority: 'postgres', fixture: true })
  const previous = readFileSync(join(root, projection))
  applyMcpSchemaMigration(planMcpSchemaMigration(root), program)
  assert.equal(JSON.parse(readFileSync(join(root, manager))).schemaVersion, 2)
  assert.deepEqual(readFileSync(join(root, projection)), previous)
})

test('MCP 权威诊断按当前程序配置读取现场文件或 PostgreSQL 投影', t => {
  const { root, write } = fixture(t)
  const program = join(root, 'installed-program')
  const hep = fileURLToPath(new URL('../../../../apps/cli/hep.mts', import.meta.url))
  const reconcile = (...flags) => spawnSync(process.execPath, [hep, 'data', 'reconcile', 'mcp', '--root', program,
    '--data-root', root, '--json', ...flags], { encoding: 'utf8' })
  const inspect = (expected) => {
    const result = reconcile('--authority')
    assert.equal(result.status, 0, result.stderr)
    assert.deepEqual(JSON.parse(result.stdout), { status: 'inspected', authority: { groups: 'file', configuration_file: manager, ...expected } })
  }
  write('workspace.json', { schemaVersion: 1, id: 'workspace-mcp-authority-fixture' })
  write(manager, { schemaVersion: 2, groups: [], servers: [], publicationAuth: { bearerToken: 'fixture-file-credential' } })
  const originalFile = readFileSync(join(root, manager))
  inspect({ registry_and_credentials: 'file', runtime_read_source: 'file', runtime_view: 'readable' })
  const regularReconcile = reconcile()
  assert.equal(regularReconcile.status, 1)
  assert.match(regularReconcile.stderr, /缺少 MCP PostgreSQL 连接文件/)
  setEnvironment({ root: program, entries: ['HEP_MCP_PG_ENABLED=true'] })
  const projection = mcpAuthorityProjectionPath(root)
  inspect({ registry_and_credentials: 'postgres', runtime_read_source: 'postgres_projection', runtime_view: 'unavailable' })
  assert.equal(existsSync(projection), false)
  writeMcpAuthorityProjection(root, { servers: [], sharedToken: 'fixture-postgres-credential', revision: 'a'.repeat(64) })
  const originalProjection = readFileSync(projection)
  inspect({ registry_and_credentials: 'postgres', runtime_read_source: 'postgres_projection', runtime_view: 'readable' })
  writeFileSync(platformEnvPath(program), 'HEP_MCP_PG_ENABLED=fixture-invalid\n')
  inspect({ registry_and_credentials: 'unknown', runtime_read_source: 'unknown', runtime_view: 'unavailable' })
  assert.deepEqual(readFileSync(join(root, manager)), originalFile)
  assert.deepEqual(readFileSync(projection), originalProjection)
  assert.equal(existsSync(join(root, '.hep/state/mcp/cache/host/manager.json')), false)
})

test('显式迁移仍可从现行 v2 旁保存已退役的凭据，现行配置按原字节保留', t => {
  const { root, write } = fixture(t)
  write(manager, { schemaVersion: 2, servers: [], groups: [], publicationAuth: { bearerToken: 'canonical-fixture' } })
  const original = readFileSync(join(root, manager)), retired = readFileSync(join(root, old))
  const recovery = applyMcpSchemaMigration(planMcpSchemaMigration(root))
  assert.deepEqual(readFileSync(join(root, manager)), original)
  assert.deepEqual(readFileSync(join(recovery, old)), retired)
  assert.equal(existsSync(join(root, old)), false)
})

for (const source of [manager, legacyManager]) {
  test(`投影失败恢复 ${source} 的 v1 原文及其凭据`, t => {
    const { root, write } = fixture(t)
    if (source !== manager) {
      rmSync(join(root, manager))
      write(source, { schemaVersion: 1, servers: [], groups: [] })
    }
    const snapshot = [source, current, old].map(path => [path, readFileSync(join(root, path))])
    const plan = planMcpSchemaMigration(root)
    t.mock.method(McpConfigStore.prototype, 'prepareRuntimeCatalog', () => { throw new Error('固定投影失败') })

    assert.throws(() => applyMcpSchemaMigration(plan, join(root, 'fixture-program')), /^Error: 固定投影失败$/)
    for (const [path, bytes] of snapshot) assert.deepEqual(readFileSync(join(root, path)), bytes)
    assert.equal(readlinkSync(join(root, alias)), 'mcp-manager/credentials.json')
    if (source !== manager) assert.equal(existsSync(join(root, manager)), false)
  })
}
