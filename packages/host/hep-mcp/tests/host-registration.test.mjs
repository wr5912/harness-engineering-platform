import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { hostname, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { createPlatformContext } from '@harness-engineering-platform/hep-context'
import { registerAuthenticatedUser } from '@harness-engineering-platform/hep-context/authenticated-peer'
import { setEnvironment } from '@harness-engineering-platform/hep-context/environment'
import { contractDigest } from '@harness-engineering-platform/hep-mcp/contract-catalog'
import { encode } from '@harness-engineering-platform/hep-mcp/configuration-codec'
import { mcpAuthorityProjectionPath } from '@harness-engineering-platform/hep-mcp/credential-projection'
import { saveDraftBinding, withDraftInstance } from '@harness-engineering-platform/hep-mcp/draft-bindings'

const appRequire = createRequire(new URL('../../../tooling/hep-deploy/platform-support/plugin/package.json', import.meta.url))
const { Loader } = await import(pathToFileURL(appRequire.resolve('@deepseek-ai/cordis-plugin-loader')).href)
const { default: Include, parseEntryYaml } = await import(pathToFileURL(appRequire.resolve('@deepseek-ai/cordis-plugin-include')).href)
const workspaceId = 'workspace-h03-fixture'

async function listen(t, handler) {
  const failures = []
  const server = createServer((req, res) => {
    Promise.resolve().then(() => handler(req, res)).catch(error => { failures.push(error.message); res.destroy() })
  })
  await new Promise((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject))
  t.after(async () => {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
    assert.deepEqual(failures, [])
  })
  return `http://127.0.0.1:${server.address().port}`
}

function publicationContracts() {
  const statuses = new Map(), catalogs = new Map()
  const probes = Promise.withResolvers()
  const store = {
    status: async ids => new Map(ids.map(id => [id, statuses.get(id)])),
    retainedCatalog: async (id, digest) => catalogs.get(id)?.get(digest),
    async observe(service, observation) {
      const { catalog, at } = observation
      assert.ok(catalog, `固定来源 ${service.id} 未能取得工具合同`)
      const lkgDigest = contractDigest(catalog)
      catalogs.set(service.id, new Map([[lkgDigest, catalog]]))
      const status = { state: 'ready', stage: 'publication', lkgDigest, at, drift: [] }
      statuses.set(service.id, status)
      return status
    },
    async recordToolCall() {},
    async pruneProbes() { probes.resolve() },
  }
  return { store, ready: probes.promise }
}

async function publicationFixture(t, root, routes) {
  const program = join(root, 'fixture-program')
  mkdirSync(program)
  setEnvironment({ root: program, entries: ['HEP_INSTANCE_PG_ENABLED=false', 'HEP_MCP_PG_ENABLED=true'] })
  const previous = process.env.HEP_ROOT
  process.env.HEP_ROOT = program
  t.after(() => {
    if (previous === undefined) delete process.env.HEP_ROOT
    else process.env.HEP_ROOT = previous
  })
  const requests = []
  const paths = {
    '/inventory': { get: { operationId: 'read_inventory', responses: { 200: { description: 'ok' } } } },
    '/other': { get: { operationId: 'other_inventory', responses: { 200: { description: 'ok' } } } },
  }
  const upstream = await listen(t, (req, res) => {
    requests.push({ method: req.method, path: req.url, authorized: req.headers.authorization === 'fixture-upstream-only' })
    res.setHeader('content-type', 'application/json')
    if (req.url === '/openapi.json') return res.end(JSON.stringify({ openapi: '3.0.0', info: { title: 'Inventory', version: '1' }, servers: [{ url: upstream }], paths }))
    if (req.method === 'GET' && req.url === '/inventory') return res.end(JSON.stringify({ count: 1 }))
    res.writeHead(404).end()
  })
  const origin = await listen(t, (req, res) => {
    const match = [...routes.values()].find(({ path, kind }) => req.url === path || kind === 'prefix' && req.url.startsWith(`${path}/`))
    return match ? match.handler(req, res) : res.writeHead(404).end()
  })
  const credential = 'a'.repeat(64)
  const sharedToken = '1'.repeat(64)
  const servers = ['inventory', 'other'].map(id => ({ id, serverName: id, enabled: true, specUrl: `${upstream}/openapi.json`,
    authType: 'credential', apiKey: 'fixture-upstream-only', tools: { mode: 'selected', names: ['read_inventory'] } }))
  const projection = mcpAuthorityProjectionPath(root)
  mkdirSync(dirname(projection), { recursive: true })
  const project = grants => {
    const revision = createHash('sha256').update(JSON.stringify(grants)).digest('hex')
    writeFileSync(projection + '.tmp', JSON.stringify({ schemaVersion: 2, workspaceId, root, host: hostname(), revision,
      servers, sharedToken, sourceTokenDigests: grants }), { mode: 0o600 })
    renameSync(projection + '.tmp', projection)
  }
  const grants = { inventory: createHash('sha256').update(credential).digest('hex') }
  writeFileSync(join(root, 'mcp/manager.json'), JSON.stringify(encode({ servers, groups: [], sharedToken })), { mode: 0o600 })
  project(grants)
  const post = (id = 'inventory', token = credential, name = 'read_inventory') => fetch(`${origin}/mcp/servers/${id}/v2`, {
    method: 'POST', headers: { authorization: `Bearer ${token}`, accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: {} } }),
  })
  return { origin, credential, requests, post, revoke: () => project({}), contracts: publicationContracts() }
}

