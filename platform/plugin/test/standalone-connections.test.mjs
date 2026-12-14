import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { bindPlatformGroupConnection, mountMcpServers } from '../../../packages/host/hep-mcp/contracts/connections.ts'
import { harnessMcpConnections } from '@harness-engineering-platform/hep-mcp/harness-connections'

test('托管与独立装配读取相同的原生 Harness MCP 声明，JS 表达式保持数据', t => {
  const managed = mkdtempSync(join(tmpdir(), 'mcp-connections-'))
  t.after(() => rmSync(managed, { recursive: true, force: true }))
  const seed = join(managed, 'web-profile.seed.patch.yml')
  const legacy = '- insert:\n    - id: mcp-session-manager\n      name: file:///opt/dsh-managed/mcp-manager/index.mjs\n      config:\n        servers: [{id: seed, url: "http://seed.test/mcp"}]\n        groups: [{id: sample, members: [{serverId: seed, names: [read], resourceUris: ["sample:/example"]}]}]\n'
  writeFileSync(seed, legacy)
  const legacyConnections = harnessMcpConnections(managed, 'agent.patch.yml')
  assert.equal(legacyConnections.servers[0].id, 'seed')
  assert.deepEqual(legacyConnections.groups[0].members[0].resourceUris, ['sample:/example'])
  writeFileSync(seed, legacy.replace('file:///opt/dsh-managed/mcp-manager/index.mjs', 'file:///opt/harness-native-mcp/index.mjs'))
  assert.deepEqual(harnessMcpConnections(managed, 'agent.patch.yml'), legacyConnections)
  writeFileSync(join(managed, 'agent.patch.yml'), '- insert:\n    - name: /opt/runtime/mcp-manager.mjs\n      config:\n        servers:\n          - id: current\n            enabled: false\n            url: http://current.test/mcp\n            apiKey: !!js process.env.FIXTURE_KEY\n        groups: [{id: chosen, members: [{serverId: current, names: [read]}]}]\n')
  const config = harnessMcpConnections(managed, 'agent.patch.yml')
  assert.deepEqual(config.servers, [{ id: 'current', enabled: false, url: 'http://current.test/mcp',
    apiKey: 'process.env.FIXTURE_KEY', tools: { mode: 'all', names: [] } }])
  assert.deepEqual(config.groups, [{ id: 'chosen', members: [{ serverId: 'current', names: ['read'] }] }])
})

test('共同装配保留直接连接、明确选择和覆盖，分组使用当前入口与共享授权', () => {
  const direct = { id: 'source', serverName: 'source-name', enabled: false, url: 'http://direct.test/mcp',
    tools: { mode: 'all', names: [] } }
  const servers = [direct], groups = [{ id: 'local', members: [{ serverId: 'source', names: ['read'] }] }]
  const calls = []
  const connection = id => { calls.push(id); return { url: `http://current.test/hep/mcp/groups/${id}/v2`,
    headers: [{ name: 'Authorization', value: 'Bearer fixture' }] } }
  assert.equal(mountMcpServers(servers, groups, undefined, undefined, connection), servers)
  const mounted = mountMcpServers(servers, groups, ['source', 'missing', 'local'], {
    source: { serverName: 'source-alias' }, local: { tools: { mode: 'selected', names: ['read'] } },
  }, connection)
  assert.deepEqual(calls, ['local'])
  assert.equal(mounted.length, 2)
  assert.deepEqual(mounted[0], { ...direct, serverName: 'source-alias' })
  assert.equal(mounted[1].url, 'http://current.test/hep/mcp/groups/local/v2')
  assert.deepEqual(mounted[1].headers, [{ name: 'Authorization', value: 'Bearer fixture' }])
  assert.deepEqual(mounted[1].tools, { mode: 'selected', names: ['read'] })
  assert.equal(mounted[1].platformConnection, 'group')
  assert.equal(mounted[1].platformGroup, true)
  assert.deepEqual(servers, [direct], '装配不回写原生连接声明')
})

test('组身份绑定当前平台入口并保留协议版本，普通来源不参与组绑定', () => {
  const current = id => `http://current.test/hep/mcp/groups/${id}/v2`
  const original = { id: 'chosen', url: 'http://old.test/old/mcp/groups/chosen/v2', headers: [] }
  assert.equal(bindPlatformGroupConnection(original, current).url, current('chosen'))
  assert.equal(original.url, 'http://old.test/old/mcp/groups/chosen/v2')
  assert.equal(bindPlatformGroupConnection({ ...original, url: 'http://old.test/mcp/groups/chosen' }, current).url,
    'http://current.test/hep/mcp/groups/chosen')
  assert.equal(bindPlatformGroupConnection({ id: 'chosen', url: 'http://external.test/mcp' }, current), undefined)
  assert.equal(bindPlatformGroupConnection({ ...original, url: '/mcp/groups/chosen/v2' }, current).url, current('chosen'))
  assert.equal(bindPlatformGroupConnection({ ...original, url: '/mcp/groups/other/v2' }, current), undefined)
})
