import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, renameSync, writeFileSync, openSync, closeSync, unlinkSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { createWorkspaceOperation } from '@harness-engineering-platform/hep-context/paths'
import { McpConfigStore } from '../../../packages/host/hep-mcp/contracts/configuration-store.ts'
import { mcpRuntimeCatalogPath } from '../../../packages/host/hep-mcp/contracts/runtime-catalog.ts'
import { readPlatformMcpSharedToken as readMcpSharedToken, platformMcpConfigurationScope } from '@harness-engineering-platform/hep-mcp/mcp-configuration-scope'
import { useFileMcpRegistries, writeConvertedMcpFixture, writeMcpFixture } from '../../support/mcp.mts'
import { applyMcpSchemaMigration, planMcpSchemaMigration } from '../../../packages/tooling/hep-deploy/mcp-schema-migration.mts'
import { migrateMcp } from '../../../packages/tooling/hep-deploy/mcp-migrate.mts'
import migrationLayout from '../../../packages/tooling/hep-deploy/mcp-migration-layout.json' with { type: 'json' }
import { initializeTestWorkspace, useInstallationFixtureIdentity } from '../../support/resilience-program.mts'
import { spawnSync } from 'node:child_process'
import { connectionIssue, assertConnectionReady } from '../../../packages/host/hep-mcp/contracts/connection-readiness.ts'

process.env.HARNESS_DSH_ENTRY ??= new URL('../../../packages/tooling/hep-deploy/platform-support/plugin/package.json', import.meta.url).pathname
const { validateConfiguration } = await import('../../../packages/host/hep-mcp/lib/index.js')
test.beforeEach(useFileMcpRegistries)

function fixture(t, dataRoot) {
  const root = dataRoot ?? createWorkspaceOperation(new URL('../../..', import.meta.url).pathname, 'test-mcp-store')
  if (!dataRoot) t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'config'), { recursive: true })
  mkdirSync(join(root, '.hep/state', 'credentials'), { recursive: true })
  const server = { id: 'first', enabled: true, url: 'http://127.0.0.1:18080/mcp',
    headers: [{ name: 'Authorization' }], tools: { mode: 'all', names: [] } }
  const group = { id: 'group', members: [{ serverId: 'first', names: ['echo'] }] }
  const publicFile = join(root, 'mcp', 'manager.json')
  const secretFile = join(root, '.hep/state', 'credentials', 'mcp-manager.json')
  const credentials = { schemaVersion: 1, sharedToken: 'a'.repeat(64),
    servers: { first: { headers: { Authorization: 'Bearer fixture-private' } } } }
  writeConvertedMcpFixture(publicFile, { schemaVersion: 1, servers: [server], groups: [group] }, credentials)
  writeFileSync(secretFile, JSON.stringify(credentials), { mode: 0o600 })
  const store = new McpConfigStore(platformMcpConfigurationScope(root), value => {
    assert.equal(value.servers[0].id, 'first')
    assert.equal(value.groups[0].members[0].serverId, 'first')
  })
  return { root, publicFile, secretFile, store }
}

test('平台首次装载已有分组自动准备接入 Token，重复装载保留凭据与服务授权', t => {
  const { root, publicFile, secretFile, store } = fixture(t)
  const secret = JSON.parse(readFileSync(secretFile, 'utf8'))
  const document = JSON.parse(readFileSync(publicFile, 'utf8'))
  document.publicationAuth.bearerToken = ''
  writeFileSync(publicFile, JSON.stringify(document))
  assert.throws(() => readMcpSharedToken(root), /凭据不可用/)
  const ready = store.ensureGroupToken()
  assert.match(ready.value.sharedToken, /^[0-9a-f]{64}$/)
  assert.equal(readMcpSharedToken(root), ready.value.sharedToken)
  assert.equal(store.ensureGroupToken().value.sharedToken, ready.value.sharedToken)
  const canonical = JSON.parse(readFileSync(publicFile, 'utf8'))
  assert.equal(canonical.schemaVersion, 2)
  assert.equal(canonical.publicationAuth.bearerToken, ready.value.sharedToken)
  assert.deepEqual(JSON.parse(readFileSync(secretFile, 'utf8')), secret)
})