async function assertPublication(fixture) {
  const { origin, credential, post, requests } = fixture
  const before = requests.length
  for (const [id, token] of [['inventory', 'b'.repeat(64)], ['other', credential]]) {
    const denied = await post(id, token)
    assert.equal(denied.status, 401)
    await denied.text()
  }
  assert.equal(requests.length, before, '凭据和来源范围拒绝不得触达上游')

  const client = new Client({ name: 'hep-loader-inventory-fixture', version: '1' })
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL('/mcp/servers/inventory/v2', origin), {
      requestInit: { headers: { authorization: `Bearer ${credential}` } },
    }))
    assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), ['read_inventory'])
    const accepted = await client.callTool({ name: 'read_inventory', arguments: {} })
    assert.equal(accepted.isError, false)
    assert.deepEqual(JSON.parse(accepted.content[0].text), { count: 1 })
    assert.deepEqual(requests.filter(request => request.path !== '/openapi.json'), [{ method: 'GET', path: '/inventory', authorized: true }])

    const after = requests.length
    await assert.rejects(client.callTool({ name: 'other_inventory', arguments: {} }), /工具不属于当前 MCP 范围/)
    fixture.revoke()
    const revoked = await post()
    assert.equal(revoked.status, 401)
    await revoked.text()
    assert.equal(requests.length, after, '工具范围拒绝及撤销不得触达上游')
  } finally { await client.close() }
}

