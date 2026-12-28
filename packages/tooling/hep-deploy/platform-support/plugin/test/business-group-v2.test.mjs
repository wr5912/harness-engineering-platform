import { publishedMcpServices } from './fixtures/published-mcp.mjs'
import { registerAuthenticatedUser } from '@harness-engineering-platform/hep-context/authenticated-peer'
import { bindPlatformEntry } from '../../../../../host/hep-context/contracts/platform-entry.ts'
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import test from 'node:test'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { startBusinessGateway } from '@harness-engineering-platform/hep-gateway/gateway'
import { resolveBusinessInstance } from '@harness-engineering-platform/harness-platform/business-entry-contract'
import { sharedInstanceIdentity, getBusinessControl, withBusinessContext } from '@harness-engineering-platform/hep-business-control/runtime-control'
import { businessAssertionHeaders, businessRpcDigest, signBusinessAssertion, signBusinessControlAssertion,
  verifyBusinessAssertion, verifyBusinessControlAssertion } from '@harness-engineering-platform/hep-business-control/runtime-transport'
import { useFileMcpRegistries, writeMcpFixture } from '../../../../../../tests/support/mcp.mts'
import { runtimeRequire } from '../../../../../host/hep-context/contracts/dsh-runtime.ts'

test('业务 RPC 摘要递归忽略对象键顺序，保留数组顺序与 JSON 序列化语义', () => {
  const first = { method: 'tools/call', params: { name: 'source__echo', arguments: { nested: { z: 1, a: 2 }, values: [1, 2] },
    _meta: { target: { version: 2, digest: 'fixed' } }, omitted: undefined } }
  const reordered = { method: 'tools/call', params: { _meta: { target: { digest: 'fixed', version: 2 } },
    arguments: { values: [1, 2], nested: { a: 2, z: 1 } }, name: 'source__echo' } }
  assert.equal(businessRpcDigest(first), businessRpcDigest(reordered))
  assert.equal(businessRpcDigest({ method: 'tools/call', params: { values: [undefined], omitted: undefined } }),
    businessRpcDigest({ method: 'tools/call', params: { values: [null] } }))
  assert.notEqual(businessRpcDigest(first), businessRpcDigest({ ...reordered,
    params: { ...reordered.params, arguments: { ...reordered.params.arguments, values: [2, 1] } } }))
})

test('匿名 Runtime 保留 Bearer，并将实际调用模型连同工具请求摘要签名', async t => {
  useFileMcpRegistries(t)
  const root = mkdtempSync(join(tmpdir(), 'business-group-model-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const token = 'a'.repeat(64)
  mkdirSync(join(root, 'config'))
  writeMcpFixture(join(root, 'config/mcp-manager.json'), { servers: [], groups: [], sharedToken: token })
  const secret = randomBytes(48), sharedSecretFile = join(root, 'business.secret')
  writeFileSync(sharedSecretFile, secret)
  const binding = { workspaceId: 'workspace', agentId: 'soc', instanceId: 'soc-instance',
    runtimeGeneration: 'generation', sourceDigest: 'source' }
  const session = { scope: { ...binding, sessionId: 'session-model' }, sourceDigest: binding.sourceDigest }
  const { BusinessConnection } = await import('../business/packages/hep-business-runtime/lib/index.js')
  const request = { method: 'tools/call', params: { name: 'submit', arguments: { decision: 'original' } } }
  const server = createServer((_req, res) => res.end('{}'))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)) })
  const base = `http://127.0.0.1:${server.address().port}/hep/`
  bindPlatformEntry(root, base)
  const url = new URL('mcp/groups/soc-tools/v2', base)
  let headers
  server.on('request', req => { headers = req.headers })
  const runtimeFetch = BusinessConnection.prototype.groupFetch.call({ businessConfig: { assetRoot: root, binding, sharedSecretFile },
    control: { isUnrestrictedInstance: () => true, contextForSession: () => session } }, 'soc-tools', 'session-model')
  const invoke = () => withBusinessContext({ ...session, callerModel: 'chosen-model' },
    () => runtimeFetch(url, { method: 'POST', body: JSON.stringify(request), headers: { 'x-harness-business-signature': 'external' } }))
  await (await invoke()).text()
  assert.equal(headers.authorization, `Bearer ${token}`)
  const signed = verifyBusinessAssertion(secret, headers, 'POST', url.pathname, binding, new Map())
  assert.equal(signed.context.callerModel, 'chosen-model')
  assert.equal(signed.context.scope.sessionId, 'session-model')
  assert.equal(signed.requestDigest, businessRpcDigest(request))
  rmSync(sharedSecretFile)
  await (await invoke()).text()
  assert.equal(headers.authorization, `Bearer ${token}`)
  assert.equal(headers['x-harness-business-signature'], undefined)
})

