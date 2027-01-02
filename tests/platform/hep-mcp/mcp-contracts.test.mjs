import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import { cp, mkdir, readFile, rename, rmdir, symlink, unlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import { compareCatalog, mcpCatalogPolicy, mcpContract } from '../../../packages/host/hep-mcp/contracts/contract-catalog.ts'
import { reconcileAudit } from '@harness-engineering-platform/hep-persistence-postgres/audit'
import { openMcpContractStore } from '../../../packages/host/hep-persistence-postgres/contracts/mcp-contract-store.ts'
import { createPlatformPersistence } from '../../../packages/host/hep-persistence-postgres/src/persistence.ts'
import { migrateMcpRegistry, planMcpRegistryImport } from '@harness-engineering-platform/hep-deploy/mcp-registry-maintenance'
import { refreshMcpRegistry } from '@harness-engineering-platform/hep-mcp/postgres-registry'
import { createStore, readDatabaseUrl } from '@harness-engineering-platform/hep-persistence-postgres/postgres-store'
import { setEnvironment } from '../../../packages/host/hep-context/contracts/environment.ts'
import { isolatedWorkspace, linkPlatformFixtureModules } from '../../support/testkit.mts'
import { probeMcpContract, contractService } from '@harness-engineering-platform/hep-mcp/contract-probe'
import { contractTools } from '../../../packages/host/hep-mcp/src/contract-tools.ts'
import { startMcpContractMonitor, watchMcpContract } from '../../../packages/host/hep-mcp/src/contract-monitor.ts'
import { McpConfigStore } from '../../../packages/host/hep-mcp/contracts/configuration-store.ts'
import { platformMcpConfigurationScope } from '@harness-engineering-platform/hep-mcp/mcp-configuration-scope'
import { readCompositions, writeCompositions } from '../../../packages/host/hep-mcp/contracts/composition-catalog.ts'
import { compositionConfig } from '../../../packages/host/hep-mcp/contracts/composition-config.ts'
import { workspaceIdentity } from '../../../packages/host/hep-context/contracts/workspace.ts'
import { bindPlatformEntry } from '../../../packages/host/hep-context/contracts/platform-entry.ts'
import { loadOpenApi, callOpenApiTool } from '@harness-engineering-platform/hep-mcp/openapi-manager'
import { mcpCutoverBackup, seedMcpPredecessors } from './mcp-cutover-fixture.mjs'
import { runtimeModule } from '../../../packages/host/hep-context/contracts/dsh-runtime.ts'
import { buildMcpHostFixture } from './manager-fixture.mjs'
import { platformTestDependency } from './platform-dependencies.mjs'

const { build } = await platformTestDependency('esbuild')

async function fixture(t, customize) {
  const replies = { specStatus: 200, units: undefined, renamed: false, version: '2025-06-18', token: undefined,
    listChanged: false, nativeRequired: false, nativeStatus: 200 }
  let nativeStream
  let connected
  const stream = new Promise(resolve => { connected = resolve })
  let base
  const get = operationId => ({ operationId, parameters: [{ name: 'city', in: 'query', required: false, schema: { type: 'string' } }],
    responses: { 200: { description: '预测结果', content: { 'application/json': { schema: { type: 'object' } } } } } })
  const server = createServer(async (request, response) => {
    if (customize && await customize(request, response, base)) return
    if (request.url === '/spec') {
      if (replies.specStatus === 0) return
      if (replies.specStatus !== 200) return response.writeHead(replies.specStatus).end()
      if (replies.token && request.headers.authorization !== 'Bearer ' + replies.token) return response.writeHead(401).end()
      if (replies.etag) {
        replies.validators ??= []
        replies.validators.push(request.headers['if-none-match'])
        response.setHeader('ETag', replies.etag)
        if (request.headers['if-none-match'] === replies.etag) return response.writeHead(304).end()
      }
      const forecast = get(replies.renamed ? 'forecast_v2' : replies.operation ?? 'forecast')
      if (replies.units !== undefined) forecast.parameters.push({ name: 'units', in: 'query', required: replies.units, schema: { type: 'string' } })
      return response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        openapi: '3.0.3', info: { title: '天气与日历', version: '1.0' }, servers: [{ url: base }],
        paths: { '/forecast': { get: forecast }, '/calendar': { get: get('calendar') },
          ...(replies.operation === 'get_asset' && { '/alerts': { get: get('list_alerts') } }) },
      }))
    }
    if (request.url === '/forecast' || request.url.startsWith('/forecast?')) {
      response.setHeader('Content-Type', ['application/json', 'application/json'])
      return response.end('{"summary":"sunny"}')
    }
    if (request.url === '/mcp' && request.method === 'GET' && replies.listChanged) {
      nativeStream = response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      response.flushHeaders()
      connected()
      return
    }
    if (request.url !== '/mcp' || request.method !== 'POST') return response.writeHead(405).end()
    if (replies.nativeStatus !== 200) return response.writeHead(replies.nativeStatus).end()
    let body = ''
    for await (const part of request) body += part
    const message = JSON.parse(body)
    if (message.id === undefined) return response.writeHead(202).end()
    if (replies.nativeResource && message.method === 'resources/templates/list') {
      return response.writeHead(200, { 'Content-Type': 'application/json' })
        .end(JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method not found' } }))
    }
    const result = message.method === 'resources/list' ? { resources: [replies.nativeResource] }
      : message.method === 'initialize' ? { protocolVersion: replies.version, capabilities: { tools: { listChanged: replies.listChanged },
        ...(replies.nativeResource ? { resources: {} } : {}) },
      serverInfo: { name: 'weather-test', version: '1' } } : { tools: [{ name: 'forecast', inputSchema: {
        type: 'object', properties: { city: { type: 'string' } }, ...(replies.nativeRequired ? { required: ['city'] } : {}),
      } }] }
    if (message.method === 'tools/list') await replies.beforeNativeList?.()
    if (response.destroyed) return
    response.writeHead(200, { 'Content-Type': 'application/json', ...(replies.listChanged ? { 'Mcp-Session-Id': 'weather-fixture' } : {}) })
      .end(JSON.stringify({ jsonrpc: '2.0', id: message.id,
        result: message.method === 'tools/list' && replies.nativeInvalidList ? { tools: null } : result }))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  base = 'http://127.0.0.1:' + server.address().port
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections() }))
  return { replies, openapi: { id: 'weather', specUrl: base + '/spec', insecureSkipVerify: false },
    mcp: { id: 'native-weather', url: base + '/mcp' },
    async notifyListChanged() {
      await stream
      nativeStream.write('data: {"jsonrpc":"2.0","method":"notifications/tools/list_changed"}\n\n')
    } }
}

test('后台 OpenAPI 探测复用 ETag 并读取变更后的规范', async t => {
  const { openapi, replies } = await fixture(t)
  replies.etag = '"initial"'
  replies.token = 'fixture-weather-key'
  const server = { ...openapi, apiKey: replies.token }
  const first = await probeMcpContract(server)
  assert.ok(first.catalog)
  const unchanged = await probeMcpContract(server)
  assert.deepEqual(unchanged.catalog, first.catalog)
  replies.etag = '"changed"'
  replies.renamed = true
  const changed = await probeMcpContract(server)
  assert.deepEqual(changed.catalog.tools.map(tool => tool.name), ['calendar', 'forecast_v2'])
  assert.deepEqual(replies.validators, [undefined, '"initial"', '"initial"'])
})

