import assert from 'node:assert/strict'
import test from 'node:test'
import { dispatchManagementRequest, readManagementBody } from '@harness-engineering-platform/hep-mcp/management-dispatch'

const sourceId = '08aea323-f0e4-494b-bf92-9dccb0850812'
const server = { id: 'inventory', enabled: true, url: 'https://inventory.example.test/mcp',
  managementUrl: 'https://inventory.example.test/management', tools: { mode: 'selected', names: ['read'] } }
const tools = { callManagedTool: (_source, name, args) => ({ name, args }) }
const errorResponse = error => ({ error: error.message })

function configuration(fetch, execute) {
  const members = [{ serverId: server.id, names: ['read'] }]
  return {
    servers: { get: () => [server] }, groups: { get: () => [{ id: 'chosen', members }] },
    sharedToken: { get: () => 'a'.repeat(64) }, groupUrl: id => `https://workspace.example.test/mcp/groups/${id}/v2`,
    platformFetchForServer: () => fetch, platformExecute: execute,
  }
}

test('管理分派绑定保存的连接，限制分组操作并将执行与取消交给原控制器', async () => {
  const calls = []
  const controller = new AbortController(), { signal } = controller
  const config = configuration((target, init) => {
    calls.push({ target: target.href, method: init.method, redirect: init.redirect, signal: init.signal })
    return Response.json({ ok: true })
  }, (operation, dispatch, controlledSignal) => {
    assert.equal(operation.method, 'POST')
    assert.equal(operation.operationId, 'inspect')
    assert.equal(operation.kind, 'write')
    assert.equal(controlledSignal, signal)
    return dispatch(controlledSignal)
  })
  const dispatch = request => dispatchManagementRequest(config, request, signal, errorResponse, tools)
  assert.deepEqual(await dispatch({ groupId: 'chosen', action: 'sources' }),
    { status: 400, value: { error: '分组调试不提供来源管理操作' } })
  assert.equal((await dispatch({ groupId: 'missing', action: 'test' })).status, 404)
  assert.equal((await dispatch({ serverId: 'inventory', groupId: 'chosen', action: 'test' })).status, 400)
  assert.deepEqual(await dispatch({ groupId: 'chosen', action: 'callTool', toolName: 'read', arguments: { quantity: 1 } }),
    { status: 200, value: { name: 'read', args: { quantity: 1 } } })
  assert.equal(calls.length, 0)
  assert.deepEqual(await dispatch({ serverId: 'inventory', action: 'invoke', sourceId, toolName: 'inspect', arguments: {} }),
    { status: 200, value: { ok: true } })
  assert.deepEqual(calls, [{ target: `https://inventory.example.test/api/v1/mcp-resources/${sourceId}/tools/inspect/invoke`,
    method: 'POST', redirect: 'error', signal }])
  controller.abort()
  await assert.rejects(dispatch({ serverId: 'inventory', action: 'sources' }), { name: 'AbortError' })
  assert.equal(calls.length, 1)
})

test('管理请求和上游响应按字节拒绝超限，同时保留正常 JSON', async () => {
  const small = Buffer.from('{"ok":true}')
  assert.deepEqual(await readManagementBody([small]), { ok: true })
  await assert.rejects(readManagementBody([Buffer.alloc(64 * 1024), Buffer.from(' ')]), /请求超过 64 KiB/)
  const request = { serverId: 'inventory', action: 'sources' }
  const declared = configuration(() => new Response('ignored', { headers: { 'content-length': String(1024 * 1024 + 1) } }))
  const streamed = configuration(() => new Response(JSON.stringify('中'.repeat(400_000))))
  for (const config of [declared, streamed]) {
    assert.deepEqual(await dispatchManagementRequest(config, request, undefined, errorResponse, tools),
      { status: 400, value: { error: '上游响应超过 1 MiB' } })
  }
})