test('v2 分组保留实例与 Session 校验，匿名页面可读取资源', async t => {
  useFileMcpRegistries(t)
  const root = mkdtempSync(join(tmpdir(), 'business-group-v2-'))
  const previousRoot = process.env.HARNESS_ASSET_ROOT
  const previousEntry = process.env.HARNESS_DSH_ENTRY
  process.env.HARNESS_ASSET_ROOT = root
  process.env.HARNESS_DSH_ENTRY ??= '/opt/dsh/npm/lib/node_modules/@deepseek-ai/dsh/package.json'
  t.after(() => { if (previousRoot === undefined) delete process.env.HARNESS_ASSET_ROOT; else process.env.HARNESS_ASSET_ROOT = previousRoot
    if (previousEntry === undefined) delete process.env.HARNESS_DSH_ENTRY; else process.env.HARNESS_DSH_ENTRY = previousEntry
    rmSync(root, { recursive: true, force: true }) })
  // 先完成原生 SDK 的同步冷装载，避免阻塞事件循环后复用已过期的 HTTP 连接。
  const nativeMcp = createRequire(runtimeRequire('@deepseek-ai/dsh-mcp-client').resolve('@deepseek-ai/dsh-mcp-client'))('@modelcontextprotocol/client')
  const { apply } = await import('../../../../../host/hep-mcp/lib/index.js')
  mkdirSync(join(root, 'config'))
  mkdirSync(join(root, '.hep/state', 'instances', 'soc-instance'), { recursive: true })
  const secret = randomBytes(48), secretFile = join(root, 'business.secret')
  writeFileSync(secretFile, secret)
  writeFileSync(join(root, 'config', 'sites.json'), JSON.stringify({ platform: '/hep/' }))
  const sourceDigest = `sha256:${'a'.repeat(64)}`, generation = 'generation-1'
  writeFileSync(join(root, '.hep/state', 'instances', 'soc-instance', 'instance.json'), JSON.stringify({
    asset_root: root, source_id: 'business:soc', agent_id: 'soc', web_base_path: '/agents/soc/instances/soc-instance/', business_control: { runtime_generation: generation,
      source_digest: sourceDigest, origin: 'http://127.0.0.1:44001' },
  }))
  const sourceCalls = []
  const sourceServer = createServer(async (request, response) => {
    const expiresAt = new Date(Date.now() + 60_000).toISOString()
    response.setHeader('content-type', 'application/json')
    if (request.url === '/openapi.json') return response.end(JSON.stringify({ openapi: '3.0.0',
      info: { title: '业务来源', version: '1' }, servers: [{ url: sourceOrigin }], paths: {
        '/echo': { get: { operationId: 'echo', responses: { 200: { description: 'ok' } } } },
      } }))
    if (request.url === '/trust') {
      const chunks = []; for await (const chunk of request) chunks.push(chunk)
      const body = JSON.parse(Buffer.concat(chunks).toString())
      return response.end(JSON.stringify({ valid: true, subjectId: body.subjectId, expiresAt }))
    }
    if (request.url === '/echo') {
      sourceCalls.push({ method: request.method, path: request.url })
      return response.end(JSON.stringify({ reached: true }))
    }
    response.writeHead(404).end()
  })
  await new Promise(resolve => sourceServer.listen(0, '127.0.0.1', resolve))
  t.after(async () => { sourceServer.closeAllConnections(); await new Promise(resolve => sourceServer.close(resolve)) })
  const sourceOrigin = `http://127.0.0.1:${sourceServer.address().port}`
  const access = { schemaVersion: 1, enabled: true,
    agents: [{ agentId: 'soc', enabled: true, subjects: ['A'], actions: ['*'], sourceDigest }],
    authentication: { endpoint: `${sourceOrigin}/authenticate` }, identityTrust: { endpoint: `${sourceOrigin}/trust` },
    operations: [{ serverId: 'source', operationId: 'echo', kind: 'resource', target: `${sourceOrigin}/echo`, method: 'GET' }],
    gateway: { instances: [{ agentId: 'soc', instanceId: 'soc-instance', sourceDigest }], sharedSecretFile: secretFile },
  }
  writeFileSync(join(root, 'config', 'business-access.json'), JSON.stringify(access))
  const routes = []
  const owner = { principal: { kind: 'owner' }, signal: new AbortController().signal }
  registerAuthenticatedUser(owner, () => 'fixture-owner')
  const context = { ...publishedMcpServices(root), webServer: { publicPath: path => `/hep${path}`, register: route => { routes.push({ ...route, path: `/hep${route.path}` }); return () => {} } },
    connection: { requestRejection: () => undefined, admit: () => ({ peer: owner }) }, effect: create => create(), on() {},
    provide(name, value) { this[name] = value } }
  const servers = [{ id: 'source', serverName: 'display-source', enabled: true, specUrl: `${sourceOrigin}/openapi.json`,
    tools: { mode: 'all', names: [] } }, { id: 'unreachable', enabled: true, url: 'http://127.0.0.1:1/mcp',
    tools: { mode: 'all', names: [] } }]
  const groups = [{ id: 'soc-tools', members: [{ serverId: 'source', names: ['echo'],
    resourceUris: [`${sourceOrigin}/echo`] }, { serverId: 'unreachable', names: ['offline_tool'] }] }], token = 'a'.repeat(64)
  writeMcpFixture(join(root, 'config/mcp-manager.json'), { servers, groups, sharedToken: token })
  apply(context, { servers: { get: () => servers }, groups: { get: () => groups }, sharedToken: { get: () => token } })
  const server = createServer((request, response) => {
    const url = new URL(request.url, 'http://localhost')
    const route = routes.find(item => url.pathname.startsWith(item.path))
    if (!route) return response.writeHead(404).end()
    request.url = request.url.slice('/hep'.length)
    return route.handler(request, response)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) })
  const url = new URL(`http://127.0.0.1:${server.address().port}/hep/mcp/groups/soc-tools/v2`)
  bindPlatformEntry(root, `${url.origin}/hep/`)
  const { binding } = await resolveBusinessInstance(root, { agentId: 'soc', instanceId: 'soc-instance' })
  const control = getBusinessControl(root)
  control.setAvailable(true)
  control.registerInstance(binding)
  control.recordAgentAuthentication(binding)
  const snapshot = control.issueSnapshot(binding.instanceId)
  control.acknowledge(binding.instanceId, snapshot.restrictionVersion, snapshot.leaseId)
  const expiresAt = new Date(Date.now() + 60_000).toISOString()
  const identity = { subject: { id: 'A', kind: 'human', identitySource: sourceOrigin },
    evidence: { issuer: sourceOrigin, externalSubject: 'A', method: 'fixture', verifiedAt: new Date().toISOString(), expiresAt }, expiresAt }
  const base = control.createContext(identity, binding)
  const business = { ...base, scope: { ...base.scope, sessionId: 'session-A' } }
  // 此处仅借用 groupFetch，模拟真实 Runtime 独立运行的发布心跳。
  const heartbeat = setInterval(() => {
    if (control.isUnrestrictedInstance(binding)) return
    control.recordAgentAuthentication(binding)
    const current = control.issueSnapshot(binding.instanceId)
    control.acknowledge(binding.instanceId, current.restrictionVersion, current.leaseId)
  }, 250)
  t.after(() => clearInterval(heartbeat))
  const signed = session => async (input, init) => {
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase()
    const body = method === 'POST' ? await new Request(input, init).clone().json() : undefined
    const headers = new Headers(input instanceof Request ? input.headers : undefined)
    new Headers(init?.headers).forEach((value, key) => headers.set(key, value))
    for (const [key, value] of Object.entries(signBusinessAssertion(secret, { binding,
      ...(session ? { context: session } : {}), ...(body ? { requestDigest: businessRpcDigest(body) } : {}),
      issuedAt: Date.now(), nonce: randomBytes(24).toString('base64url') },
    method, url.pathname))) headers.set(key, value)
    return fetch(input, { ...init, headers })
  }
  const connect = async transport => {
    const client = new Client({ name: 'business-group-v2-test', version: '1' })
    await client.connect(transport)
    t.after(() => client.close())
    return client
  }
  const allowed = await connect(new StreamableHTTPClientTransport(url, { fetch: signed(business) }))
  assert.equal((await allowed.listResources()).resources.length, 1)
  const { BusinessConnection } = await import('../business/packages/hep-business-runtime/lib/index.js')
  control.bindSession(base, 'session-A')
  const runtimeFetch = BusinessConnection.prototype.groupFetch.call({ businessConfig: { assetRoot: root, binding, sharedSecretFile: secretFile },
    control, secret }, 'soc-tools', 'session-A')
  const throughRuntime = await connect(new StreamableHTTPClientTransport(url, { fetch: runtimeFetch }))
  const resources = (await throughRuntime.listResources()).resources
  assert.equal(resources.length, 1)
  assert.equal((await throughRuntime.listResources(undefined,
    { signal: new AbortController().signal, timeout: 20_000 })).resources.length, 1)
  assert.equal((await throughRuntime.listResourceTemplates(undefined,
    { signal: new AbortController().signal, timeout: 20_000 })).resourceTemplates.length, 0)
  const nativeClient = new nativeMcp.Client({ name: 'native-business-test', version: '1' },
    { versionNegotiation: { mode: 'auto' } })
  await nativeClient.connect(new nativeMcp.StreamableHTTPClientTransport(url, { fetch: (input, init) => {
    control.recordAgentAuthentication(binding)
    const current = control.issueSnapshot(binding.instanceId)
    control.acknowledge(binding.instanceId, current.restrictionVersion, current.leaseId)
    return runtimeFetch(input, init)
  } }))
  t.after(() => nativeClient.close())
  assert.equal((await nativeClient.listResources(undefined,
    { signal: new AbortController().signal, timeout: 20_000 })).resources.length, 1)
  assert.equal((await nativeClient.listResourceTemplates(undefined,
    { signal: new AbortController().signal, timeout: 20_000 })).resourceTemplates.length, 0)
  const targetDigest = context.mcpSessionManager.currentGroup('soc-tools', 2).targetDigest
  const nativeResult = await nativeClient.callTool({ name: 'source__echo', arguments: { nested: { z: 1, a: 2 } },
    _meta: { 'io.deepseek.dsh/mcp-group-target': { digest: targetDigest }, nested: { z: 1, a: 2 } } })
  assert.deepEqual(nativeResult.content, [{ type: 'text', text: '{"reached":true}' }])
  assert.equal((await nativeClient.readResource({ uri: resources[0].uri })).contents[0].text, '{"reached":true}')
  const toolResult = await throughRuntime.callTool({ name: 'source__echo', arguments: { nested: { z: 1, a: 2 } },
    _meta: { 'io.deepseek.dsh/mcp-group-target': { digest: targetDigest }, nested: { z: 1, a: 2 } } })
  assert.deepEqual(toolResult.content, [{ type: 'text', text: '{"reached":true}' }], '真实 SDK callTool 应通过签名并派发到来源工具')
  assert.deepEqual(sourceCalls, Array.from({ length: 3 }, () => ({ method: 'GET', path: '/echo' })))
  assert.equal((await throughRuntime.readResource({ uri: resources[0].uri })).contents[0].text, '{"reached":true}')
  await assert.rejects(runtimeFetch(`${url.origin}/hep/mcp/groups/other/v2`, { method: 'POST' }), /目标已变化/)
  const absentSession = BusinessConnection.prototype.groupFetch.call({ businessConfig: { assetRoot: root, binding },
    control, secret }, 'soc-tools', 'session-missing')
  await assert.rejects(absentSession(url, { method: 'POST' }), /缺少当前 Session/)
  context.get = name => name === 'businessRuntime' ? { binding } : undefined
  const execute = sessionId => context.mcpSessionManager.callGroupTool('soc-tools', 2, 'unknown', {}, undefined,
    { agent: { session: { id: sessionId } }, callId: 'tool-call', signal: new AbortController().signal })
  await assert.rejects(withBusinessContext(business, () => execute('missing')), /缺少受信 Session 归属/)
  control.bindSession(base, 'session-B')
  await assert.rejects(withBusinessContext(business, () => execute('session-B')), /Session 与当前上下文不一致/)
  await assert.rejects(withBusinessContext({ ...business, subject: { ...business.subject, id: 'other-subject' } },
    () => execute('session-A')), /主体或实例与当前上下文不一致/)
  context.get = () => undefined
  const startupOnly = await connect(new StreamableHTTPClientTransport(url, { fetch: signed(undefined) }))
  const startupTools = await startupOnly.listTools()
  const expectedNames = startupTools.tools.map(tool => tool.name)
  assert.deepEqual(expectedNames, ['echo'])
  assert.deepEqual(startupTools.tools[0]._meta['io.deepseek.dsh/mcp-group-tool'], {
    serverId: 'source', kind: 'tool', sourceName: 'echo', httpOperation: { method: 'GET', path: '/echo' },
  })
  const discoveryResponse = await fetch(new URL('/hep/api/mcp-manager', url), { method: 'POST',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'test', serverId: 'source' }) })
  const discovery = await discoveryResponse.json()
  assert.equal(discoveryResponse.status, 200, JSON.stringify(discovery))
  assert.equal(discovery.resources.resources[0].groupToolName, 'echo')
  const resourceAlias = `source__resource_echo_${createHash('sha256').update('r\0' + sourceOrigin + '/echo').digest('hex').slice(0, 12)}`
  assert.equal((await throughRuntime.callTool({ name: resourceAlias, arguments: {},
    _meta: { 'io.deepseek.dsh/mcp-group-target': { digest: targetDigest } } })).content[0].text, '{"reached":true}')
  const missing = startupTools._meta['io.deepseek.dsh/mcp-group-discovery'].unavailable
  assert.equal(missing.length, 1)
  assert.match(missing[0], /^unreachable: stage=\w+ state=\w+ observed_at=/)
  await assert.rejects(startupOnly.listResources())
  const bearerOnly = await connect(new StreamableHTTPClientTransport(url,
    { requestInit: { headers: { Authorization: `Bearer ${token}` } } }))
  assert.equal((await bearerOnly.listResources()).resources.length, 1)
  assert.equal((await bearerOnly.callTool({ name: 'source__echo', arguments: {} })).content[0].text, '{"reached":true}')
  assert.equal((await bearerOnly.readResource({ uri: resources[0].uri })).contents[0].text, '{"reached":true}')
  const legacy = await connect(new StreamableHTTPClientTransport(new URL(url.href.replace(/\/v2$/, '')),
    { requestInit: { headers: { Authorization: `Bearer ${token}` } } }))
  assert.equal((await legacy.callTool({ name: 'mcp__display-source__echo', arguments: {} })).content[0].text,
    '{"reached":true}', 'v1 Token 链接仍可调用旧名称')
  const headers = signBusinessAssertion(secret, { binding, issuedAt: Date.now(), nonce: randomBytes(24).toString('base64url') },
    'POST', url.pathname)
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', params: {} })
  const request = () => fetch(url, { method: 'POST', headers: { ...headers, Authorization: `Bearer ${token}`,
    'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body })
  assert.notEqual((await request()).status, 401)
  assert.equal((await request()).status, 401, '相同签名不得重复使用')
  const wrong = signBusinessAssertion(secret, { binding, issuedAt: Date.now(), nonce: randomBytes(24).toString('base64url') },
    'POST', '/hep/mcp/groups/other/v2')
  assert.equal((await fetch(url, { method: 'POST', headers: { ...wrong, Authorization: `Bearer ${token}`,
    'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body })).status, 401)
  const changed = signBusinessAssertion(secret, { binding, context: business,
    requestDigest: businessRpcDigest({ method: 'resources/list' }), issuedAt: Date.now(),
    nonce: randomBytes(24).toString('base64url') }, 'POST', url.pathname)
  const replaced = await fetch(url, { method: 'POST', headers: { ...changed, 'content-type': 'application/json',
    accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 2,
    method: 'resources/read', params: { uri: 'mcp-group:/soc-tools/other/r/ZmFrZQ' } }) })
  assert.match(await replaced.text(), /业务 MCP 请求内容与签名不一致/, '签名后的 RPC 方法和参数不得替换')
  access.gateway.instances[0].sourceDigest = `sha256:${'f'.repeat(64)}`
  writeFileSync(join(root, 'config', 'business-access.json'), JSON.stringify(access))
  const staleList = await signed(undefined)(url, { method: 'POST', headers: { 'content-type': 'application/json',
    accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 3,
    method: 'tools/list', params: {} }) })
  assert.equal(staleList.status, 401, '实例来源 pin 变化后旧签名不得列出分组工具')
  access.gateway.instances[0].sourceDigest = sourceDigest
  writeFileSync(join(root, 'config', 'business-access.json'), JSON.stringify(access))
  assert.deepEqual((await startupOnly.listTools()).tools.map(tool => tool.name), expectedNames)

  // 同一真实网关和上游固定读操作使用两个已登记的 Session，逐一核对原生 SDK 发出的请求。
  Object.assign(access.gateway, { host: '127.0.0.1', port: 0, publicOrigin: 'http://127.0.0.1' })
  access.agents[0].subjects.push('B')
  access.operations[0].kind = 'read'
  writeFileSync(join(root, 'config', 'business-access.json'), JSON.stringify(access))
  const gateway = await startBusinessGateway(root, access.gateway)
  t.after(() => gateway.close())
  const gatewayUrl = `http://127.0.0.1:${gateway.server.address().port}`
  const productUrl = new URL('/hep/mcp/business/groups/soc-tools/v2', url)
  const second = control.createContext({ ...identity,
    subject: { ...identity.subject, id: 'B' }, evidence: { ...identity.evidence, externalSubject: 'B' } }, binding)
  const sessionB = control.bindSession(second, 'session-other-B')
  async function issue(session, suppliedSecret = secret) {
    const path = `/control/${binding.instanceId}`
    const assertion = { binding, context: session, issuedAt: Date.now(), nonce: randomBytes(24).toString('base64url'),
      mcpAdmission: { kind: 'bind', groupIds: ['soc-tools'] } }
    const response = await fetch(gatewayUrl + path, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(signBusinessControlAssertion(suppliedSecret, assertion, 'POST', path)) })
    if (!response.ok) return { status: response.status }
    const reply = verifyBusinessControlAssertion(secret, await response.json(), 'RESPONSE', path, binding, new Map())
    assert.equal(reply.requestDigest, assertion.nonce)
    return { status: response.status, bindings: reply.mcpBindings }
  }
  const beforeProduct = sourceCalls.length
  assert.notEqual((await issue(business, randomBytes(48))).status, 200)
  assert.deepEqual((await issue({ ...business, scope: { ...business.scope, sessionId: sessionB.scope.sessionId } })).bindings, [])
  const productA = await issue(business), productB = await issue(sessionB)
  assert.equal(productA.bindings.length, 1)
  assert.equal(productB.bindings.length, 1)
  assert.notEqual(productA.bindings[0].credential, productB.bindings[0].credential)
  const connectProduct = async credential => {
    const client = new nativeMcp.Client({ name: 'native-product-test', version: '1' }, { versionNegotiation: { mode: 'auto' } })
    t.after(() => client.close())
    await client.connect(new nativeMcp.StreamableHTTPClientTransport(productUrl,
      { requestInit: { headers: { Authorization: `Bearer ${credential}` } } }))
    return client
  }
  await assert.rejects(connectProduct(token))
  const [buyerA, buyerB] = await Promise.all([productA, productB].map(value => connectProduct(value.bindings[0].credential)))
  access.operations[0].method = 'TOOLS/CALL'
  writeFileSync(join(root, 'config', 'business-access.json'), JSON.stringify(access))
  assert.deepEqual((await buyerA.listTools()).tools, [], 'MCP tools/call 登记不能用于实际 HTTP GET')
  await assert.rejects(buyerA.callTool({ name: 'echo', arguments: {} }))
  assert.equal(sourceCalls.length, beforeProduct)
  access.operations[0].method = 'GET'
  writeFileSync(join(root, 'config', 'business-access.json'), JSON.stringify(access))
  for (const client of [buyerA, buyerB]) {
    assert.equal(client.getServerCapabilities().resources, undefined)
    assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), ['echo'])
    assert.deepEqual((await client.callTool({ name: 'echo', arguments: {} })).content, [{ type: 'text', text: '{"reached":true}' }])
  }
  assert.equal(sourceCalls.length, beforeProduct + 2)
  assert.deepEqual(control.status().events.filter(event => event.action === 'read' && event.operationId === 'echo' && event.outcome === 'completed')
    .map(event => [event.subjectId, event.sessionId, event.scope.serverId]).sort(), [['A', 'session-A', 'source'], ['B', sessionB.scope.sessionId, 'source']])
  access.agents[0].subjects = ['B']
  writeFileSync(join(root, 'config', 'business-access.json'), JSON.stringify(access))
  await assert.rejects(buyerA.listTools())
  assert.deepEqual((await buyerB.listTools()).tools.map(tool => tool.name), ['echo'])
  access.agents[0].subjects = ['A']
  access.operations[0].kind = 'resource'
  delete access.gateway.host
  delete access.gateway.port
  delete access.gateway.publicOrigin
  writeFileSync(join(root, 'config', 'business-access.json'), JSON.stringify(access))
  // 同一连接、同一工具与参数切换为开发模式；删除密钥并等待超过旧签名窗口。
  access.gateway.instances[0].identityMode = 'development'
  writeFileSync(join(root, 'config', 'business-access.json'), JSON.stringify(access))
  rmSync(secretFile)
  await new Promise(resolve => setTimeout(resolve, 2100))
  const args = { nested: { z: 1, a: 2 } }
  for (const client of [throughRuntime, nativeClient]) {
    const result = await client.callTool({ name: 'echo', arguments: args,
      _meta: { 'io.deepseek.dsh/mcp-group-target': { digest: targetDigest } } })
    assert.notEqual(result.isError, true)
    assert.equal(result.content[0].text, '{"reached":true}')
  }
  const routing = { agentId: binding.agentId, instanceId: binding.instanceId, sessionId: business.scope.sessionId }
  const unsignedHeaders = { ...businessAssertionHeaders({ binding, routing }), Authorization: `Bearer ${token}`,
    'content-type': 'application/json', accept: 'application/json, text/event-stream' }
  const devRequest = headers => fetch(url, { method: 'POST', headers, body })
  assert.notEqual((await devRequest(unsignedHeaders)).status, 401)
  assert.equal((await (await devRequest({ ...unsignedHeaders, Authorization: 'Bearer wrong' })).json()).stage, 'token')
  for (const key of ['workspaceId', 'runtimeGeneration', 'sourceDigest']) {
    const response = await devRequest({ ...unsignedHeaders, ...businessAssertionHeaders({ binding: { ...binding, [key]: 'wrong' }, routing }) })
    assert.equal(response.status, 200, '开发模式只使用当前路由和共享 Bearer，不因旧绑定元数据拒绝')
    await response.text()
  }
  const withoutSession = await connect(new StreamableHTTPClientTransport(url, { fetch: BusinessConnection.prototype.groupFetch.call(
    { businessConfig: { assetRoot: root, binding }, control }, 'soc-tools') }))
  assert.deepEqual((await withoutSession.listTools()).tools.map(tool => tool.name), expectedNames)
  assert.equal((await withoutSession.listResources()).resources.length, 1, '开发模式原生来源发现无需业务 Session')
  assert.equal((await withoutSession.callTool({ name: 'echo', arguments: args })).content[0].text, '{"reached":true}')
  access.gateway.instances[0].identityMode = 'published'
  access.gateway.instances[0].accessMode = 'anonymous'
  access.enabled = false
  writeFileSync(join(root, 'config', 'business-access.json'), JSON.stringify(access))
  assert.notEqual((await devRequest(unsignedHeaders)).status, 401, '已发布的匿名实例也无需签名')
  const sharedPage = control.createContext(sharedInstanceIdentity(binding), binding)
  await withBusinessContext(sharedPage, async () => {
    assert.equal((await withoutSession.listResources()).resources.length, 1, '匿名页面读取资源不依赖对话 Session')
    assert.equal((await withoutSession.listResourceTemplates()).resourceTemplates.length, 0)
    assert.equal((await withoutSession.readResource({ uri: resources[0].uri,
      _meta: { 'io.deepseek.dsh/mcp-group-target': { digest: targetDigest } } })).contents[0].text, '{"reached":true}')
    assert.equal((await withoutSession.callTool({ name: 'echo', arguments: args })).content[0].text, '{"reached":true}')
  })
  assert.equal((await withoutSession.listResources()).resources.length, 1, '匿名实例通过共享 Bearer 发现资源')
  for (const client of [throughRuntime, nativeClient]) {
    const result = await client.callTool({ name: 'echo', arguments: args,
      _meta: { 'io.deepseek.dsh/mcp-group-target': { digest: targetDigest } } })
    assert.notEqual(result.isError, true)
    assert.equal(result.content[0].text, '{"reached":true}')
  }
  access.gateway.instances[0].accessMode = 'authenticated'
  writeFileSync(join(root, 'config', 'business-access.json'), JSON.stringify(access))
  assert.equal((await (await devRequest(unsignedHeaders)).json()).stage, 'registration', '关闭接入仍阻止需要登录的实例')
  access.enabled = true
  writeFileSync(join(root, 'config', 'business-access.json'), JSON.stringify(access))
  assert.equal((await (await devRequest(unsignedHeaders)).json()).stage, 'signature', '发布模式不能沿用开发 Bearer 接入')
})