test('后台 OpenAPI 探测恢复过期的登录凭据', async t => {
  let token = 'initial'
  let logins = 0
  const { openapi } = await fixture(t, (request, response) => {
    if (request.url === '/login') {
      logins++
      response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ token }))
      return true
    }
    if (request.url === '/spec' && request.headers.authorization !== token) {
      response.writeHead(401).end()
      return true
    }
    return false
  })
  const server = { ...openapi, authType: 'login', loginUrl: new URL('/login', openapi.specUrl).href,
    loginUsername: 'test', loginPassword: 'test' }
  assert.ok((await probeMcpContract(server)).catalog)
  token = 'renewed'
  assert.ok((await probeMcpContract(server)).catalog)
  assert.equal(logins, 2)
})

test('上游未实现资源模板列表时仍可发布原生工具和资源', async t => {
  const { mcp, replies } = await fixture(t)
  replies.nativeResource = { name: 'sample', uri: 'fixture:/sample' }
  const { catalog } = await probeMcpContract(mcp)
  assert.deepEqual(catalog.tools.map(tool => tool.name), ['forecast'])
  assert.deepEqual(catalog.nativeResources, { resources: [replies.nativeResource], resourceTemplates: [] })
})

test('C-EXT-03 只降级受必填字段或接口改名影响的操作，旧目录可恢复', async t => {
  const { replies, openapi } = await fixture(t)
  const baseline = (await probeMcpContract(openapi)).catalog
  assert.deepEqual(baseline.tools.map(tool => tool.name), ['calendar', 'forecast'])
  replies.units = true
  const changed = compareCatalog(baseline, (await probeMcpContract(openapi)).catalog)
  assert.deepEqual(changed.drift, ['forecast'])
  assert.deepEqual(changed.lkg, baseline)
  replies.units = undefined
  replies.renamed = true
  assert.deepEqual(compareCatalog(baseline, (await probeMcpContract(openapi)).catalog).drift, ['forecast', 'forecast_v2'])
  replies.renamed = false
  assert.deepEqual(compareCatalog(baseline, (await probeMcpContract(openapi)).catalog).drift, [])
  replies.units = false
  const compatible = compareCatalog(baseline, (await probeMcpContract(openapi)).catalog)
  assert.equal(compatible.drift.length, 0)
  assert.notDeepEqual(compatible.lkg, baseline)
  const source = await loadOpenApi(openapi)
  const result = await callOpenApiTool(source, 'forecast', { city: 'Demo' })
  assert.equal(result.isError, false)
  assert.deepEqual(JSON.parse(result.content[0].text), { summary: 'sunny' })
})

test('C-EXT-03 回放 Springfox Swagger 2 逐操作隔离与 JSON 请求媒体类型', async t => {
  // 73415ed5 的真实 Springfox 2.9.2 规范录制，仅移除原回环端口。
  // packages/tooling/hep-deploy/platform-support/plugin/test/evidence/mcp-openapi-partial-20261118/springfox/generated-swagger.json
  const recorded = JSON.parse(await readFile(new URL('../../../packages/tooling/hep-deploy/platform-support/plugin/test/fixtures/springfox-2.9.2/recorded-swagger.json', import.meta.url), 'utf8'))
  const body = { name: '固定测试条目', count: 2 }
  const sent = []
  let required = false
  const { openapi } = await fixture(t, async (request, response, base) => {
    if (request.url === '/spec') {
      const doc = structuredClone(recorded)
      doc.host = new URL(base).host
      if (required) doc.paths['/items/{id}'].get.parameters.push({ name: 'edition', in: 'query', type: 'string', required: true })
      response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(doc))
      return true
    }
    if (request.url !== '/fixture/items' || request.method !== 'POST') return false
    const media = request.rawHeaders.filter((_, index, headers) => index % 2 === 1 && headers[index - 1].toLowerCase() === 'content-type')
    let input = ''
    for await (const part of request) input += part
    sent.push({ media, input })
    if (media.length !== 1 || media[0] !== 'application/json') {
      response.writeHead(415).end()
      return true
    }
    response.setHeader('Content-Type', ['application/json', 'application/json'])
    response.writeHead(201).end(JSON.stringify(body))
    return true
  })
  const source = await loadOpenApi(openapi)
  assert.equal(source.discovery.totalOperations, 4)
  assert.equal(source.discovery.availableOperations, 2)
  assert.deepEqual(source.discovery.skippedOperations.map(({ method, path }) => method + ' ' + path).sort(),
    ['POST /items/form', 'POST /items/upload'])
  const baseline = (await probeMcpContract(openapi)).catalog
  assert.deepEqual(baseline.tools.map(tool => tool.name), ['springfox_create', 'springfox_get'])

  required = true
  const changed = compareCatalog(baseline, (await probeMcpContract(openapi)).catalog)
  assert.deepEqual(changed.drift, ['springfox_get'])
  assert.deepEqual(changed.lkg, baseline)
  const result = await callOpenApiTool(await loadOpenApi(openapi), 'springfox_create', { body })
  assert.equal(result.isError, false, JSON.stringify(result))
  assert.deepEqual(JSON.parse(result.content[0].text), body)
  assert.deepEqual(sent.map(({ media, input }) => ({ media, input: JSON.parse(input) })), [{ media: ['application/json'], input: body }])
})

test('合同探测区分授权、超时、HTTP 500 和 MCP 协议错误，健康服务仍可探测', async t => {
  const { replies, openapi, mcp } = await fixture(t)
  assert.equal((await probeMcpContract(mcp)).catalog.protocolVersion, '2025-06-18')
  replies.nativeStatus = 401
  assert.equal((await probeMcpContract(mcp)).error, 'auth_failed')
  replies.nativeStatus = 200
  replies.token = 'fixture-weather-key'
  assert.equal((await probeMcpContract(openapi)).error, 'auth_failed')
  assert.ok((await probeMcpContract({ ...openapi, apiKey: replies.token })).catalog)
  replies.specStatus = 0
  assert.equal((await probeMcpContract({ ...openapi, platformTimeoutMs: 100 })).error, 'unreachable')
  replies.specStatus = 500
  assert.equal((await probeMcpContract(openapi)).error, 'unreachable')
  assert.ok((await probeMcpContract(mcp)).catalog)
  replies.version = '1900-01-01'
  assert.equal((await probeMcpContract(mcp)).error, 'protocol_incompatible')
  const previous = mcpContract([{ name: 'forecast', inputSchema: { type: 'object', properties: { city: { type: 'string' } } } }])
  const current = mcpContract([{ name: 'forecast', inputSchema: { type: 'object', required: ['city'], properties: { city: { type: 'string' } } } }])
  assert.deepEqual(compareCatalog(previous, current).drift, ['forecast'])
})

