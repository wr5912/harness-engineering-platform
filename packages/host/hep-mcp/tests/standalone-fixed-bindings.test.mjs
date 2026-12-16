import test from 'node:test'
import assert from 'node:assert/strict'
import { fixedCompositionToolName, registerFixedCompositionTools } from '@harness-engineering-platform/hep-mcp/fixed-composition'

const binding = { group_id: 'business', group_link_version: 2, group_target_digest: 'a'.repeat(64), tool_name: 'query_asset_alerts', compositionId: 'asset-alerts', versionId: 'b'.repeat(64), expectedImplementationDigest: 'c'.repeat(64), input_schema: { type: 'object' } }
function fixture(options = {}) {
  const tools = new Map(), observed = [], discoveries = []
  let connection = { url: 'http://platform.test/hep/mcp/groups/business/v2', headers: { Authorization: 'Bearer configured' } }
  const context = {
    tools: { register(tool) { tools.set(tool.name, tool) }, get() { return {} } },
    mcpSessionManager: {
      async listGroupTools(id, version, signal) {
        assert.equal(id, binding.group_id); assert.equal(version, 2)
        signal.throwIfAborted()
        discoveries.push({ id, version })
        if (options.changeConnection) connection = { url: 'http://changed.test/mcp', headers: { Authorization: 'Bearer current' } }
        return { tools: [{ name: binding.tool_name, _meta: { 'io.deepseek.dsh/mcp-group-tool': { serverId: 'platform-compositions', kind: 'tool', sourceName: binding.tool_name } } }], _meta: { 'io.deepseek.dsh/mcp-group-target': { digest: binding.group_target_digest } } }
      },
      async callGroupTool(id, version, name, args, meta, execution) {
        assert.equal(id, binding.group_id); assert.equal(version, 2); assert.equal(name, binding.tool_name)
        execution.signal.throwIfAborted()
        observed.push({ id, version, name, arguments: args, _meta: meta, execution, connection })
        return { content: [], structuredContent: { version: { versionId: options.wrongVersion ? 'd'.repeat(64) : binding.versionId,
          implementationDigest: options.wrongImplementation ? 'd'.repeat(64) : binding.expectedImplementationDigest } } }
      },
    },
  }
  const aliases = registerFixedCompositionTools(context, { business_tool: binding })
  return { alias: aliases.get('business_tool'), observed, discoveries,
    execute: () => tools.get(aliases.get('business_tool')).execute({}, { signal: new AbortController().signal, agent: { session: { id: 'session-one' } }, callId: 'call-one' }) }
}
test('独立固定组合复用公共分组服务，保留原生执行身份与版本回执', async () => {
  const f = fixture()
  assert.equal(f.alias, fixedCompositionToolName('business_tool', binding))
  assert.notEqual((await f.execute()).isError, true)
  assert.equal(f.observed[0]._meta.harness.versionId, binding.versionId)
  assert.equal(f.observed[0]._meta.harness.expectedImplementationDigest, binding.expectedImplementationDigest)
  assert.equal(f.observed[0]._meta.harness.execution.session_id, 'session-one')
  assert.equal(f.observed[0].execution.agent.session.id, 'session-one')
  assert.equal(f.observed[0].execution.callId, 'call-one')
  assert.deepEqual(f.discoveries, [{ id: binding.group_id, version: 2 }])
})
test('平台返回其他版本不能被当作固定版本成功', async () => {
  const f = fixture({ wrongVersion: true })
  assert.equal((await f.execute()).isError, true)
})
test('实际实现摘要不一致时不能被当作固定版本成功', async () => {
  const f = fixture({ wrongImplementation: true })
  assert.equal((await f.execute()).isError, true)
})
test('发现后地址和凭据变更由公共管理器使用当前连接，不要求重建业务实例', async () => {
  const f = fixture({ changeConnection: true })
  assert.notEqual((await f.execute()).isError, true)
  assert.equal(f.observed.length, 1)
  assert.deepEqual(f.observed[0].connection, { url: 'http://changed.test/mcp', headers: { Authorization: 'Bearer current' } })
})
