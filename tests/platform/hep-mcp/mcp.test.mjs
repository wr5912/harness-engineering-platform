import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import { sha256File } from '@harness-engineering-platform/hep-deploy/manifest'
import test from 'node:test'
import { execFileSync } from 'node:child_process'
import { compositionQueries } from '../../../packages/host/hep-mcp/contracts/composition-queries.ts'
const queryNames = compositionQueries.map(item => item.toolName)
import { publishCompositionVersion, readCompositions, writeCompositions } from '../../../packages/host/hep-mcp/contracts/composition-catalog.ts'
import { compositionConfig } from '../../../packages/host/hep-mcp/contracts/composition-config.ts'
import { compositionContractDigest } from '../../../packages/host/hep-mcp/contracts/composition-contract.ts'
import { mappedInput } from '../../../packages/host/hep-mcp/src/nested.ts'
import { registerFixedCompositionTools, withFixedCompositionExecution } from '@harness-engineering-platform/hep-mcp/fixed-composition'
import { buildMcpFixture, pluginRoot, programRoot } from './manager-fixture.mjs'
import { temporaryDirectory } from '../../support/testkit.mts'
import { platformTestDependency } from './platform-dependencies.mjs'

const { build } = await platformTestDependency('esbuild')

const compositionHandler = fileURLToPath(new URL('../../../packages/host/hep-mcp/src/composition-handler.ts', import.meta.url))
const compositionProtocol = fileURLToPath(new URL('../../../packages/host/hep-mcp/src/composition-protocol.ts', import.meta.url))
const compositionFixture = fileURLToPath(new URL('../../support/fixtures/mcp-compositions.json', import.meta.url))

test('首页连接计数覆盖全量启用连接并独立于组合定义读取', async t => {
  const root = await mkdtemp(join(tmpdir(), 'mcp-connection-count-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const file = join(root, 'compositions.json')
  await writeFile(file, 'invalid JSON')
  const { createMcpHandler } = await loadMcpModule()
  const servers = Array.from({ length: 65 }, (_, index) => ({
    id: 'service-' + index, url: 'http://127.0.0.1:1/mcp', enabled: index > 1,
  }))
  const rpc = createMcpHandler(root, { compositionsFile: file, servers: () => servers })
  assert.deepEqual((await rpc('list', { view: 'connection-count' })).value, { connection_count: 63 })
  assert.equal((await rpc('list', {})).ok, false)
  servers[0].enabled = true
  assert.equal((await rpc('list', { view: 'connection-count' })).value.connection_count, 64)
})

function legacyContract(workflow, responseMode = 'accepted') {
  const contract = { schemaVersion: 1, inputSchema: workflow.inputSchema, outputSchema: { type: 'object' }, responseMode }
  return { contract, contractDigest: compositionContractDigest(contract), sourceDigest: workflow.sourceDigest }
}
test('管理目录按节分页，定向详情与写入只返回目标，并保留并发 revision', async t => {
  const root = await mkdtemp(join(tmpdir(), 'mcp-manager-catalog-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const file = join(root, 'compositions.json')
  const make = id => ({ id, draft: { toolName: id, title: '多字节'.repeat(26), description: '说明'.repeat(250), connectionId: 'service' } })
  const entries = Array.from({ length: 60 }, (_, index) => make(`target-${String(index).padStart(2, '0')}`))
  await writeFile(file, JSON.stringify({ schema_version: '1.0', compositions: entries }))
  const { createMcpHandler } = await loadMcpModule()
  let servers = ['service', 'service-b', 'service-c'].map(id => ({ id, specUrl: 'http://127.0.0.1:8080/openapi.json', apiKey: 'fixture-secret' }))
  const rpc = createMcpHandler(root, { compositionsFile: file, servers: () => servers })
  const get = await rpc('compositionGet', { compositionId: entries[45].id })
  assert.equal(get.ok, true, JSON.stringify(get))
  assert.equal(get.value.composition.id, entries[45].id)
  assert.equal(get.value.composition.draft.toolName, entries[45].id)
  const first = (await rpc('catalogPage', { limit: 50 })).value
  assert.ok(Buffer.byteLength(JSON.stringify(first)) <= 8192)
  assert.ok(first.items.length > 0 && first.items.length < 50)
  assert.ok(first.nextCursor)
  assert.equal((await rpc('catalogPage', { section: 'connections', cursor: first.nextCursor })).ok, false)
  const second = (await rpc('catalogPage', { cursor: first.nextCursor })).value
  assert.equal(second.as_of, first.as_of)
  assert.equal(second.items[0].id, entries[first.items.length].id)
  const connection = (await rpc('connectionGet', { serverId: 'service' })).value
  assert.equal(connection.connection.status.toolCallSucceeded, 'unknown')
  assert.equal(connection.connection.credential_configured, true)
  assert.ok(!JSON.stringify(connection).includes('fixture-secret'))
  const connectionPage = (await rpc('catalogPage', { section: 'connections', limit: 1 })).value
  assert.equal(connectionPage.items[0].status, undefined)
  const saved = await rpc('saveCompositionDraft', { compositionId: entries[45].id, revision: get.value.revision, draft: { ...entries[45].draft, title: '最新' }, receipt: 'compact' })
  assert.equal(saved.ok, true, JSON.stringify(saved))
  assert.equal(saved.value.compositionId, entries[45].id)
  assert.equal(saved.value.compositions, undefined)
  assert.equal(saved.value.revision, (await rpc('compositionRevision', {})).value.revision)
  assert.notEqual(saved.value.revision, get.value.revision)
  assert.equal((await rpc('saveCompositionDraft', { compositionId: entries[45].id, revision: get.value.revision, draft: entries[45].draft, receipt: 'compact' })).ok, false)
  const dry = await rpc('dryRunComposition', { compositionId: entries[45].id, revision: saved.value.revision, version: 'draft', input: { asset: 'host-a' }, receipt: 'compact' })
  assert.equal(dry.ok, true, JSON.stringify(dry))
  assert.equal(dry.value.upstreamRequests, 0)
  assert.ok(dry.value.checks.length && dry.value.unverified.length && dry.value.version.implementationDigest)
  assert.equal(dry.value.graph, undefined)
  assert.equal(dry.value.input, undefined)
  const published = await rpc('publishComposition', { compositionId: entries[45].id, revision: saved.value.revision, version: 'draft', input: { asset: 'host-a' }, receipt: 'compact' })
  assert.equal(published.ok, true, JSON.stringify(published))
  assert.equal(published.value.dry.upstreamRequests, 0)
  assert.equal(published.value.dry.graph, undefined)
  const versionId = published.value.publishedVersionId
  assert.equal((await rpc('catalogPage', { section: 'versions', compositionId: entries[45].id })).ok, false)
  assert.equal((await rpc('compositionGet', { compositionId: entries[45].id })).value.composition.publishedVersionId, versionId)
  assert.equal((await rpc('compositionDefinition', { compositionId: entries[45].id, versionId })).value.config.title, '最新')
  const withdrawn = await rpc('withdrawComposition', { compositionId: entries[45].id, revision: published.value.revision, receipt: 'compact' })
  assert.equal(withdrawn.value.published, false)
  assert.equal((await rpc('callPublishedComposition', { toolName: entries[45].id, compositionId: entries[45].id, versionId })).error.code, 'not_found')
  const deleted = await rpc('deleteComposition', { compositionId: entries[45].id, revision: withdrawn.value.revision, receipt: 'compact' })
  assert.equal(deleted.value.registered, false)
  assert.equal((await rpc('compositionGet', { compositionId: entries[45].id })).error.code, 'not_found')
  servers = [{ id: 'other', url: 'http://127.0.0.1:8081/mcp' }]
  assert.equal((await rpc('connectionGet', { serverId: 'service' })).ok, false)
  assert.equal((await rpc('connectionGet', { serverId: 'other' })).value.connection.status.toolCallSucceeded, 'unknown')
  assert.deepEqual((await rpc('catalogPage', { cursor: connectionPage.nextCursor })).value.items.map(item => item.id), ['service-b', 'service-c'])
  assert.equal((await rpc('catalogPage', { cursor: first.nextCursor })).value.items[0].id, second.items[0].id)
})

test('当前、五倍和十倍编排目录下，预热定向读取不重读任一编排包', async t => {
  const { createMcpHandler } = await loadMcpModule()
  for (const size of [12, 60, 120]) {
    const root = await mkdtemp(join(tmpdir(), 'mcp-point-read-'))
    t.after(() => fs.rmSync(root, { recursive: true, force: true }))
    const file = join(root, 'compositions.json')
    const compositions = []
    for (let i = 0; i < size; i++) {
      const id = `tool-${i}`
      const path = `compositions/${id}/composition.json`
      const entry = { id }
      publishCompositionVersion(entry, { toolName: id, title: id, description: '历史配置'.repeat(50), connectionId: 'source' })
      await mkdir(join(root, 'compositions', id), { recursive: true })
      await writeFile(join(root, path), JSON.stringify(entry))
      compositions.push({ id, path })
    }
    await writeFile(file, JSON.stringify({ schema_version: '2.0', compositions }))
    const handler = createMcpHandler(root, { compositionsFile: file })
    const measure = async run => {
      const start = performance.now(), result = await run()
      assert.equal(result.ok, true, JSON.stringify(result))
      return { result, bytes: Buffer.byteLength(JSON.stringify(result)), ms: +(performance.now() - start).toFixed(2) }
    }
    const whole = await measure(() => handler('list', {}))
    const cold = await measure(() => handler('compositionGet', { toolName: 'tool-0' }))
    const read = t.mock.method(fs, 'readFileSync'), stat = t.mock.method(fs, 'statSync')
    syncBuiltinESMExports()
    let warm, reads, stats
    try {
      warm = await measure(() => handler('compositionGet', { toolName: 'tool-0' }))
      reads = read.mock.calls.filter(({ arguments: [path] }) => typeof path === 'string' && path.startsWith(root)).length
      stats = stat.mock.calls.filter(({ arguments: [path] }) => typeof path === 'string' && path.startsWith(root)).length
    } finally { read.mock.restore(); stat.mock.restore(); syncBuiltinESMExports() }
    assert.equal(reads, 0)
    assert.equal(stats, size + 1)
    assert.deepEqual(warm.result, cold.result)
    assert.equal(warm.result.value.composition.publishedVersionId, whole.result.value.compositions[0].publishedVersionId)
    const page = await measure(() => handler('catalogPage', {}))
    assert.ok(page.bytes <= 8192)
    t.diagnostic(JSON.stringify({ size, wholeBytes: whole.bytes, pointBytes: warm.bytes, pageBytes: page.bytes, rawListMs: whole.ms, coldPointMs: cold.ms, warmPointMs: warm.ms, packageReads: reads, metadataChecks: stats }))
    const path = join(root, compositions.at(-1).path)
    await writeFile(path, (await readFile(path, 'utf8')) + '\n')
    assert.notEqual((await handler('compositionRevision', {})).value.revision, warm.result.value.revision)
  }
})

async function loadMcpModule(entry = compositionHandler, t = test) {
  process.env.HARNESS_PROGRAM_ROOT = programRoot
  const outdir = await mkdtemp(join(tmpdir(), 'mcp-module-'))
  t.after(() => fs.rmSync(outdir, { recursive: true, force: true }))
  const outfile = await buildMcpFixture(outdir, [
    'export * from ' + JSON.stringify(entry),
    "export { managementDispatch, withBusinessContext } from '@harness-engineering-platform/hep-business-control/runtime-control'",
    'export * from ' + JSON.stringify(compositionProtocol),
    "export * from '@harness-engineering-platform/hep-mcp/draft-bindings'",
  ].join('\n'))
  return import(outfile)
}

test('目录和执行只使用当前发布，旧版不可通过详情、画布、源码或固定调用读取', async t => {
  const root = await mkdtemp(join(tmpdir(), 'mcp-history-list-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const file = join(root, 'compositions.json')
  const leaf = { id: 'leaf' }, parent = { id: 'parent' }
  const single = id => compositionConfig({ toolName: id, title: id, description: '', connectionId: 'soc' })
  publishCompositionVersion(leaf, single('leaf'))
  publishCompositionVersion(parent, compositionConfig({ kind: 'composite', toolName: 'parent', title: 'parent', description: '',
    steps: [{ id: 'child', compositionId: 'leaf', versionId: leaf.publishedVersionId, inputMap: {} }] }))
  const oldVersionId = parent.publishedVersionId
  publishCompositionVersion(parent, single('parent'))
  const catalog = { schema_version: '1.0', compositions: [parent] }
  writeCompositions(file, catalog, readCompositions(file).revision)
  const module = await loadMcpModule()
  const handler = module.createMcpHandler(root, { compositionsFile: file })
  const result = await handler('list', {})
  assert.equal(result.ok, true, JSON.stringify(result.error))
  const entry = result.value.compositions[0]
  assert.equal(entry.binding.versionId, parent.publishedVersionId)
  assert.match(entry.binding.expectedImplementationDigest, /^[a-f0-9]{64}$/)
  assert.equal(entry.versions, undefined)
  const selection = { compositionId: 'parent', version: 'published', versionId: oldVersionId, revision: result.value.revision }
  for (const action of ['compositionDefinition', 'compositionGraph', 'dryRunComposition', 'executeComposition']) {
    assert.equal((await handler(action, selection)).ok, false, action)
  }
  assert.equal((await handler('compositionSource', { selection: { id: 'parent', version: 'published', versionId: oldVersionId } })).ok, false)
  const executed = await handler('callPublishedComposition', { compositionId: 'parent', toolName: 'parent', versionId: oldVersionId, input: { asset: 'host' } })
  assert.equal(executed.ok, false)
  assert.equal(executed.error.code, 'conflict')
})

function listen(server) {
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)))
}

test('草稿绑定和执行回执允许真实管理上下文，业务上下文不能冒用管理身份', async t => {
  const root = await mkdtemp(join(tmpdir(), 'mcp-management-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const module = await loadMcpModule()
  const handler = module.createMcpHandler(root)
  const request = { revision: 'stale', instanceName: 'acceptance', compositionIds: [] }
  const manager = (endpoint, payload) => module.managementDispatch(root, () => handler(endpoint, payload))
  const invalid = await manager('bindCompositionDrafts', request)
  assert.notEqual(invalid.error.code, 'forbidden')
  assert.match(invalid.error.message, /目录已变化/)
  assert.equal((await manager('compositionExecution', { execution_id: 'missing' })).error.code, 'not_found')
  const business = { subject: { id: 'platform-management' }, scope: {}, sourceDigest: 'platform-management' }
  for (const endpoint of ['bindCompositionDrafts', 'compositionExecution']) {
    const result = await module.withBusinessContext(business, () => handler(endpoint, request))
    assert.equal(result.error.code, 'forbidden')
  }
})

async function jsonRpc(url, body) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  const text = await response.text()
  return { status: response.status, body: text ? JSON.parse(text) : undefined }
}

async function withFixture(fn) {
  const calls = []
  let baseUrl = ''
  const spec = () => ({
    openapi: '3.0.0',
    info: { title: 'fixture', version: '1.0.0' },
    servers: [{ url: baseUrl }],
    paths: {
      '/assets/{asset}': {
        get: {
          operationId: 'get_asset',
          parameters: [{ name: 'asset', in: 'path', required: true, schema: { type: 'string' } }],
        },
      },
      '/alerts': {
        get: {
          operationId: 'list_alerts',
          parameters: [
            { name: 'assetId', in: 'query', required: true, schema: { type: 'string' } },
            { name: 'limit', in: 'query', schema: { type: 'integer' } },
          ],
        },
      },
    },
  })
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://fixture.local')
    const authed = req.headers.authorization === 'Bearer secret-token'
    calls.push({ path: url.pathname, search: url.search, authed })
    if (url.pathname === '/openapi.json') {
      if (!authed) return res.writeHead(401).end('auth required')
      return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(spec()))
    }
    if (!authed) return res.writeHead(403).end('forbidden')
    if (url.pathname.startsWith('/assets/')) {
      const asset = decodeURIComponent(url.pathname.slice('/assets/'.length))
      if (asset === 'bad') return res.writeHead(404, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'missing' }))
      if (asset === 'missing-id') return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ name: asset }))
      return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ id: 'asset-123', name: asset, echo: 'secret-token' }))
    }
    if (url.pathname === '/alerts') {
      return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        alerts: [
          { id: 'a1', assetId: url.searchParams.get('assetId') },
          { id: 'a2', assetId: url.searchParams.get('assetId') },
          { id: 'a3', assetId: url.searchParams.get('assetId') },
        ],
      }))
    }
    res.writeHead(404).end('not found')
  })
  const port = await listen(server)
  baseUrl = `http://127.0.0.1:${port}`
  const scratch = await mkdtemp(join(tmpdir(), 'mcp-test-'))
  try {
    await fn({ baseUrl, calls, scratch })
  } finally {
    await new Promise(resolve => server.close(resolve))
    await rm(scratch, { recursive: true, force: true })
  }
}