test('保存第一个分组同时准备接入凭据，未配置分组时保持服务凭据可选', t => {
  const { root, publicFile } = fixture(t)
  const document = JSON.parse(readFileSync(publicFile, 'utf8')); document.groups = []
  document.servers[0].headers = []
  document.publicationAuth.bearerToken = ''
  writeFileSync(publicFile, JSON.stringify(document))
  const store = new McpConfigStore(platformMcpConfigurationScope(root), () => {})
  const before = store.view()
  assert.equal(before.value.sharedToken, '')
  const ready = store.mutate([{ op: 'set', path: ['groups', '0'], value: { id: 'first', members: [] } }], before.revision)
  assert.match(ready.value.sharedToken, /^[0-9a-f]{64}$/)
  assert.deepEqual(store.view().value.servers[0].headers, [])
})

test('新工作区尚无分组时也自动准备 Token，不生成外部服务凭据', t => {
  const { root, publicFile } = fixture(t)
  const document = JSON.parse(readFileSync(publicFile, 'utf8')); document.groups = []; document.servers[0].headers = []
  document.publicationAuth.bearerToken = ''
  writeFileSync(publicFile, JSON.stringify(document))
  const store = new McpConfigStore(platformMcpConfigurationScope(root), () => {})
  assert.match(store.ensureGroupToken().value.sharedToken, /^[0-9a-f]{64}$/)
  assert.deepEqual(store.view().value.groups, [])
  assert.deepEqual(store.view().value.servers[0].headers, [])
})

test('启动准备在异步读取期间持有同一配置锁，成功和失败均释放', async t => {
  const { root, store } = fixture(t)
  const other = new McpConfigStore(platformMcpConfigurationScope(root), () => {})
  const original = other.view()
  const entered = Promise.withResolvers(), resume = Promise.withResolvers()
  const pending = store.prepareRuntimeCatalog(async publish => {
    entered.resolve()
    await resume.promise
    publish()
  })
  await entered.promise
  try {
    assert.throws(() => other.prepareRuntimeCatalog(), /配置正在保存/)
    assert.throws(() => other.mutate([], original.revision), /配置正在保存/)
  } finally { resume.resolve() }
  await pending
  await assert.rejects(store.prepareRuntimeCatalog(async () => { throw Error('模拟准备中断') }), /准备中断/)
  other.prepareRuntimeCatalog()
  assert.deepEqual(other.view(), original)
})

test('运行目录无法生成时保留原管理文件版本', t => {
  const { root, store } = fixture(t)
  store.prepareRuntimeCatalog()
  const original = store.view()
  const target = mcpRuntimeCatalogPath(root)
  unlinkSync(target)
  mkdirSync(target)
  assert.throws(() => store.mutate([
    { op: 'set', path: ['sharedToken'], value: 'c'.repeat(64) },
  ], original.revision), { code: 'EISDIR' })
  assert.deepEqual(store.view(), original)
})

test('仅更改 HTTP(S) 协议、主机或端口时保存即迁移全部分组，保留路径、模板和工具选择', t => {
  const { publicFile, store } = fixture(t)
  const document = JSON.parse(readFileSync(publicFile, 'utf8'))
  const old = 'http://172.16.138.232:18085'
  document.servers[0].specUrl = `${old}/v3/api-docs/mcp`
  delete document.servers[0].url
  const member = { serverId: 'first', names: ['create', 'update'],
    resourceUris: [`${old}/api/items?limit=10`, 'soc://inventory', 'https://external.example/shared'],
    resourceTemplates: [`${old}/api/items/{id}{?page,size}`, `${old}/api/items/{id}?type={type}`] }
  document.groups = ['one', 'two'].map(id => ({ id, members: [structuredClone(member), { ...structuredClone(member), serverId: 'other' }] }))
  writeFileSync(publicFile, JSON.stringify(document))
  for (const origin of ['http://172.16.138.223:18085', 'http://172.16.138.223:18087', 'https://172.16.138.223:18087']) {
    const current = store.view()
    const saved = store.mutate([{ op: 'set', path: ['servers', '0', 'specUrl'], value: `${origin}/v3/api-docs/mcp` }], current.revision)
    for (const group of saved.value.groups) {
      assert.deepEqual(group.members[0], { ...member,
        resourceUris: [`${origin}/api/items?limit=10`, ...member.resourceUris.slice(1)],
        resourceTemplates: member.resourceTemplates.map(uri => uri.replace(old, origin)) })
      assert.deepEqual(group.members[1], { ...member, serverId: 'other' })
    }
    assert.deepEqual(store.view(), saved)
  }
  const before = store.view()
  const saved = store.mutate([{ op: 'set', path: ['servers', '0', 'specUrl'], value: 'https://changed.example/other-spec' }], before.revision)
  assert.deepEqual(saved.value.groups, before.value.groups, '规范路径改变不能视为仅地址迁移')
})