test('共用原生发现的探测都记录目录失败阶段，其他来源保有健康状态', { timeout: 10000 }, async t => {
  const { data } = isolatedWorkspace(t, 'hep-mcp-probe-stage-')
  const { replies, mcp } = await fixture(t)
  const healthy = { ...(await fixture(t)).mcp, id: 'healthy-weather' }
  const baseline = await probeMcpContract(mcp)
  assert.ok(baseline.catalog)
  const durable = postgresFile ? await openMcpContractStore(contractStoreProgram, data, mcpCatalogPolicy, postgresFile) : undefined
  const previous = await durable?.observe(contractService(mcp), baseline)
  const events = new EventEmitter()
  const requested = once(events, 'requested')
  let release, listCount = 0
  const held = new Promise(resolve => { release = resolve })
  replies.nativeInvalidList = true
  replies.beforeNativeList = async () => {
    listCount++
    events.emit('requested')
    await held
  }
  const first = probeMcpContract(mcp)
  try {
    await requested
    await wait(5)
    const second = probeMcpContract(mcp)
    const other = await probeMcpContract(healthy)
    assert.ok(other.catalog)
    release()
    const failures = await Promise.all([first, second])
    assert.equal(listCount, 1)
    if (durable) {
      for (const failure of failures) await durable.observe(contractService(mcp), failure)
      await durable.observe(contractService(healthy), other)
      const statuses = await durable.status([mcp.id, healthy.id])
      assert.equal(statuses.get(mcp.id).lkgDigest, previous.lkgDigest)
      assert.equal(statuses.get(healthy.id).state, 'ready')
      const { sql } = createRequire(new URL('../../../packages/tooling/hep-deploy/platform-support/plugin/package.json', import.meta.url))('kysely')
      const db = createStore(readDatabaseUrl(postgresFile))
      try {
        const serviceId = workspaceIdentity(data).id + ':' + mcp.id
        const recorded = await sql`select stage from hep.contract_probes where service_id = ${serviceId}
          and error_class = 'protocol_incompatible' order by at`.execute(db)
        assert.deepEqual(recorded.rows, [{ stage: 'catalog' }, { stage: 'catalog' }])
      } finally { await db.destroy() }
    }
    assert.deepEqual(failures.map(({ error, stage }) => [error, stage]),
      [['protocol_incompatible', 'catalog'], ['protocol_incompatible', 'catalog']])
  } finally { release() }
})

test('C-EXT-03 MCP 工具变更通知触发真实目录拉取并发现 schema 漂移', async t => {
  const { replies, mcp, notifyListChanged } = await fixture(t)
  const previous = (await probeMcpContract(mcp)).catalog
  replies.listChanged = true
  const controller = new AbortController()
  let status
  const observed = new Promise(resolve => { status = resolve })
  const store = { async observe(service, value) {
    assert.equal(service.id, mcp.id)
    return compareCatalog(previous, value.catalog)
  } }
  const watcher = watchMcpContract(mcp, store, controller.signal, status)
  t.after(() => controller.abort())
  const changed = async () => {
    replies.nativeRequired = true
    await notifyListChanged()
    return observed
  }
  try {
    const result = await Promise.race([changed(), wait(4500, undefined, { signal: controller.signal }).then(() => assert.fail('未收到 MCP 工具目录变更通知'))])
    assert.deepEqual(result.drift, ['forecast'])
  } finally {
    controller.abort()
    await watcher
  }
})

test('较早通知的迟到目录不会覆盖 Streamable HTTP 的新目录', { timeout: 10000 }, async t => {
  const { data } = isolatedWorkspace(t, 'hep-mcp-notification-order-')
  const { replies, mcp, notifyListChanged } = await fixture(t)
  const durable = postgresFile ? await openMcpContractStore(contractStoreProgram, data, mcpCatalogPolicy, postgresFile) : undefined
  const baseline = await probeMcpContract(mcp)
  assert.ok(baseline.catalog)
  await durable?.observe(contractService(mcp), baseline)
  replies.listChanged = true
  const events = new EventEmitter()
  const oldRequested = once(events, 'old-requested')
  const newSaved = once(events, 'saved')
  let releaseOld, listCount = 0
  const held = new Promise(resolve => { releaseOld = resolve })
  replies.beforeNativeList = async () => {
    if (++listCount !== 1) return
    events.emit('old-requested')
    await held
  }
  const observations = []
  const store = { async observe(service, observation) {
    observations.push(observation.catalog.tools[0].definition.inputSchema.required ?? [])
    return durable ? durable.observe(service, observation) : compareCatalog(baseline.catalog, observation.catalog)
  } }
  const controller = new AbortController()
  const watcher = watchMcpContract(mcp, store, controller.signal, status => events.emit('saved', status))
  try {
    replies.nativeRequired = true
    await notifyListChanged()
    await oldRequested
    replies.nativeRequired = false
    await notifyListChanged()
    const [ready] = await newSaved
    assert.deepEqual(ready.drift, [])
    releaseOld()
    await wait(350)
    assert.equal(listCount, 2)
    if (durable) assert.equal((await durable.status([mcp.id])).get(mcp.id).state, 'ready')
    assert.deepEqual(observations, [[]])
  } finally {
    releaseOld()
    controller.abort()
    await watcher
  }
})

test('同一毫秒开始的通知刷新仍会按先后保存', { timeout: 10000 }, async t => {
  const { data } = isolatedWorkspace(t, 'hep-mcp-notification-clock-')
  const { replies, mcp, notifyListChanged } = await fixture(t)
  const durable = postgresFile ? await openMcpContractStore(contractStoreProgram, data, mcpCatalogPolicy, postgresFile) : undefined
  const baseline = await probeMcpContract(mcp)
  assert.ok(baseline.catalog)
  await durable?.observe(contractService(mcp), baseline)
  const frozen = Date.now() + 10000
  t.mock.method(Date, 'now', () => frozen)
  replies.listChanged = true
  const events = new EventEmitter()
  const oldSaved = once(events, 'old-saved')
  const newSaved = once(events, 'saved')
  let releaseOld
  const held = new Promise(resolve => { releaseOld = resolve })
  const times = []
  const store = { async observe(service, observation) {
    assert.equal(observation.latencyMs, 0)
    const order = times.push(observation.at)
    const status = durable ? await durable.observe(service, observation) : compareCatalog(baseline.catalog, observation.catalog)
    if (order === 1) {
      events.emit('old-saved', status)
      await held
    }
    return status
  } }
  const controller = new AbortController()
  const watcher = watchMcpContract(mcp, store, controller.signal, status => events.emit('saved', status))
  try {
    replies.nativeRequired = true
    await notifyListChanged()
    const [older] = await oldSaved
    assert.deepEqual(older.drift, ['forecast'])
    replies.nativeRequired = false
    await notifyListChanged()
    const [newer] = await newSaved
    assert.deepEqual(newer.drift, [])
    assert.deepEqual(times, [new Date(frozen).toISOString(), new Date(frozen + 1).toISOString()])
    if (durable) assert.equal((await durable.status([mcp.id])).get(mcp.id).state, 'ready')
  } finally {
    releaseOld()
    controller.abort()
    await watcher
  }
})