async function withServer(handler, fn) {
  const server = createServer(handler)
  const port = await listen(server)
  try {
    await fn(`http://127.0.0.1:${port}`)
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
}

async function nativeMcpDispatch(t, origin, connections) {
  const { apply } = await loadMcpModule('@harness-engineering-platform/hep-mcp/platform-gateway', t)
  let dispatch
  apply({ webServer: { register: () => () => {} }, connection: { requestRejection: () => undefined },
    effect: create => { const dispose = create(); if (dispose) t.after(dispose) }, on() {}, provide() {} }, {
    autoMountServers: false,
    servers: { get: () => connections.map(connection => ({ enabled: true, url: origin + '/mcp',
      tools: { mode: 'all', names: [] }, ...connection })) },
    groups: { get: () => [] }, sharedToken: { get: () => '' },
    platformDispatch: handler => { dispatch = handler },
  })
  return dispatch
}

function localMcpPost(req, res, handle) {
  if (req.method !== 'POST') return res.writeHead(405).end()
  let text = ''
  req.setEncoding('utf8')
  req.on('data', chunk => { text += chunk })
  req.on('end', () => {
    const body = JSON.parse(text)
    const reply = result => ({ jsonrpc: '2.0', id: body.id, ...result })
    const json = result => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(reply(result)))
    const initialize = session => res.writeHead(200, { 'content-type': 'application/json', ...(session ? { 'Mcp-Session-Id': session } : {}) })
      .end(JSON.stringify(reply({ result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'local-echo', version: '1' } } })))
    handle(body, { json, initialize, reply })
  })
}

async function setup(module, baseUrl, temp, root = temp) {
  const credentialPath = join(temp, 'token.txt')
  await writeFile(credentialPath, 'secret-token\n', 'utf8')
  const compositionsFile = join(temp, 'compositions.json')
  await writeFile(compositionsFile, await readFile(compositionFixture))
  const handler = module.createMcpHandler(root, { stateFile: join(temp, 'state.json'), compositionsFile })
  const rpc = (endpoint, payload) => handler(endpoint, payload, new AbortController().signal, undefined)
  const registered = await rpc('registerOpenApi', {
    id: 'security-readonly-api',
    title: 'Security Readonly API',
    specUrl: `${baseUrl}/openapi.json`,
    credentialRef: { kind: 'file', path: credentialPath },
  })
  assert.equal(registered.ok, true, JSON.stringify(registered))
  return { handler, rpc, temp, compositionsFile }
}

async function compositionRequest(rpc, endpoint, input, selection) {
  const listed = await rpc('list', {})
  assert.equal(listed.ok, true)
  const request = selection ?? { compositionId: listed.value.compositions[0].id, version: 'published' }
  return rpc(endpoint, { ...request, revision: listed.value.revision, input }, new AbortController().signal)
}

test('MCP 组合执行两次真实 HTTP 调用并映射参数', async () => {
  const module = await loadMcpModule()
  await withFixture(async ({ baseUrl, calls, scratch }) => {
    const { rpc } = await setup(module, baseUrl, scratch)
    const result = await compositionRequest(rpc, 'executeComposition', { asset: 'host-a', limit: 2 })
    assert.equal(result.ok, true)
    assert.equal(result.value.ok, true)
    assert.equal(result.value.result.alerts.length, 2)
    assert.equal(result.value.result.trace[1].mappedArguments.assetId, 'asset-123')
    assert.equal(calls.filter(call => call.path === '/assets/host-a').length, 1)
    assert.equal(calls.filter(call => call.path === '/alerts' && call.search.includes('assetId=asset-123')).length, 1)
    assert.equal(JSON.stringify(result).includes('secret-token'), false)
  })
})

test('前置失败时停止第二步', async () => {
  const module = await loadMcpModule()
  await withFixture(async ({ baseUrl, calls, scratch }) => {
    const { rpc } = await setup(module, baseUrl, scratch)
    const result = await compositionRequest(rpc, 'executeComposition', { asset: 'bad', limit: 2 })
    assert.equal(result.ok, true)
    assert.equal(result.value.ok, false)
    assert.equal(result.value.result.trace[1].status, 'skipped')
    assert.equal(calls.some(call => call.path === '/alerts'), false)
  })
})

test('编译图作为结构来源；dry 校验不读取规格或调用上游', async () => {
  const module = await loadMcpModule()
  await withFixture(async ({ baseUrl, calls, scratch }) => {
    const { rpc } = await setup(module, baseUrl, scratch)
    const listed = await rpc('list', {})
    const graph = listed.value.compositions[0].graphs.published
    assert.deepEqual(graph.nodes.filter(node => node.operationId).map(node => node.operationId), ['get_asset', 'list_alerts'])
    assert.equal(graph.nodes.find(node => node.id === 'listAlerts').input.assetId, '$state.assetId')
    assert.ok(graph.edges.some(edge => edge.source === 'getAsset' && edge.target === 'listAlerts' && edge.conditional))
    const dry = await compositionRequest(rpc, 'dryRunComposition', { asset: ' host-a ', limit: 2 })
    assert.equal(dry.ok, true)
    assert.equal(dry.value.mode, 'dry')
    assert.equal(dry.value.input.asset, 'host-a')
    assert.equal(dry.value.upstreamRequests, 0)
    assert.equal((await compositionRequest(rpc, 'dryRunComposition', { asset: 'host-a', limit: 21 })).ok, false)
    assert.equal((await compositionRequest(rpc, 'dryRunComposition', { asset: 'host-a', extra: true })).ok, false)
    assert.deepEqual(calls, [])
    await rpc('deleteConnection', { connectionId: 'security-readonly-api' })
    assert.equal((await compositionRequest(rpc, 'dryRunComposition', { asset: 'host-a' })).ok, false)
  })
})

test('LangGraph 缺少映射 ID 时结束图并保留第一步回执', async () => {
  const module = await loadMcpModule()
  await withFixture(async ({ baseUrl, calls, scratch }) => {
    const { rpc } = await setup(module, baseUrl, scratch)
    const result = await compositionRequest(rpc, 'executeComposition', { asset: 'missing-id' })
    assert.equal(result.value.ok, false)
    assert.equal(result.value.error.code, 'mapping_failed')
    assert.equal(result.value.receipts.length, 1)
    assert.equal(result.value.result.trace[1].status, 'skipped')
    assert.equal(calls.some(call => call.path === '/alerts'), false)
  })
})

test('Gateway 生命周期发现和调用使用同一执行入口与 digest', async () => {
  const module = await loadMcpModule()
  await withFixture(async ({ baseUrl, scratch }) => {
    const { handler, rpc, compositionsFile } = await setup(module, baseUrl, scratch)
    const catalog = JSON.parse(await readFile(compositionsFile, 'utf8'))
    const historical = { ...catalog.compositions[0].published, toolName: 'list_mcp_resources' }
    assert.throws(() => publishCompositionVersion({ id: 'invalid-name' }, historical), /保留/)
    catalog.compositions.push({ id: 'historical-name', published: historical })
    await writeFile(compositionsFile, JSON.stringify(catalog))
    const server = createServer(module.createMcpGatewayRequestHandler(pluginRoot, handler))
    const port = await listen(server)
    const url = `http://127.0.0.1:${port}`
    try {
      const init = await jsonRpc(url, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })
      assert.equal(init.status, 200)
      assert.equal(init.body.result.serverInfo.name, 'harness-platform-mcp-composition')
      assert.deepEqual(init.body.result.capabilities, { tools: { listChanged: false } })
      const notified = await jsonRpc(url, { jsonrpc: '2.0', method: 'notifications/initialized', params: {} })
      assert.equal(notified.status, 202)
      const listed = await jsonRpc(url, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })
      assert.equal(listed.status, 200)
      assert.deepEqual(listed.body.result.tools.map(tool => tool.name), ['query_asset_related_alerts'])
      for (const name of [...queryNames, 'list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource', 'list_compositions', 'compositionTools', 'publishComposition']) {
        const denied = await jsonRpc(url, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name, arguments: {} } })
        assert.equal(denied.body.error?.code, -32602, name)
      }
      for (const method of ['resources/list', 'resources/templates/list', 'resources/read', 'compositionTools', 'list', 'publishComposition']) {
        const denied = await jsonRpc(url, { jsonrpc: '2.0', id: 3, method, params: {} })
        assert.equal(denied.body.error?.code, -32601, method)
      }
      const draft = await jsonRpc(url, { jsonrpc: '2.0', id: 3, method: 'tools/call',
        params: { name: 'query_asset_related_alerts', arguments: {}, _meta: { harness: { draft: true } } } })
      assert.equal(draft.body.error?.code, -32602)
      const managed = (await rpc('list', {})).value
      assert.ok(managed.publishedService.builtinTools.length > 0)
      const retained = managed.compositions.find(entry => entry.id === 'historical-name')
      assert.ok(retained)
      const rollback = await rpc('rollbackComposition', { compositionId: retained.id, versionId: retained.publishedVersionId, revision: managed.revision })
      assert.equal(rollback.ok, false)
      assert.match(rollback.error.message, /未知|不支持/)
      const gatewayCall = await jsonRpc(url, {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'query_asset_related_alerts', arguments: { asset: 'host-a', limit: 2 } },
      })
      assert.equal(gatewayCall.status, 200)
      const gatewayValue = JSON.parse(gatewayCall.body.result.content[0].text)
      const guiValue = await compositionRequest(rpc, 'executeComposition', { asset: 'host-a', limit: 2 })
      assert.equal(gatewayValue.ok, true)
      assert.equal(gatewayValue.version.digest, guiValue.value.version.digest)
    } finally {
      await new Promise(resolve => server.close(resolve))
    }
  })
})