test('H03 从管理 Profile 裸包名经原生 Loader 装配，管理权限、来源发布和卸载生效', { timeout: 12000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-mcp-host-registration-'))
  const context = new Context()
  t.after(async () => {
    try { await context.fiber.dispose() }
    finally { rmSync(root, { recursive: true, force: true }) }
  })

  const profile = readFileSync(new URL('../../../tooling/hep-deploy/platform-support/profile/cordis.patch.yml', import.meta.url), 'utf8')
  const rows = parseEntryYaml(profile.replace('{{HARNESS_PLATFORM_WEBSERVER}}', './unused-webserver.mjs'))
  const entry = rows.flatMap(row => row.insert ?? []).find(row => row.id === 'hep-mcp')
  assert.equal(entry?.name, '@harness-engineering-platform/hep-mcp')
  const scope = join(root, 'node_modules/@harness-engineering-platform')
  mkdirSync(scope, { recursive: true })
  symlinkSync(fileURLToPath(new URL('..', import.meta.url)), join(scope, entry.id), 'dir')
  const config = join(root, 'cordis.yml')
  writeFileSync(config, JSON.stringify([entry]))

  mkdirSync(join(root, 'mcp'))
  writeFileSync(join(root, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: workspaceId }))
  const httpRoutes = new Map()
  const publication = await publicationFixture(t, root, httpRoutes)
  const management = new Map()
  const degraded = []
  context.provide('agents', {})
  context.provide('tools', {})
  context.provide('platformContext', createPlatformContext(root))
  context.provide('platformPersistence', { mcpContracts(policy) {
    const catalog = { tools: [] }
    assert.equal(policy.contractDigest(catalog), contractDigest(catalog))
    assert.deepEqual(policy.compareCatalog(undefined, catalog), { lkg: catalog, drift: [] })
    return publication.contracts.store
  } })
  context.provide('connection', { requestRejection() {} })
  context.provide('webServer', {
    publicPath: path => path,
    getOrigin: () => publication.origin,
    register(route) { httpRoutes.set(route.path, route); return () => httpRoutes.delete(route.path) },
  })
  context.provide('platformWeb', { assetRoot: root,
    register(child, id, handler) {
      child.effect(() => { management.set(id, handler); return () => management.delete(id) })
    },
    notify() {}, degraded(...args) { degraded.push(args) },
  })

  context.baseUrl = pathToFileURL(root).href + '/'
  await context.plugin(Loader)
  context.loader.builtins.include = Include
  const mounted = await context.loader.create({ id: 'include', name: 'cordis:include', config: { path: pathToFileURL(config).href } })
  await context.loader.await()
  const loaded = context.loader.resolve(mounted).subtree.resolve(entry.id)
  assert.equal(loaded.options.name, entry.name)
  assert.ok(context.get('platformMcp'))
  assert.ok(context.get('mcpSessionManager'))
  const artifact = createRequire(config).resolve(entry.name)
  assert.equal(artifact, fileURLToPath(new URL('../lib/index.js', import.meta.url)))
  const plugin = await import(pathToFileURL(artifact).href)
  assert.equal(loaded.moduleNamespace, plugin)
  assert.equal('default' in plugin, false)
  assert.equal(typeof plugin.apply, 'function')
  assert.ok(plugin.inject.includes('platformContext'))
  assert.equal(context.loader.unwrapExports(plugin), plugin)
  assert.deepEqual([...httpRoutes.keys()].sort(), ['/api/harness-platform/mcp', '/api/mcp-manager', '/mcp/business/groups', '/mcp/groups', '/mcp/servers'])
  const anonymous = await fetch(new URL('/api/harness-platform/mcp', publication.origin), { method: 'POST' })
  assert.equal(anonymous.status, 403)
  assert.deepEqual(degraded, [])
  const request = management.get('mcp')
  assert.equal(typeof request, 'function')
  const signal = new AbortController().signal
  const owner = { principal: { kind: 'owner' }, signal }
  const refused = await request('configuration', {}, signal, owner)
  assert.equal(refused.ok, false)
  assert.equal(refused.error.code, 'forbidden')
  registerAuthenticatedUser(owner, () => 'platform-account:mcp-fixture')
  const invalidSave = await request('saveConfiguration', {}, signal, owner)
  assert.equal(invalidSave.ok, false)
  assert.equal(invalidSave.error.code, 'invalid_request')
  const confirmation = { serverId: 'inventory', digest: 'a'.repeat(64) }
  const platform = context.get('platformMcp')
  assert.equal((await request('acceptContract', confirmation, signal, owner)).error.code, 'contract_conflict')
  platform.acceptContract = undefined
  assert.equal((await request('acceptContract', confirmation, signal, owner)).error.code, 'unavailable')
  platform.acceptContract = async () => { throw new Error('fixture contract failure') }
  assert.equal((await request('acceptContract', confirmation, signal, owner)).error.code, 'contract_accept_failed')
  const binding = { instanceId: 'fixture-instance', sourceDigest: 'fixed' }
  saveDraftBinding(root, { ...binding, compositions: [{ id: 'draft', definitionId: 'a'.repeat(64), versionId: 'b'.repeat(64), implementationDigest: 'c'.repeat(64) }] })
  const invokeDraft = () => context.get('platformMcp').compositionHandler('callBoundDraftComposition', { toolName: 'draft_sample' }, signal)
  assert.equal((await invokeDraft()).error.message, '该实例没有绑定此联调草稿')
  assert.match((await withDraftInstance(binding, invokeDraft)).error.message, /联调草稿已更新、删除或发布/)
  const stale = await withDraftInstance({ ...binding, sourceDigest: 'stale' }, invokeDraft)
  assert.match(stale.error.message, /来源不一致/)

  await publication.contracts.ready
  await assertPublication(publication)
  await context.loader.update(loaded.id, { disabled: true })
  await context.loader.await()
  assert.equal(context.get('platformMcp'), undefined)
  assert.equal(context.get('mcpSessionManager'), undefined)
  assert.equal(httpRoutes.size, 0)
  assert.equal(management.size, 0)
  const after = publication.requests.length
  const afterUnload = await publication.post()
  assert.equal(afterUnload.status, 404)
  await afterUnload.text()
  assert.equal(publication.requests.length, after)
})