test('C-EXT-04 实际发布入口阻止涉及漂移的组合，其他组合仍可发布', async t => {
  const { data, root } = isolatedWorkspace(t, 'hep-mcp-publish-')
  const { openapi } = await fixture(t)
  const plugin = fileURLToPath(new URL('../../../packages/tooling/hep-deploy/platform-support/plugin/', import.meta.url))
  const outfile = join(root, 'mcp.mjs')
  await linkPlatformFixtureModules(root)
  const { managerSources } = await import('../../../packages/tooling/hep-deploy/build/runtime-bundles.mts')
  await build({ stdin: { contents: "export { createMcpHandler } from '../../../../../packages/host/hep-mcp/src/composition-handler.ts'; export { managementDispatch } from '@harness-engineering-platform/hep-business-control/runtime-control'",
    resolveDir: plugin }, outfile, bundle: true, platform: 'node', format: 'esm', packages: 'external', plugins: [managerSources] })
  const { createMcpHandler, managementDispatch } = await import(outfile)
  const compositionsFile = join(data, 'compositions.json')
  const make = (tool, connectionId) => ({ id: tool, draft: compositionConfig({ toolName: tool, title: tool, description: '', connectionId }) })
  writeCompositions(compositionsFile, { schema_version: '1.0', compositions: [make('forecast', 'weather'), make('calendar', 'calendar')] }, readCompositions(compositionsFile).revision)
  const statuses = new Map([['weather', { state: 'spec_drift', drift: ['get_asset'] }]])
  const contracts = { status: async () => statuses }
  const handler = createMcpHandler(data, { compositionsFile, servers: () => [openapi, { ...openapi, id: 'calendar' }], contracts })
  const publish = compositionId => managementDispatch(data, () => handler('publishComposition', {
    compositionId, version: 'draft', revision: readCompositions(compositionsFile).revision, input: { asset: 'Demo' },
  }))
  const rejected = await publish('forecast')
  assert.equal(rejected.error.code, 'spec_drift', JSON.stringify(rejected))
  assert.deepEqual(rejected.error.details.tools, [{ service: 'weather', tool: 'get_asset' }])
  const listed = await managementDispatch(data, () => handler('list', {}))
  assert.deepEqual(listed.value.compositions.find(item => item.id === 'forecast').reviewTools, rejected.error.details.tools)
  const changes = await managementDispatch(data, () => handler('list', { view: 'contract-updates' }))
  assert.equal(changes.ok, true, JSON.stringify(changes.error))
  assert.deepEqual(changes.value.updates[0].consumers.map(item => [item.id, item.impact.state]), [['forecast', 'review']])
  const accepted = await publish('calendar')
  assert.equal(accepted.value?.publication?.verified, true, JSON.stringify(accepted.error))
  assert.equal(accepted.ok, true, JSON.stringify(accepted.error))
  statuses.clear()
  statuses.set('calendar', { state: 'spec_drift', drift: ['get_asset'] })
  const latest = await managementDispatch(data, () => handler('list', { view: 'contract-updates' }))
  assert.deepEqual(latest.value.updates[0].consumers.map(item => [item.id, item.version, item.revision, item.impact.state]),
    [['calendar', 'published', accepted.value.publication.versionId, 'review']], '发布后提醒应落到已回读的版本')
})

test('同时报告旧目录的发布和草稿，合同复查期间保留在途发布', { timeout: 12000 }, async t => {
  const { data, root } = isolatedWorkspace(t, 'hep-mcp-publish-running-')
  const verification = Promise.withResolvers(), finishVerification = Promise.withResolvers()
  const running = Promise.withResolvers(), finishRun = Promise.withResolvers()
  const { openapi, replies } = await fixture(t, async (request, response) => {
    const path = new URL(request.url, 'http://127.0.0.1').pathname
    if (path !== '/forecast' && path !== '/alerts') return false
    if (path === '/forecast') { running.resolve(); await finishRun.promise }
    response.setHeader('Content-Type', 'application/json')
    response.end(JSON.stringify(path === '/forecast' ? { id: 'asset-1' } : []))
    return true
  })
  replies.operation = 'get_asset'
  const outfile = await buildMcpHostFixture(root, [
    "export { createMcpHandler } from '../../../../../packages/host/hep-mcp/src/composition-handler.ts'",
    "export { managementDispatch } from '@harness-engineering-platform/hep-business-control/runtime-control'",
  ].join('\n'))
  const { createMcpHandler, managementDispatch } = await import(outfile)
  const compositionsFile = join(data, 'compositions.json'), compositionId = 'forecast'
  const draft = compositionConfig({ toolName: compositionId, title: '天气', description: '', connectionId: openapi.id })
  writeCompositions(compositionsFile, { schema_version: '1.0', compositions: [{ id: compositionId, draft }] }, readCompositions(compositionsFile).revision)
  let checkingReplacement = false, drifted = false
  const contracts = { async status() {
    if (checkingReplacement) {
      checkingReplacement = false
      verification.resolve()
      await finishVerification.promise
    }
    return drifted ? new Map([[openapi.id, { state: 'spec_drift', drift: ['get_asset'] }]]) : new Map()
  } }
  const handler = createMcpHandler(data, { compositionsFile, servers: () => [openapi], contracts })
  const input = { asset: 'Demo' }
  const call = (endpoint, payload) => managementDispatch(data, () => handler(endpoint, payload, t.signal))
  const publish = () => call('publishComposition', { compositionId, version: 'draft', revision: readCompositions(compositionsFile).revision, input, receipt: 'compact' })
  const initial = await publish()
  assert.equal(initial.ok, true, JSON.stringify(initial.error))
  const { catalog } = readCompositions(compositionsFile)
  const versionId = catalog.compositions[0].publishedVersionId
  catalog.compositions[0].draft = { ...draft, title: '新版天气' }
  // 旧目录允许保存草稿和发布。当前写入口已禁止生成这种记录，读取仍须保护在途调用。
  await writeFile(compositionsFile, JSON.stringify(catalog))
  drifted = true
  const updates = await call('list', { view: 'contract-updates' })
  assert.deepEqual(updates.value.updates[0].consumers.map(item => [item.version, item.impact.state]),
    [['draft', 'review'], ['published', 'review']])
  drifted = false
  checkingReplacement = true
  const replacement = publish()
  let invocation
  try {
    await Promise.race([verification.promise, replacement.then(value => assert.fail(JSON.stringify(value)))])
    invocation = call('callPublishedComposition', { toolName: compositionId, compositionId, versionId, input })
    await Promise.race([running.promise, invocation.then(value => assert.fail(JSON.stringify(value)))])
    finishVerification.resolve()
    const refused = await replacement
    assert.equal(refused.error?.code, 'composition_running', JSON.stringify(refused))
    assert.equal(readCompositions(compositionsFile).catalog.compositions[0].publishedVersionId, versionId)
  } finally {
    finishVerification.resolve()
    finishRun.resolve()
    await Promise.allSettled([replacement, invocation])
  }
  assert.equal((await invocation).ok, true)
})

const postgresFile = process.env.HEP_TEST_MCP_POSTGRES_FILE
const contractStoreProgram = fileURLToPath(new URL('../../../', import.meta.url))

test('已验证的 MCP 目录跨读取器复用，保留故障前目录并限制连接作用域', { skip: !postgresFile }, async t => {
  const { data } = isolatedWorkspace(t, 'hep-mcp-last-good-')
  const store = await openMcpContractStore(contractStoreProgram, data, mcpCatalogPolicy, postgresFile)
  const { openapi, replies } = await fixture(t)
  const service = contractService(openapi)
  const first = await probeMcpContract(openapi)
  assert.equal((await store.observe(service, first)).state, 'ready')
  replies.specStatus = 503
  const failure = await probeMcpContract(openapi)
  assert.equal((await store.observe(service, failure)).state, 'unreachable')
  const read = contractTools(await openMcpContractStore(contractStoreProgram, data, mcpCatalogPolicy, postgresFile)).publishedCatalog
  const retained = await read(openapi)
  assert.deepEqual(retained.resourceTemplates.map(template => template.name), ['calendar', 'forecast'])
  assert.match(retained.issue, /stage=specification state=unreachable observed_at=/)
  assert.deepEqual((await read({ ...openapi, apiKey: 'changed' })).resourceTemplates, [])
  replies.specStatus = 200
  replies.units = false
  const recovery = await probeMcpContract(openapi)
  assert.equal((await store.observe(service, recovery)).state, 'ready')
  const refreshed = await read(openapi)
  assert.equal(refreshed.issue, undefined)
  assert.equal(refreshed.resourceTemplates.find(template => template.name === 'forecast').inputSchema.properties.units.type, 'string')
})