test('只读组合拒绝同名 POST 操作', async () => {
  const module = await loadMcpModule()
  await withServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://fixture.local')
    if (url.pathname === '/openapi.json') return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
      openapi: '3.0.0',
      info: { title: 'fixture', version: '1.0.0' },
      servers: [{ url: `http://${req.headers.host}` }],
      paths: {
        '/assets': { post: { operationId: 'get_asset', requestBody: { required: true, content: { 'application/json': { schema: { type: 'object' } } } } } },
        '/alerts': { get: { operationId: 'list_alerts', parameters: [{ name: 'assetId', in: 'query', required: true, schema: { type: 'string' } }] } },
      },
    }))
    res.writeHead(500).end('should not call')
  }, async baseUrl => {
    const temp = await mkdtemp(join(tmpdir(), 'mcp-readonly-'))
    const rpc = module.createMcpHandler(temp, { stateFile: join(temp, 'state.json'), compositionsFile: compositionFixture })
    assert.equal((await rpc('registerOpenApi', { id: 'security-readonly-api', specUrl: `${baseUrl}/openapi.json` })).ok, true)
    const result = await compositionRequest(rpc, 'executeComposition', { asset: 'host-a' })
    assert.equal(result.ok, false)
    assert.match(result.error.message, /非 GET/)
  })
})

test('连接登记可重载和删除，重启后状态回到 unknown', async () => {
  const module = await loadMcpModule()
  await withFixture(async ({ baseUrl, scratch }) => {
    const credentialPath = join(scratch, 'secret-ref.txt')
    const stateFile = join(scratch, 'state.json')
    await writeFile(credentialPath, 'secret-token\n', 'utf8')
    const first = module.createMcpHandler(scratch, { stateFile })
    assert.equal((await first('registerOpenApi', { id: 'security-readonly-api', specUrl: `${baseUrl}/openapi.json`, credentialRef: { kind: 'file', path: credentialPath } })).ok, true)
    assert.equal((await readFile(stateFile, 'utf8')).includes('secret-token'), false)

    const second = module.createMcpHandler(scratch, { stateFile })
    const listed = await second('list', {})
    assert.equal(listed.ok, true)
    assert.equal(listed.value.connections[0].status.specLoaded, 'unknown')
    assert.equal(listed.value.connections[0].status.toolCallSucceeded, 'unknown')

    assert.equal((await second('deleteConnection', { connectionId: 'security-readonly-api' })).ok, true)
    const afterDelete = await module.createMcpHandler(scratch, { stateFile })('list', {})
    assert.equal(afterDelete.value.connections.length, 0)
  })
})

test('原生 MCP 管理分派保留握手、会话、JSON 与 SSE 工具结果', async t => {
  const seen = []
  let sessionSeq = 0
  const tools = ['echo', 'fail', 'sse'].map(name => ({ name, inputSchema: { type: 'object' } }))
  await withServer((req, res) => {
    localMcpPost(req, res, (body, { json, initialize, reply }) => {
      const session = req.headers['mcp-session-id']
      const protocol = req.headers['mcp-protocol-version']
      seen.push({ method: body.method, id: body.id, session, protocol })
      if (!String(req.headers.accept).includes('application/json') || !String(req.headers.accept).includes('text/event-stream')) return res.writeHead(406).end('bad accept')
      if (body.method === 'initialize') return initialize(`session-${++sessionSeq}`)
      if (!session || protocol !== '2024-11-05') return res.writeHead(428).end('missing session or protocol')
      if (body.method === 'notifications/initialized') return res.writeHead(202).end()
      if (body.method === 'tools/list') return json({ result: { tools } })
      if (body.method !== 'tools/call') return res.writeHead(404).end()
      if (body.params.name === 'fail') return json({ result: { content: [{ type: 'text', text: 'failed' }], isError: true } })
      const result = { content: [{ type: 'text', text: JSON.stringify(body.params.arguments) }] }
      if (body.params.name === 'sse') return res.writeHead(200, { 'content-type': 'text/event-stream' })
        .end(`event: message\ndata: ${JSON.stringify(reply({ result }))}\n\n`)
      return json({ result })
    })
  }, async baseUrl => {
    const serverId = 'managed-mcp'
    const dispatch = await nativeMcpDispatch(t, baseUrl, [{ id: serverId }])
    const call = (toolName, args) => dispatch({ action: 'callTool', serverId, toolName, arguments: args }, AbortSignal.timeout(5000))
    const listed = await dispatch({ action: 'test', serverId }, AbortSignal.timeout(5000))
    assert.equal(listed.status, 200, JSON.stringify(listed.value))
    assert.deepEqual(listed.value.tools.map(tool => tool.name), ['echo', 'fail', 'sse'])
    const expected = { body: { ok: true } }
    const called = await call('echo', expected)
    assert.equal(called.status, 200, JSON.stringify(called.value))
    assert.deepEqual(JSON.parse(called.value.content[0].text), expected)
    const failed = await call('fail', {})
    assert.equal(failed.status, 200)
    assert.equal(failed.value.isError, true)
    const sse = await call('sse', expected)
    assert.equal(sse.status, 200, JSON.stringify(sse.value))
    assert.deepEqual(JSON.parse(sse.value.content[0].text), expected)
    assert.equal(sessionSeq, 4)
    for (let ordinal = 1; ordinal <= sessionSeq; ordinal++) {
      const session = seen.filter(item => item.session === `session-${ordinal}`)
      assert.deepEqual(session.map(item => item.method), ['notifications/initialized', 'tools/list', ...(ordinal === 1 ? [] : ['tools/call'])])
      assert.equal(session[0].id, undefined)
      assert.ok(session.every(item => item.protocol === '2024-11-05'))
    }
  })
})

test('原生 MCP 管理分派保留已登记的 Bearer 与自定义凭据并脱敏', async t => {
  const ordinaryValue = 'normal-mode'
  const bearerSecret = 'local-fixture-bearer'
  const customSecret = 'local-fixture-custom'
  const configured = [
    { id: 'default-auth', header: 'Authorization', value: `Bearer ${bearerSecret}`, secret: bearerSecret },
    { id: 'custom-auth', header: 'X-Fixture-Grant', value: customSecret, secret: customSecret },
  ]
  const seen = []
  const tools = ['echo', 'fail'].map(name => ({ name, inputSchema: { type: 'object' } }))
  await withServer((req, res) => {
    localMcpPost(req, res, (body, { json, initialize }) => {
      const connection = configured.find(item => req.headers[item.header.toLowerCase()] === item.value)
      if (!connection || req.headers['x-fixture-mode'] !== ordinaryValue) return res.writeHead(401).end()
      const { id, value, secret } = connection
      seen.push({ id, method: body.method })
      if (body.method === 'initialize') return initialize()
      if (body.method === 'notifications/initialized') return res.writeHead(202).end()
      if (body.method === 'tools/list') return json({ result: { tools } })
      if (body.method !== 'tools/call') return res.writeHead(404).end()
      if (body.params.name === 'fail') return json({ error: { code: -32000, message: `local ${value}; ${secret}; ${ordinaryValue}` } })
      return json({ result: { content: [{ type: 'text', text: `local ${value}; ${secret}; ${ordinaryValue}` }],
        structuredContent: { nested: [secret, ordinaryValue] } } })
    })
  }, async baseUrl => {
    const dispatch = await nativeMcpDispatch(t, baseUrl, configured.map(({ id, header, value }) => ({ id,
      ...(id === 'custom-auth' ? { authHeader: header } : {}),
      headers: [{ name: header, value }, { name: 'X-Fixture-Mode', value: ordinaryValue }],
    })))
    for (const { id, secret } of configured) {
      const call = toolName => dispatch({ action: 'callTool', serverId: id, toolName, arguments: {} }, AbortSignal.timeout(5000))
      const success = await call('echo')
      assert.equal(success.status, 200, JSON.stringify(success.value))
      assert.deepEqual(success.value.structuredContent, { nested: ['[REDACTED]', ordinaryValue] })
      assert.match(success.value.content[0].text, /local \[REDACTED\]; \[REDACTED\]; normal-mode/)
      const failure = await call('fail')
      assert.equal(failure.status, 400)
      assert.match(failure.value.error, /local \[REDACTED\]; \[REDACTED\]; normal-mode/)
      assert.ok([success, failure].every(result => !JSON.stringify(result).includes(secret)))
      assert.equal(seen.filter(row => row.id === id && row.method === 'tools/call').length, 2)
    }
  })
})

test('OpenAPI 单工具试跑校验必填 header 和 body', async t => {
  const module = await loadMcpModule()
  await withServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://fixture.local')
    if (url.pathname === '/openapi.json') return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
      openapi: '3.0.0',
      info: { title: 'fixture', version: '1.0.0' },
      servers: [{ url: `http://${req.headers.host}` }],
      paths: {
        '/needs-header': { get: { operationId: 'needs_header', parameters: [{ name: 'X-Tenant', in: 'header', required: true, schema: { type: 'string' } }] } },
        '/needs-body': { post: { operationId: 'needs_body', requestBody: { required: true, content: { 'application/json': { schema: { type: 'object' } } } } } },
      },
    }))
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true }))
  }, async baseUrl => {
    const root = temporaryDirectory(t, 'mcp-required-')
    const rpc = module.createMcpHandler(root, { stateFile: join(root, 'state.json') })
    assert.equal((await rpc('registerOpenApi', { id: 'tool-api', specUrl: `${baseUrl}/openapi.json` })).ok, true)
    const missingHeader = await rpc('callTool', { connectionId: 'tool-api', toolName: 'needs_header', arguments: {} }, new AbortController().signal)
    assert.equal(missingHeader.ok, false)
    assert.match(missingHeader.error.message, /缺少参数：X-Tenant/)
    const missingBody = await rpc('callTool', { connectionId: 'tool-api', toolName: 'needs_body', arguments: {} }, new AbortController().signal)
    assert.equal(missingBody.ok, false)
    assert.match(missingBody.error.message, /缺少参数：body/)
  })
})

test('取消贯通规范加载，失败不写成成功状态', async t => {
  const module = await loadMcpModule()
  await withServer((req, res) => {
    setTimeout(() => res.writeHead(200, { 'content-type': 'application/json' }).end('{}'), 100)
  }, async baseUrl => {
    const rpc = module.createMcpHandler(pluginRoot, { stateFile: join(temporaryDirectory(t, 'mcp-abort-'), 'state.json') })
    await rpc('registerOpenApi', { id: 'security-readonly-api', specUrl: `${baseUrl}/openapi.json` })
    const result = await rpc('refreshSpec', { connectionId: 'security-readonly-api' }, AbortSignal.timeout(1))
    assert.equal(result.ok, false)
    const listed = await rpc('list', {})
    assert.equal(listed.value.connections[0].status.specLoaded, false)
  })
})

test('组合编排 Gateway 的 Fetch 协议保持方法、通知和请求体约束', async () => {
  const module = await loadMcpModule()
  const fetch = module.createMcpGatewayFetchHandler(pluginRoot, () => assert.fail('该协议请求不应派发工具'))
  assert.equal((await fetch(new Request('http://fixture.local/api/harness-platform/mcp'))).status, 405)
  const init = await fetch(new Request('http://fixture.local/api/harness-platform/mcp', {
    method: 'POST',
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 'bad-version' } }),
  }))
  assert.equal((await init.json()).result.protocolVersion, '2025-06-18')
  const notification = await fetch(new Request('http://fixture.local/api/harness-platform/mcp', {
    method: 'POST',
    body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }),
  }))
  assert.equal(notification.status, 202)
  const batch = await fetch(new Request('http://fixture.local/api/harness-platform/mcp', {
    method: 'POST',
    body: JSON.stringify([{ jsonrpc: '2.0', id: 1, method: 'tools/list' }]),
  }))
  assert.equal(batch.status, 400)
})

test('凭据不进入规范 URL、错误或运行结果', async t => {
  const module = await loadMcpModule()
  const rpc = module.createMcpHandler(pluginRoot, { stateFile: join(temporaryDirectory(t, 'mcp-leak-'), 'state.json') })
  const rejected = await rpc('registerOpenApi', { id: 'security-readonly-api', specUrl: 'http://127.0.0.1/openapi.json?token=secret-token' })
  assert.equal(rejected.ok, false)
  await withFixture(async ({ baseUrl, scratch }) => {
    const { rpc: authed } = await setup(module, baseUrl, scratch)
    const result = await compositionRequest(authed, 'executeComposition', { asset: 'host-a', limit: 1 })
    assert.equal(JSON.stringify(result).includes('secret-token'), false)
  })
})

