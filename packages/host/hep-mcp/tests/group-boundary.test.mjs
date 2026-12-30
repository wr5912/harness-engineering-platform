import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { setImmediate } from 'node:timers/promises'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import * as control from '@harness-engineering-platform/hep-business-control/runtime-control'
import { callSelectedTool } from '@harness-engineering-platform/hep-mcp/client-core'
import { withDraftInstance } from '@harness-engineering-platform/hep-mcp/draft-bindings'
import * as manager from '@harness-engineering-platform/hep-mcp/platform-gateway'
import * as signedRead from '@harness-engineering-platform/hep-mcp/signed-read'
import { compositionGroup, currentDraftInstance } from '../contracts/composition-context.ts'
import * as plugin from '../lib/index.js'

test('分开构建的网关和草稿入口共享组合上下文，并隔离并发调用', async () => {
  const name = 'read_inventory'
  const tools = [{ name, inputSchema: { type: 'object', additionalProperties: false } }]
  const server = { id: 'platform-compositions', enabled: true, platformComposition: true,
    publishedTools: [{ toolName: name }], tools: { mode: 'all', names: [] },
    platformClient: {
      listTools: async () => ({ tools }),
      async callTool() {
        await setImmediate()
        return { group: compositionGroup.getStore(), draft: currentDraftInstance() }
      },
    },
  }
  const invoke = groupId => {
    const group = { id: groupId, members: [{ serverId: server.id, names: [name] }] }
    const draft = { instanceId: groupId, sourceDigest: '0'.repeat(64) }
    return withDraftInstance(draft, async () => {
      assert.deepEqual(await callSelectedTool({ kind: 'group', group, servers: [server] }, 2, name, {}), { group: groupId, draft })
      assert.equal(compositionGroup.getStore(), undefined)
    })
  }
  await Promise.all([invoke('inventory-a'), invoke('inventory-b')])
  assert.equal(currentDraftInstance(), undefined)
})