test('MCP 保存原子替换单文件，旧 inode 保持一致，旧版本拒绝覆盖', t => {
  const { root, publicFile, secretFile, store } = fixture(t)
  const legacy = readFileSync(secretFile, 'utf8')
  const original = store.view()
  const reader = openSync(publicFile, 'r')
  t.after(() => closeSync(reader))
  assert.equal(original.value.servers[0].headers[0].value, 'Bearer fixture-private')
  const changed = store.mutate([{ op: 'set', path: ['servers', '0', 'description'], value: '已更新' }], original.revision)
  assert.notEqual(changed.revision, original.revision)
  assert.equal(store.view().value.servers[0].description, '已更新')
  const saved = JSON.parse(readFileSync(publicFile, 'utf8'))
  assert.equal(saved.schemaVersion, 2)
  assert.equal(saved.servers[0].headers[0].value, 'Bearer fixture-private')
  assert.equal(JSON.parse(readFileSync(reader, 'utf8')).servers[0].description, undefined)
  assert.equal(readFileSync(secretFile, 'utf8'), legacy)
  assert.equal(statSync(publicFile).mode & 0o777, 0o600)
  const catalog = readFileSync(mcpRuntimeCatalogPath(root), 'utf8')
  assert.ok(!catalog.includes('fixture-private'))
  assert.ok(!catalog.includes('Authorization'))
  assert.throws(() => store.mutate([{ op: 'set', path: ['groups'], value: [] }], original.revision), /已变化/)
  assert.equal(store.view().value.groups.length, 1)
})

test('Runtime Store 构造和读取不修改目录权限、凭据归属或其他本地文件', t => {
  const { root, secretFile } = fixture(t)
  for (const directory of [join(root, '.hep/state'), join(root, '.hep/state/credentials')]) chmodSync(directory, 0o700)
  const admin = join(root, '.hep/state/credentials/admin.json')
  writeFileSync(admin, '{}', { mode: 0o600 })
  const files = [root, join(root, '.hep/state'), join(root, '.hep/state/credentials'), secretFile, admin]
  const snapshot = () => files.map(path => { const state = statSync(path); return [state.mode, state.uid, state.gid, state.mtimeMs] })
  const before = snapshot()
  const store = new McpConfigStore(platformMcpConfigurationScope(root), () => {})
  assert.equal(store.view().value.sharedToken, 'a'.repeat(64))
  assert.equal(readMcpSharedToken(root), 'a'.repeat(64))
  const brokenComposition = new McpConfigStore(platformMcpConfigurationScope(root), () => { throw new Error('组合发布不完整') })
  assert.throws(() => brokenComposition.view(), /组合发布不完整/)
  assert.deepEqual(brokenComposition.probeServers(), store.view().value.servers)
  assert.deepEqual(snapshot(), before)
})

test('普通 Store 和 prepare 拒绝 v1，显式迁移使用正确 sidecar 并投影 v2', async t => {
  const workspace = createWorkspaceOperation(new URL('../../..', import.meta.url).pathname, 'test-mcp-migrate')
  t.after(() => rmSync(workspace, { recursive: true, force: true }))
  const { program, data } = initializeTestWorkspace(workspace)
  useInstallationFixtureIdentity(workspace)
  const { root, publicFile, secretFile, store } = fixture(t, data)
  const canonicalSidecar = join(root, migrationLayout.sidecars.previous)
  const retiredSidecar = join(root, migrationLayout.sidecars.older)
  for (const path of [canonicalSidecar, retiredSidecar]) mkdirSync(dirname(path), { recursive: true })
  renameSync(secretFile, retiredSidecar)
  const before = store.view()
  const reader = new McpConfigStore(platformMcpConfigurationScope(root), () => {})
  writeFileSync(publicFile, JSON.stringify({ schemaVersion: 1, servers: [], groups: [] }))
  writeFileSync(canonicalSidecar, JSON.stringify({ schemaVersion: 1, sharedToken: 'fixture-active-token', servers: {} }), { mode: 0o600 })
  assert.throws(() => store.view(), /hep mcp migrate/)
  assert.throws(() => readMcpSharedToken(root), /hep mcp migrate/)
  assert.throws(() => store.mutate([], before.revision), /hep mcp migrate/)
  assert.equal(existsSync(canonicalSidecar), true)
  assert.equal(existsSync(retiredSidecar), true)
  const sources = [publicFile, retiredSidecar, canonicalSidecar]
  const old = sources.map(path => readFileSync(path))
  const prepared = spawnSync(process.execPath, [new URL('../../../packages/tooling/hep-deploy/mcp-store-prepare.mts', import.meta.url).pathname, root], { encoding: 'utf8' })
  assert.notEqual(prepared.status, 0)
  assert.match(prepared.stderr, /hep mcp migrate/)
  assert.deepEqual(sources.map(path => readFileSync(path)), old)
  const result = await migrateMcp({ programRoot: program, dataRoot: root })
  assert.equal(result.status, 'applied')
  assert.doesNotMatch(JSON.stringify(result), /fixture-active-token/)
  const value = reader.view().value
  assert.equal(value.sharedToken, 'fixture-active-token')
  assert.equal(readMcpSharedToken(root), value.sharedToken)
  assert.equal(existsSync(canonicalSidecar), false)
  assert.equal(existsSync(retiredSidecar), false)
  assert.equal(JSON.parse(readFileSync(mcpRuntimeCatalogPath(root), 'utf8')).publicationAuth.bearerToken, value.sharedToken)
})