test('OpenAPI 自定义凭据 Header 不加 Bearer 且结果按 literal 脱敏', async () => {
  const module = await loadMcpModule()
  const temp = await mkdtemp(join(tmpdir(), 'mcp-openapi-custom-'))
  const credentialPath = join(temp, 'token.txt')
  await writeFile(credentialPath, 'secret-token\n', 'utf8')
  const seen = []
  await withServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://fixture.local')
    seen.push(req.headers['x-api-key'])
    if (req.headers['x-api-key'] !== 'secret-token') return res.writeHead(401).end('bad auth')
    if (url.pathname === '/openapi.json') return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
      openapi: '3.0.0',
      info: { title: 'fixture', version: '1.0.0' },
      servers: [{ url: `http://${req.headers.host}` }],
      paths: { '/echo': { get: { operationId: 'echo_secret' } } },
    }))
    if (url.pathname === '/echo') return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ echoed: 'secret-token' }))
    res.writeHead(404).end()
  }, async baseUrl => {
    const rpc = module.createMcpHandler(temp, { stateFile: join(temp, 'state.json') })
    assert.equal((await rpc('registerOpenApi', { id: 'custom-openapi', specUrl: `${baseUrl}/openapi.json`, authHeader: 'X-Api-Key', credentialRef: { kind: 'file', path: credentialPath } })).ok, true)
    const result = await rpc('callTool', { connectionId: 'custom-openapi', toolName: 'echo_secret', arguments: {} }, new AbortController().signal)
    assert.equal(result.ok, true)
    assert.equal(seen.includes('secret-token'), true)
    assert.equal(JSON.stringify(result).includes('Bearer secret-token'), false)
    assert.equal(JSON.stringify(result).includes('secret-token'), false)
  })
})

test('旧 OpenAPI 仍使用工作区本地状态，历史 MCP 登记只读且同 ID 可由 OpenAPI 接管', async t => {
  const module = await loadMcpModule()
  const assetRoot = await mkdtemp(join(tmpdir(), 'mcp-asset-root-'))
  const stateRoot = await mkdtemp(join(tmpdir(), 'mcp-xdg-state-'))
  t.after(() => {
    fs.rmSync(assetRoot, { recursive: true, force: true })
    fs.rmSync(stateRoot, { recursive: true, force: true })
  })
  const previous = process.env.XDG_STATE_HOME
  process.env.XDG_STATE_HOME = stateRoot
  try {
    let requested = 0
    await withServer((req, res) => {
      requested++
      const url = new URL(req.url ?? '/', 'http://fixture.local')
      if (url.pathname === '/openapi.json') return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ openapi: '3.0.0', info: { title: 'fixture', version: '1.0.0' }, paths: {} }))
      res.writeHead(404).end()
    }, async baseUrl => {
      const workspaceState = join(assetRoot, '.hep/state', 'state')
      const stateFile = join(workspaceState, 'mcp-connections.json')
      await mkdir(workspaceState, { recursive: true })
      const history = JSON.stringify({ openapi: [], mcp: [{ id: 'same-id', endpointUrl: `${baseUrl}/mcp` }] })
      await writeFile(stateFile, history)
      const rpc = module.createMcpHandler(assetRoot)
      assert.equal((await rpc('list', {})).value.connections[0].kind, 'mcp-http')
      for (const endpoint of ['registerMcp', 'refreshSpec', 'callTool', 'deleteConnection']) {
        const response = await rpc(endpoint, { id: 'same-id', connectionId: 'same-id', endpointUrl: `${baseUrl}/mcp` })
        assert.equal(response.error.code, 'use_mcp_manager')
      }
      assert.equal(await readFile(stateFile, 'utf8'), history)
      assert.equal(requested, 0)
      assert.equal((await rpc('registerOpenApi', { id: 'same-id', specUrl: `${baseUrl}/openapi.json` })).ok, true)
      const listed = await rpc('list', {})
      assert.equal(listed.value.connections.length, 1)
      assert.equal(listed.value.connections[0].kind, 'openapi')
      assert.deepEqual(JSON.parse(await readFile(stateFile, 'utf8')).mcp, [])
      assert.deepEqual(await readdir(stateRoot), [])
    })
  } finally {
    if (previous === undefined) delete process.env.XDG_STATE_HOME
    else process.env.XDG_STATE_HOME = previous
  }
})


test('平台接入传入仓库根目录时组合回执仍含实际实现摘要', async () => {
  const module = await loadMcpModule()
  const temp = await mkdtemp(join(tmpdir(), 'mcp-root-digest-'))
  const handler = module.createMcpHandler(programRoot, { stateFile: join(temp, 'state.json'), compositionsFile: compositionFixture })
  const result = await handler('list', {})
  assert.equal(result.ok, true)
  assert.match(result.value.implementation.sourceDigest, /^[0-9a-f]{64}$/)
  assert.match(result.value.implementation.gitCommit, /^[0-9a-f]{40}$/)
})

test('多版本列表每次只读取四项 Git 来源，慢 Git 不阻塞事件循环且 dirty 实时更新', async () => {
  const module = await loadMcpModule()
  const root = await mkdtemp(join(tmpdir(), 'mcp-list-git-'))
  const compositions = []
  for (let index = 0; index < 2; index++) {
    const entry = { id: `composition-${index}` }
    publishCompositionVersion(entry, { toolName: `query_${index}`, title: `组合 ${index}`, description: '', connectionId: 'source' })
    compositions.push(entry)
  }
  const compositionsFile = join(root, 'compositions.json')
  await writeFile(compositionsFile, JSON.stringify({ schema_version: '1.0', compositions }))
  execFileSync('git', ['init', '-q'], { cwd: root })
  execFileSync('git', ['add', 'compositions.json'], { cwd: root })
  execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'fixture'], { cwd: root })

  const bin = await mkdtemp(join(tmpdir(), 'mcp-git-wrapper-')), callsFile = join(bin, 'git-calls.log')
  const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim()
  await writeFile(join(bin, 'git'), `#!/bin/sh\nprintf '%s\\n' "$*" >> "$MCP_GIT_CALLS_FILE"\nsleep 0.05\nexec "${realGit}" "$@"\n`, { mode: 0o755 })
  const previousPath = process.env.PATH, previousCallsFile = process.env.MCP_GIT_CALLS_FILE
  process.env.PATH = `${bin}:${previousPath}`
  process.env.MCP_GIT_CALLS_FILE = callsFile
  try {
    const rpc = module.createMcpHandler(root, { compositionsFile })
    const firstRequest = rpc('list', {})
    assert.equal(await Promise.race([firstRequest.then(() => 'list'), new Promise(resolve => setTimeout(() => resolve('timer'), 20))]), 'timer')
    const first = await firstRequest
    assert.equal(first.ok, true)
    assert.equal(first.value.implementation.gitDirty, false)
    assert.equal(first.value.compositions.length, 2)
    assert.equal((await readFile(callsFile, 'utf8')).trim().split('\n').length, 4)

    await writeFile(join(root, 'untracked.txt'), '工作区变化')
    const second = await rpc('list', {})
    assert.equal(second.ok, true)
    assert.equal(second.value.implementation.gitDirty, true)
    assert.deepEqual(second.value.compositions.map(entry => entry.binding), first.value.compositions.map(entry => entry.binding))
    assert.equal((await readFile(callsFile, 'utf8')).trim().split('\n').length, 8)

    const fixed = await rpc('callPublishedComposition', { ...second.value.compositions[0].binding, toolName: 'query_0', input: { asset: 'host-a' } })
    assert.equal(fixed.ok, false)
    assert.equal((await readFile(callsFile, 'utf8')).trim().split('\n').length, 12)

    const missingRoot = await module.createMcpHandler(join(root, 'missing'), { compositionsFile })('list', {})
    assert.equal(missingRoot.ok, true)
    assert.equal(missingRoot.value.implementation.gitCommit, 'unknown')
    assert.equal(missingRoot.value.implementation.gitDirty, 'unknown')
    assert.deepEqual(missingRoot.value.compositions.map(entry => entry.binding), second.value.compositions.map(entry => entry.binding))
  } finally {
    if (previousPath === undefined) delete process.env.PATH
    else process.env.PATH = previousPath
    if (previousCallsFile === undefined) delete process.env.MCP_GIT_CALLS_FILE
    else process.env.MCP_GIT_CALLS_FILE = previousCallsFile
  }
})

test('平台 MCP 读取原插件的已保存配置，不建立第二份连接登记', async () => {
  const module = await loadMcpModule()
  let servers = [{ id: 'original', specUrl: 'http://127.0.0.1:8080/openapi.json', enabled: true },
    { id: 'disabled', url: 'http://127.0.0.1:8080/mcp', enabled: false }]
  const handler = module.createMcpHandler(programRoot, { servers: () => servers, compositionsFile: compositionFixture })
  const list = () => handler('list', {}, new AbortController().signal)
  assert.deepEqual((await list()).value.connections.map(item => item.id), ['original'])
  for (const endpoint of ['registerOpenApi', 'registerMcp', 'deleteConnection', 'refreshSpec', 'callTool']) {
    assert.equal((await handler(endpoint, {}, new AbortController().signal)).error.code, 'use_mcp_manager')
  }
  servers = [{ id: 'replacement', url: 'http://127.0.0.1:8080/mcp', enabled: true }]
  assert.deepEqual((await list()).value.connections.map(item => item.id), ['replacement'])
})

async function withdrawAndSaveDraft(rpc, current, entry, draft) {
  const withdrawn = await rpc('withdrawComposition', { compositionId: entry.id, revision: current.revision })
  assert.equal(withdrawn.ok, true, JSON.stringify(withdrawn.error))
  const saved = await rpc('saveCompositionDraft', { compositionId: entry.id, revision: withdrawn.value.revision, draft })
  assert.equal(saved.ok, true, JSON.stringify(saved.error))
  return saved
}

test('编排草稿持久化，当前发布拒绝并存草稿，下架后校验并发布唯一草稿', async () => {
  const module = await loadMcpModule()
  await withFixture(async ({ baseUrl, calls, scratch }) => {
    const { rpc, handler, compositionsFile, temp } = await setup(module, baseUrl, scratch)
    const original = (await rpc('list', {})).value
    const entry = original.compositions[0]
    const draft = { ...entry.published, toolName: 'query_asset_alerts_v2', title: '新版资产告警' }
    const denied = await rpc('saveCompositionDraft', { compositionId: entry.id, revision: original.revision, draft })
    assert.equal(denied.error.code, 'composition_published')
    assert.deepEqual((await rpc('list', {})).value.compositions[0].published, entry.published)
    const saved = await withdrawAndSaveDraft(rpc, original, entry, draft)
    assert.equal(saved.value.compositions[0].published, undefined)
    assert.equal(saved.value.compositions[0].draft.toolName, draft.toolName)
    assert.notEqual(saved.value.revision, original.revision)
    const reload = module.createMcpHandler(temp, { compositionsFile, stateFile: join(temp, 'state.json') })
    assert.deepEqual((await reload('list', {})).value.compositions, saved.value.compositions)
    const gateway = module.createMcpGatewayFetchHandler(pluginRoot, handler)
    const request = async (method, params) => (await gateway(new Request('http://fixture.local', { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) }))).json()
    assert.deepEqual((await request('tools/list')).result.tools.map(item => item.name), [])
    assert.equal((await request('tools/call', { name: draft.toolName, arguments: { asset: 'host-a' } })).error.code, -32602)
    const dry = await compositionRequest(rpc, 'dryRunComposition', { asset: 'host-a' }, { compositionId: entry.id, version: 'draft' })
    assert.equal(dry.value.version.definition.toolName, draft.toolName)
    assert.equal(dry.value.upstreamRequests, 0)
    assert.match(dry.value.candidateVersionId, /^[a-f0-9]{64}$/)
    assert.deepEqual(calls, [])
    const old = await request('tools/call', { name: entry.published.toolName, arguments: { asset: 'host-a' } })
    assert.equal(old.error.code, -32602)
    calls.length = 0
    const publish = expectedVersionId => rpc('publishComposition', { compositionId: entry.id, version: 'draft',
      revision: saved.value.revision, input: { asset: 'host-a' }, expectedVersionId,
      expectedCandidateDigest: dry.value.candidateDigest, expectedImplementationDigest: dry.value.version.implementationDigest })
    assert.equal((await publish('0'.repeat(64))).error.code, 'conflict')
    const unchanged = (await rpc('list', {})).value
    assert.equal(unchanged.revision, saved.value.revision)
    assert.equal(unchanged.compositions[0].publishedVersionId, undefined)
    const published = await publish(dry.value.candidateVersionId)
    assert.equal(published.ok, true)
    assert.equal(published.value.publication.versionId, dry.value.candidateVersionId)
    assert.equal(published.value.compositions[0].publishedVersionId, dry.value.candidateVersionId)
    assert.equal(published.value.dry.upstreamRequests, 0)
    assert.deepEqual(calls, [])
    assert.equal(published.value.compositions[0].draft, undefined)
    assert.equal(published.value.compositions[0].published.toolName, draft.toolName)
    assert.ok(published.value.compositions[0].published.publishedAt)
    assert.deepEqual((await request('tools/list')).result.tools.map(item => item.name), [draft.toolName])
    assert.equal((await request('tools/call', { name: entry.published.toolName, arguments: { asset: 'host-a' } })).error.code, -32602)
    const current = await request('tools/call', { name: draft.toolName, arguments: { asset: 'host-a' } })
    assert.equal(JSON.parse(current.result.content[0].text).version.definition.toolName, draft.toolName)
    assert.deepEqual(calls.filter(call => call.path !== '/openapi.json').map(call => call.path), ['/assets/host-a', '/alerts'])
    assert.deepEqual((await reload('list', {})).value.compositions, published.value.compositions)
  })
})