function readAudit({ data, program, env }) {
  const command = fileURLToPath(new URL('../../../apps/cli/hep.mts', import.meta.url))
  const result = spawnSync(process.execPath, [command, 'db', 'audit', '--root', program, '--data-root', data,
    '--url-file', postgresFile, '--json'], { env: { ...process.env, ...env }, encoding: 'utf8', timeout: 10000 })
  assert.equal(result.status, 0, result.error?.message ?? result.stderr)
  return JSON.parse(result.stdout).events
}

test('数据库审计入口仅列出本工作区同名 MCP 服务的兼容更新、复核和确认', { skip: !postgresFile }, async t => {
  const workspaces = [isolatedWorkspace(t, 'hep-mcp-audit-first-'), isolatedWorkspace(t, 'hep-mcp-audit-second-')]
  const { openapi, replies } = await fixture(t)
  const service = contractService(openapi)
  const stores = await Promise.all(workspaces.map(({ data }) => openMcpContractStore(contractStoreProgram, data, mcpCatalogPolicy, postgresFile)))
  const observe = async () => {
    const result = await probeMcpContract(openapi)
    return Promise.all(stores.map(store => store.observe(service, result)))
  }
  assert.deepEqual((await observe()).map(result => result.state), ['ready', 'ready'])
  replies.units = false
  assert.deepEqual((await observe()).map(result => result.state), ['ready', 'ready'])
  replies.units = true
  const pending = await observe()
  assert.deepEqual(pending.map(result => result.state), ['spec_drift', 'spec_drift'])
  const verified = await probeMcpContract(openapi)
  await Promise.all(stores.map(async (store, index) => {
    assert.equal((await store.accept(service, verified, pending[index].pendingDigest, 'owner')).state, 'ready')
  }))

  for (const workspace of workspaces) {
    const objectId = workspaceIdentity(workspace.data).id + ':' + service.id
    const events = readAudit(workspace)
    assert.deepEqual(events.map(row => [row.action, row.actor, row.object_kind, row.object_id, row.outcome]), [
      ['mcp_contract_accepted', 'owner', 'mcp_service', objectId, 'applied'],
      ['mcp_contract_review', 'mcp-contract-probe', 'mcp_service', objectId, 'pending'],
      ['compatible_catalog_update', 'mcp-contract-probe', 'mcp_service', objectId, 'applied'],
    ])
  }

  const { data } = workspaces[0]
  const legacy = join(data, '.hep/state', 'business-control')
  await mkdir(legacy, { recursive: true })
  await writeFile(join(legacy, 'state.json'), JSON.stringify({ events: [
    { id: 'sample-audit', at: '2026-01-01T00:00:00Z', action: 'read', outcome: 'completed' },
  ] }))
  const reconciled = await reconcileAudit(data, postgresFile)
  assert.equal(reconciled.active, false)
  assert.equal(reconciled.database_count, 3)
  assert.deepEqual(reconciled.issues, [])
})

test('数据库审计按所属工作区读取未标注归属的旧 MCP 事件', { skip: !postgresFile }, async t => {
  const workspaces = [isolatedWorkspace(t, 'hep-mcp-old-audit-first-'), isolatedWorkspace(t, 'hep-mcp-old-audit-second-')]
  const unregistered = isolatedWorkspace(t, 'hep-mcp-old-audit-unregistered-')
  const { openapi } = await fixture(t)
  const service = contractService(openapi)
  const observation = await probeMcpContract(openapi)
  await Promise.all(workspaces.map(async ({ data }) => (await openMcpContractStore(contractStoreProgram, data, mcpCatalogPolicy, postgresFile)).observe(service, observation)))
  const scopeIds = workspaces.map(({ data }) => workspaceIdentity(data).id)
  const objectIds = scopeIds.map(id => id + ':' + service.id)
  const [first, second] = objectIds
  const rowPrefix = scopeIds[0] + ':fixture-mcp-history:'
  const accepted = 'mcp_contract_accepted', updated = 'compatible_catalog_update', kind = 'mcp_service'
  const oldDetail = JSON.stringify({ previous: 'sample-old', current: 'sample-new' })
  const { sql } = createRequire(new URL('../../../packages/tooling/hep-deploy/platform-support/plugin/package.json', import.meta.url))('kysely')
  const db = createStore(readDatabaseUrl(postgresFile))
  try {
    const rows = [
      ['first-accepted', accepted, kind, first, oldDetail], ['first-updated', updated, kind, first, oldDetail],
      ['second-accepted', accepted, kind, second, oldDetail], ['second-updated', updated, kind, second, oldDetail],
      ['wrong-action', 'other', kind, first, oldDetail], ['wrong-kind', accepted, 'instance', first, oldDetail],
      ['bad-suffix', accepted, kind, first + ':extra', oldDetail], ['empty-suffix', accepted, kind, scopeIds[0] + ':', oldDetail],
      ['invalid-service', accepted, kind, first + '/invalid', oldDetail],
      ['has-workspace', updated, kind, first, JSON.stringify({ workspaceId: null })],
      ['unregistered-owner', accepted, kind, workspaceIdentity(unregistered.data).id + ':' + service.id, oldDetail],
    ]
    for (const [id, action, objectKind, objectId, detail] of rows) {
      await sql`insert into hep.audit_events (id, at, actor, action, object_kind, object_id, outcome, detail)
        values (${rowPrefix + id}, '2000-01-01T00:00:00Z', 'fixture', ${action}, ${objectKind}, ${objectId}, 'applied', ${detail}::jsonb)`.execute(db)
    }
    for (const [index, prefix] of ['first', 'second'].entries()) {
      const events = readAudit(workspaces[index])
      assert.deepEqual(events.map(({ id, action, object_id }) => [id, action, object_id]), [
        [rowPrefix + prefix + '-updated', updated, objectIds[index]], [rowPrefix + prefix + '-accepted', accepted, objectIds[index]],
      ])
    }
    assert.deepEqual(readAudit(unregistered), [])
    const persisted = await sql`select detail from hep.audit_events where id = ${rowPrefix + 'first-accepted'}`.execute(db)
    assert.deepEqual(persisted.rows, [{ detail: JSON.parse(oldDetail) }])
  } finally { await db.destroy() }
})

const peerRegistration = "export { registerAuthenticatedUser } from '@harness-engineering-platform/hep-context/authenticated-peer'"

function authenticatedOwner(register, signal) {
  const owner = { principal: { kind: 'owner' }, signal }
  register(owner, () => 'platform-account:zz-test-mcp', { platformRole: 'admin' })
  return owner
}

