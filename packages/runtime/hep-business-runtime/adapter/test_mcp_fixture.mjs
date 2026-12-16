import { bindPlatformEntry } from '../../../host/hep-context/contracts/platform-entry.ts'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import test from 'node:test'
import { projectMcpFixture, renderMcpFixtureCompose } from './mcp-fixture.mts'
import { validateMcpFixture } from '../../../host/hep-evaluation/contracts/mcp-fixture.ts'
import { createBusinessRepository, isolateBusinessEnvironment } from '../../../../tests/support/business-workspace.mjs'

isolateBusinessEnvironment(test)
test.beforeEach(() => {
  const plugin = join(process.env.HARNESS_PROGRAM_ROOT, 'packages/tooling/hep-deploy/platform-support/plugin')
  mkdirSync(plugin, { recursive: true })
  const dependencies = fileURLToPath(new URL('../../../tooling/hep-deploy/platform-support/plugin/node_modules', import.meta.url))
  symlinkSync(dependencies, join(plugin, 'node_modules'), 'dir')
})

const yaml = createRequire(new URL('../../../tooling/hep-deploy/platform-support/plugin/package.json', import.meta.url))('js-yaml')
const write = (root, path, text) => {
  const file = join(root, path)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text)
}
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'mcp-fixture-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const business = createBusinessRepository(root), candidate = business.agent
  write(candidate, 'dsh/managed/web-profile.seed.patch.yml', '- insert:\n  - id: mcp-session-manager\n    config:\n      servers:\n      - id: readonly\n        serverName: readonly\n        enabled: false\n        url: http://old.test/mcp\n        headers: [{name: Authorization, value: ""}]\n        tools: {mode: selected, names: [get_asset]}\n      groups: [{id: original, members: [{serverId: readonly, names: [get_asset]}]}]\n')
  return { candidate, data: join(root, 'data') }
}
const mapping = { schema_version: 1, mode: 'mock', connections: [{ server_id: 'readonly', original_url: 'http://old.test/mcp', url: 'http://127.0.0.1:53001/mcp/', enabled: true }] }

test('原生 v3 只从 dsh-home 的固定 Profile 读取 Mock 连接来源', t => {
  const { candidate } = fixture(t)
  const original = readFileSync(join(candidate, 'dsh/managed/web-profile.seed.patch.yml'), 'utf8')
  write(candidate, 'harness.yaml', "schema_version: '3.0'\nloadable_assets: {profile: web, home: dsh-home}\n")
  write(candidate, 'dsh/managed/web-profile.seed.patch.yml', '- id: legacy\n')
  write(candidate, 'dsh-home/profiles/web/cordis.patch.yml', original)
  const projected = projectMcpFixture(candidate, Buffer.from(JSON.stringify(mapping)))
  assert.equal(yaml.load(projected.patch)[0].config.servers[0].url, mapping.connections[0].url)
})

test('Mock 连接映射只改变目标和显式启用状态，保留公开工具名与原来源字节', t => {
  const f = fixture(t), before = readFileSync(join(f.candidate, 'dsh/managed/web-profile.seed.patch.yml'))
  const bytes = Buffer.from(JSON.stringify(mapping, null, 2) + '\n'), projected = projectMcpFixture(f.candidate, bytes)
  const patch = yaml.load(projected.patch)[0]
  assert.equal(projected.metadata.sha256, createHash('sha256').update(bytes).digest('hex'))
  assert.equal(projected.metadata.mode, 'mock')
  assert.deepEqual(patch.config.servers[0], { id: 'readonly', serverName: 'readonly', enabled: true,
    url: mapping.connections[0].url, tools: { mode: 'selected', names: ['get_asset'] }, headers: [] })
  assert.deepEqual(readFileSync(join(f.candidate, 'dsh/managed/web-profile.seed.patch.yml')), before)
  assert.throws(() => projectMcpFixture(f.candidate, Buffer.from(JSON.stringify({ ...mapping, connections: [{ ...mapping.connections[0], original_url: 'http://wrong.test/' }] }))), /原链接与固定来源不一致/)
  for (const invalid of [{ ...mapping, mode: 'production' }, { ...mapping, connections: [mapping.connections[0], mapping.connections[0]] },
    { ...mapping, connections: [{ ...mapping.connections[0], headers: [{ name: 'Authorization', value: 'credential' }] }] },
    { ...mapping, connections: [{ ...mapping.connections[0], url: 'https://user:pass@example.test/' }] }]) assert.throws(() => validateMcpFixture(invalid))
})

test('Mock 按固定分组引用匹配，未映射组保持宿主投影', t => {
  const f = fixture(t)
  const seed = 'dsh/managed/web-profile.seed.patch.yml'
  write(f.candidate, seed, `- id: mcp-session-manager
  config:
    servers:
    - id: readonly
      url: /mcp/groups/readonly/v2
    - id: passthrough
      enabled: true
      url: /mcp/groups/passthrough/v2
`)
  write(f.data, 'config/sites.json', '{"platform":"/workspace/"}')
  bindPlatformEntry(f.data, 'https://platform.example.invalid/workspace/')
  const changed = { ...mapping, connections: [{ ...mapping.connections[0], original_url: '/mcp/groups/readonly/v2' }] }
  const result = projectMcpFixture(f.candidate, Buffer.from(JSON.stringify(changed)), f.data)
  const servers = yaml.load(result.patch)[0].config.servers
  assert.equal(servers[0].url, changed.connections[0].url)
  assert.equal(servers[1].url, 'https://platform.example.invalid/workspace/mcp/groups/passthrough/v2')
  const wrong = { ...mapping, connections: [{ ...mapping.connections[0], original_url: '/mcp/groups/other/v2' }] }
  assert.throws(() => projectMcpFixture(f.candidate, Buffer.from(JSON.stringify(wrong)), f.data), /地址无效/)
})

test('原生 HOME 的 Mock 读取实际 Bundle 和 Profile 路径', t => {
  const { candidate } = fixture(t)
  const native = 'dsh/profiles/web'
  write(candidate, 'harness.yaml', "schema_version: '2.0'\nloadable_assets: {home: dsh, profile: web}\n")
  write(candidate, `${native}/harness-bundle/cordis.patch.yml`, readFileSync(join(candidate, 'dsh/managed/web-profile.seed.patch.yml')))
  write(candidate, `${native}/cordis.patch.yml`, '[]\n')
  const patch = projectMcpFixture(candidate, Buffer.from(JSON.stringify(mapping))).patch
  assert.equal(yaml.load(patch)[0].config.servers[0].url, mapping.connections[0].url)
})

test('MCP Mock patch在原生启动命令最后加载，挂载只读且不改变已有来源挂载', () => {
  const original = { services: { dsh: { command: ['--profile', 'web', '--patch', '/original.yml', '--no-open'], volumes: [{ source: '/candidate', target: '/opt/dsh-managed', read_only: true }] } } }
  const projected = yaml.load(renderMcpFixtureCompose(yaml.dump(original), '/instance/fixture.yml'))
  assert.deepEqual(projected.services.dsh.command, ['--profile', 'web', '--patch', '/original.yml', '--patch', '/opt/harness-evaluation/mcp.fixture.patch.yml', '--no-open'])
  assert.deepEqual(projected.services.dsh.volumes[0], original.services.dsh.volumes[0])
  assert.equal(projected.services.dsh.volumes[1].read_only, true)
})
