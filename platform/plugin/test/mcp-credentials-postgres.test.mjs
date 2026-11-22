import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdir, readFile, rename, stat, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { setEnvironment } from '../../env/config.mts'
import { createMcpContractStore } from '../../store/mcp-contracts.mts'
import { mcpAuthorityProjectionPath } from '../../store/mcp-credentials-projection.mts'
import { refreshMcpRegistry } from '../../store/mcp-credentials.mts'
import { isolatedWorkspace } from '../../testkit/index.mts'
import { McpConfigStore, mcpRuntimeCatalogPath, readMcpSharedToken } from '../src/mcp/store.ts'

const program = fileURLToPath(new URL('../../../', import.meta.url))
const fixtureKey = 'test-local-weather-credential'
const fixtureToken = 'b'.repeat(64)
const service = { id: 'weather', kind: 'openapi', url: 'http://127.0.0.1:1/weather.json', authKind: 'header' }

function call(data, env, ...args) {
  return spawnSync(process.execPath, [join(program, 'platform/hep.mts'), 'data', 'migrate-domain', 'mcp', '--data-root', data, '--json', ...args],
    { cwd: program, env: { ...process.env, ...env }, encoding: 'utf8', timeout: 20000 })
}

async function configure(data, value = fixtureKey, bearer = fixtureToken) {
  const document = { schemaVersion: 2, publicationAuth: { bearerToken: bearer }, groups: [],
    servers: [{ id: service.id, specUrl: service.url, enabled: true, tools: { mode: 'all', names: [] },
      auth: { type: 'header', name: 'X-Fixture-Authorization', value } },
    { id: 'calendar', enabled: false, tools: { mode: 'selected', names: [] }, auth: { type: 'none' } }] }
  await mkdir(join(data, 'mcp'), { recursive: true })
  const path = join(data, 'mcp/manager.json')
  await writeFile(path, JSON.stringify(document, null, 2) + '\n', { mode: 0o600 })
  return path
}

test('MCP 迁移预览只公开登记元数据，源配置字节保持一致', async t => {
  const { data, env } = isolatedWorkspace(t, 'hep-mcp-plan-')
  const path = await configure(data)
  const before = await readFile(path)
  const result = call(data, env, '--dry-run')
  assert.equal(result.status, 0, result.stderr)
  const plan = JSON.parse(result.stdout)
  assert.deepEqual(plan.services.map(item => [item.id, item.credential_configured]), [['weather', true], ['calendar', false]])
  assert.equal(plan.publication_configured, true)
  assert.equal(result.stdout.includes(fixtureKey) || result.stdout.includes(fixtureToken), false)
  assert.deepEqual(await readFile(path), before)
})

const urlFile = process.env.HEP_TEST_MCP_REGISTRY_POSTGRES_FILE
test('隔离 PG 导入服务、凭据和 LKG，激活后不读取旧凭据且拒绝跨工作区投影', { skip: !urlFile }, async t => {
  const { data, env, program: installed } = isolatedWorkspace(t, 'hep-mcp-registry-pg-')
  const path = await configure(data)
  const before = await readFile(path)
  const observation = createMcpContractStore(data, urlFile)
  const observed = await observation.observe(service, { at: '2026-11-22T00:00:00.000Z', latencyMs: 2,
    catalog: { tools: [{ name: 'forecast', fixed: 'fixture-contract' }] } })
  assert.ok(observed.lkgDigest)
  const plan = JSON.parse(call(data, env, '--dry-run').stdout)
  const apply = () => call(data, env, '--apply', '--source-digest', plan.source_digest, '--url-file', urlFile)
  const imported = apply()
  assert.equal(imported.status, 0, imported.stderr)
  assert.equal(JSON.parse(imported.stdout).status, 'imported')
  assert.equal(JSON.parse(apply().stdout).status, 'unchanged')
  assert.equal(imported.stdout.includes(fixtureKey) || imported.stdout.includes(fixtureToken), false)
  assert.equal((await observation.status([service.id])).get(service.id).lkgDigest, observed.lkgDigest)
  const activated = call(data, env, '--activate', '--source-digest', plan.source_digest, '--url-file', urlFile)
  assert.equal(activated.status, 0, activated.stderr)
  assert.deepEqual(await readFile(path), before)
  const projection = mcpAuthorityProjectionPath(data)
  assert.equal((await stat(projection)).mode & 0o777, 0o600)
  await mkdir(join(installed, 'platform/plugin'), { recursive: true })
  await symlink(join(program, 'platform/plugin/node_modules'), join(installed, 'platform/plugin/node_modules'))
  setEnvironment({ root: installed, entries: ['HEP_MCP_PG_ENABLED=true', 'HEP_DATABASE_URL_FILE=' + urlFile] })
  const previous = process.env.HEP_ROOT
  process.env.HEP_ROOT = installed
  t.after(() => { if (previous === undefined) delete process.env.HEP_ROOT; else process.env.HEP_ROOT = previous })
  await configure(data, 'older-fixture-file-only', 'd'.repeat(64))
  const config = new McpConfigStore(data, () => {})
  assert.equal(config.view().value.servers[0].apiKey, fixtureKey)
  assert.equal(readMcpSharedToken(data), fixtureToken)
  config.prepareRuntimeCatalog()
  const projectedRuntime = await readFile(mcpRuntimeCatalogPath(data), 'utf8')
  assert.equal(JSON.parse(projectedRuntime).authority, 'postgres')
  assert.equal(projectedRuntime.includes(fixtureKey), false)
  await rename(projection, projection + '.backup')
  assert.throws(() => config.view(), /PostgreSQL MCP 投影缺失/)
  assert.throws(() => readMcpSharedToken(data), /PostgreSQL MCP 投影缺失/)
  await refreshMcpRegistry(data, urlFile)
  assert.equal(config.view().value.servers[0].apiKey, fixtureKey)
  const other = isolatedWorkspace(t, 'hep-mcp-registry-other-')
  await configure(other.data, 'other-weather-fixture', 'e'.repeat(64))
  const otherPlan = JSON.parse(call(other.data, other.env, '--dry-run').stdout)
  const otherImport = call(other.data, other.env, '--apply', '--source-digest', otherPlan.source_digest, '--url-file', urlFile)
  assert.equal(otherImport.status, 0, otherImport.stderr)
  const otherTarget = call(other.data, other.env, '--activate', '--source-digest', otherPlan.source_digest, '--url-file', urlFile)
  assert.equal(otherTarget.status, 0, otherTarget.stderr)
  const otherStore = new McpConfigStore(other.data, () => {})
  assert.equal(otherStore.view().value.servers[0].apiKey, 'other-weather-fixture')
  assert.equal(config.view().value.servers[0].apiKey, fixtureKey)
  await writeFile(mcpAuthorityProjectionPath(other.data), await readFile(projection))
  assert.throws(() => otherStore.view(), /PostgreSQL MCP 投影缺失或无效/)
})