test('真实 owner MCP 确认复核指定摘要、审计并按工具继续限制组合发布', { skip: !postgresFile }, async t => {
  const { data, root } = isolatedWorkspace(t, 'hep-mcp-confirm-')
  const { openapi, replies } = await fixture(t)
  const { openapi: calendar, replies: independentReplies } = await fixture(t)
  const independent = { ...calendar, id: 'calendar' }
  // 组合沿用固定操作 ID；测试上游只返回本机天气占位数据。
  replies.operation = independentReplies.operation = 'get_asset'
  const outfile = await buildMcpHostFixture(root, [
    "export { createMcpHandler } from '../../../../../packages/host/hep-mcp/src/composition-handler.ts'",
    peerRegistration,
    "export { registerMcpRoutes } from '../../../../../packages/host/hep-mcp/src/mcp-routes.ts'",
    "export { contractTools } from '../../../../../packages/host/hep-mcp/src/contract-tools.ts'",
  ].join('\n'))
  const { createMcpHandler, registerMcpRoutes, contractTools, registerAuthenticatedUser } = await import(outfile)
  const store = await openMcpContractStore(contractStoreProgram, data, mcpCatalogPolicy, postgresFile)
  const compositionsFile = join(data, 'compositions.json')
  const make = (tool, connectionId) => ({ id: tool, draft: compositionConfig({ toolName: tool, title: tool, description: '', connectionId }) })
  writeCompositions(compositionsFile, { schema_version: '1.0', compositions: [make('forecast', 'weather'), make('calendar', 'calendar')] }, readCompositions(compositionsFile).revision)
  const observe = async () => store.observe(contractService(openapi), await probeMcpContract(openapi))
  const baseline = await observe()
  assert.notEqual(independent.specUrl, openapi.specUrl)
  const independentBaseline = await store.observe(contractService(independent), await probeMcpContract(independent))
  assert.equal(independentBaseline.state, 'ready')
  assert.notEqual(independentBaseline.lkgDigest, baseline.lkgDigest)
  const original = await store.retainedCatalog(openapi.id, baseline.lkgDigest)
  const compositionHandler = createMcpHandler(data, { compositionsFile, servers: () => [openapi, independent], contracts: store })
  const { acceptContract, assertContract } = contractTools(store)
  let route
  registerMcpRoutes({
    platformWeb: { assetRoot: data, notify() {}, register(_ctx, channel, handler) { assert.equal(channel, 'mcp'); route = handler } },
    platformMcp: { compositionHandler, acceptContract: (id, digest, signal) => acceptContract(() => id === openapi.id ? openapi : undefined, digest, signal) },
    webServer: { register: () => () => {} }, on() {},
    effect(register) { t.after(register()) },
  })
  const owner = authenticatedOwner(registerAuthenticatedUser, t.signal)
  const call = (endpoint, payload, peer = owner) => route(endpoint, payload, AbortSignal.timeout(7000), peer)
  const draftRequest = compositionId => ({
    compositionId, version: 'draft', revision: readCompositions(compositionsFile).revision, input: { asset: 'Demo' },
  })
  const publish = (compositionId, expectedImplementationDigest) => call('publishComposition', { ...draftRequest(compositionId), expectedImplementationDigest })
  const digest = async compositionId => {
    const result = await call('dryRunComposition', draftRequest(compositionId))
    assert.equal(result.ok, true, JSON.stringify(result.error))
    return result.value.version.implementationDigest
  }
  const accept = (digest, peer) => call('acceptContract', { serverId: openapi.id, digest }, peer)

  const beforeAffected = await digest('forecast')
  const beforeIndependent = await digest('calendar')
  replies.units = true
  const first = await observe()
  assert.equal(first.state, 'spec_drift')
  assert.match(first.pendingDigest, /^[a-f0-9]{64}$/)
  assert.equal((await accept(first.pendingDigest, { principal: { kind: 'external' } })).error.code, 'forbidden')
  assert.equal((await accept(first.pendingDigest, { ...owner })).error.code, 'forbidden')
  assert.equal((await publish('forecast')).error.code, 'spec_drift')
  const listed = await call('list', {})
  assert.equal(listed.value.connections.find(item => item.id === openapi.id).contract.pendingDigest, first.pendingDigest)
  assert.equal(listed.value.connections.find(item => item.id === independent.id).contract.state, 'ready')
  assert.deepEqual(listed.value.compositions.find(item => item.id === 'forecast').reviewTools, [{ service: 'weather', tool: 'get_asset' }])
  assert.deepEqual(listed.value.compositions.find(item => item.id === 'calendar').reviewTools, [])
  assert.equal((await publish('calendar', beforeIndependent)).ok, true)

  replies.renamed = true
  assert.equal((await accept(first.pendingDigest)).error.code, 'contract_conflict')
  const renamed = (await store.status([openapi.id])).get(openapi.id)
  const removal = await accept(renamed.pendingDigest)
  assert.equal(removal.ok, true, JSON.stringify(removal.error))
  assert.deepEqual(removal.value.drift, ['get_asset'])
  assert.equal((await observe()).state, 'ready')
  assert.equal((await publish('forecast')).error.code, 'spec_drift')
  await assert.rejects(() => assertContract('weather', 'get_asset'), /spec_drift/)
  await assertContract('weather', 'forecast_v2')

  replies.renamed = false
  const restored = await observe()
  assert.equal(restored.state, 'spec_drift')
  const results = await Promise.all([accept(restored.pendingDigest), accept(restored.pendingDigest)])
  assert.equal(results.filter(item => item.ok).length, 1)
  assert.equal(results.find(item => !item.ok).error.code, 'contract_conflict')
  assert.deepEqual((await observe()).drift, ['forecast_v2'])
  const preserved = await call('compositionTools', {})
  assert.equal(preserved.value.tools.find(tool => tool.name === 'calendar')._meta.harness.expectedImplementationDigest, beforeIndependent)
  const stale = await publish('forecast', beforeAffected)
  assert.equal(stale.error.code, 'conflict', JSON.stringify(stale))
  const afterAffected = await digest('forecast')
  assert.notEqual(afterAffected, beforeAffected)
  assert.equal((await publish('forecast', afterAffected)).ok, true)
  const tools = await call('compositionTools', {})
  assert.equal(tools.value.tools.find(tool => tool.name === 'forecast')._meta.harness.expectedImplementationDigest, afterAffected)
  assert.deepEqual(JSON.parse(await readFile(join(data, '.hep/state', 'artifacts', 'mcp-contracts', workspaceIdentity(data).id, baseline.lkgDigest + '.json'), 'utf8')), original)

  const { sql } = createRequire(new URL('../../../packages/tooling/hep-deploy/platform-support/plugin/package.json', import.meta.url))('kysely')
  const db = createStore(readDatabaseUrl(postgresFile))
  try {
    const { rows } = await sql`select actor, outcome, detail from hep.audit_events where action = 'mcp_contract_accepted'
      and object_id = ${listed.value.workspace_id + ':weather'} order by at`.execute(db)
    assert.deepEqual(rows.map(row => [row.actor, row.outcome, row.detail.verified, row.detail.removedTools, row.detail.workspaceId]), [
      ['owner', 'applied', renamed.pendingDigest, ['get_asset'], listed.value.workspace_id],
      ['owner', 'applied', restored.pendingDigest, ['forecast_v2'], listed.value.workspace_id],
    ])
  } finally { await db.destroy() }
})
test('MCP 合同 CLI 将目录和状态写入隔离 PostgreSQL，迟到结果不覆盖新状态', { skip: !postgresFile }, async t => {
  const { data, program, env } = isolatedWorkspace(t, 'hep-mcp-pg-')
  const { openapi, replies } = await fixture(t)
  const store = await openMcpContractStore(contractStoreProgram, data, mcpCatalogPolicy, postgresFile)
  await mkdir(join(program, 'packages/tooling/hep-deploy/platform-support', 'plugin'), { recursive: true })
  await symlink(fileURLToPath(new URL('../../../packages/tooling/hep-deploy/platform-support/plugin/node_modules', import.meta.url)), join(program, 'packages/tooling/hep-deploy/platform-support', 'plugin', 'node_modules'))
  await symlink(join(contractStoreProgram, 'packages/tooling/hep-deploy/platform-support', 'store'), join(program, 'packages/tooling/hep-deploy/platform-support', 'store'), 'dir')
  setEnvironment({ root: program, entries: ['HEP_DATABASE_URL_FILE=' + postgresFile] })
  await mkdir(join(data, 'mcp'))
  const configure = auth => writeFile(join(data, 'mcp', 'manager.json'), JSON.stringify({ schemaVersion: 2,
    publicationAuth: { bearerToken: 'a'.repeat(64) }, servers: [{ ...openapi, auth, tools: { mode: 'all', names: [] } }], groups: [] }))
  await configure({ type: 'none' })
  const command = new URL('../../../apps/cli/mcp.mts', import.meta.url).pathname
  const cli = () => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [command, 'probe', 'weather', '--data-root', data, '--json'], {
      env: { ...process.env, ...env }, cwd: program,
    })
    let output = ''
    child.stdout.on('data', chunk => { output += chunk })
    child.once('error', reject)
    child.once('close', code => { if (code) reject(new Error(output)); else resolve(JSON.parse(output).value[0]) })
  })
  const baseline = await cli()
  assert.equal(baseline.state, 'ready')
  const file = join(data, '.hep/state', 'artifacts', 'mcp-contracts', workspaceIdentity(data).id, baseline.lkgDigest + '.json')
  const previous = await readFile(file, 'utf8')
  replies.units = true
  const next = await cli()
  assert.equal(next.state, 'spec_drift')
  assert.equal(next.lkgDigest, baseline.lkgDigest)
  assert.deepEqual(next.drift, ['forecast'])
  assert.equal(await readFile(file, 'utf8'), previous)
  const old = { at: '2000-01-01T00:00:00.000Z', latencyMs: 1, error: 'unreachable', stage: 'transport' }
  assert.equal((await store.observe(contractService(openapi), old)).state, 'spec_drift')
  assert.equal((await store.status(['weather'])).get('weather').state, 'spec_drift')
  await store.recordToolCall('weather', 18, 'tool_error')
  const { sql } = createRequire(new URL('../../../packages/tooling/hep-deploy/platform-support/plugin/package.json', import.meta.url))('kysely')
  const db = createStore(readDatabaseUrl(postgresFile))
  try {
    const logs = await sql`select latency_ms, error_class from hep.contract_probes where stage = 'tool'`.execute(db)
    assert.deepEqual(logs.rows, [{ latency_ms: 18, error_class: 'tool_error' }])
    await sql`update hep.contract_probes set at = now() - interval '31 days' where stage = 'tool'`.execute(db)
    await store.pruneProbes()
    assert.equal((await sql`select id from hep.contract_probes where stage = 'tool'`.execute(db)).rows.length, 0)
    assert.equal(await readFile(file, 'utf8'), previous)
    replies.units = false
    const compatible = await cli()
    assert.equal(compatible.state, 'ready')
    assert.notEqual(compatible.lkgDigest, baseline.lkgDigest)
    const workspace = workspaceIdentity(data).id
    const changes = await sql`select detail from hep.audit_events where action = 'compatible_catalog_update'
      and object_id = ${workspace + ':weather'}`.execute(db)
    assert.deepEqual(changes.rows, [{ detail: { previous: baseline.lkgDigest, current: compatible.lkgDigest, workspaceId: workspace,
      changedTools: ['forecast'], differences: ['forecast · units 新增可选'] } }])
  } finally { await db.destroy() }
  replies.units = false
  replies.token = 'fixture-weather-key'
  let update
  const onNext = () => new Promise((resolve, reject) => {
    update = resolve
    wait(10000, undefined, { signal: t.signal }).then(() => reject(new Error('定时探测未更新'))).catch(() => {})
  })
  const first = onNext()
  const config = new McpConfigStore(platformMcpConfigurationScope(data, program), () => {})
  const monitor = startMcpContractMonitor(() => config.probeServers(), store, () => update(), () => assert.fail('定时探测失败'))
  t.after(() => monitor.stop())
  await first
  assert.equal((await store.status(['weather'])).get('weather').state, 'auth_failed')
  await configure({ type: 'openapiSecurity', credential: replies.token })
  const refreshed = onNext()
  monitor.refresh()
  await refreshed
  assert.equal((await store.status(['weather'])).get('weather').state, 'ready')
})

