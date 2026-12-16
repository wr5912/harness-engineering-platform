import assert from 'node:assert/strict'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { registerAssetMcpView } from '../src/task-capabilities.ts'

const digest = 'a'.repeat(64), version = 'b'.repeat(64), implementation = 'c'.repeat(64)
const schema = { type: 'object' }
const published = (id, toolName) => ({
  published: { toolName }, inputSchema: schema,
  binding: { compositionId: id, versionId: version, expectedImplementationDigest: implementation },
})

test('管理宿主投影服务、工具 Schema 和真实分组绑定，服务卸载即结束调用', async t => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await ctx.plugin({ name: 'hep-mcp-asset-view', apply: registerAssetMcpView })
  assert.equal(ctx.get('platformAssetMcpView'), undefined)

  const tool = { name: 'read_asset', inputSchema: schema, outputSchema: schema, _meta: { fixture: true } }
  const pending = Promise.withResolvers()
  const requests = [], groupLookups = []
  let listAllowed = true, delayedSignal
  const manager = await ctx.plugin({ name: 'platform-mcp-fixture', apply(inner) {
    inner.provide('platformMcp', {
      servers: { get: () => [{ id: 'inventory', enabled: true, specUrl: 'https://inventory.invalid/sensitive',
        apiKey: 'fixture-private', tools: { names: ['read_asset'] } }] },
      groups: { get: () => [
        { id: 'exact', members: [{ serverId: 'platform-compositions', names: ['lookup'] }] },
        { id: 'wrong-server', members: [{ serverId: 'other', names: ['lookup'] }] },
        { id: 'wrong-name', members: [{ serverId: 'platform-compositions', names: ['lookup_other'] }] },
        { id: 'bad-digest', members: [{ serverId: 'platform-compositions', names: ['lookup'] }] },
        { id: 'missing-group', members: [{ serverId: 'platform-compositions', names: ['lookup'] }] },
        { id: 'wrong-target', members: [{ serverId: 'platform-compositions', names: ['lookup'] }] },
      ] },
      currentGroup(id, protocol) {
        groupLookups.push([id, protocol])
        if (id === 'exact') return { id, targetDigest: digest }
        if (id === 'bad-digest') return { id, targetDigest: 'invalid' }
        if (id === 'wrong-target') return { id: 'exact', targetDigest: digest }
      },
      async dispatch(request, signal) {
        requests.push(request)
        if (request.serverId === 'delayed') { delayedSignal = signal; return pending.promise }
        if (request.serverId !== 'inventory') return { status: 404, value: {} }
        assert.equal(signal.aborted, false)
        return { status: 200, value: { tools: [tool] } }
      },
      async compositionHandler(endpoint, payload, signal) {
        assert.equal(endpoint, 'list')
        assert.deepEqual(payload, {})
        assert.equal(signal.aborted, false)
        if (!listAllowed) return { ok: false }
        return { ok: true, value: { publishedService: { publishedTools: [{ toolName: 'lookup' }] },
          compositions: [published('inventory', 'lookup'), published('unavailable', 'not-callable'), { binding: {}, draft: {} }] } }
      },
    })
  } })
  const view = ctx.get('platformAssetMcpView')
  assert.ok(view)
  const signal = new AbortController().signal
  assert.deepEqual(view.nativeServers(), [{ id: 'inventory', enabled: true, transport: 'openapi', tools: { names: ['read_asset'] } }])
  assert.deepEqual(await view.discoveredTools(undefined, signal), [])
  assert.deepEqual(await view.discoveredTools('inventory', signal), [{ ...tool, server_id: 'inventory' }])
  await assert.rejects(view.discoveredTools('unknown', signal), /无法读取所选 MCP 服务的工具契约/)
  assert.deepEqual(requests, [{ action: 'test', serverId: 'inventory' }, { action: 'test', serverId: 'unknown' }])
  assert.deepEqual(await view.compositionBindings(signal), [
    { composition_id: 'inventory', version_id: version, tool_name: 'lookup', source_digest: implementation,
      fixed_binding: { group_id: 'exact', group_link_version: 2, group_target_digest: digest, tool_name: 'lookup',
        compositionId: 'inventory', versionId: version, expectedImplementationDigest: implementation, input_schema: schema } },
    { composition_id: 'unavailable', version_id: version, tool_name: 'not-callable', source_digest: implementation,
      fixed_binding_unavailable: '尚无已登记且可核验目标身份的原生 MCP 分组包含该工具' },
  ])
  assert.deepEqual(groupLookups, [['exact', 2], ['bad-digest', 2], ['missing-group', 2], ['wrong-target', 2]])
  listAllowed = false
  assert.deepEqual(await view.compositionBindings(signal), [])

  const abort = new AbortController()
  abort.abort(Error('调用方已取消'))
  await assert.rejects(view.discoveredTools('inventory', abort.signal), /调用方已取消/)
  assert.equal(requests.length, 2)
  const delayed = view.discoveredTools('delayed', signal)
  await manager.dispose()
  assert.equal(delayedSignal.aborted, true)
  assert.equal(ctx.get('platformAssetMcpView'), undefined)
  assert.deepEqual(view.nativeServers(), [])
  pending.resolve({ status: 200, value: { tools: [tool] } })
  await assert.rejects(delayed, { name: 'AbortError' })
})

test('业务 Runtime 即使提供 platformMcp 也没有管理任务投影', async t => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  ctx.provide('businessRuntime', {})
  ctx.provide('platformMcp', {})
  await ctx.plugin({ name: 'hep-mcp-asset-view', apply: registerAssetMcpView })
  assert.equal(ctx.get('platformAssetMcpView'), undefined)
})