test('过期草稿不阻断公开工具发现与执行，发现无需生成编辑器图或Git状态', async t => {
  const module = await loadMcpModule()
  await withFixture(async ({ baseUrl, scratch }) => {
    const root = temporaryDirectory(t, 'mcp-stale-')
    const { handler } = await setup(module, baseUrl, scratch, root)
    const instance = { instanceId: 'acceptance', sourceDigest: 'sha256:' + 'a'.repeat(64) }
    module.saveDraftBinding(root, { ...instance, compositions: [{
      id: 'draft', definitionId: 'b'.repeat(64), versionId: 'c'.repeat(64), implementationDigest: 'd'.repeat(64),
    }] })
    const client = module.createPublishedCompositionClient(root, async (endpoint, ...args) => {
      assert.notEqual(endpoint, 'list', '工具发现不能依赖完整编辑器状态')
      return handler(endpoint, ...args)
    })
    await module.withDraftInstance({ ...instance, sourceDigest: 'sha256:' + 'e'.repeat(64) }, async () => {
      const discovered = await client.listTools()
      assert.deepEqual(discovered.tools.map(tool => tool.name), ['query_asset_related_alerts', ...queryNames])
      assert.match(discovered._meta.draftBindingError, /来源不一致/)
      const strict = await handler('callBoundDraftComposition', { toolName: 'draft_only', input: {} })
      assert.equal(strict.ok, false)
      assert.match(strict.error.message, /来源不一致/)
      const result = await client.callTool({ name: 'query_asset_related_alerts', arguments: { asset: 'host-a' } })
      assert.equal(result.isError, false)
    })
  })
})

test('已发布编排服务与 Gateway 共用工具和执行路径，草稿发布后即时切换', async () => {
  const module = await loadMcpModule()
  await withFixture(async ({ baseUrl, calls, scratch }) => {
    const { rpc, handler } = await setup(module, baseUrl, scratch)
    const client = module.createPublishedCompositionClient(programRoot, handler)
    const original = (await rpc('list', {})).value
    assert.equal(original.publishedService.id, 'platform-compositions')
    assert.deepEqual(original.publishedService.publishedTools.map(tool => tool.toolName), ['query_asset_related_alerts'])
    assert.deepEqual(original.publishedService.builtinTools.map(tool => tool.toolName), queryNames)
    assert.deepEqual(original.publishedService.tools.names, ['query_asset_related_alerts', ...queryNames])
    assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), original.publishedService.tools.names)
    assert.deepEqual(await client.listResources(), { resources: [] })
    const entry = original.compositions[0]
    const draft = { ...entry.published, toolName: 'published_service_v2' }
    const result = await client.callTool({ name: entry.published.toolName, arguments: { asset: 'host-a', limit: 2 } })
    assert.equal(result.isError, false)
    assert.equal(JSON.parse(result.content[0].text).result.alerts.length, 2)
    assert.equal(calls.filter(call => call.path.startsWith('/assets/')).length, 1)
    assert.equal(calls.filter(call => call.path === '/alerts').length, 1)
    calls.length = 0
    const saved = await withdrawAndSaveDraft(rpc, original, entry, draft)
    assert.deepEqual(saved.value.publishedService.tools.names, queryNames)
    await assert.rejects(client.callTool({ name: draft.toolName, arguments: { asset: 'host-a' } }), /Unknown tool/)
    const published = await rpc('publishComposition', { compositionId: entry.id, version: 'draft', revision: saved.value.revision, input: { asset: 'host-a' } })
    assert.equal(published.ok, true)
    assert.deepEqual(published.value.publishedService.tools.names, [draft.toolName, ...queryNames])
    assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), [draft.toolName, ...queryNames])
    await assert.rejects(client.callTool({ name: entry.published.toolName, arguments: { asset: 'host-a' } }), /Unknown tool/)
    assert.deepEqual(calls, [])
  })
})

test('多个编排独立选择，未发布草稿不进入发现列表且使用自己的连接', async () => {
  const module = await loadMcpModule()
  await withFixture(async ({ baseUrl, calls, scratch }) => {
    const { rpc, handler, temp } = await setup(module, baseUrl, scratch)
    const original = (await rpc('list', {})).value
    const missingDraft = { ...original.compositions[0].published, toolName: 'another_query', title: '另一编排', connectionId: 'another-api' }
    const created = await rpc('saveCompositionDraft', { revision: original.revision, draft: missingDraft })
    assert.equal(created.ok, true)
    assert.equal(created.value.compositions.length, 2)
    const entry = created.value.compositions[1]
    const selection = { compositionId: entry.id, version: 'draft' }
    assert.equal((await compositionRequest(rpc, 'dryRunComposition', { asset: 'host-a' }, selection)).ok, false)
    const before = JSON.stringify((await rpc('list', {})).value.compositions)
    assert.equal((await rpc('publishComposition', { ...selection, revision: created.value.revision, input: { asset: 'host-a' } })).ok, false)
    assert.equal(JSON.stringify((await rpc('list', {})).value.compositions), before)
    assert.deepEqual(calls, [])
    const gateway = module.createMcpGatewayFetchHandler(pluginRoot, handler)
    const discovered = async () => (await (await gateway(new Request('http://fixture.local', { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) }))).json()).result.tools.map(item => item.name)
    assert.deepEqual(await discovered(), ['query_asset_related_alerts'])
    await rpc('registerOpenApi', { id: 'another-api', specUrl: `${baseUrl}/openapi.json`, credentialRef: { kind: 'file', path: join(temp, 'token.txt') } })
    assert.equal((await compositionRequest(rpc, 'dryRunComposition', { asset: 'host-a' }, selection)).ok, true)
    const executed = await compositionRequest(rpc, 'executeComposition', { asset: 'host-a' }, selection)
    assert.equal(executed.value.version.definition.connectionId, 'another-api')
    assert.equal(executed.ok, true)
    assert.equal(executed.value.ok, true)
    assert.ok(executed.value.receipts.every(receipt => receipt.connectionId === 'another-api'))
    const callCount = calls.length
    const published = await rpc('publishComposition', { ...selection, revision: created.value.revision, input: { asset: 'host-a' } })
    assert.equal(published.ok, true)
    assert.equal(calls.length, callCount)
    assert.deepEqual(await discovered(), ['query_asset_related_alerts', 'another_query'])
  })
})

test('目录冲突、重复工具名及非法配置不覆盖草稿和已发布内容', async () => {
  const module = await loadMcpModule()
  await withFixture(async ({ baseUrl, scratch }) => {
    const { rpc, compositionsFile } = await setup(module, baseUrl, scratch)
    const initial = (await rpc('list', {})).value
    const entry = initial.compositions[0]
    const draft = { ...entry.published, title: '正在编辑' }
    const saved = await withdrawAndSaveDraft(rpc, initial, entry, draft)
    assert.equal(saved.ok, true)
    const before = await readFile(compositionsFile, 'utf8')
    for (const endpoint of ['saveCompositionDraft', 'publishComposition', 'dryRunComposition', 'executeComposition']) {
      const stale = await rpc(endpoint, { compositionId: entry.id, version: 'draft', revision: initial.revision, draft, input: { asset: 'host-a' } })
      assert.equal(stale.ok, false)
      assert.match(stale.error.message, /已变化/)
    }
    for (const invalid of [{ ...draft, toolName: 'bad name' }, { ...draft, title: '' }, { ...draft, connectionId: '' }, { ...draft, description: 4 }]) {
      assert.equal((await rpc('saveCompositionDraft', { revision: saved.value.revision, draft: invalid })).ok, false)
    }
    assert.equal((await rpc('saveCompositionDraft', { revision: saved.value.revision, draft })).ok, false)
    assert.equal((await rpc('dryRunComposition', { compositionId: entry.id, version: 'missing', revision: saved.value.revision, input: { asset: 'host-a' } })).ok, false)
    assert.equal((await rpc('publishComposition', { compositionId: entry.id, version: 'published', revision: saved.value.revision, input: { asset: 'host-a' } })).ok, false)
    assert.equal(await readFile(compositionsFile, 'utf8'), before)
    const publishing = rpc('publishComposition', { compositionId: entry.id, version: 'draft', revision: saved.value.revision, input: { asset: 'host-a' } })
    const concurrent = await rpc('saveCompositionDraft', { compositionId: entry.id, revision: saved.value.revision, draft: { ...draft, title: '并发新草稿' } })
    assert.equal(concurrent.ok, true)
    assert.equal((await publishing).ok, false)
    const after = (await rpc('list', {})).value.compositions[0]
    assert.equal(after.draft.title, '并发新草稿')
    assert.deepEqual(after.published, undefined)
  })
})

test('空目录可新建草稿，损坏目录拒绝保存，未登记依赖发布失败保留草稿', async () => {
  const module = await loadMcpModule()
  const root = await mkdtemp(join(tmpdir(), 'composition-empty-'))
  const compositionsFile = join(root, 'platform/mcp-compositions.json')
  const rpc = module.createMcpHandler(root, { stateFile: join(root, 'connections.json') })
  const initial = (await rpc('list', {})).value
  assert.deepEqual(initial.compositions, [])
  const draft = { toolName: 'first_query', title: '第一个编排', description: '', connectionId: 'missing-api' }
  const saved = await rpc('saveCompositionDraft', { revision: initial.revision, draft })
  assert.equal(saved.ok, true)
  const entry = saved.value.compositions[0]
  const before = await readFile(compositionsFile, 'utf8')
  assert.equal((await rpc('publishComposition', { compositionId: entry.id, version: 'draft', revision: saved.value.revision, input: { asset: 'host-a' } })).ok, false)
  assert.equal(await readFile(compositionsFile, 'utf8'), before)
  await writeFile(compositionsFile, '{broken')
  assert.equal((await rpc('saveCompositionDraft', { revision: saved.value.revision, draft })).ok, false)
  assert.equal(await readFile(compositionsFile, 'utf8'), '{broken')
})

test('未装载业务扩展时目录可读、业务工具不暴露且种子不写入；装载后恢复同一发布版本', async () => {
  const module = await loadMcpModule()
  const root = await mkdtemp(join(tmpdir(), 'composition-extension-boundary-'))
  const compositionsFile = join(root, 'compositions.json')
  const config = { toolName: 'collect_sample', title: '基本取证样例', description: '', connectionId: 'platform-compositions', kind: 'threat-stage', stage: 'collect', bindings: { socConnectionId: 'soc', reportConnectionId: 'report' } }
  await writeFile(compositionsFile, JSON.stringify({ schema_version: '1.0', compositions: [{ id: 'collect-sample', published: config }] }))
  const extension = {}
  const rpc = module.createMcpHandler(root, { compositionsFile, extension, servers: () => [] })
  const original = await readFile(compositionsFile, 'utf8')
  const listed = await rpc('list', {})
  assert.equal(listed.ok, true)
  assert.equal(listed.value.compositions.length, 1)
  assert.equal(listed.value.extension, null)
  assert.equal(listed.value.publishedService.id, 'platform-compositions')
  assert.deepEqual(listed.value.publishedService.publishedTools, [])
  assert.deepEqual(listed.value.publishedService.builtinTools.map(tool => tool.toolName), queryNames)
  assert.deepEqual(listed.value.publishedService.tools.names, queryNames)
  assert.equal((await rpc('seedThreatCompositions', { revision: listed.value.revision, bindings: config.bindings })).ok, false)
  assert.equal(await readFile(compositionsFile, 'utf8'), original)
  const gateway = module.createMcpGatewayFetchHandler(root, rpc)
  const discover = async () => (await (await gateway(new Request('http://fixture.local', { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) }))).json()).result.tools
  assert.deepEqual((await discover()).map(tool => tool.name), [])
  extension.id = 'fixture-extension'
  extension.threat = { execute() { throw new Error('仅验证发现，不得执行') }, inspect() {}, artifact() {} }
  assert.deepEqual((await discover()).map(tool => tool.name), ['collect_sample'])
  delete extension.id
  delete extension.threat
  assert.deepEqual((await discover()).map(tool => tool.name), [])
  assert.equal(await readFile(compositionsFile, 'utf8'), original)
})