test('原生组合分组仅发布选中的已证明读取工具，平台工具与资源请求均被拒绝', async t => {
  assert.equal(signedRead.withSignedReadDispatch, control.withSignedReadDispatch)
  assert.equal(signedRead.currentSignedReadGuard, control.currentSignedReadGuard)
  const routes = [], routeErrors = []
  const server = createServer((req, res) => {
    const pathname = new URL(req.url, 'http://localhost').pathname
    const route = routes.find(item => item.kind === 'exact' ? item.path === pathname : pathname.startsWith(item.path))
    if (!route) return res.writeHead(404).end()
    Promise.resolve(route.handler(req, res)).catch(error => { routeErrors.push(error.message); res.destroy() })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${server.address().port}`
  const context = new Context()
  const selected = 'read_inventory'
  const unavailable = ['read_other_inventory', 'list_compositions', 'get_composition_run', 'get_composition_details',
    'list_mcp_resource_templates', 'list_mcp_resources', 'read_mcp_resource']
  const binding = { compositionId: 'inventory', versionId: '1'.repeat(64), expectedImplementationDigest: '2'.repeat(64), readProofDigest: '3'.repeat(64) }
  const calls = [], discovery = [], resourceRequests = [], authorizationInputs = []
  const tools = [selected, ...unavailable].map(name => ({ name, description: name, inputSchema: { type: 'object', additionalProperties: false } }))
  const client = new Client({ name: 'hep-mcp-package-fixture', version: '1' })
  t.after(async () => {
    await client.close()
    await context.fiber.dispose()
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
    assert.deepEqual(routeErrors, [])
  })
  context.provide('agents', {})
  context.provide('tools', {})
  context.provide('connection', { requestRejection() {} })
  context.provide('platformContext', {})
  context.provide('webServer', { publicPath: path => path, getOrigin: () => origin, register(route) {
    routes.push(route)
    return () => { routes.splice(routes.indexOf(route), 1) }
  } })
  const group = { id: 'inventory', members: [{ serverId: 'platform-compositions', names: [selected] }] }
  const token = '0'.repeat(64)
  const mount = context.plugin({ name: plugin.name, inject: plugin.inject, apply(inner) {
    manager.apply(inner, {
      servers: { get: () => [{ id: 'platform-compositions', serverName: 'compositions', enabled: true, platformComposition: true,
        publishedTools: tools.map(tool => ({ toolName: tool.name })), publishedToolVersions: { [selected]: binding.versionId },
        publishedReadTools: { [selected]: binding }, tools: { mode: 'all', names: [] } }] },
      groups: { get: () => [group] },
      sharedToken: { get: () => token },
      platformClient: {
        listTools: async () => ({ tools }),
        listSignedReadTools: async bindings => {
          discovery.push([...bindings])
          return { tools }
        },
        async callSignedReadTool(name, args, proof, authorize) {
          assert.deepEqual(proof, binding)
          await authorize()
          calls.push({ name, args })
          return { content: [{ type: 'text', text: '固定库存样例' }] }
        },
        listResources: async () => { resourceRequests.push('list'); return { resources: [] } },
        listResourceTemplates: async () => { resourceRequests.push('templates'); return { resourceTemplates: [] } },
        readResource: async () => { resourceRequests.push('read'); return { contents: [] } },
      },
      authorizeBusinessGroupTransport: (request, id) => id === group.id && request.headers.authorization === 'Bearer fixture-business-token',
      withBusinessGroupRequest: (_req, _method, run) => run(),
      authorizeBusinessGroupTool: (_request, _id, operation) => {
        authorizationInputs.push(structuredClone(operation))
        return operation.serverId === 'platform-compositions' && operation.operationId === selected
      },
    })
  } })
  await mount.await()
  const current = context.get('mcpSessionManager').currentGroup(group.id, 2)
  assert.equal(current?.businessComposition, 'proved')
  const url = new URL('/mcp/business/groups/inventory/v2', origin)
  const headers = { Authorization: 'Bearer fixture-business-token', accept: 'application/json, text/event-stream', 'content-type': 'application/json' }
  const rpc = (method, params, auth = headers.Authorization) => fetch(url, { method: 'POST', headers: { ...headers, Authorization: auth },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })
  assert.equal((await rpc('tools/list', {}, `Bearer ${token}`)).status, 401)
  await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers } }))
  assert.equal(client.getServerCapabilities().resources, undefined)
  const catalog = await client.listTools()
  assert.deepEqual(discovery, [[[selected, binding]]])
  assert.deepEqual(catalog.tools.map(tool => tool.name), [selected])
  assert.equal(Object.hasOwn(catalog.tools[0], 'publication'), false)
  assert.equal((await client.callTool({ name: selected, arguments: {} })).content[0].text, '固定库存样例')
  const publication = { groupId: group.id, targetDigest: current.businessTargetDigest, endpointDigest: current.endpointDigest, composition: binding }
  const discovered = { serverId: 'platform-compositions', operationId: selected, method: 'TOOLS/CALL', inputSchema: tools[0].inputSchema,
    schemaDigest: createHash('sha256').update(JSON.stringify(tools[0].inputSchema)).digest('hex'), httpOperation: undefined, publication }
  assert.deepEqual(authorizationInputs, [discovered, { ...discovered, arguments: {} }, { ...discovered, arguments: {} }])
  for (const name of unavailable) await assert.rejects(client.callTool({ name, arguments: {} }))
  for (const method of ['resources/list', 'resources/templates/list', 'resources/read']) {
    assert.match(await (await rpc(method, method === 'resources/read' ? { uri: 'fixture:/inventory' } : {})).text(), /"code":\s*-32601/)
  }
  assert.deepEqual(calls, [{ name: selected, args: {} }])
  assert.deepEqual(resourceRequests, [])
})