test('管理端保存天气服务凭据后自动探测并清除 401 授权失效', { skip: !postgresFile, timeout: 15000 }, async t => {
  const { root, data, program } = isolatedWorkspace(t, 'hep-mcp-save-probe-')
  bindPlatformEntry(data, 'http://127.0.0.1/hep/')
  const { openapi, replies } = await fixture(t)
  replies.operation = 'weather_credential_check'
  replies.token = 'fixture-weather-key'
  const outfile = await buildMcpHostFixture(root, peerRegistration + "\nexport * from '../../../../../packages/host/hep-mcp/src/index.ts'")
  const registryPackage = join(program, 'packages/host/hep-mcp')
  await mkdir(registryPackage, { recursive: true })
  await Promise.all([
    cp(new URL('../../../packages/host/hep-mcp/package.json', import.meta.url), join(registryPackage, 'package.json')),
    cp(new URL('../../../packages/host/hep-mcp/contracts/', import.meta.url), join(registryPackage, 'contracts'), { recursive: true }),
    symlink(join(root, 'node_modules'), join(program, 'node_modules'), 'dir'),
  ])

  await mkdir(join(data, 'config'))
  await writeFile(join(data, 'config/business-access.json'), JSON.stringify({ schemaVersion: 1, enabled: false, agents: [] }))
  await mkdir(join(data, 'mcp'))
  const configPath = join(data, 'mcp/manager.json')
  const seededConfig = JSON.stringify({ schemaVersion: 2,
    publicationAuth: { bearerToken: 'a'.repeat(64) }, groups: [], servers: [{ ...openapi,
      auth: { type: 'openapiSecurity', credential: 'fixture-expired' }, tools: { mode: 'all', names: [] } }] })
  await writeFile(configPath, seededConfig, { mode: 0o600 })
  const { source_digest: digest } = planMcpRegistryImport(data)
  await seedMcpPredecessors(data, program, postgresFile)
  const { archive } = await mcpCutoverBackup(data, postgresFile)
  await migrateMcpRegistry(data, postgresFile, digest, 'apply', { archive, program })
  await migrateMcpRegistry(data, postgresFile, digest, 'activate', { archive, program })
  await refreshMcpRegistry(data, postgresFile)
  setEnvironment({ root: program, entries: ['HEP_MCP_PG_ENABLED=true', 'HEP_DATABASE_URL_FILE=' + postgresFile] })

  const [{ Context }, { default: tools }, { default: prompt }, { default: projections }, { default: sessionData },
    manager, { createPlatformContext }] = await Promise.all([
    ...['cordis', 'dsh-tools', 'dsh-system-prompt', 'dsh-session-projection', 'dsh-session-data-persisted']
      .map(name => runtimeModule('@deepseek-ai/' + name)),
    import(outfile),
    import('../../../packages/host/hep-context/lib/index.js'),
  ])
  const ctx = new Context(), probes = new EventEmitter()
  const nextProbe = message => once(probes, 'observed', { signal: AbortSignal.timeout(5000) }).catch(cause => {
    throw new Error(message, { cause })
  })
  const previous = { HEP_ROOT: process.env.HEP_ROOT, HARNESS_PROGRAM_ROOT: process.env.HARNESS_PROGRAM_ROOT, HARNESS_ASSET_ROOT: process.env.HARNESS_ASSET_ROOT }
  let route
  process.env.HEP_ROOT = program
  process.env.HARNESS_PROGRAM_ROOT = program
  process.env.HARNESS_ASSET_ROOT = data
  const persistence = await createPlatformPersistence(() => ({ dataRoot: data, programRoot: program }))
  try {
    assert.ok(persistence.service.mcpContracts(mcpCatalogPolicy), '隔离工作区应装载 PostgreSQL MCP 合同服务')
    await ctx.plugin({ name: 'fixture-mcp-management-services', apply(inner) {
      inner.provide('platformContext', createPlatformContext(data))
      inner.provide('platformPersistence', persistence.service)
      inner.provide('agents', {})
      inner.provide('webServer', { register: () => () => {} })
      inner.provide('connection', { fetch: { register: () => {} }, requestRejection: () => undefined })
      inner.provide('platformWeb', { assetRoot: data, notify(domains) {
        // 保存处理器会发出另一个界面通知。这里只等待真实探测通知。
        if (domains.length === 1 && domains[0] === 'mcp') probes.emit('observed')
      }, degraded(channel, reason) {
        probes.emit('error', new Error(channel + ' ' + reason))
      }, register(_ctx, channel, handler) { if (channel === 'mcp') route = handler } })
    } })
    await ctx.plugin(sessionData)
    await ctx.plugin(projections)
    await ctx.plugin(prompt)
    await ctx.plugin(tools)
    const mounted = ctx.plugin(manager, {})
    await Promise.all([nextProbe('未收到初始 MCP 合同探测通知'), mounted.then(() => {
      assert.equal(mounted.state, 2, 'MCP 插件应完成原生加载')
      assert.equal(typeof route, 'function', 'MCP 插件应注册管理路由')
    })])
    const owner = authenticatedOwner(manager.registerAuthenticatedUser, t.signal)
    const call = (endpoint, payload) => route(endpoint, payload, AbortSignal.timeout(5000), owner)
    const status = async () => {
      const result = await call('list', {})
      assert.equal(result.ok, true, JSON.stringify(result.error))
      return result.value.connections.find(item => item.id === openapi.id)?.contract?.state
    }
    assert.equal(await status(), 'auth_failed')
    const configuration = await call('configuration', {})
    assert.equal(configuration.ok, true, JSON.stringify(configuration.error))
    const [, saved] = await Promise.all([nextProbe('保存凭据后未自动探测 MCP 合同'), call('saveConfiguration', { revision: configuration.value.revision,
      ops: [{ op: 'set', path: ['servers', '0', 'apiKey'], value: replies.token }] }).then(result => {
      assert.equal(result.ok, true, JSON.stringify(result.error))
      return result
    })])
    assert.notEqual(saved.value.revision, configuration.value.revision)
    assert.equal(await status(), 'ready')
    assert.equal(await readFile(configPath, 'utf8'), seededConfig, '原文件不承担凭据保存')
  } finally {
    await ctx.fiber.dispose()
    await persistence.close()
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})

test('相同 MCP 目录按工作区独立登记，继续读取且保留老路径制品', { skip: !postgresFile }, async t => {
  const { data: first } = isolatedWorkspace(t, 'hep-mcp-catalog-first-')
  const { data: second } = isolatedWorkspace(t, 'hep-mcp-catalog-second-')
  const [one, two] = await Promise.all([first, second].map(data => openMcpContractStore(contractStoreProgram, data, mcpCatalogPolicy, postgresFile)))
  const service = { id: 'shared-weather', kind: 'mcp', url: 'http://127.0.0.1/shared-weather', authKind: 'anonymous' }
  const catalog = mcpContract([{ name: 'shared_weather', description: '固定天气状态',
    inputSchema: { type: 'object', properties: { city: { type: 'string' } } } }], '2025-06-18')
  const observed = { at: '2026-11-23T00:00:00.000Z', latencyMs: 1, catalog }
  const saved = await one.observe(service, observed)
  const digest = saved.lkgDigest
  assert.match(digest, /^[a-f0-9]{64}$/)
  assert.equal((await two.observe(service, observed)).lkgDigest, digest)
  const paths = [first, second].map(data => {
    const workspace = workspaceIdentity(data)
    const relative = join('mcp-contracts', workspace.id, digest + '.json')
    return { id: workspace.id + ':mcp:' + digest, relative, absolute: join(data, '.hep/state', 'artifacts', relative) }
  })
  const [original, peer] = paths
  const bytes = await readFile(original.absolute)
  assert.deepEqual(await readFile(peer.absolute), bytes)
  await Promise.all(Array.from({ length: 8 }, async (_, index) => {
    const store = index % 2 === 0 ? one : two
    const [statuses, catalogs, retained] = await Promise.all([
      store.status([service.id]), store.catalogs([service.id]), store.retainedCatalog(service.id, digest),
    ])
    assert.equal(statuses.get(service.id)?.lkgDigest, digest)
    assert.deepEqual(catalogs.get(service.id), catalog)
    assert.deepEqual(retained, catalog)
  }))

  const { sql } = createRequire(new URL('../../../packages/tooling/hep-deploy/platform-support/plugin/package.json', import.meta.url))('kysely')
  const db = createStore(readDatabaseUrl(postgresFile))
  try {
    const registration = async artifactId => (await sql`select id, sha256, rel_path from hep.artifacts where id = ${artifactId}`.execute(db)).rows[0]
    for (const path of paths) assert.deepEqual(await registration(path.id), { id: path.id, sha256: digest, rel_path: path.relative })
    const oldRelative = join('mcp-contracts', digest + '.json')
    const oldFile = join(first, '.hep/state', 'artifacts', oldRelative)
    await rename(original.absolute, oldFile)
    await sql`update hep.artifacts set rel_path = ${oldRelative} where id = ${original.id}`.execute(db)
    assert.deepEqual(await one.retainedCatalog(service.id, digest), catalog)

    await writeFile(original.absolute, '{}')
    await assert.rejects(() => one.retainedCatalog(service.id, digest), /目录校验失败/)
    await unlink(original.absolute)
    await symlink(oldFile, original.absolute)
    await assert.rejects(() => one.retainedCatalog(service.id, digest), { code: 'ELOOP' })
    await unlink(original.absolute)
    await rmdir(dirname(original.absolute))
    await symlink(dirname(peer.absolute), dirname(original.absolute))
    await assert.rejects(() => one.retainedCatalog(service.id, digest), /非目录或符号链接/)
    const alias = { ...service, id: 'same-workspace-weather' }
    await assert.rejects(() => one.observe(alias, observed), /非目录或符号链接/)
    await unlink(dirname(original.absolute))

    assert.equal((await one.observe(alias, observed)).lkgDigest, digest)
    assert.deepEqual(await registration(original.id), { id: original.id, sha256: digest, rel_path: original.relative })
    assert.deepEqual(await readFile(oldFile), bytes)
    assert.deepEqual(await readFile(original.absolute), bytes)
    assert.deepEqual(await readFile(peer.absolute), bytes)

    await unlink(oldFile)
    await unlink(original.absolute)
    const later = { ...observed, at: '2026-11-24T00:00:00.000Z' }
    const changed = mcpContract([{ name: 'different_weather', inputSchema: { type: 'object' } }], '2025-06-18')
    await assert.rejects(() => one.observe(service, { ...later, catalog: changed }), { code: 'ENOENT' })
    assert.equal((await one.observe(service, later)).lkgDigest, digest)
    assert.deepEqual(await one.retainedCatalog(service.id, digest), catalog)
    assert.deepEqual(await registration(original.id), { id: original.id, sha256: digest, rel_path: original.relative })
  } finally { await db.destroy() }
})
