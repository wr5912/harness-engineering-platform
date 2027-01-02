import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { bindPlatformEntry } from '../../../host/hep-context/contracts/platform-entry.ts'
import { compositionVersionId, publishCompositionVersion } from '../../../host/hep-mcp/contracts/composition-catalog.ts'
import { mcpRuntimeCatalogPath } from '../../../host/hep-mcp/contracts/runtime-catalog.ts'
import { projectedRegistration } from '../../../host/hep-instances/contracts/route-projection-write.ts'
import { renderBusinessInstance } from './business.ts'
import { businessFixture as fixture, yaml } from './fixtures/business-startup.mjs'

test('原生组合选择从当前只读证明生成部署登记，缺证和旧规则回到原发布入口', t => {
  const f = fixture(t), seed = join(f.managed, 'web-profile.seed.patch.yml')
  bindPlatformEntry(f.config.assetRoot, 'http://current.example/hep/')
  const rows = yaml.load(readFileSync(seed, 'utf8'))
  rows[0].insert[0].config.servers = [{ id: 'composition', url: '/mcp/groups/composition/v2', nativeBusiness: true }]
  rows[0].insert[0].config.groups = []
  writeFileSync(seed, yaml.dump(rows))
  writeFileSync(join(f.config.pluginRoot, 'business/packages/hep-business-runtime/package.json'), JSON.stringify({ hepNativeBusinessMcp: 1 }))
  const projection = mcpRuntimeCatalogPath(f.config.assetRoot)
  const catalog = JSON.parse(readFileSync(projection, 'utf8'))
  catalog.groups = [{ id: 'composition', members: [{ serverId: 'platform-compositions', names: ['read_sample'] }] }]
  writeFileSync(projection, JSON.stringify(catalog))
  mkdirSync(join(f.config.assetRoot, 'mcp'), { recursive: true })
  const compositionPath = join(f.config.assetRoot, 'mcp/compositions.json')
  const entry = { id: 'read-sample' }, implementation = '1'.repeat(64)
  const config = { toolName: 'read_sample', title: '固定只读样本', description: '', connectionId: 'soc', implementation }
  const leaves = [{ operationId: 'get_asset', target: 'http://127.0.0.1/notes/{asset}', queryParameters: [] },
    { operationId: 'list_alerts', target: 'http://127.0.0.1/labels', queryParameters: ['assetId'] }]
    .map(leaf => ({ ...leaf, serverId: 'soc', method: 'GET', contractDigest: '2'.repeat(64) }))
  publishCompositionVersion(entry, config, implementation, undefined, {
    schemaVersion: 1, versionId: compositionVersionId(config), implementationDigest: implementation, leaves,
  })
  const access = { schemaVersion: 1, enabled: true, operations: [
    { serverId: 'platform-compositions', operationId: config.toolName, target: 'fixture://composition', method: 'TOOLS/CALL', kind: 'read' },
    ...leaves.map(({ serverId, operationId, target, method, queryParameters }) => ({ serverId, operationId, target, method, queryParameters, kind: 'read' })),
  ] }
  const accessFile = join(f.config.assetRoot, 'config/business-access.json')
  writeFileSync(accessFile, JSON.stringify(access))
  const render = options => renderBusinessInstance(f.config, { ...f.input, accessMode: 'authenticated', identityMode: 'published', ...options })
  const previous = render({ materializeRuntimeBundle: true })
  assert.equal(previous.registration.native_mcp_group_ids, undefined)
  writeFileSync(compositionPath, JSON.stringify({ schema_version: '1.0', compositions: [entry] }))
  const selected = render()
  assert.deepEqual(selected.registration.native_mcp_group_ids, ['composition'])
  assert.deepEqual(selected.runtimeConfig.nativeMcpGroupIds, ['composition'])
  assert.ok(yaml.load(selected.patch).some(row => row.id === 'mcp-resources' && row.disabled === true))
  const hasCompatibilityManager = value => yaml.load(value.patch).flatMap(row => row.insert ?? []).some(entry => entry.id === 'business-mcp-manager')
  assert.equal(hasCompatibilityManager(selected), false)
  const pinned = render({ runtimeBundle: previous.registration.runtime_bundle })
  assert.equal(hasCompatibilityManager(pinned), false)
  assert.equal(pinned.registration.runtime_bundle, previous.registration.runtime_bundle)
  assert.deepEqual(projectedRegistration({ business_control: selected.registration }).business_control.native_mcp_group_ids, ['composition'])
  access.operations[2].queryParameters = ['assetId', 'undeclared']
  writeFileSync(accessFile, JSON.stringify(access))
  const fallback = render()
  assert.equal(fallback.registration.native_mcp_group_ids, undefined)
  assert.equal(hasCompatibilityManager(fallback), true)
})

test('只消费发布组合的业务 Profile 关闭资源插件，混合 Profile 保留显式旧资源', t => {
  const f = fixture(t), source = join(f.managed, 'web-profile.seed.patch.yml')
  bindPlatformEntry(f.config.assetRoot, 'http://current.example/hep/')
  const projected = mcpRuntimeCatalogPath(f.config.assetRoot)
  const catalog = JSON.parse(readFileSync(projected, 'utf8'))
  catalog.groups = [
    { id: 'composition', members: [{ serverId: 'platform-compositions', names: ['run_report'] }] },
    { id: 'legacy', members: [{ serverId: 'soc', names: [], resourceUris: ['fixture://notes'] }] },
  ]
  writeFileSync(projected, JSON.stringify(catalog))
  const seed = yaml.load(readFileSync(source, 'utf8'))
  const { config } = seed[0].insert[0]
  const group = id => ({ id, url: `/mcp/groups/${id}/v2` })
  const render = servers => {
    config.servers = servers
    writeFileSync(source, yaml.dump(seed))
    return yaml.load(renderBusinessInstance(f.config, f.input).patch)
  }
  const composition = render([group('composition')])
  assert.ok(composition.some(row => row.id === 'mcp-resources' && row.disabled === true))
  assert.ok(composition.some(row => row.id === 'mcp-manager' && row.disabled === true))
  const mixed = render([group('composition'), group('legacy')])
  assert.ok(!mixed.some(row => row.id === 'mcp-resources' && row.disabled === true))
  const runtime = mixed.flatMap(row => row.insert ?? []).find(row => row.id === 'hep-business-runtime')
  assert.deepEqual(runtime.config.compositionResultGroupIds, ['composition'])
  const manager = mixed.flatMap(row => row.insert ?? []).find(row => row.id === 'business-mcp-manager')
  assert.deepEqual(manager.config.servers.map(row => row.id), ['composition', 'legacy'])
})
