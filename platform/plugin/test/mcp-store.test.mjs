import assert from 'node:assert/strict'
import { chmodSync, existsSync, linkSync, lstatSync, mkdtempSync, mkdirSync, readFileSync, readlinkSync, symlinkSync, writeFileSync, openSync, closeSync, unlinkSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { McpConfigStore, mcpRuntimeCatalogPath, readMcpSharedToken } from '../src/mcp/store.ts'
import { mcpCredentialPaths } from '../src/mcp/credential-path.ts'
import { connectionIssue, assertConnectionReady } from '../../../plugins/mcp-manager/connection.ts'

process.env.HARNESS_DSH_ENTRY ??= new URL('../package.json', import.meta.url).pathname
const { validateConfiguration } = await import('../lib/platform-mcp-manager.js')

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'mcp-store-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'config'))
  mkdirSync(join(root, '.local', 'credentials'), { recursive: true })
  const server = { id: 'first', enabled: true, url: 'http://127.0.0.1:18080/mcp',
    headers: [{ name: 'Authorization' }], tools: { mode: 'all', names: [] } }
  const group = { id: 'group', members: [{ serverId: 'first', names: ['echo'] }] }
  const publicFile = join(root, 'config', 'mcp-manager.json')
  const secretFile = join(root, '.local', 'credentials', 'mcp-manager.json')
  writeFileSync(publicFile, JSON.stringify({ schemaVersion: 1, servers: [server], groups: [group] }))
  writeFileSync(secretFile, JSON.stringify({ schemaVersion: 1, sharedToken: 'a'.repeat(64),
    servers: { first: { headers: { Authorization: 'Bearer fixture-private' } } } }), { mode: 0o600 })
  const store = new McpConfigStore(root, value => {
    assert.equal(value.servers[0].id, 'first')
    assert.equal(value.groups[0].members[0].serverId, 'first')
  })
  return { root, publicFile, secretFile, store }
}

test('平台首次装载已有分组自动准备接入 Token，重复装载保留凭据与服务授权', t => {
  const { root, publicFile, secretFile, store } = fixture(t)
  const secret = JSON.parse(readFileSync(secretFile, 'utf8')); secret.sharedToken = ''
  writeFileSync(secretFile, JSON.stringify(secret), { mode: 0o600 })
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
  const { root, publicFile, secretFile } = fixture(t)
  const document = JSON.parse(readFileSync(publicFile, 'utf8')); document.groups = []
  document.servers[0].headers = []
  writeFileSync(publicFile, JSON.stringify(document))
  writeFileSync(secretFile, JSON.stringify({ schemaVersion: 1, sharedToken: '', servers: {} }))
  const store = new McpConfigStore(root, () => {})
  const before = store.view()
  assert.equal(before.value.sharedToken, '')
  const ready = store.mutate([{ op: 'set', path: ['groups', '0'], value: { id: 'first', members: [] } }], before.revision)
  assert.match(ready.value.sharedToken, /^[0-9a-f]{64}$/)
  assert.deepEqual(JSON.parse(readFileSync(secretFile, 'utf8')).servers, {})
})

test('新工作区尚无分组时也自动准备 Token，不生成外部服务凭据', t => {
  const { root, publicFile, secretFile } = fixture(t)
  const document = JSON.parse(readFileSync(publicFile, 'utf8')); document.groups = []; document.servers[0].headers = []
  writeFileSync(publicFile, JSON.stringify(document))
  writeFileSync(secretFile, JSON.stringify({ schemaVersion: 1, sharedToken: '', servers: {} }))
  const store = new McpConfigStore(root, () => {})
  assert.match(store.ensureGroupToken().value.sharedToken, /^[0-9a-f]{64}$/)
  assert.deepEqual(store.view().value.groups, [])
  assert.deepEqual(JSON.parse(readFileSync(secretFile, 'utf8')).servers, {})
})

test('运行目录无法生成时保留原管理文件版本', t => {
  const { root, store } = fixture(t)
  store.migrate()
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
  const original = store.migrate()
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
  for (const directory of [join(root, '.local'), join(root, '.local/credentials')]) chmodSync(directory, 0o700)
  const admin = join(root, '.local/credentials/admin.json')
  writeFileSync(admin, '{}', { mode: 0o600 })
  const files = [root, join(root, '.local'), join(root, '.local/credentials'), secretFile, admin]
  const snapshot = () => files.map(path => { const state = statSync(path); return [state.mode, state.uid, state.gid, state.mtimeMs] })
  const before = snapshot()
  const store = new McpConfigStore(root, () => {})
  assert.equal(store.view().value.sharedToken, 'a'.repeat(64))
  assert.equal(readMcpSharedToken(root), 'a'.repeat(64))
  assert.deepEqual(snapshot(), before)
})

