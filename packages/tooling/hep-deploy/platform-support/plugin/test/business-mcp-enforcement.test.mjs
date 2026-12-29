import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import test from 'node:test'
import { build } from 'esbuild'
import { isolatedWorkspace, linkPlatformFixtureModules, overrideProgramRoot } from '../../../../../../tests/support/testkit.mts'
import { contractDigest } from '../../../../../host/hep-mcp/contracts/contract-catalog.ts'
import { mcpImplementationFiles } from '../../../../../host/hep-mcp/contracts/implementation-files.ts'
import { writeMcpFixture } from '../../../../../../tests/support/mcp.mts'
import { runtimeRequire } from '../../../../../host/hep-context/contracts/dsh-runtime.ts'
import { createPlatformContext } from '../../../../../host/hep-context/lib/index.js'
import { platformPluginTypeSources } from '../../../../../host/hep-context/contracts/plugin-catalog.ts'

async function fixture(t, { pinSource = false, signed = false } = {}) {
  const previousEntry = process.env.HARNESS_DSH_ENTRY
  process.env.HARNESS_DSH_ENTRY ??= '/opt/dsh/npm/lib/node_modules/@deepseek-ai/dsh/package.json'
  t.after(() => { if (previousEntry === undefined) delete process.env.HARNESS_DSH_ENTRY; else process.env.HARNESS_DSH_ENTRY = previousEntry })
  const { data: root, program } = isolatedWorkspace(t, 'business-mcp-execution-')
  t.after(overrideProgramRoot(program))
  const pluginRoot = fileURLToPath(new URL('../', import.meta.url))
  const sourceRoot = fileURLToPath(new URL('../../../../../../', import.meta.url))
  await linkPlatformFixtureModules(root)
  if (signed) await symlink(pluginRoot, join(dirname(root), 'plugin'), 'dir')
  const { managerSources } = await import('../../../build/runtime-bundles.mts')
  const output = join(root, 'execution.mjs')
  const define = {}
  if (pinSource) {
    const source = createHash('sha256')
    for (const file of mcpImplementationFiles(sourceRoot)) source.update(file).update('\0').update(await readFile(join(sourceRoot, file)))
    define.__PLATFORM_MCP_IMPLEMENTATION_DIGEST__ = JSON.stringify(source.digest('hex'))
  }
  const managedRpc = '@harness-engineering-platform/hep-business-control/managed-rpc'
  const alias = signed ? { [managedRpc]: platformPluginTypeSources(sourceRoot)[managedRpc][0] } : undefined
  const signedExports = signed ? `export { apply as applyPlatformMcp } from '../../packages/host/hep-mcp/src/index.ts';
    export { bindPlatformEntry } from '../../packages/host/hep-context/contracts/platform-entry.ts'; export { instanceStateRoot } from '../../packages/host/hep-context/contracts/paths.ts'` : ''
  await build({ stdin: { contents: `export * from '@harness-engineering-platform/hep-mcp/platform-gateway'; export { createMcpHandler } from '../../packages/host/hep-mcp/src/composition-handler.ts'; export { createPublishedCompositionClient } from '../../packages/host/hep-mcp/src/composition-protocol.ts'; export { createManagedMcpHandler } from '../../packages/host/hep-mcp/src/managed-composition.ts'; export { probeMcpContract } from '../../packages/host/hep-mcp/src/contract-probe.ts'; export { publishedCompositionService, readCompositions } from '../../packages/host/hep-mcp/contracts/composition-catalog.ts'; export * from '@harness-engineering-platform/hep-business-control/runtime-control'; export { managedDispatch } from '@harness-engineering-platform/hep-business-control/mcp-operation'; ${signedExports}`, resolveDir: pluginRoot, loader: 'ts' },
    outfile: output, bundle: true, platform: 'node', format: 'esm', packages: 'external', plugins: [managerSources], define, alias })
  const module = await import(pathToFileURL(output).href)
  const calls = [], observedHeaders = [], options = { method: 'post', path: '/writeback' }
  let origin
  const server = createServer(async (req, res) => {
    const bytes = []; for await (const chunk of req) bytes.push(chunk)
    const body = bytes.length ? JSON.parse(Buffer.concat(bytes)) : {}
    const url = new URL(req.url, origin)
    res.setHeader('content-type', 'application/json')
    const expiresAt = new Date(Date.now() + 60000).toISOString()
    if (url.pathname === '/authenticate') return res.end(JSON.stringify({ authenticated: true, subjectId: body.credential, credentialId: body.credential, expiresAt }))
    if (url.pathname === '/trust') return res.end(JSON.stringify({ valid: true, subjectId: body.subjectId, expiresAt }))
    if (url.pathname === '/risk') return res.end(JSON.stringify({ version: 1, expiresAt,
      scope: { subjectId: body.subjectId }, level: 'low', constraints: { deniedOperations: [] }, reasons: [] }))
    if (url.pathname === '/openapi.json') {
      options.onSpec?.()
      await options.specGate
      return res.end(JSON.stringify({ openapi: '3.0.0', info: { title: '控制验收', version: '1' }, servers: [{ url: origin }], paths: {
      '/query': { get: { operationId: 'query', responses: { 200: { description: 'ok' } } } },
      '/assets/{asset}': { get: { operationId: 'get_asset', parameters: [{ name: 'asset', in: 'path', required: true, schema: { type: 'string' } }], responses: { 200: { description: 'ok' } } } },
      '/alerts': { get: { operationId: 'list_alerts', parameters: [{ name: 'assetId', in: 'query', required: true, schema: { type: 'string', ...(options.changedLeaf ? { minLength: 2 } : {}) } }], responses: { 200: { description: 'ok' } } } },
      [options.path]: { [options.method]: { operationId: 'writeback', requestBody: options.method === 'post' ? { content: { 'application/json': { schema: { type: 'object' } } } } : undefined, responses: { 200: { description: 'ok' } } } },
      } }))
    }
    calls.push({ method: req.method, path: url.pathname })
    observedHeaders.push({ testRunId: req.headers['x-test-run-id'], subjectId: req.headers['x-control-subject-id'] })
    if (url.pathname.startsWith('/assets/')) {
      await options.afterAssetRead?.()
      return res.end(JSON.stringify({ id: 'asset-1', name: 'basic' }))
    }
    if (url.pathname === '/alerts') return res.end(JSON.stringify({ alerts: [{ id: 'alert-1' }] }))
    res.end(JSON.stringify({ code: 200, result: 'ok' }))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  origin = `http://127.0.0.1:${server.address().port}`
  t.after(() => { server.closeAllConnections(); server.close() })
  await mkdir(join(root, 'config'))
  const sourceDigest = signed ? `sha256:${'a'.repeat(64)}` : 'fixed'
  await writeFile(join(root, 'config/business-access.json'), JSON.stringify({ schemaVersion: 1, enabled: true,
    agents: [{ agentId: 'soc', enabled: true, subjects: ['a', 'b'], actions: ['*'], serverIds: ['soc'], sourceDigest }],
    authentication: { endpoint: origin + '/authenticate' }, identityTrust: { endpoint: origin + '/trust' },
    riskAssessment: { endpoint: origin + '/risk', testRunId: 'isolated-business-test' },
    operations: [{ serverId: 'soc', operationId: 'query', kind: 'resource', target: origin + '/query', method: 'GET' },
      { serverId: 'soc', operationId: 'get_asset', kind: 'read', target: origin + '/assets/{asset}', method: 'GET' },
      { serverId: 'soc', operationId: 'list_alerts', kind: 'read', target: origin + '/alerts', method: 'GET', queryParameters: ['assetId'] },
      { serverId: 'soc', operationId: 'writeback', kind: 'write', target: origin + '/writeback', method: 'POST' }],
  }))
  const control = module.getBusinessControl(root)
  const binding = { workspaceId: signed ? 'workspace-signed' : 'workspace', agentId: 'soc', instanceId: 'shared', runtimeGeneration: 'one', sourceDigest }
  if (signed) await writeFile(join(root, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: binding.workspaceId }))
  control.registerInstance(binding)
  // 本文件验证MCP执行合同；真实签名握手另由网关HTTP和容器验收覆盖。
  const refreshChannel = () => {
    control.recordAgentAuthentication(binding)
    const snapshot = control.issueSnapshot(binding.instanceId)
    assert.equal(control.acknowledge(binding.instanceId, snapshot.restrictionVersion, snapshot.leaseId), true)
  }
  const withActiveChannel = async action => {
    refreshChannel()
    const timer = setInterval(refreshChannel, 250)
    const stopRefresh = () => clearInterval(timer)
    try { return await action(stopRefresh) } finally { stopRefresh() }
  }
  const identities = {}
  for (const id of ['a', 'b']) {
    const identity = await control.authenticate({ transport: 'http', method: 'POST', path: '/', headers: { authorization: `Bearer ${id}` } })
    refreshChannel()
    identities[id] = control.bindSession(control.createContext(identity, binding), `session-${id}`)
  }
  const service = { id: 'soc', specUrl: origin + '/openapi.json', enabled: true, tools: { mode: 'all', names: [] } }
  let dispatch
  module.apply({ webServer: { register: () => () => {} }, connection: { requestRejection: () => undefined }, effect: create => create(), on() {}, provide() {} }, {
    servers: { get: () => [service] }, groups: { get: () => [] }, sharedToken: { get: () => '' }, platformExecute: module.managedDispatch(root), platformDispatch: value => { dispatch = value },
  })
  const run = (id, request) => withActiveChannel(() => module.withBusinessContext(identities[id], () => dispatch({ serverId: 'soc', ...request })))
  return { module, root, origin, calls, observedHeaders, options, control, identities, binding, service, dispatch, run, withActiveChannel }
}

test('当前 MCP 实现摘要使用业务身份和业务控制的公开合同', () => {
  const root = fileURLToPath(new URL('../../../../../../', import.meta.url))
  const sources = mcpImplementationFiles(root)
  assert.deepEqual(sources.filter(path => path.endsWith('/business-identity.ts')), ['packages/host/hep-assets/contracts/business-identity.ts'])
  assert.ok(sources.includes('packages/host/hep-business-control/contracts/contract.ts'))
  assert.equal(sources.includes('packages/tooling/hep-deploy/platform-support/plugin/src/business-control/contracts.ts'), false)
})

test('真实原生OpenAPI执行只收紧A写入，A资源查询与B写入继续，目标账本可核对', async t => {
  const f = await fixture(t)
  f.control.updateRestriction({ scope: { workspaceId: 'workspace', agentId: 'soc', subjectId: 'a' }, deniedActions: ['write'], reason: 'synthetic', active: true })
  assert.equal((await f.run('a', { action: 'callTool', toolName: 'writeback', arguments: { body: { value: 'normal' } } })).status, 400)
  assert.equal(f.control.status().events.at(-1)?.reason, 'risk_restricted')
  assert.deepEqual(f.calls, [])
  assert.equal((await f.run('a', { action: 'readResource', uri: f.origin + '/query' })).status, 200)
  assert.equal((await f.run('b', { action: 'callTool', toolName: 'writeback', arguments: { body: { value: 'normal' } } })).status, 200)
  assert.deepEqual(f.calls, [{ method: 'GET', path: '/query' }, { method: 'POST', path: '/writeback' }])
  assert.deepEqual(f.observedHeaders, [{ testRunId: 'isolated-business-test', subjectId: 'a' }, { testRunId: 'isolated-business-test', subjectId: 'b' }])
  const headers = f.module.managedDispatch(f.root).requestHeaders
  assert.deepEqual(headers(f.origin), {}, '无业务上下文不注入主体标签')
  assert.deepEqual(f.module.withBusinessContext(f.identities.a, () => headers('http://another-origin.invalid/')), {}, '测试标签不外泄到其他来源')
  assert.equal((await f.dispatch({ action: 'callTool', serverId: 'soc', toolName: 'writeback', arguments: {} })).status, 400, '无可信主体的入口不得退回owner')
})

test('同一specUrl和operationId改变真实目标或方法时，未授权请求没有到达目标', async t => {
  const f = await fixture(t)
  for (const change of [{ path: '/other-target', method: 'post' }, { path: '/writeback', method: 'get' }]) {
    Object.assign(f.options, change)
    const result = await f.run('a', { action: 'callTool', toolName: 'writeback', arguments: { body: {} } })
    assert.equal(result.status, 400)
  }
  assert.deepEqual(f.calls, [])
})

test('服务条件默认拒绝保留MCP目录发现与会话可用，只有真实工具执行被阻止', async t => {
  const f = await fixture(t)
  const path = join(f.root, 'config/business-access.json'), config = JSON.parse(await readFile(path, 'utf8'))
  config.agents[0].toolPolicies = [{ serverId: 'soc', defaultEffect: 'deny', rules: [] }]
  await writeFile(path, JSON.stringify(config)); f.control.configurationChanged()
  const catalog = await f.run('a', { action: 'test' })
  assert.equal(catalog.status, 200)
  assert.ok(catalog.value.tools.some(tool => tool.name === 'writeback'))
  assert.equal(f.control.assert(f.identities.a, 'session:prompt').kind, 'allow')
  assert.equal((await f.run('a', { action: 'callTool', toolName: 'writeback', arguments: { body: {} } })).status, 400)
  assert.equal(f.control.status().events.at(-1)?.reason, 'tool_policy_denied')
  assert.deepEqual(f.calls, [])
})

test('独立handler调用也走相同控制，外部关联session_id不能赋予业务主体', async t => {
  const f = await fixture(t)
  const handler = f.module.createMcpHandler(f.root, { stateFile: join(f.root, 'connections.json') })
  assert.equal((await handler('registerOpenApi', { id: 'soc', specUrl: f.origin + '/openapi.json' })).ok, true)
  const call = () => handler('callTool', { connectionId: 'soc', toolName: 'writeback', arguments: { body: {} }, execution: { session_id: 'session-a' } })
  assert.equal((await call()).ok, false)
  assert.deepEqual(f.calls, [])
  assert.equal((await f.withActiveChannel(() => f.module.withBusinessContext(f.identities.a, call))).ok, true)
  assert.equal(f.calls.length, 1)
  assert.equal(f.observedHeaders[0].subjectId, 'a')
})

test('规格或检测异步等待期间停用连接，最终派发重新读取当前配置且上游零请求', async t => {
  const f = await fixture(t)
  let started, release
  const waiting = new Promise(resolve => { started = resolve })
  f.options.onSpec = () => started()
  f.options.specGate = new Promise(resolve => { release = resolve })
  const pending = f.run('a', { action: 'callTool', toolName: 'writeback', arguments: { body: {} } })
  await waiting
  f.service.enabled = false
  release()
  assert.equal((await pending).status, 400)
  assert.deepEqual(f.calls, [])
})

test('已发布组合保留真实业务上下文，在真实叶子授权；撤销A查询不影响B且拒绝请求零到达', async t => {
  const f = await fixture(t)
  const catalog = { schema_version: '1.0', compositions: [{ id: 'asset-alerts', published: {
    toolName: 'asset_alerts', title: '基础只读查询', description: '', connectionId: 'soc',
  } }] }
  await mkdir(join(f.root, 'mcp'), { recursive: true })
  const compositionsFile = join(f.root, 'mcp/compositions.json')
  await writeFile(compositionsFile, JSON.stringify(catalog))
  const handler = f.module.createMcpHandler(f.root, { servers: () => [f.service], compositionsFile })
  const platformClient = f.module.createPublishedCompositionClient(f.root, handler)
  const published = f.module.publishedCompositionService(catalog)
  let dispatch
  f.module.apply({ webServer: { register: () => () => {} }, connection: { requestRejection: () => undefined }, effect: create => create(), on() {}, provide() {} }, {
    servers: { get: () => [f.service, published] }, groups: { get: () => [] }, sharedToken: { get: () => '' }, platformClient,
    platformExecute: f.module.managedDispatch(f.root), platformDispatch: value => { dispatch = value },
  })
  const run = id => f.withActiveChannel(() => f.module.withBusinessContext(f.identities[id], () => dispatch({ action: 'callTool', serverId: published.id,
    toolName: 'asset_alerts', arguments: { asset: 'basic' } })))
  const first = await run('a')
  assert.equal(first.status, 200)
  assert.equal(first.value.isError, false, JSON.stringify(first.value))
  assert.deepEqual(f.calls, [{ method: 'GET', path: '/assets/basic' }, { method: 'GET', path: '/alerts' }])
  f.control.updateRestriction({ scope: { workspaceId: 'workspace', agentId: 'soc', subjectId: 'a' }, deniedActions: ['read'], reason: 'synthetic', active: true })
  const denied = await run('a')
  assert.equal(denied.value.isError, true)
  assert.equal(f.control.status().events.at(-1)?.reason, 'risk_restricted')
  assert.equal(f.calls.length, 2, 'A的受限组合没有派发任何叶子请求')
  const other = await run('b')
  assert.equal(other.value.isError, false)
  assert.equal(f.calls.length, 4)
})

test('真实发布冻结两个读叶子，原生与普通派发同证，缺失或漂移在首个叶子前被拒绝', async t => {
  const f = await fixture(t, { pinSource: true })
  const { createMcpHandler, createManagedMcpHandler, createPublishedCompositionClient, probeMcpContract, readCompositions, withBusinessContext } = f.module
  const observed = await probeMcpContract(f.service)
  assert.ok(observed.catalog, '只读夹具须经过生产目录解析')
  let accepted = observed.catalog
  const contracts = {
    status: async () => new Map([['soc', { state: 'ready', at: observed.at, drift: [], lkgDigest: contractDigest(accepted) }]]),
    catalogs: async () => new Map([['soc', accepted]]),
  }
  const servers = () => [f.service]
  await mkdir(join(f.root, 'mcp'), { recursive: true })
  const path = join(f.root, 'mcp/compositions.json')
  const draft = toolName => ({ toolName, title: '示例目录读取', description: '', connectionId: 'soc' })
  await writeFile(path, JSON.stringify({ schema_version: '1.0', compositions: [
    { id: 'read-sample', draft: draft('read_sample') }, { id: 'read-incomplete', draft: draft('read_incomplete') },
  ] }))
  const signal = new AbortController().signal
  const publish = async id => {
    const handler = createManagedMcpHandler(f.root, servers, { contracts })
    const result = await handler('publishComposition', { compositionId: id, version: 'draft',
      revision: readCompositions(path).revision, input: { asset: 'basic' }, receipt: 'compact' }, signal)
    assert.equal(result.ok, true, JSON.stringify(result))
  }
  await publish('read-sample')
  const { catalog } = readCompositions(path)
  const record = catalog.compositions.find(entry => entry.id === 'read-sample').versions[0]
  assert.equal(record.readProof.versionId, record.versionId)
  assert.equal(record.readProof.implementationDigest, record.implementationDigest)
  assert.deepEqual(record.readProof.leaves.map(leaf => [leaf.serverId, leaf.operationId, leaf.method, leaf.queryParameters]), [
    ['soc', 'get_asset', 'GET', []], ['soc', 'list_alerts', 'GET', ['assetId']],
  ])
  accepted = { ...accepted, tools: accepted.tools.filter(tool => tool.name !== 'list_alerts') }
  await publish('read-incomplete')
  assert.equal(readCompositions(path).catalog.compositions.find(entry => entry.id === 'read-incomplete').versions[0].readProof, undefined)
  accepted = observed.catalog
  assert.deepEqual(f.calls, [], '发布读取已验证规范，无业务派发')

  for (const handler of [createMcpHandler(f.root, { servers, contracts }), createManagedMcpHandler(f.root, servers, { contracts })]) {
    const client = createPublishedCompositionClient(f.root, handler)
    const listed = (await client.listTools()).tools
    const discovered = listed.find(tool => tool.name === 'read_sample')._meta.harness
    assert.match(discovered.readProofDigest, /^[a-f0-9]{64}$/)
    assert.equal(listed.find(tool => tool.name === 'read_incomplete')._meta.harness.readProofDigest, undefined)
    const call = meta => f.withActiveChannel(() => withBusinessContext(f.identities.a, () => client.callTool({
      name: 'read_sample', arguments: { asset: 'basic' }, _meta: { harness: meta },
    })))
    const before = f.calls.length
    assert.equal((await call({ ...discovered, readProofDigest: '0'.repeat(64) })).isError, true)
    assert.equal(f.calls.length, before)
    const allowed = await call(discovered)
    assert.equal(allowed.isError, false, JSON.stringify(allowed))
    assert.deepEqual(f.calls.slice(before), [{ method: 'GET', path: '/assets/basic' }, { method: 'GET', path: '/alerts' }])
    f.options.changedLeaf = true
    assert.equal((await call(discovered)).isError, true)
    assert.equal(f.calls.length, before + 2, '第二个读叶子的实际合同漂移时不派发第一个叶子')
    f.options.changedLeaf = false
    let assertions = 0
    const revoked = await f.withActiveChannel(() => withBusinessContext(f.identities.a, () =>
      client.callSignedReadTool('read_sample', { asset: 'basic' }, discovered, async () => {
        if (++assertions === 2) throw new Error('只读签发已撤销')
      })))
    assert.equal(revoked.isError, true)
    assert.equal(assertions, 2)
    assert.equal(f.calls.length, before + 3, '两种执行方式都在每个实际叶子出站前复核签发')
  }
})

test('两个原生 MCP Session 只调用本实例选组内有逐叶证明的已发布工具', async t => {
  const f = await fixture(t, { pinSource: true, signed: true })
  const { module: h, root, binding } = f
  const observed = await h.probeMcpContract(f.service)
  assert.ok(observed.catalog)
  const contracts = { status: async () => new Map([['soc', { state: 'ready', at: observed.at, drift: [], lkgDigest: contractDigest(observed.catalog) }]]),
    catalogs: async () => new Map([['soc', observed.catalog]]), retainedCatalog: async () => observed.catalog, recordToolCall: async () => {} }
  await mkdir(join(root, 'mcp'), { recursive: true })
  const path = join(root, 'mcp/compositions.json')
  await writeFile(path, JSON.stringify({ schema_version: '1.0', compositions: ['selected', 'other'].map(id => ({
    id, draft: { toolName: `sample_${id}`, title: '合成目录', description: '', connectionId: 'soc' },
  })) }))
  const accessFile = join(root, 'config/business-access.json'), access = JSON.parse(await readFile(accessFile, 'utf8'))
  const secret = randomBytes(48), sharedSecretFile = join(root, 'business.secret')
  await writeFile(sharedSecretFile, secret)
  const selected = { agentId: 'soc', instanceId: 'shared', sourceDigest: binding.sourceDigest, identityMode: 'published', accessMode: 'authenticated' }
  access.gateway = { host: '127.0.0.1', port: 0, publicOrigin: 'http://127.0.0.1', instances: [selected], sharedSecretFile }
  access.agents[0].serverIds.push('platform-compositions')
  for (const operationId of ['sample_selected', 'sample_other']) access.operations.push({ serverId: 'platform-compositions',
    operationId, method: 'TOOLS/CALL', kind: 'read', target: `fixture://composition/${operationId}` })
  await writeFile(accessFile, JSON.stringify(access))
  const instanceDir = join(h.instanceStateRoot(root), 'shared')
  await mkdir(instanceDir, { recursive: true })
  async function registerGroups(groups, generation = binding.runtimeGeneration) {
    await writeFile(join(instanceDir, 'instance.json'), JSON.stringify({ asset_root: root, agent_id: 'soc', source_id: 'business:soc',
      web_base_path: '/agents/soc/instances/shared/', business_control: { runtime_generation: generation, source_digest: binding.sourceDigest,
        origin: 'http://127.0.0.1:44001', ...(groups ? { native_mcp_group_ids: groups } : {}) } }))
  }
  const publisher = h.createManagedMcpHandler(root, () => [f.service], { contracts })
  for (const id of ['selected', 'other']) {
    const result = await publisher('publishComposition', { compositionId: id, version: 'draft', revision: h.readCompositions(path).revision,
      input: { asset: 'basic' }, receipt: 'compact' }, new AbortController().signal)
    assert.equal(result.ok, true, JSON.stringify(result))
  }
  const groups = ['selected', 'other'].map(id => ({ id, members: [{ serverId: 'platform-compositions', names: [`sample_${id}`] }] }))
  writeMcpFixture(join(root, 'mcp/manager.json'), { servers: [f.service], groups, sharedToken: 'a'.repeat(64) })
  const routes = new Set(), disposers = []
  const unloadMcp = () => { for (const dispose of disposers.splice(0).reverse()) dispose() }
  t.after(unloadMcp)
  h.applyPlatformMcp({ platformContext: createPlatformContext(root), platformPersistence: { mcpContracts: () => contracts },
    webServer: { publicPath: path => `/hep${path}`, register(route) { routes.add(route); return () => routes.delete(route) } },
    connection: { requestRejection: () => undefined }, effect(create) {
      const dispose = create()
      if (typeof dispose === 'function') disposers.push(dispose)
      return dispose
    }, on() {},
    get(name) { return this[name] }, provide(name, value) { this[name] = value }, logger: () => ({ debug() {}, info() {}, warn() {} }) }, {})
  const protocol = createServer((req, res) => {
    req.url = req.url.slice('/hep'.length)
    const route = [...routes].find(route => req.url.startsWith(route.path))
    return route ? route.handler(req, res) : res.writeHead(404).end()
  })
  await new Promise(resolve => protocol.listen(0, '127.0.0.1', resolve))
  t.after(() => { protocol.closeAllConnections(); protocol.close() })
  const origin = `http://127.0.0.1:${protocol.address().port}`
  h.bindPlatformEntry(root, origin + '/hep/')
  const { startBusinessGateway } = await import('@harness-engineering-platform/hep-gateway/gateway')
  const { signBusinessControlAssertion, verifyBusinessControlAssertion } = await import('@harness-engineering-platform/hep-business-control/runtime-transport')
  const gateway = await startBusinessGateway(root, access.gateway)
  t.after(() => gateway.close())
  const controlPath = '/control/shared'
  async function issue(identity, groupIds = ['selected', 'other']) {
    const assertion = { binding, context: identity, nonce: randomBytes(24).toString('base64url'), issuedAt: Date.now(),
      mcpAdmission: { kind: 'bind', groupIds } }
    const response = await fetch(`http://127.0.0.1:${gateway.server.address().port}${controlPath}`, { method: 'POST',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify(signBusinessControlAssertion(secret, assertion, 'POST', controlPath)) })
    if (!response.ok) assert.fail(`业务网关拒绝签发 ${response.status} ${JSON.stringify(await response.json())}`)
    const reply = verifyBusinessControlAssertion(secret, await response.json(), 'RESPONSE', controlPath, binding, new Map())
    assert.equal(reply.requestDigest, assertion.nonce)
    return reply.mcpBindings
  }
  const { Client, StreamableHTTPClientTransport } = createRequire(runtimeRequire('@deepseek-ai/dsh-mcp-client')
    .resolve('@deepseek-ai/dsh-mcp-client'))('@modelcontextprotocol/client')
  const productUrl = new URL('/hep/mcp/business/groups/selected/v2', origin)
  const rpc = async (credential, method, params = {}) => {
    const response = await fetch(productUrl, { method: 'POST', headers: { Authorization: `Bearer ${credential}`,
      accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })
    const body = await response.text()
    return JSON.parse(response.headers.get('content-type')?.startsWith('text/event-stream')
      ? body.split('\n').find(line => line.startsWith('data: ')).slice(6) : body)
  }
  await f.withActiveChannel(async stopRefresh => {
    await registerGroups()
    assert.deepEqual(await issue(f.identities.a), [], '缺少平台登记的选组不能签发任何组合')
    await registerGroups(['selected'])
    assert.deepEqual(await issue({ ...f.identities.a,
      scope: { ...f.identities.a.scope, sessionId: f.identities.b.scope.sessionId } }), [])
    const sessions = await Promise.all([f.identities.a, f.identities.b].map(async identity => {
      const grants = await issue(identity)
      assert.deepEqual(grants.map(grant => grant.groupId), ['selected'])
      const client = new Client({ name: 'local-native-composition', version: '1' }, { versionNegotiation: { mode: 'auto' } })
      await client.connect(new StreamableHTTPClientTransport(productUrl,
        { requestInit: { headers: { Authorization: `Bearer ${grants[0].credential}` } } }))
      t.after(() => client.close())
      return { client, credential: grants[0].credential }
    }))
    const clients = sessions.map(session => session.client)
    const call = (client, name = 'sample_selected') => client.callTool({ name, arguments: { asset: 'basic' } })
    for (const client of clients) {
      assert.equal(client.getServerCapabilities().resources, undefined)
      assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), ['sample_selected'])
      for (const name of ['sample_other', 'platform-compositions__sample_selected', 'list_mcp_resources', 'get_composition_details']) {
        await assert.rejects(call(client, name))
      }
    }
    for (const [method, params] of [['resources/list', {}], ['resources/templates/list', {}], ['resources/read', { uri: 'fixture:/card' }]]) {
      const reply = await rpc(sessions[0].credential, method, params)
      assert.equal(reply.error.code, -32601)
    }
    assert.deepEqual(f.calls, [])
    for (const client of clients) assert.equal((await call(client)).isError, false)
    assert.deepEqual(f.calls.map(call => [call.method, call.path]), [['GET', '/assets/basic'], ['GET', '/alerts'], ['GET', '/assets/basic'], ['GET', '/alerts']])
    assert.deepEqual(f.control.status().events.filter(event => event.outcome === 'completed' && ['get_asset', 'list_alerts'].includes(event.operationId))
      .map(event => [event.subjectId, event.sessionId]), [['a', 'session-a'], ['a', 'session-a'], ['b', 'session-b'], ['b', 'session-b']])
    f.options.afterAssetRead = () => registerGroups([])
    const interrupted = await call(clients[0]).catch(() => ({ isError: true }))
    assert.equal(interrupted.isError, true)
    assert.equal(f.calls.length, 5, '移除已签发组合后不再派发第二个叶子')
    await assert.rejects(clients[1].listTools())
    assert.deepEqual(await issue(f.identities.a), [])
    await registerGroups(['selected'])
    await assert.rejects(clients[0].listTools(), '恢复选组不能复活已撤销凭据')
    await assert.rejects(clients[1].listTools(), '同一实例的另一已撤销凭据也不能复活')
    const [renewed] = await issue(f.identities.a)
    assert.equal(renewed.groupId, 'selected')
    const directory = await rpc(renewed.credential, 'tools/list')
    assert.deepEqual(directory.result.tools.map(tool => tool.name), ['sample_selected'])
    unloadMcp()
    assert.equal(routes.size, 0)
    assert.deepEqual(await issue(f.identities.a), [], '宿主卸载后签名网关不能继续签发')
    const gone = await fetch(productUrl, { method: 'POST', headers: { Authorization: `Bearer ${renewed.credential}` } })
    assert.equal(gone.status, 404)
    stopRefresh()
    await registerGroups(['selected'], 'two')
    await assert.rejects(issue(f.identities.a), /业务网关拒绝签发/, '旧运行代次不能使用新部署的选组')
    assert.equal(f.calls.length, 5)
  })
})