test('MCP 元数据固定当前发布及实现，发布切换或实现变化在上游调用前拒绝', async () => {
  const module = await loadMcpModule()
  await withFixture(async ({ baseUrl, calls, scratch }) => {
    const { rpc, handler } = await setup(module, baseUrl, scratch)
    const listed = (await rpc('list', {})).value, entry = listed.compositions[0], binding = entry.binding
    assert.match(binding.expectedImplementationDigest, /^[0-9a-f]{64}$/)
    const gateway = module.createPublishedCompositionClient(pluginRoot, handler)
    const discovered = await gateway.listTools()
    assert.deepEqual(discovered.tools[0]._meta.harness, binding)
    const execution = { execution_id: 'fixed-execution', session_id: 'target-session', tool_call_id: 'call-1' }
    const fixed = await gateway.callTool({ name: entry.published.toolName, arguments: { asset: 'host-a' }, _meta: { harness: { ...binding, execution } } })
    const result = JSON.parse(fixed.content[0].text)
    assert.equal(fixed.isError, false)
    assert.equal(result.version.versionId, binding.versionId)
    assert.equal(result.graph_execution.execution_id, execution.execution_id)
    assert.equal(result.graph_execution.session_id, execution.session_id)
    assert.equal(result.graph_execution.complete, true)
    const saved = await withdrawAndSaveDraft(rpc, listed, entry, { ...entry.published, toolName: 'query_new_version', title: '新的发布指针' })
    assert.equal((await rpc('publishComposition', { compositionId: entry.id, version: 'draft', revision: saved.value.revision, input: { asset: 'host-a' } })).ok, true)
    const before = calls.length
    const retired = await rpc('callPublishedComposition', { ...binding, toolName: entry.published.toolName, input: { asset: 'host-a' } })
    assert.equal(retired.error.code, 'conflict')
    const active = (await gateway.listTools()).tools[0]
    assert.equal(active.name, 'query_new_version')
    const conflict = await rpc('callPublishedComposition', { ...active._meta.harness, toolName: active.name, expectedImplementationDigest: '0'.repeat(64), input: { asset: 'host-a' } })
    assert.equal(conflict.error.code, 'composition_implementation_changed'); assert.equal(calls.length, before)
    await rpc('registerOpenApi', { id: 'security-readonly-api', specUrl: `${baseUrl}/changed-spec.json` })
    const moved = await rpc('callPublishedComposition', { ...active._meta.harness, toolName: active.name, input: { asset: 'host-a' } })
    assert.equal(moved.error.code, 'composition_implementation_changed'); assert.equal(calls.length, before)
  })
})

test('实现摘要排除Git HEAD、dirty和发布时间，父组合递归锁子版本与扩展实现', async () => {
  const module = await loadMcpModule(), root = await mkdtemp(join(tmpdir(), 'composition-binding-stable-'))
  const child = { id: 'child' }, parent = { id: 'parent' }
  const config = { toolName: 'child_old', title: '子组合', description: '', connectionId: 'platform-compositions', kind: 'threat-stage', stage: 'collect', bindings: { socConnectionId: 'soc', reportConnectionId: 'report' } }
  publishCompositionVersion(child, config)
  publishCompositionVersion(parent, { toolName: 'parent_tool', title: '父组合', description: '', connectionId: 'platform-compositions', kind: 'composite',
    steps: [{ id: 'collect', compositionId: child.id, versionId: child.publishedVersionId, inputMap: { incident_id: '$input.incident_id' } }] })
  const catalog = { schema_version: '1.0', compositions: [child, parent] }, compositionsFile = join(root, 'compositions.json')
  await writeFile(compositionsFile, JSON.stringify(catalog))
  const extension = { id: 'fixed-extension', sourceDigest: '1'.repeat(64), threat: { execute() { throw new Error('不得执行') } } }
  const rpc = module.createMcpHandler(root, { compositionsFile, extension })
  const binding = async () => (await rpc('list', {})).value.compositions.find(item => item.id === 'parent').binding
  const first = await binding()
  execFileSync('git', ['init', '-q'], { cwd: root })
  execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'core.hooksPath=/dev/null', 'add', 'compositions.json'], { cwd: root })
  execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'fixture'], { cwd: root })
  await writeFile(join(root, 'unrelated.txt'), '无关工作区变化')
  parent.published.publishedAt = new Date(Date.now() + 1000).toISOString()
  await writeFile(compositionsFile, JSON.stringify(catalog))
  assert.deepEqual(await binding(), first)
  publishCompositionVersion(child, { ...config, toolName: 'child_new' })
  await writeFile(compositionsFile, JSON.stringify(catalog))
  assert.equal(await binding(), undefined)
  publishCompositionVersion(parent, { ...parent.published, steps: [{ ...parent.published.steps[0], versionId: child.publishedVersionId }] })
  await writeFile(compositionsFile, JSON.stringify(catalog))
  const current = await binding()
  assert.notEqual(current.versionId, first.versionId)
  extension.sourceDigest = '2'.repeat(64)
  assert.notEqual((await binding()).expectedImplementationDigest, current.expectedImplementationDigest)
})

test('阶段模型观察上下文由执行器传递，父子图回执合并同一执行身份', async () => {
  const module = await loadMcpModule(), root = await mkdtemp(join(tmpdir(), 'composition-observer-'))
  const config = { toolName: 'infer_tool', title: '推理', description: '', connectionId: 'platform-compositions', kind: 'threat-stage', stage: 'infer', bindings: { socConnectionId: 'soc', reportConnectionId: 'report' } }
  const entry = { id: 'infer' }; publishCompositionVersion(entry, config)
  const compositionsFile = join(root, 'compositions.json')
  await writeFile(compositionsFile, JSON.stringify({ schema_version: '1.0', compositions: [entry] }))
  let failAfterModel = false
  const extension = { id: 'observer', sourceDigest: 'a'.repeat(64), threat: { async execute(stage, bindings, input, signal, execution) {
    assert.equal(execution.parent_run_id, 'run-parent')
    const { recordAttempt, ...identity } = execution
    await recordAttempt({ ...identity, attempt_id: 'attempt-one', status: 'started', time: 1 })
    await recordAttempt({ ...identity, attempt_id: 'attempt-one', status: 'completed', time: 2, usage: { inputTokens: 4, outputTokens: 2, totalTokens: 6 } })
    if (failAfterModel) throw new Error('阶段在模型完成后失败')
    return { run_id: input.run_id, incident_id: 'INC-20261015-000001', phase_status: 'completed', status: 'completed', artifacts: [], llm_invoked: true }
  } } }
  const rpc = module.createMcpHandler(root, { compositionsFile, extension })
  const binding = (await rpc('list', {})).value.compositions[0].binding
  const result = await rpc('callPublishedComposition', { ...binding, toolName: config.toolName, input: { run_id: 'run-11111111-1111-4111-8111-111111111111' },
    execution: { execution_id: 'test-graph', parent_run_id: 'run-parent', session_id: 'target', tool_call_id: 'call' } })
  assert.equal(result.ok, true)
  assert.equal(result.value.graph_execution.complete, true)
  assert.equal(result.value.graph_execution.model_attempts.length, 2)
  assert.equal(result.value.graph_execution.model_attempts[1].execution_id, 'test-graph')
  failAfterModel = true
  const failed = await rpc('callPublishedComposition', { ...binding, toolName: config.toolName, input: { run_id: 'run-11111111-1111-4111-8111-111111111111' },
    execution: { execution_id: 'test-failed-graph', parent_run_id: 'run-parent', session_id: 'target', tool_call_id: 'failed-call' } })
  assert.equal(failed.ok, true)
  assert.equal(failed.value.ok, false)
  assert.equal(failed.value.graph_execution.model_attempts.length, 2)
  assert.equal(failed.value.graph_execution.complete, true)
})

test('Candidate 固定工具复用官方 MCP 传输，过期绑定拒绝执行且传输中断保留回执', async () => {
  const module = await loadMcpModule()
  await withFixture(async ({ baseUrl, calls, scratch }) => {
    const { rpc, handler } = await setup(module, baseUrl, scratch), entry = (await rpc('list', {})).value.compositions[0]
    const platform = module.createPublishedCompositionClient(pluginRoot, handler)
    const tool = (await platform.listTools()).tools[0], groupDigest = 'f'.repeat(64), token = 'private-group-fixture-token'
    const originalName = `mcp__compositions__${tool.name}`
    let dropReceipt = false, toolDispatches = 0
    const server = createServer(async (req, res) => {
      if (req.headers.authorization !== `Bearer ${token}`) return res.writeHead(401).end()
      if (req.method !== 'POST') return res.writeHead(405).end()
      const chunks = []; for await (const chunk of req) chunks.push(chunk)
      const request = JSON.parse(Buffer.concat(chunks).toString())
      if (request.method === 'tools/call') {
        toolDispatches++
        assert.equal(request.params._meta['io.deepseek.dsh/mcp-group-target'].digest, groupDigest)
        request.params.name = request.params.name.replace('mcp__compositions__', '')
      }
      const gateway = module.createMcpGatewayFetchHandler(pluginRoot, handler)
      const response = await gateway(new Request('http://fixture.local', { method: 'POST', body: JSON.stringify(request) }))
      let body = await response.text()
      if (request.method === 'tools/list') {
        const parsed = JSON.parse(body)
        parsed.result.tools = parsed.result.tools.map(item => ({ ...item, name: `mcp__compositions__${item.name}` }))
        parsed.result._meta = { 'io.deepseek.dsh/mcp-group-target': { digest: groupDigest } }
        body = JSON.stringify(parsed)
      }
      if (dropReceipt && request.method === 'tools/call') return res.destroy()
      res.writeHead(response.status, { 'content-type': 'application/json' }).end(body)
    })
    const port = await listen(server), managerDirectory = await mkdtemp(join(tmpdir(), 'fixed-common-manager-'))
    try {
      const managerFile = await buildMcpFixture(managerDirectory, "export * from '@harness-engineering-platform/hep-mcp/platform-gateway'")
      const manager = await import(managerFile)
      const definitions = new Map(), nativeTool = { name: originalName }
      const ctx = { webServer: { port, publicPath: path => `/hep${path}`, register: () => () => {} },
        connection: { requestRejection: () => undefined }, on() {}, effect: create => create(), provide(name, value) { this[name] = value },
        tools: { register: definition => definitions.set(definition.name, definition), get: name => name === originalName ? nativeTool : definitions.get(name) } }
      manager.apply(ctx, { servers: { get: () => [{ id: 'fixed', enabled: true,
        url: `http://127.0.0.1:${port}/hep/mcp/groups/fixed`, headers: [{ name: 'Authorization', value: `Bearer ${token}` }],
        tools: { mode: 'all', names: [] } }] }, groups: { get: () => [] }, sharedToken: { get: () => '' } })
      const fixed = { group_id: 'fixed', group_target_digest: groupDigest, tool_name: originalName, ...entry.binding, input_schema: tool.inputSchema }
      const aliases = registerFixedCompositionTools(ctx, { [originalName]: fixed })
      const selected = definitions.get(aliases.get(originalName))
      const exec = { callId: 'inner-call', agent: { session: { id: 'target-session' } }, signal: new AbortController().signal }
      const value = await withFixedCompositionExecution({ execution_id: 'outer-workflow', parent_run_id: 'run-parent', case_id: 'U-ONE-001' },
        () => selected.execute({ asset: 'host-a' }, exec))
      assert.equal(value.isError, false)
      const actual = JSON.parse(value.content[0].text)
      assert.equal(actual.version.versionId, entry.binding.versionId)
      assert.equal(actual.graph_execution.session_id, exec.agent.session.id)
      assert.equal(actual.graph_execution.tool_call_id, exec.callId)
      assert.equal(actual.graph_execution.parent_run_id, 'run-parent')
      const listed = (await rpc('list', {})).value
      const saved = await withdrawAndSaveDraft(rpc, listed, entry, { ...entry.published, title: '当前发布的新版本' })
      assert.equal((await rpc('publishComposition', { compositionId: entry.id, version: 'draft', revision: saved.value.revision, input: { asset: 'host-a' } })).ok, true)
      const before = calls.length
      assert.equal((await selected.execute({ asset: 'host-a' }, exec)).isError, true)
      const fresh = (await rpc('list', {})).value.compositions[0]
      const updated = { ...fixed, ...fresh.binding }
      const badAlias = registerFixedCompositionTools(ctx, { [originalName]: { ...updated, expectedImplementationDigest: '0'.repeat(64) } }).get(originalName)
      assert.equal((await definitions.get(badAlias).execute({ asset: 'host-a' }, exec)).isError, true)
      assert.equal(calls.length, before)
      const cancelled = new AbortController(); cancelled.abort()
      const beforeCancelled = toolDispatches
      await assert.rejects(selected.execute({ asset: 'host-a' }, { ...exec, signal: cancelled.signal }), /abort/i)
      assert.equal(toolDispatches, beforeCancelled)
      dropReceipt = true
      const beforeUnknown = toolDispatches
      const lost = registerFixedCompositionTools(ctx, { [originalName]: updated }).get(originalName)
      const unknown = await definitions.get(lost).execute({ asset: 'host-a' }, exec)
      dropReceipt = false
      assert.equal(unknown.isError, true)
      assert.equal(JSON.parse(unknown.content[0].text).graph_execution.complete, false)
      assert.equal(toolDispatches, beforeUnknown + 1, '真实派发后丢失回执不自动重放')
      assert.doesNotMatch(JSON.stringify(unknown), /private-/)
    } finally {
      fs.rmSync(managerDirectory, { recursive: true, force: true })
      server.closeAllConnections()
      await new Promise(resolve => server.close(resolve))
    }
  })
})

