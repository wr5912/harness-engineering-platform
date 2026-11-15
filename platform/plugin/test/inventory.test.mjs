import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { build } from 'esbuild'
import { managerSources } from '../build.mjs'
import { createBusinessRepository, isolateBusinessEnvironment, runManifest } from './fixtures/business-workspace.mjs'

isolateBusinessEnvironment(test)
const compiled = mkdtempSync(join(tmpdir(), 'inventory-module-'))
symlinkSync(new URL('../node_modules', import.meta.url), join(compiled, 'node_modules'), 'dir')
await build({ entryPoints: [new URL('../src/index.ts', import.meta.url).pathname], outfile: join(compiled, 'inventory.mjs'), bundle: true, platform: 'node', format: 'esm', loader: { '.svg': 'text' }, packages: 'external', plugins: [managerSources] })
const { createInventoryHandler, inventory } = await import(`file://${join(compiled, 'inventory.mjs')}`)
test.after(() => rmSync(compiled, { recursive: true, force: true }))
const runId = 'run-29a07c38-49b2-4c98-ae83-dc41e0cdd2ad'
function fixture(t, business = true) {
  const root = mkdtempSync(join(tmpdir(), 'inventory-data-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return business ? createBusinessRepository(root, { id: 'test-agent' }) : { root }
}
const put = (root, path, content) => { mkdirSync(join(root, path, '..'), { recursive: true }); writeFileSync(join(root, path), content) }

test('查询真实business目录及canonical Run来源，旧资产目录与无效名称不作为当前来源', t => {
  const f = fixture(t)
  for (const name of ['z-agent', 'Invalid']) mkdirSync(join(f.business, 'agents', name))
  writeFileSync(join(f.business, 'agents/file-agent'), '')
  put(f.root, `evolution/runs/${runId}/run.yaml`, runManifest(runId, { source: f.source, agentId: 'test-agent' }))
  mkdirSync(join(f.root, 'evolution/runs/run-invalid'), { recursive: true })
  put(f.root, `evolution/experiments/EXP-test-agent-001/runs/${runId}/run.yaml`, runManifest(runId, { source: 'business:ignored' }))
  const result = inventory(f.root)
  assert.equal(result.root, f.root)
  assert.equal(result.schema_version, '1.0')
  assert.ok(Number.isFinite(Date.parse(result.observed_at)))
  assert.deepEqual(result.agents, [{ id: 'test-agent', path: 'business-agents/agents/test-agent' }, { id: 'z-agent', path: 'business-agents/agents/z-agent' }])
  assert.deepEqual(result.experiments, [])
  assert.deepEqual(result.runs, [{ id: runId, experiment_id: f.source, path: `evolution/runs/${runId}` }])
})

test('空数据根可查询，缺失根纯读不初始化；canonical Run路径不可读取时明确失败', async t => {
  const { root } = fixture(t, false)
  assert.deepEqual(inventory(root).agents, [])
  assert.deepEqual(inventory(root).experiments, [])
  assert.deepEqual(inventory(root).runs, [])
  const missingPath = join(root, 'missing')
  const missing = await createInventoryHandler(missingPath)('inventory', {}, new AbortController().signal)
  assert.equal(missing.ok, false)
  assert.equal(missing.error.code, 'asset_read_failed')
  assert.equal(missing.error.details.filesystem_code, 'ENOENT')
  assert.equal(existsSync(missingPath), false, '读取不得创建工作区身份文件')
  put(root, 'evolution/runs', '')
  const unreadable = await createInventoryHandler(root)('inventory', {}, new AbortController().signal)
  assert.equal(unreadable.ok, false)
  assert.equal(unreadable.error.details.filesystem_code, 'ENOTDIR')
})

test('RPC固定数据根，每次刷新读取当前business目录，拒绝任意路径和未知操作', async t => {
  const f = fixture(t), handler = createInventoryHandler(f.root), signal = new AbortController().signal
  assert.equal((await handler('inventory', {}, signal)).value.agents.length, 1)
  mkdirSync(join(f.business, 'agents/new-agent'))
  assert.ok((await handler('inventory', {}, signal)).value.agents.some(agent => agent.id === 'new-agent'))
  assert.equal((await handler('inventory', { root: '/tmp' }, signal)).error.code, 'invalid_request')
  assert.equal((await handler('delete', {}, signal)).error.code, 'not_found')
  assert.equal((await handler('inventory', [], signal)).error.code, 'invalid_request')
  const cancelled = new AbortController(); cancelled.abort()
  assert.equal((await handler('inventory', {}, cancelled.signal)).error.code, 'aborted')
})

test('清单解析支持引号YAML及JSON，冲突、缺失、链接与冻结输入串用均保留未知', t => {
  const f = fixture(t), folder = `evolution/runs/${runId}`
  put(f.root, `${folder}/run.yaml`, runManifest(runId, { source: f.source, agentId: 'test-agent' }))
  assert.equal(inventory(f.root).runs[0].experiment_id, f.source)
  rmSync(join(f.root, folder, 'run.yaml'))
  const manifest = { run_id: runId, source_id: f.source, agent_id: 'test-agent', experiment_id: f.source, status: 'completed' }
  put(f.root, `${folder}/run.json`, JSON.stringify(manifest))
  assert.equal(inventory(f.root).runs[0].experiment_id, f.source)
  put(f.root, `${folder}/run.yaml`, runManifest(runId, { source: 'business:other', agentId: 'other' }))
  assert.equal(inventory(f.root).runs[0].experiment_id, 'business:unknown')
  rmSync(join(f.root, folder, 'run.yaml'))
  put(f.root, `${folder}/inputs.lock.json`, JSON.stringify({ source_id: 'business:other', run_id: runId }))
  assert.equal(inventory(f.root).runs[0].experiment_id, 'business:unknown')
  rmSync(join(f.root, folder, 'inputs.lock.json'))
  rmSync(join(f.root, folder, 'run.json'))
  assert.equal(inventory(f.root).runs[0].experiment_id, 'business:unknown')
  put(f.root, 'source.json', JSON.stringify(manifest))
  symlinkSync(join(f.root, 'source.json'), join(f.root, folder, 'run.json'))
  assert.equal(inventory(f.root).runs[0].experiment_id, 'business:unknown')
})