test('MCP 保存锁阻止并行写；未知字段与地址凭据不能进入公开配置', t => {
  const { publicFile, store } = fixture(t)
  const original = store.view(), before = readFileSync(publicFile, 'utf8')
  const lock = publicFile + '.lock'
  const fd = openSync(lock, 'wx', 0o600)
  try { assert.throws(() => store.mutate([{ op: 'set', path: ['groups'], value: [] }], original.revision), /正在保存/) }
  finally { closeSync(fd); unlinkSync(lock) }
  for (const [path, value] of [
    [['servers', '0', 'private_note'], 'fixture-private'],
    [['groups', '0', 'sharedToken'], 'fixture-private'],
    [['servers', '0', 'url'], 'http://127.0.0.1:18080/mcp?signature=fixture-private'],
  ]) {
    assert.throws(() => store.mutate([{ op: 'set', path, value }], original.revision), /无效字段|凭据参数/)
    assert.equal(readFileSync(publicFile, 'utf8'), before)
  }
})

test('可装载未配置凭据的 v2 服务，GUI 保存时只写同一文件', t => {
  const root = mkdtempSync(join(tmpdir(), 'mcp-store-empty-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'config'))
  mkdirSync(join(root, '.hep/state', 'credentials'), { recursive: true })
  const server = { id: 'first', enabled: true, url: 'http://127.0.0.1:18080/mcp',
    headers: [{ name: 'Authorization' }], tools: { mode: 'all', names: [] } }
  const publicFile = join(root, 'mcp', 'manager.json')
  writeMcpFixture(publicFile, { servers: [{ ...server, headers: [{ name: 'Authorization', value: '' }] }],
    groups: [], sharedToken: '' })
  const store = new McpConfigStore(platformMcpConfigurationScope(root), validateConfiguration)
  const empty = store.view()
  assert.equal(empty.value.servers[0].headers[0].value, '')
  assert.equal(empty.value.sharedToken, '')
  assert.match(connectionIssue(empty.value.servers[0]), /Header/)
  assert.throws(() => assertConnectionReady(empty.value.servers[0]), /补全并保存/)
  const saved = store.mutate([
    { op: 'set', path: ['sharedToken'], value: 'b'.repeat(64) },
    { op: 'set', path: ['servers', '0', 'headers', '0', 'value'], value: 'Bearer fixture-private' },
  ], empty.revision)
  assert.equal(saved.value.sharedToken, 'b'.repeat(64))
  assert.equal(saved.value.servers[0].headers[0].value, 'Bearer fixture-private')
  assert.equal(connectionIssue(saved.value.servers[0]), undefined)
  assert.deepEqual(store.view(), saved)
  assert.equal(statSync(publicFile).mode & 0o777, 0o600)
  assert.ok(readFileSync(publicFile, 'utf8').includes('fixture-private'))
})

test('旧静态 Header 迁移去除令牌响应路径，换取令牌的服务保留显式路径', t => {
  const { root, publicFile } = fixture(t)
  const secretFile = join(root, migrationLayout.sidecars.previous)
  mkdirSync(dirname(secretFile), { recursive: true })
  const openapi = { enabled: true, specUrl: 'https://service.example/spec', tools: { mode: 'all', names: [] } }
  writeFileSync(publicFile, JSON.stringify({ schemaVersion: 1, groups: [], servers: [
    { ...openapi, id: 'header', authType: 'credential', authHeader: 'X-API-Key', loginUrl: '', loginTokenPath: 'data.token' },
    { ...openapi, id: 'login', authType: 'login', loginUrl: 'https://service.example/token', loginTokenPath: 'data.access_token' },
  ] }))
  writeFileSync(secretFile, JSON.stringify({ schemaVersion: 1, sharedToken: 'a'.repeat(64), servers: {
    header: { apiKey: 'fixture-key' }, login: { loginUsername: 'fixture-user', loginPassword: 'fixture-password' },
  } }))
  const store = new McpConfigStore(platformMcpConfigurationScope(root), validateConfiguration)
  applyMcpSchemaMigration(planMcpSchemaMigration(root))
  const migrated = store.view()
  const { servers } = JSON.parse(readFileSync(publicFile, 'utf8'))
  assert.deepEqual(servers[0].auth, { type: 'header', name: 'X-API-Key', value: 'fixture-key' })
  assert.deepEqual(servers[1].auth, { type: 'passwordToken', tokenEndpoint: 'https://service.example/token',
    username: 'fixture-user', password: 'fixture-password', tokenResponsePath: 'data.access_token' })
  assert.equal(migrated.value.servers[0].loginTokenPath, undefined)
  assert.equal(migrated.value.servers[1].loginTokenPath, 'data.access_token')
  assert.equal(applyMcpSchemaMigration(planMcpSchemaMigration(root)), undefined)
  assert.deepEqual(store.view(), migrated)
  assert.ok(!readFileSync(mcpRuntimeCatalogPath(root), 'utf8').includes('fixture-'))
})

test('真实配置校验允许待补充登录和无授权来源，仍拒绝非法结构', () => {
  const login = { id: 'login', enabled: true, specUrl: 'http://localhost/spec', authType: 'login', tools: { mode: 'all', names: [] } }
  const optionalCredential = { id: 'credential', enabled: true, specUrl: 'http://localhost/spec', authType: 'credential', authHeader: 'X-API-Key', tools: { mode: 'all', names: [] } }
  const publicServer = { id: 'public', enabled: true, url: 'http://localhost/mcp', headers: [], tools: { mode: 'all', names: [] } }
  const value = { servers: [login, optionalCredential, publicServer], groups: [{ id: 'group', members: [{ serverId: 'login', names: ['echo'] }] }], sharedToken: '' }
  validateConfiguration(value)
  assert.match(connectionIssue(login), /登录/)
  assert.equal(connectionIssue(optionalCredential), undefined)
  assert.doesNotThrow(() => assertConnectionReady(optionalCredential))
  assert.equal(connectionIssue(publicServer), undefined)
  assert.throws(() => validateConfiguration({ ...value, servers: [{ ...publicServer, headers: [{ name: 'bad header', value: '' }] }] }), /Header/)
})

test('平台 MCP 入口不暴露原生 Settings 配置，业务入口保留自身配置合同', async () => {
  const previous = process.env.HARNESS_DSH_ENTRY
  process.env.HARNESS_DSH_ENTRY ??= new URL('../../../packages/tooling/hep-deploy/platform-support/plugin/package.json', import.meta.url).pathname
  try {
    const platform = await import('@harness-engineering-platform/hep-mcp')
    const business = await import('@harness-engineering-platform/hep-mcp/platform-gateway')
    assert.equal(platform.name, 'hep-mcp')
    assert.ok(platform.inject.includes('webServer') && platform.inject.includes('connection'))
    assert.equal(typeof platform.apply, 'function')
    assert.equal(platform.Config, undefined)
    assert.ok(business.Config)
  } finally {
    if (previous === undefined) delete process.env.HARNESS_DSH_ENTRY
    else process.env.HARNESS_DSH_ENTRY = previous
  }
})

test('已发布分组 ID 不可改写，删除与重建分别保存', t => {
  const { root } = fixture(t)
  const store = new McpConfigStore(platformMcpConfigurationScope(root), () => {})
  const before = store.view()
  for (const operations of [
    [{ op: 'set', path: ['groups', '0', 'id'], value: 'replacement' }],
    [{ op: 'set', path: ['groups', '0'], value: { id: 'replacement', members: [] } }],
    [{ op: 'unset', path: ['groups', '0'] }],
  ]) {
    assert.throws(() => store.mutate(operations, before.revision), /分组/)
    assert.deepEqual(store.view(), before)
  }
  const deleted = store.mutate([{ op: 'deleteGroup', path: ['groups', 'group'] }], before.revision)
  assert.deepEqual(deleted.value.groups, [])
  assert.deepEqual(JSON.parse(readFileSync(mcpRuntimeCatalogPath(root), 'utf8')).groups, [])
  const created = store.mutate([{ op: 'set', path: ['groups', '0'], value: { id: 'replacement', members: [] } }], deleted.revision)
  assert.equal(created.value.groups[0].id, 'replacement')
})