test('prepare 迁移后已构造的 Store 使用同一 canonical 凭据和锁，旧读取入口保留', t => {
  const { root, secretFile, store } = fixture(t)
  const paths = mcpCredentialPaths(root), before = store.view()
  mkdirSync(paths.directory)
  linkSync(secretFile, paths.file)
  unlinkSync(secretFile)
  symlinkSync('mcp-manager/credentials.json', secretFile)
  symlinkSync('mcp-manager/credentials.lock', paths.legacyLock)
  assert.equal(existsSync(paths.legacyLock), false, '无保存操作时旧锁引用可正常悬空')
  const fd = openSync(paths.lock, 'wx', 0o600)
  try {
    assert.equal(existsSync(paths.legacyLock), true, '旧运行中 Runtime 仍能看到同一个保存锁')
    assert.throws(() => store.view(), /正在保存/)
  } finally { closeSync(fd); unlinkSync(paths.lock) }
  const saved = store.mutate([{ op: 'set', path: ['sharedToken'], value: 'b'.repeat(64) }], before.revision)
  assert.equal(saved.value.sharedToken, 'b'.repeat(64))
  assert.equal(readMcpSharedToken(root), 'b'.repeat(64))
  assert.equal(JSON.parse(readFileSync(secretFile)).sharedToken, 'a'.repeat(64))
  assert.equal(readlinkSync(secretFile), 'mcp-manager/credentials.json')
  assert.ok(lstatSync(paths.legacyLock).isSymbolicLink())
  assert.equal(existsSync(paths.legacyLock), false)
  assert.deepEqual(store.view(), saved)
})

test('凭据读取拒绝未受信旧引用、并存文件和悬空 canonical 引用，不执行迁移', t => {
  const { root, secretFile } = fixture(t), paths = mcpCredentialPaths(root)
  mkdirSync(paths.directory)
  writeFileSync(paths.file, readFileSync(secretFile))
  assert.throws(() => new McpConfigStore(root, () => {}).view(), /新旧凭据并存/)
  unlinkSync(paths.file)
  symlinkSync('absent.json', paths.file)
  assert.throws(() => readMcpSharedToken(root), /实体文件/)
  unlinkSync(paths.file)
  unlinkSync(secretFile)
  symlinkSync('admin.json', secretFile)
  assert.throws(() => readMcpSharedToken(root), /不是受信迁移引用/)
})

test('MCP 保存锁阻止并行写；未知字段与地址凭据不能进入公开配置', t => {
  const { root, publicFile, store } = fixture(t)
  const original = store.view(), before = readFileSync(publicFile, 'utf8')
  const lock = join(root, '.local', 'credentials', 'mcp-manager.lock')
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

test('旧凭据为空时可装载，GUI 保存后只读取单文件', t => {
  const root = mkdtempSync(join(tmpdir(), 'mcp-store-empty-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'config'))
  mkdirSync(join(root, '.local', 'credentials'), { recursive: true })
  const server = { id: 'first', enabled: true, url: 'http://127.0.0.1:18080/mcp',
    headers: [{ name: 'Authorization' }], tools: { mode: 'all', names: [] } }
  const publicFile = join(root, 'config', 'mcp-manager.json')
  const secretFile = join(root, '.local', 'credentials', 'mcp-manager.json')
  writeFileSync(publicFile, JSON.stringify({ schemaVersion: 1, servers: [server], groups: [] }))
  writeFileSync(secretFile, JSON.stringify({ schemaVersion: 1, sharedToken: '', servers: {} }), { mode: 0o600 })
  const store = new McpConfigStore(root, validateConfiguration)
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
  assert.deepEqual(JSON.parse(readFileSync(secretFile, 'utf8')), { schemaVersion: 1, sharedToken: '', servers: {} })
  unlinkSync(secretFile)
  assert.deepEqual(store.view(), saved)
  assert.equal(statSync(publicFile).mode & 0o777, 0o600)
  assert.ok(readFileSync(publicFile, 'utf8').includes('fixture-private'))
})

test('旧静态 Header 迁移去除令牌响应路径，换取令牌的服务保留显式路径', t => {
  const { root, publicFile, secretFile } = fixture(t)
  const openapi = { enabled: true, specUrl: 'https://service.example/spec', tools: { mode: 'all', names: [] } }
  writeFileSync(publicFile, JSON.stringify({ schemaVersion: 1, groups: [], servers: [
    { ...openapi, id: 'header', authType: 'credential', authHeader: 'X-API-Key', loginUrl: '', loginTokenPath: 'data.token' },
    { ...openapi, id: 'login', authType: 'login', loginUrl: 'https://service.example/token', loginTokenPath: 'data.access_token' },
  ] }))
  writeFileSync(secretFile, JSON.stringify({ schemaVersion: 1, sharedToken: 'a'.repeat(64), servers: {
    header: { apiKey: 'fixture-key' }, login: { loginUsername: 'fixture-user', loginPassword: 'fixture-password' },
  } }))
  const store = new McpConfigStore(root, validateConfiguration)
  const migrated = store.migrate()
  const { servers } = JSON.parse(readFileSync(publicFile, 'utf8'))
  assert.deepEqual(servers[0].auth, { type: 'header', name: 'X-API-Key', value: 'fixture-key' })
  assert.deepEqual(servers[1].auth, { type: 'passwordToken', tokenEndpoint: 'https://service.example/token',
    username: 'fixture-user', password: 'fixture-password', tokenResponsePath: 'data.access_token' })
  assert.equal(migrated.value.servers[0].loginTokenPath, undefined)
  assert.equal(migrated.value.servers[1].loginTokenPath, 'data.access_token')
  assert.deepEqual(store.migrate(), migrated)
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
  process.env.HARNESS_DSH_ENTRY ??= new URL('../package.json', import.meta.url).pathname
  try {
    const platform = await import('../lib/platform-mcp-manager.js')
    const business = await import('../lib/mcp-manager.js')
    assert.equal(platform.name, 'mcp-session-manager')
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
  const store = new McpConfigStore(root, () => {})
  const before = store.migrate()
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