test('组合执行按预存身份回读，并发与同进程服务重建复用活跃执行', async t => {
  const module = await loadMcpModule()
  const root = await mkdtemp(join(tmpdir(), 'composition-receipts-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const config = { toolName: 'collect_sample', title: '取证', description: '', connectionId: 'platform-compositions', kind: 'threat-stage', stage: 'collect', bindings: { socConnectionId: 'soc', reportConnectionId: 'report' } }
  const entry = { id: 'collect' }; publishCompositionVersion(entry, config)
  const compositionsFile = join(root, 'compositions.json')
  await writeFile(compositionsFile, JSON.stringify({ schema_version: '1.0', compositions: [entry] }))
  const runId = 'run-11111111-1111-4111-8111-111111111111'
  let calls = 0, release, started
  const ready = new Promise(resolve => { started = resolve })
  const extension = { id: 'receipt-probe', sourceDigest: 'a'.repeat(64), threat: { async execute(stage, bindings, input, signal, execution) {
    await execution.onRun(runId)
    calls++; started()
    await new Promise(resolve => { release = resolve })
    return { run_id: runId, incident_id: input.incident_id, phase_status: 'completed', status: 'completed', artifacts: [] }
  }, async inspect() { return { run_id: runId, phase_status: 'completed', status: 'completed' } } } }
  const rpc = module.createMcpHandler(root, { compositionsFile, extension })
  const listed = (await rpc('list', {})).value
  const request = { compositionId: 'collect', version: 'published', versionId: entry.publishedVersionId, revision: listed.revision, input: { incident_id: 'INC-20261015-000001' }, execution: { execution_id: 'graph-receipt-probe' } }
  const pending = rpc('executeComposition', request)
  await ready
  const repeated = await rpc('executeComposition', request)
  assert.equal(repeated.value.execution_receipt.state, 'running')
  assert.equal(calls, 1)
  const read = await rpc('compositionExecution', { execution_id: request.execution.execution_id })
  assert.deepEqual(read.value.run_ids, [runId])
  const conflict = await rpc('executeComposition', { ...request, input: { incident_id: 'INC-20261015-000002' } })
  assert.equal(conflict.ok, false); assert.equal(calls, 1)
  const recreated = (await loadMcpModule()).createMcpHandler(root, { compositionsFile, extension })
  const stillRunning = await recreated('compositionExecution', { execution_id: request.execution.execution_id })
  assert.equal(stillRunning.value.state, 'running')
  assert.deepEqual(stillRunning.value.run_ids, [runId])
  assert.equal((await recreated('executeComposition', request)).value.execution_receipt.state, 'running')
  assert.equal(calls, 1)
  release(); const completed = await pending
  assert.equal(completed.value.execution_receipt.state, 'responded')
  assert.equal(completed.value.result.run_id, runId)
  assert.equal((await recreated('compositionExecution', { execution_id: request.execution.execution_id })).value.result.result.run_id, runId)
  assert.equal((await recreated('executeComposition', request)).value.execution_receipt.state, 'responded')
  assert.equal(calls, 1)
  const before = (await readdir(join(root, '.hep/state', 'mcp-composition-executions'))).length
  assert.equal((await rpc('executeComposition', { ...request, execution: { execution_id: 'invalid-input' }, input: {} })).ok, false)
  assert.equal((await readdir(join(root, '.hep/state', 'mcp-composition-executions'))).length, before)
  const legacy = rpc('executeComposition', { ...request, execution: undefined })
  while (calls === 1) await new Promise(resolve => setTimeout(resolve, 5))
  const files = await readdir(join(root, '.hep/state', 'mcp-composition-executions'))
  const generated = files.find(name => name !== 'graph-receipt-probe.json').slice(0, -5)
  assert.equal((await rpc('compositionExecution', { execution_id: generated })).value.state, 'running')
  release()
  assert.equal((await legacy).value.execution_receipt.state, 'responded')
  assert.equal(calls, 2)
})

test('嵌套组合的原生Run关联追加保存，阶段失败保持未知且不重放', async () => {
  const module = await loadMcpModule(), root = await mkdtemp(join(tmpdir(), 'composition-nested-receipts-'))
  const config = { toolName: 'collect_child', title: '子取证', description: '', connectionId: 'platform-compositions', kind: 'threat-stage', stage: 'collect', bindings: { socConnectionId: 'soc', reportConnectionId: 'report' } }
  const child = { id: 'child' }; publishCompositionVersion(child, config)
  const infer = { id: 'infer' }; publishCompositionVersion(infer, { ...config, toolName: 'infer_child', stage: 'infer' })
  const parent = { id: 'parent' }; publishCompositionVersion(parent, { toolName: 'parent_collect', title: '父组合', description: '', connectionId: 'platform-compositions', kind: 'composite', steps: [
    { id: 'first', compositionId: child.id, versionId: child.publishedVersionId, inputMap: { incident_id: '$input.incident_id' } },
    { id: 'second', compositionId: infer.id, versionId: infer.publishedVersionId, inputMap: { run_id: '$steps.first.run_id' } },
  ] })
  const compositionsFile = join(root, 'compositions.json'); await writeFile(compositionsFile, JSON.stringify({ schema_version: '1.0', compositions: [child, infer, parent] }))
  let calls = 0
  const extension = { id: 'nested-receipts', sourceDigest: 'a'.repeat(64), threat: { async execute(stage, bindings, input, signal, execution) {
    const id = ['run-11111111-1111-4111-8111-111111111111', 'run-22222222-2222-4222-8222-222222222222'][calls++]; await execution.onRun(id); await execution.onRun(id)
    if (calls === 2) throw new Error('外部回执不可读')
    return { run_id: id, incident_id: input.incident_id, phase_status: 'completed', status: 'completed', artifacts: [] }
  } } }
  const rpc = module.createMcpHandler(root, { compositionsFile, extension }), revision = (await rpc('list', {})).value.revision
  const request = { compositionId: parent.id, version: 'published', versionId: parent.publishedVersionId, revision, input: { incident_id: 'INC-20261015-000001' }, execution: { execution_id: 'nested-request' } }
  const result = await rpc('executeComposition', request)
  assert.equal(result.ok, true)
  assert.deepEqual(result.value.execution_receipt.run_ids, ['run-11111111-1111-4111-8111-111111111111', 'run-22222222-2222-4222-8222-222222222222'])
  await rpc('compositionExecution', { execution_id: request.execution.execution_id })
  await rpc('executeComposition', request)
  assert.equal(calls, 2)
})

test('可选输入映射省略未提供字段，步骤输出缺失报错', () => {
  assert.deepEqual(mappedInput({ scope: '$input.scope', reachability: '$input.reachability' }, { scope: { all: true } }, {}), { scope: { all: true } })
  assert.throws(() => mappedInput({ value: '$steps.previous.value' }, {}, {}), /来源字段不存在/)
})

test('短流程调用直接返回最终结果和错误，同一在途请求不重放；长流程仍返回受理', async t => {
  const module = await loadMcpModule(), root = await mkdtemp(join(tmpdir(), 'mcp-complete-workflow-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const file = join(root, 'compositions.json'), entry = { id: 'short' }
  let calls = 0, release
  const gate = new Promise(resolve => { release = resolve })
  const workflow = { inputSchema: { type: 'object', properties: { fail: { type: 'boolean' } } }, sourceDigest: 'a'.repeat(64), connections: () => [],
    async execute(input) { calls++; await gate; if (input.fail) throw new Error('缺少真实动作参数 sourceIp'); return { stage: 'prepared', deviceId: 'actual-device', items: [{ error: '真实预览阻塞' }] } } }
  const config = { kind: 'workflow', workflow: 'short', toolName: 'short', title: '短流程', description: '' }
  const long = { id: 'long' }
  publishCompositionVersion(long, { ...config, toolName: 'long', title: '异步流程' }, undefined, legacyContract(workflow))
  publishCompositionVersion(entry, config, undefined, legacyContract(workflow, 'complete'))
  await writeFile(file, JSON.stringify({ schema_version: '1.0', compositions: [entry, long] }))
  const handler = module.createMcpHandler(root, { compositionsFile: file, servers: () => [], extension: { workflows: { short: workflow } } })
  const rpc = (method, args) => module.managementDispatch(root, () => handler(method, args))
  const request = { toolName: 'short', input: {}, execution: { execution_id: 'same-short' } }
  const first = rpc('callPublishedComposition', request)
  while (!calls) await Promise.race([first.then(result => assert.fail(JSON.stringify(result))), new Promise(resolve => setTimeout(resolve, 5))])
  const duplicate = rpc('callPublishedComposition', request)
  release()
  const [result, repeated] = await Promise.all([first, duplicate])
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.value.result.stage, 'prepared')
  assert.equal(result.value.result.deviceId, 'actual-device')
  assert.deepEqual(result.value.result.items, [{ error: '真实预览阻塞' }])
  assert.deepEqual(repeated.value.result, result.value.result)
  assert.equal(calls, 1)
  const replayed = await rpc('callPublishedComposition', request)
  assert.deepEqual(replayed.value.result, result.value.result)
  assert.equal(calls, 1)
  const failed = await rpc('callPublishedComposition', { toolName: 'short', input: { fail: true }, execution: { execution_id: 'failed-short' } })
  assert.equal(failed.value.ok, false, JSON.stringify(failed))
  assert.equal(failed.value.result.status, 'failed')
  assert.match(failed.value.error.message, /sourceIp/)
  const accepted = await rpc('callPublishedComposition', { toolName: 'long', compositionId: long.id, versionId: long.publishedVersionId, input: {}, execution: { execution_id: 'long' } })
  assert.equal(accepted.value.result.status, 'accepted')
  while ((await rpc('compositionRun', { run_id: accepted.value.result.run_id })).value.status === 'accepted') await new Promise(resolve => setTimeout(resolve, 5))
})

test('管理调用返回已接受回执，发布父依赖阻止下架，删除前须下架', async t => {
  const module = await loadMcpModule()
  const root = await mkdtemp(join(tmpdir(), 'mcp-management-workflow-'))
  const file = join(root, 'compositions.json')
  const child = { id: 'child' }, parent = { id: 'parent' }
  const config = { kind: 'workflow', workflow: 'child', toolName: 'child', title: '子检查', description: '' }
  const workflow = { inputSchema: { type: 'object', properties: {} }, sourceDigest: 'a'.repeat(64), connections: () => [], execute: async () => ({ status: 'completed' }), aggregate: async steps => steps }
  publishCompositionVersion(child, config, undefined, legacyContract(workflow))
  publishCompositionVersion(parent, { kind: 'composite', workflow: 'parent', toolName: 'parent', title: '父检查', description: '', steps: [{ id: 'child', compositionId: child.id, versionId: child.publishedVersionId, inputMap: {} }] }, undefined, legacyContract(workflow))
  await writeFile(file, JSON.stringify({ schema_version: '1.0', compositions: [child, parent] }))
  const handler = module.createMcpHandler(root, { compositionsFile: file, servers: () => [], extension: { id: 'probe', sourceDigest: 'a'.repeat(64), workflows: { child: workflow, parent: workflow } } })
  const rpc = (method, args) => module.managementDispatch(root, () => handler(method, args))
  let state = (await rpc('list', {})).value
  const saved = await rpc('saveCompositionDraft', { revision: state.revision, newId: 'stable-id', draft: { ...config, toolName: 'stable_tool' } })
  assert.equal(saved.ok, true)
  assert.ok(saved.value.compositions.some(entry => entry.id === 'stable-id'))
  state = saved.value
  assert.equal((await rpc('saveCompositionDraft', { revision: state.revision, newId: 'stable-id', draft: { ...config, toolName: 'stable_tool' } })).ok, false)
  const accepted = await rpc('callPublishedComposition', { toolName: 'child', input: {}, execution: { execution_id: 'same' } })
  assert.equal(accepted.ok, true, JSON.stringify(accepted))
  assert.match(accepted.value.result.run_id, /^run-/)
  const repeated = await rpc('callPublishedComposition', { toolName: 'child', input: {}, execution: { execution_id: 'same' } })
  assert.equal(repeated.value.result.run_id, accepted.value.result.run_id)
  const published = await rpc('publishComposition', { compositionId: 'stable-id', version: 'draft', revision: state.revision, input: {} })
  assert.equal(published.ok, true, JSON.stringify(published))
  state = published.value
  const beforeBinding = state.compositions.find(entry => entry.id === 'stable-id').binding
  const nestedDraft = await rpc('saveCompositionDraft', { revision: state.revision, newId: 'nested-live', draft: { kind: 'composite', workflow: 'parent', toolName: 'nested_live', title: '复用已发布子检查', description: '', steps: [{ id: 'child', compositionId: 'stable-id', versionId: beforeBinding.versionId, inputMap: {} }] } })
  const nested = await rpc('publishComposition', { compositionId: 'nested-live', version: 'draft', revision: nestedDraft.value.revision, input: {} })
  assert.equal(nested.ok, true, JSON.stringify(nested))
  state = nested.value
  const beforeUpdate = await rpc('callPublishedComposition', { toolName: 'stable_tool', input: {}, execution: { execution_id: 'before-update' } })
  workflow.sourceDigest = 'b'.repeat(64)
  const recovered = await rpc('compositionRun', { run_id: beforeUpdate.value.result.run_id })
  assert.equal(recovered.value.run_id, beforeUpdate.value.result.run_id)
  const afterUpdate = await rpc('callPublishedComposition', { toolName: 'stable_tool', input: {}, execution: { execution_id: 'after-update' } })
  assert.equal(afterUpdate.ok, false)
  assert.match(afterUpdate.error.message, /运行器摘要已变化/)
  assert.match((await rpc('callPublishedComposition', { toolName: 'stable_tool', ...beforeBinding, input: {} })).error.message, /运行器摘要已变化/)
  workflow.sourceDigest = 'a'.repeat(64)
  const repeatedAfterRecovery = await rpc('callPublishedComposition', { toolName: 'stable_tool', input: {}, execution: { execution_id: 'before-update' } })
  assert.equal(repeatedAfterRecovery.value.result.run_id, beforeUpdate.value.result.run_id)
  assert.equal((await rpc('dryRunComposition', { compositionId: 'stable-id', version: 'published', revision: state.revision, input: {} })).ok, true)
  assert.equal((await rpc('dryRunComposition', { compositionId: 'nested-live', version: 'published', revision: state.revision, input: {} })).ok, true)
  assert.equal((await rpc('callPublishedComposition', { toolName: 'nested_live', input: {} })).ok, true)
  assert.equal((await rpc('deleteComposition', { compositionId: 'child', revision: state.revision })).error.code, 'composition_published')
  assert.equal((await rpc('withdrawComposition', { compositionId: 'child', revision: state.revision })).error.code, 'composition_referenced')
  const withdrawn = await rpc('withdrawComposition', { compositionId: 'parent', revision: state.revision })
  assert.equal(withdrawn.ok, true)
  assert.equal((await rpc('withdrawComposition', { compositionId: 'child', revision: withdrawn.value.revision })).ok, true)
})

test('发布后连接更新立即用于新调用，外部失败仅影响相关调用，旧请求不重放', async () => {
  const module = await loadMcpModule()
  await withFixture(async ({ baseUrl, calls }) => {
    const root = await mkdtemp(join(tmpdir(), 'mcp-live-configuration-')), file = join(root, 'compositions.json')
    await writeFile(file, JSON.stringify({ schema_version: '1.0', compositions: [] }))
    const credentialPath = join(root, 'token.txt')
    await writeFile(credentialPath, 'secret-token')
    const workflow = { inputSchema: { type: 'object', properties: {} }, sourceDigest: 'a'.repeat(64), connections: () => ['soc'],
      execute: async () => ({ status: 'completed' }) }
    const handler = module.createMcpHandler(root, { compositionsFile: file, extension: { id: 'live', workflows: { check: workflow } } })
    const rpc = (method, args) => module.managementDispatch(root, () => handler(method, args))
    workflow.prepare = async () => {
      const result = await rpc('callTool', { connectionId: 'soc', toolName: 'get_asset', arguments: { asset: 'host-a' } })
      if (!result.ok) throw new Error(result.error.message)
      return result.value.json
    }
    const register = specUrl => rpc('registerOpenApi', { id: 'soc', specUrl, credentialRef: { kind: 'file', path: credentialPath } })
    await register(`${baseUrl}/openapi.json`)
    const saved = await rpc('saveCompositionDraft', { revision: (await rpc('list', {})).value.revision, newId: 'live', draft: { kind: 'workflow', workflow: 'check', toolName: 'live', title: '检查', description: '' } })
    const published = await rpc('publishComposition', { compositionId: 'live', version: 'draft', revision: saved.value.revision, input: {} })
    assert.equal(published.ok, true, JSON.stringify(published))
    const execute = id => rpc('callPublishedComposition', { toolName: 'live', input: {}, execution: { execution_id: id } })
    const first = await execute('first')
    assert.equal(first.ok, true, JSON.stringify(first))
    const count = () => calls.filter(call => call.path === '/assets/host-a').length
    assert.equal(count(), 1)
    await register(`${baseUrl}/openapi.json?revision=2`)
    const repeated = await execute('first')
    assert.equal(repeated.value.result.run_id, first.value.result.run_id)
    assert.equal(count(), 1)
    const updated = await execute('updated')
    assert.equal(updated.ok, true, JSON.stringify(updated))
    assert.ok(calls.some(call => call.path === '/openapi.json' && call.search === '?revision=2'))
    assert.notEqual(updated.value.version.implementationDigest, first.value.version.implementationDigest)
    await register(`${baseUrl}/missing-spec`)
    assert.equal((await execute('unavailable')).ok, false)
    assert.equal((await rpc('list', {})).ok, true)
    await rpc('registerMcp', { id: 'unrelated', endpointUrl: `${baseUrl}/missing-mcp` })
    assert.equal((await rpc('callTool', { connectionId: 'unrelated', toolName: 'missing' })).ok, false)
    await register(`${baseUrl}/openapi.json?revision=3`)
    assert.equal((await execute('recovered')).ok, true)
    assert.equal(count(), 3)
  })
})

test('删除清理整个组合包，兼容旧目录与已删登记残留，保留邻居和历史运行', async () => {
  const module = await loadMcpModule()
  for (const schema_version of ['1.0', '2.0']) {
    const root = await mkdtemp(join(tmpdir(), 'mcp-delete-')), file = join(root, 'mcp/compositions.json')
    const draft = { kind: 'workflow', workflow: 'probe', toolName: 'probe', title: '待删除', description: '' }
    const target = join(root, 'mcp/compositions/probe'), neighbor = join(root, 'mcp/compositions/neighbor')
    await mkdir(join(target, 'src'), { recursive: true })
    await mkdir(join(target, 'docs'), { recursive: true })
    await mkdir(join(target, 'versions/frozen'), { recursive: true })
    await mkdir(neighbor, { recursive: true })
    await mkdir(join(root, '.hep/state/mcp/runs'), { recursive: true })
    await writeFile(join(target, 'src/index.ts'), 'source')
    await writeFile(join(target, 'docs/README.md'), 'docs')
    await writeFile(join(target, 'versions/frozen/bundle.json'), 'bundle')
    await writeFile(join(neighbor, 'marker'), 'neighbor')
    const history = join(root, '.hep/state/mcp/runs/historical.json')
    await writeFile(history, 'historical run')
    const entry = { id: 'probe', draft }
    await writeFile(join(target, 'composition.json'), JSON.stringify(entry))
    await writeFile(file, JSON.stringify({ schema_version, compositions: schema_version === '2.0' ? [{ id: 'probe', path: 'compositions/probe/composition.json' }] : [entry] }))
    const handler = module.createMcpHandler(root, { compositionsFile: file, servers: () => [] })
    const rpc = (method, args) => module.managementDispatch(root, () => handler(method, args))
    const state = readCompositions(file)
    assert.equal((await rpc('deleteComposition', { compositionId: 'probe', revision: 'stale' })).ok, false)
    assert.equal((await rpc('deleteComposition', { compositionId: '../neighbor', revision: state.revision })).ok, false)
    assert.equal(fs.existsSync(target), true)
    const deleted = await rpc('deleteComposition', { compositionId: 'probe', revision: state.revision })
    assert.equal(deleted.ok, true, JSON.stringify(deleted))
    assert.equal(fs.existsSync(target), false)
    assert.deepEqual(readCompositions(file).catalog.compositions, [])
    assert.equal(await readFile(history, 'utf8'), 'historical run')
    assert.equal(await readFile(join(neighbor, 'marker'), 'utf8'), 'neighbor')
    await mkdir(join(target, 'src'), { recursive: true })
    await writeFile(join(target, 'src/index.ts'), 'old deletion residue')
    assert.equal((await rpc('deleteComposition', { compositionId: 'probe', revision: deleted.value.revision })).ok, true)
    assert.equal(fs.existsSync(target), false)
  }
})

test('目录清理失败不报成功，释放锁后可使用原 ID 继续清理', async t => {
  const root = temporaryDirectory(t, 'mcp-delete-failure-'), file = join(root, 'compositions.json')
  const target = join(root, 'compositions/probe')
  await mkdir(target, { recursive: true })
  await writeFile(join(target, 'source.ts'), 'source')
  await writeFile(file, JSON.stringify({ schema_version: '2.0', compositions: [] }))
  const state = readCompositions(file)
  const { createMcpHandler } = await loadMcpModule()
  const handler = createMcpHandler(root, { compositionsFile: file })
  const rmDirectory = fs.rmSync
  const remove = t.mock.method(fs, 'rmSync', (path, options) => {
    if (path === target) throw Object.assign(new Error('fixture'), { code: 'EACCES' })
    return rmDirectory(path, options)
  })
  syncBuiltinESMExports()
  try {
    const result = await handler('deleteComposition', { compositionId: 'probe', revision: state.revision, receipt: 'compact' })
    assert.equal(result.error.code, 'composition_cleanup_failed')
    assert.equal(result.error.details.committed, true)
    assert.match(result.error.details.revision, /^[0-9a-f]{64}$/)
    assert.match(result.error.message, /清理失败|待恢复回收/)
  }
  finally { remove.mock.restore(); syncBuiltinESMExports() }
  assert.equal(fs.existsSync(`${file}.lock`), true)
  assert.equal(fs.existsSync(target), true)
  const current = readCompositions(file)
  assert.equal(fs.existsSync(`${file}.lock`), false)
  assert.equal(fs.existsSync(target), false)
  writeCompositions(file, current.catalog, current.revision, 'probe')
})

test('登记保存失败保留完整资产目录，且释放写锁', async t => {
  const root = await mkdtemp(join(tmpdir(), 'mcp-delete-index-failure-')), file = join(root, 'compositions.json')
  const target = join(root, 'compositions/probe'), asset = join(target, 'source.ts')
  await mkdir(target, { recursive: true })
  await writeFile(asset, 'source')
  const assetDigest = sha256File(asset)
  await writeFile(file, JSON.stringify({ schema_version: '2.0', compositions: [] }))
  const state = readCompositions(file)
  const rename = t.mock.method(fs, 'renameSync', () => { throw new Error('index save failed') })
  syncBuiltinESMExports()
  try { assert.throws(() => writeCompositions(file, state.catalog, state.revision, 'probe'), /index save failed/) }
  finally { rename.mock.restore(); syncBuiltinESMExports() }
  assert.equal(fs.existsSync(`${file}.lock`), false)
  assert.equal(sha256File(asset), assetDigest)
  assert.equal(readCompositions(file).revision, state.revision)
})

test('运行期间阻止下架，完成后可删除编排并读取原运行', async t => {
  const module = await loadMcpModule(), root = await mkdtemp(join(tmpdir(), 'mcp-delete-running-'))
  const file = join(root, 'compositions.json'), entry = { id: 'probe' }
  let release, entered
  const started = new Promise(resolve => { entered = resolve }), pending = new Promise(resolve => { release = resolve })
  t.after(() => release())
  const workflow = {inputSchema:{type:'object',properties:{}},sourceDigest:'a'.repeat(64),connections:()=>[],
    async execute() {entered();await pending;return {status:'completed'}}}
  publishCompositionVersion(entry, { kind:'workflow',workflow:'probe',toolName:'probe',title:'检查',description:'' }, undefined, legacyContract(workflow))
  await writeFile(file, JSON.stringify({schema_version:'1.0',compositions:[entry]}))
  const handler = module.createMcpHandler(root,{compositionsFile:file,servers:()=>[],extension:{id:'probe',workflows:{probe:workflow}}})
  const rpc = (method,args) => module.managementDispatch(root,()=>handler(method,args))
  const accepted = await rpc('callPublishedComposition',{toolName:'probe',input:{},execution:{execution_id:'running-delete'}})
  assert.equal(accepted.ok,true,JSON.stringify(accepted))
  await started
  const run_id = accepted.value.result.run_id
  const revision = readCompositions(file).revision
  assert.equal((await rpc('withdrawComposition',{compositionId:'probe',revision})).error.code,'composition_running')
  assert.equal(readCompositions(file).revision,revision)
  release()
  let run
  for(let i=0;i<100;i++) {
    run = await rpc('compositionRun',{run_id})
    if(run.value?.status==='completed')break
    await new Promise(resolve=>setTimeout(resolve,10))
  }
  assert.equal(run.value.status,'completed',JSON.stringify(run))
  const withdrawn = await rpc('withdrawComposition',{compositionId:'probe',revision})
  assert.equal(withdrawn.ok,true,JSON.stringify(withdrawn))
  const deleted = await rpc('deleteComposition',{compositionId:'probe',revision:withdrawn.value.revision})
  assert.equal(deleted.ok,true,JSON.stringify(deleted))
  const historical = await rpc('compositionRun',{run_id})
  assert.equal(historical.ok,true)
  assert.equal(historical.value.status,'completed')
})
