import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { setEnvironment } from '../../../packages/host/hep-context/contracts/environment.ts'
import { mcpAuthorityProjectionPath, writeMcpAuthorityProjection } from '@harness-engineering-platform/hep-mcp/credential-projection'
import { isolatedWorkspace } from '../../support/testkit.mts'
import { bindPlatformEntry } from '../../../packages/host/hep-context/contracts/platform-entry.ts'
import { platformGroupUrl, platformSourceUrl } from '../../../packages/host/hep-mcp/contracts/platform-links.ts'
import { encode } from '../../../packages/host/hep-mcp/contracts/configuration-codec.ts'
import { McpConfigStore } from '../../../packages/host/hep-mcp/contracts/configuration-store.ts'
import { readMcpRuntimeCatalog } from '../../../packages/host/hep-mcp/contracts/runtime-catalog.ts'
import { platformMcpConfigurationScope } from '@harness-engineering-platform/hep-mcp/mcp-configuration-scope'

for (const postgres of [false, true]) {
  test(`MCP ${postgres ? 'PostgreSQL 投影' : '文件登记'}保留登记地址，平台出口随运行入口变化`, async t => {
    const { data, program } = isolatedWorkspace(t, 'hep-mcp-runtime-address-')
    setEnvironment({ root: program, entries: [`HEP_MCP_PG_ENABLED=${postgres}`] })
    const previous = `http://192.0.2.1:${postgres ? 18121 : 18120}/hep/`
    const legacyAlias = `http://192.0.2.1:${postgres ? 18120 : 18121}`
    const current = 'https://platform.example.test/hep/'
    const fixture = {
      servers: [
        { id: 'openapi', specUrl: `${previous}spec?locale=zh`, loginUrl: `${previous}login`,
          authType: 'login', loginTokenPath: 'token', tools: { mode: 'all', names: [] } },
        { id: 'native', url: `${legacyAlias}/legacy/mcp`, managementUrl: `${previous}manage`, tools: { mode: 'all', names: [] } },
        { id: 'external', url: 'http://192.0.2.1:28443/legacy/mcp', tools: { mode: 'all', names: [] } },
        { id: 'other-path', url: `${legacyAlias}/legacy-external/mcp`, tools: { mode: 'all', names: [] } },
        { id: 'other-host', url: 'http://other.example.test:18120/legacy/mcp', tools: { mode: 'all', names: [] } },
      ],
      groups: [{ id: 'tools', members: [
        { serverId: 'openapi', names: [], resourceUris: [`${previous}docs/1`], resourceTemplates: [`${previous}docs/{id}{?view}`] },
        { serverId: 'external', names: [], resourceUris: [`${previous}external-owned`] },
      ] }],
      sharedToken: 'fixture-publication-token',
    }
    const manager = join(data, 'mcp/manager.json'), access = join(data, 'config/business-access.json')
    mkdirSync(join(data, 'mcp'), { recursive: true })
    mkdirSync(join(data, 'config'), { recursive: true })
    writeFileSync(access, JSON.stringify({ gateway: { managementUrl: previous } }))
    writeFileSync(manager, JSON.stringify(encode(postgres ? { ...fixture, servers: [] } : fixture)))
    const { servers, sharedToken } = fixture
    const authority = { revision: 'a'.repeat(64), servers, sharedToken }
    if (postgres) writeMcpAuthorityProjection(data, authority)
    const store = new McpConfigStore(platformMcpConfigurationScope(data, program), () => {})
    const canonical = store.view(), sourceBytes = readFileSync(manager), accessBytes = readFileSync(access)
    const authorityBytes = postgres ? readFileSync(mcpAuthorityProjectionPath(data)) : undefined

    bindPlatformEntry(data, current)
    assert.equal(platformSourceUrl(data, 'native'), `${current}mcp/servers/native/v2`)
    assert.equal(platformGroupUrl(data, 'tools'), `${current}mcp/groups/tools/v2`)
    store.prepareRuntimeCatalog()
    const projected = readMcpRuntimeCatalog(data)
    assert.equal(projected.servers[0].specUrl, `${previous}spec?locale=zh`)
    assert.equal(projected.servers[1].url, `${legacyAlias}/legacy/mcp`)
    assert.equal(projected.servers[0].loginUrl, undefined)
    assert.deepEqual(projected.groups, canonical.value.groups)
    assert.deepEqual(store.view(), canonical)
    assert.deepEqual(readFileSync(manager), sourceBytes)
    assert.deepEqual(readFileSync(access), accessBytes)
    if (postgres) assert.deepEqual(readFileSync(mcpAuthorityProjectionPath(data)), authorityBytes)

    await store.save([{ op: 'set', path: ['servers', 0, 'description'], value: 'fixture' }], canonical.revision,
      async (revision, saved) => {
        assert.equal(revision, authority.revision)
        assert.equal(saved.servers[0].specUrl, `${previous}spec?locale=zh`)
        return { ...authority, revision: 'b'.repeat(64), servers: saved.servers }
      })
    assert.equal(store.view().value.servers[0].specUrl, `${previous}spec?locale=zh`)
    assert.equal(readMcpRuntimeCatalog(data).servers[0].specUrl, `${previous}spec?locale=zh`)
  })
}
