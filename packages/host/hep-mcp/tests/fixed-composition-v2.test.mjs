import assert from 'node:assert/strict'
import test from 'node:test'
import { registerFixedCompositionTools, withFixedCompositionExecution } from '@harness-engineering-platform/hep-mcp/fixed-composition'

const digest = 'a'.repeat(64)
const versionId = 'b'.repeat(64)
const implementationDigest = 'c'.repeat(64)
const binding = {
  group_id: 'research-tools', group_link_version: 2, group_target_digest: digest,
  tool_name: 'query_asset_alerts', compositionId: 'asset-alerts',
  versionId, expectedImplementationDigest: implementationDigest, input_schema: { type: 'object' },
}

test('v2 固定组合在原生工具身份下调用同进程分组并核对版本', async () => {
  const registered = new Map(), observed = []
  const ctx = {
    tools: { register(tool) { registered.set(tool.name, tool) }, get(name) { return name === 'query_asset_alerts' ? { name } : undefined } },
    mcpSessionManager: {
      async listGroupTools(id, version) { observed.push(['list', id, version]); return {
        tools: [{ name: binding.tool_name, _meta: { 'io.deepseek.dsh/mcp-group-tool': {
          serverId: 'platform-compositions', kind: 'tool', sourceName: binding.tool_name } } }], _meta: { 'io.deepseek.dsh/mcp-group-target': { digest } },
      } },
      async callGroupTool(id, version, name, args, meta, exec) {
        observed.push(['call', id, version, name, args, meta, exec])
        return { isError: false, content: [], structuredContent: { version: { versionId, implementationDigest } } }
      },
    },
  }
  const alias = registerFixedCompositionTools(ctx, { query_asset_alerts: binding }).get('query_asset_alerts')
  const exec = { signal: new AbortController().signal, callId: 'call-1', agent: { session: { id: 'session-1' } } }
  const result = await withFixedCompositionExecution({ execution_id: 'outer', parent_run_id: 'run-1', case_id: 'U-ONE-001' },
    () => registered.get(alias).execute({ asset: 'asset-1' }, exec))
  assert.equal(result.isError, false)
  const call = observed.find(row => row[0] === 'call')
  assert.deepEqual(call.slice(1, 5), [binding.group_id, 2, binding.tool_name, { asset: 'asset-1' }])
  assert.equal(call[5]['io.deepseek.dsh/mcp-group-target'].digest, digest)
  assert.equal(call[5].harness.execution.session_id, 'session-1')
  assert.equal(call[5].harness.execution.parent_run_id, 'run-1')
  assert.equal(call[5].harness.execution.case_id, 'U-ONE-001')
  assert.equal(call[6], exec)
})

test('v2 固定组合使用本次发现摘要，同来源实际固定版本可继续调用', async () => {
  let called = false, currentMeta
  const registered = new Map()
  const ctx = {
    tools: { register(tool) { registered.set(tool.name, tool) }, get() { return {} } },
    mcpSessionManager: {
      async listGroupTools() { return { tools: [{ name: binding.tool_name, _meta: {
        'io.deepseek.dsh/mcp-group-tool': { serverId: 'platform-compositions', kind: 'tool', sourceName: binding.tool_name },
      } }], _meta: { 'io.deepseek.dsh/mcp-group-target': { digest: 'd'.repeat(64), version: 2 } } } },
      async callGroupTool(_id, _version, _name, _args, meta) {
        called = true; currentMeta = meta
        return { isError: false, content: [], structuredContent: { version: { versionId, implementationDigest } } }
      },
    },
  }
  const alias = registerFixedCompositionTools(ctx, { query_asset_alerts: binding }).get('query_asset_alerts')
  const result = await registered.get(alias).execute({}, {
    signal: new AbortController().signal, callId: 'call-2', agent: { session: { id: 'session-2' } },
  })
  assert.equal(result.isError, false)
  assert.equal(called, true)
  assert.deepEqual(currentMeta['io.deepseek.dsh/mcp-group-target'], { digest: 'd'.repeat(64), version: 2 })
  assert.equal(currentMeta.harness.versionId, versionId)
})

test('v2 固定组合不把其他来源的同名工具作为当前组合', async () => {
  const registered = new Map()
  let called = false
  const ctx = {
    tools: { register(tool) { registered.set(tool.name, tool) }, get() { return {} } },
    mcpSessionManager: {
      async listGroupTools() { return { tools: [{ name: binding.tool_name, _meta: {
        'io.deepseek.dsh/mcp-group-tool': { serverId: 'another-source', kind: 'tool', sourceName: binding.tool_name },
      } }], _meta: { 'io.deepseek.dsh/mcp-group-target': { digest } } } },
      async callGroupTool() { called = true },
    },
  }
  const alias = registerFixedCompositionTools(ctx, { query_asset_alerts: binding }).get('query_asset_alerts')
  await assert.rejects(registered.get(alias).execute({}, {
    signal: new AbortController().signal, callId: 'call-3', agent: { session: { id: 'session-3' } },
  }), /固定组合执行失败/)
  assert.equal(called, false)
})

test('v2 固定组合保留其他实际版本与实现摘要的失败回执', async () => {
  for (const actual of [
    { versionId: 'd'.repeat(64), implementationDigest },
    { versionId, implementationDigest: 'd'.repeat(64) },
  ]) {
    const registered = new Map(), ctx = {
      tools: { register(tool) { registered.set(tool.name, tool) }, get() { return {} } },
      mcpSessionManager: {
        async listGroupTools() { return { tools: [{ name: binding.tool_name, _meta: {
          'io.deepseek.dsh/mcp-group-tool': { serverId: 'platform-compositions', kind: 'tool', sourceName: binding.tool_name },
        } }] } },
        async callGroupTool() { return { content: [], structuredContent: { version: actual } } },
      },
    }
    const alias = registerFixedCompositionTools(ctx, { query_asset_alerts: binding }).get('query_asset_alerts')
    const result = await registered.get(alias).execute({}, {
      signal: new AbortController().signal, callId: 'call-version', agent: { session: { id: 'session-version' } },
    })
    assert.equal(result.isError, true)
    assert.deepEqual(result.structuredContent.version, actual)
  }
})
