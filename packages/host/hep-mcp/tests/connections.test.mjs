import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import test from 'node:test'
import { coldMcpPackage } from './cold-source-fixture.mjs'

test('H03 连接合同在无管理制品和依赖目录时同时支持公开出口和冷源码入口', t => {
  const root = coldMcpPackage(t, ['connections'])
  execFileSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict'
    import * as connections from '@harness-engineering-platform/hep-mcp/connections'
    assert.equal(connections, await import('./contracts/connections.ts'))
    const {
      bindPublishedMcpConnection, COMPOSITION_SERVICE_ID, hasGroupCompositionMember, isPlatformGroupReference,
      isPublishedCompositionGroup, isReservedCompositionToolName, mountMcpServers,
    } = connections
    const context = await import('../hep-context/contracts/mcp-group-reference.ts')
    assert.equal(isPlatformGroupReference, context.isPlatformGroupReference)
    const published = { members: [{ serverId: COMPOSITION_SERVICE_ID }] }
    const mixed = { members: [{ serverId: 'inventory' }, ...published.members] }
    assert.equal(hasGroupCompositionMember(published), true)
    assert.equal(hasGroupCompositionMember(mixed), true)
    assert.equal(hasGroupCompositionMember({ members: [mixed.members[0]] }), false)
    assert.equal(hasGroupCompositionMember({ members: [] }), false)
    assert.equal(isPublishedCompositionGroup(published), true)
    assert.equal(isPublishedCompositionGroup({ members: [] }), false)
    assert.equal(isPublishedCompositionGroup(mixed), false)
    for (const name of ['list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource',
      'list_compositions', 'remote__get_composition_run', 'remote__publishComposition']) {
      assert.equal(isReservedCompositionToolName(name), true, name)
    }
    assert.equal(isReservedCompositionToolName('inventory__list_assets'), false)
    const group = { id: 'inventory', url: '/mcp/groups/inventory/v2' }
    assert.equal(isPlatformGroupReference(group), true)
    assert.equal(isPlatformGroupReference({ ...group, url: '/mcp/groups/other/v2' }), false)
    const endpoint = id => 'https://current.test/hep/mcp/servers/' + id + '/v2'
    const server = { id: 'inventory', url: 'https://previous.test/hep/mcp/servers/inventory/v2', headers: [] }
    assert.deepEqual(bindPublishedMcpConnection(server, 'servers', endpoint), { ...server, url: endpoint(server.id) })
    assert.equal(bindPublishedMcpConnection({ ...server, url: '/mcp/servers/inventory' }, 'servers', endpoint), undefined)
    assert.deepEqual(mountMcpServers([server], [group], ['inventory', 'absent'], {}, undefined), [server])
  `], { cwd: root })
})
