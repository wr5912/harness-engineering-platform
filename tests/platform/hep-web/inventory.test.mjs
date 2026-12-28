import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire, registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createBusinessRepository, isolateBusinessEnvironment, runManifest } from '../../support/business-workspace.mjs'
import { registerProgramPluginSources } from '../../support/program-plugin-sources.mjs'

isolateBusinessEnvironment(test)
const programRoot = new URL('../../../', import.meta.url)
const { dump, load } = createRequire(new URL('packages/host/hep-web/package.json', programRoot))('js-yaml')
const sources = registerProgramPluginSources(programRoot)
const unavailableRunFiles = registerHooks({
  resolve(specifier, context, next) {
    if (/\/(?:run-files\.ts|hep-evaluation\/runs)$/.test(specifier)) throw new Error('评测文件模块不可装载')
    return next(specifier, context)
  },
})
test.after(() => { unavailableRunFiles.deregister(); sources.deregister() })
const { createInventoryHandler, inventory } = await import('@harness-engineering-platform/hep-web/host-services')
const runId = 'run-29a07c38-49b2-4c98-ae83-dc41e0cdd2ad'
const contractRoot = new URL('contract/', `file://${process.env.HARNESS_BUSINESS_AGENTS_ROOT ?? new URL('../../../../manager-workspace/business-agents', import.meta.url).pathname}/`)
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
  const previousProgram = process.env.HARNESS_PROGRAM_ROOT
  process.env.HARNESS_PROGRAM_ROOT = root
  t.after(() => {
    if (previousProgram === undefined) delete process.env.HARNESS_PROGRAM_ROOT
    else process.env.HARNESS_PROGRAM_ROOT = previousProgram
  })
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
  const workspace = await createInventoryHandler(root)('workspace', {}, new AbortController().signal)
  assert.equal(workspace.ok, true)
  assert.deepEqual(workspace.value.runs, [])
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

test('已登记的评测存储失败时资产查询仍可用，运行清单不回退到旧文件', async t => {
  await assert.rejects(import('@harness-engineering-platform/hep-evaluation/runs'), /评测文件模块不可装载/)
  await assert.rejects(import(new URL('packages/host/hep-evaluation/src/run-files.ts', programRoot).href), /评测文件模块不可装载/)
  const f = fixture(t), program = join(f.root, 'program')
  process.env.HARNESS_PROGRAM_ROOT = program
  put(f.root, `evolution/runs/${runId}/run.yaml`, runManifest(runId, { source: f.source, agentId: 'test-agent' }))
  put(program, 'packages/tooling/hep-deploy/platform-support/store/evaluation-registration.mts', "export const evaluationDatabase = () => '/fixture/database'; export const evaluationStaging = () => '/fixture/staging'")
  put(program, 'packages/tooling/hep-deploy/platform-support/store/evaluation.mts', "export async function evaluationInventory() { throw Error('评测存储不可用') }")
  const reply = await createInventoryHandler(f.root)('inventory', {}, new AbortController().signal)
  assert.equal(reply.ok, true)
  assert.equal(reply.value.agents[0].id, 'test-agent')
  assert.deepEqual(reply.value.runs, [])
  assert.equal(reply.value.evaluation_error, '评测数据服务不可用')
})

test('资产清单读取选定程序的 H14 评测入口，声明缺件时不回退历史入口', async t => {
  const f = fixture(t)
  const handler = createInventoryHandler(f.root)
  const packageRoot = 'packages/host/hep-persistence-postgres'
  const packageManifest = readFileSync(new URL('../../../' + packageRoot + '/package.json', import.meta.url))
  const database = join(f.root, 'current-credential')
  const runs = [{ id: runId, experiment_id: f.source, path: `evolution/runs/${runId}` }]
  for (const name of ['declared', 'missing', 'undeclared', 'foreign']) {
    const program = join(f.root, name)
    process.env.HARNESS_PROGRAM_ROOT = program
    if (name !== 'undeclared') put(program, packageRoot + '/package.json', packageManifest)
    put(program, packageRoot + '/contracts/evaluation-registration.ts',
      `export const evaluationDatabase = owner => owner === ${JSON.stringify(program)} ? ${JSON.stringify(database)} : undefined
       export const evaluationStaging = data => data + '/.hep/state/evaluation-staging'`)
    put(program, 'packages/tooling/hep-deploy/platform-support/store/evaluation-registration.mts',
      "export const evaluationDatabase = () => '/fixture/legacy-database'; export const evaluationStaging = data => data")
    put(program, 'packages/tooling/hep-deploy/platform-support/store/evaluation.mts', "export const evaluationInventory = async () => [{ id: 'legacy' }]")
    const current = packageRoot + '/contracts/evaluation-runs.ts'
    if (name === 'declared') put(program, current,
      `export async function evaluationInventory(root, file) {
        if (root !== ${JSON.stringify(f.root)} || file !== ${JSON.stringify(database)}) throw Error('unexpected evaluation owner')
        return ${JSON.stringify(runs)}
      }`)
    if (name === 'foreign') symlinkSync(join(f.root, 'declared', current), join(program, current))
    const reply = await handler('inventory', {}, new AbortController().signal)
    assert.equal(reply.ok, true)
    assert.deepEqual(reply.value.runs, name === 'declared' ? runs : [])
    assert.equal(reply.value.evaluation_error, name === 'declared' ? undefined : '评测数据服务不可用')
  }
})

test('资产 RPC 从已绑定业务合同提供可选体验声明，旧清单与无效声明保持普通资产可用', async t => {
  const root = mkdtempSync(join(tmpdir(), 'inventory-example-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const f = createBusinessRepository(root, { id: 'sample-agent' })
  const handler = createInventoryHandler(f.root)
  const read = () => handler('inventory', {}, new AbortController().signal)
  const manifestPath = join(f.business, 'manifest.yaml')
  const schemaPath = 'asset-contract.v1.schema.json'
  put(f.business, `contract/${schemaPath}`, readFileSync(new URL(schemaPath, contractRoot)))
  const legacy = await read()
  assert.equal(legacy.ok, true)
  assert.equal(Object.hasOwn(legacy.value, 'home_example'), false)

  const manifest = load(readFileSync(new URL('fixtures/manifest-home-example.yaml', contractRoot), 'utf8'))
  writeFileSync(manifestPath, dump(manifest))
  const declared = await read()
  assert.deepEqual(declared.value.home_example, manifest.home_example)
  assert.deepEqual(declared.value.agents, legacy.value.agents)

  for (const invalid of [{ agent_id: 'another-agent' }, { case_id: 0 }]) {
    writeFileSync(manifestPath, dump({ ...manifest, home_example: { ...manifest.home_example, ...invalid } }))
    const ignored = await read()
    assert.equal(ignored.ok, true)
    assert.equal(Object.hasOwn(ignored.value, 'home_example'), false)
    assert.deepEqual(ignored.value.agents, legacy.value.agents)
  }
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
