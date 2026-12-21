import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { registerAuthenticatedUser } from '../../../packages/host/hep-context/contracts/authenticated-peer.ts'
import { createBusinessRepository, isolateBusinessEnvironment } from '../../support/business-workspace.mjs'
import { registerProgramPluginSources } from '../../support/program-plugin-sources.mjs'

isolateBusinessEnvironment(test)

const programRoot = new URL('../../../', import.meta.url)
const requireFromPlatform = createRequire(new URL('packages/tooling/hep-deploy/platform-support/plugin/package.json', programRoot))
const sources = registerProgramPluginSources(programRoot)
test.after(() => sources.deregister())

const { Context } = await import(pathToFileURL(requireFromPlatform.resolve('@deepseek-ai/cordis')).href)
const { createPlatformHandler } = await import('@harness-engineering-platform/hep-web/host-services')
const { createPlatformContext } = await import('@harness-engineering-platform/hep-context')
const { apply: applyEvaluation } = await import('@harness-engineering-platform/hep-evaluation')

test('模块分派保留认证 peer、取消信号与负载；未知操作不触发模块', async () => {
  const calls = []
  const handler = createPlatformHandler('/unused', Object.fromEntries(['agents', 'instances', 'mcp'].map(domain =>
    [domain, async (...args) => { calls.push({ domain, args }); return { ok: true, value: domain } }])))
  const signal = new AbortController().signal
  const peer = { id: 'authenticated-peer' }
  const payload = { name: 'selected' }
  for (const domain of ['agents', 'instances', 'mcp']) {
    assert.equal((await handler(`${domain}/list`, payload, signal, peer)).value, domain)
    assert.deepEqual(calls.at(-1), { domain, args: ['list', payload, signal, peer] })
  }
  assert.equal((await handler('other/list', {}, signal, peer)).error.code, 'not_found')
  const cancelled = new AbortController()
  cancelled.abort()
  assert.equal((await handler('instances/delete', {}, cancelled.signal, peer)).error.code, 'aborted')
  assert.equal(calls.length, 3)
})

test('当前账号查询以已认证 Peer 回读身份，撤销后立即拒绝', async () => {
  const handler = createPlatformHandler('/unused', {})
  const signal = new AbortController().signal
  const lifetime = new AbortController()
  const first = { signal: lifetime.signal }, second = { signal }
  registerAuthenticatedUser(first, () => 'platform-account:primary')
  registerAuthenticatedUser(second, () => 'platform-account:second-admin')
  assert.deepEqual(await handler('auth/current', {}, signal, first), { ok: true, value: { username: 'primary', role: 'admin' } })
  assert.deepEqual(await handler('auth/current', {}, signal, second), { ok: true, value: { username: 'second-admin', role: 'admin' } })
  assert.equal((await handler('auth/current', { username: 'primary' }, signal, second)).error.code, 'invalid_request')
  assert.equal((await handler('auth/current', {}, signal, { signal })).error.code, 'forbidden')
  lifetime.abort()
  assert.equal((await handler('auth/current', {}, signal, first)).error.code, 'forbidden')
})

test('智能体详情一次观察返回当前版本实例和同 Agent 全部实际装载，失败时保持未知', async () => {
  const observed = [
    { name: 'alpha-current', agent_id: 'alpha', source_id: 'experiment:EXP-alpha-002', state: 'running' },
    { name: 'alpha-older', agent_id: 'alpha', source_id: 'experiment:EXP-alpha-001', state: 'stopped' },
    { name: 'beta-current', agent_id: 'beta', source_id: 'experiment:EXP-beta-001', state: 'running' },
  ]
  let unavailable = false
  let reads = 0
  const handler = createPlatformHandler('/unused', {
    agents: async () => ({ ok: true, value: { agent: { id: 'alpha' }, experiment: { id: 'EXP-alpha-002' }, loaded_instance: { status: 'not_queried' } } }),
    instances: async endpoint => {
      assert.equal(endpoint, 'list')
      reads++
      return unavailable ? { ok: false, error: { message: '实例观察不可用' } } : { ok: true, value: { instances: observed } }
    },
    mcp: async () => { throw new Error('unexpected mcp read') },
  })
  const signal = new AbortController().signal
  const actual = await handler('agents/detail', { agent_id: 'alpha' }, signal)
  assert.equal(actual.ok, true)
  assert.equal(reads, 1)
  assert.deepEqual(actual.value.loaded_instance.instances, [observed[0]])
  assert.deepEqual(actual.value.loaded_instance.agent_instances, observed.slice(0, 2))
  unavailable = true
  const evaluation = await handler('agents/detail', { agent_id: 'alpha', include_instances: false }, signal)
  assert.equal(evaluation.ok, true)
  assert.deepEqual(evaluation.value.loaded_instance, { status: 'not_queried' })
  assert.equal(reads, 1)
  const unknown = await handler('agents/detail', { agent_id: 'alpha' }, signal)
  assert.deepEqual(unknown.value.loaded_instance, { status: 'unknown', reason: '实例观察不可用' })
  assert.equal(reads, 2)
})

test('首页按冻结 Run 创建时间排序，保留失败状态，不以目录编号或文件时间推断最近结果', async t => {
  const root = mkdtempSync(join(tmpdir(), 'harness-home-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  createBusinessRepository(root, { id: 'test-agent' })
  const program = join(root, 'program')
  mkdirSync(program)
  process.env.HARNESS_PROGRAM_ROOT = program
  const records = [
    ['EXP-test-agent-001', 'run-00000000-0000-4000-8000-000000000001', '2026-10-13T01:00:00Z', 'failed'],
    ['EXP-test-agent-099', 'run-00000000-0000-4000-8000-000000000099', '2026-10-12T01:00:00Z', 'completed'],
    ['EXP-test-agent-002', 'run-00000000-0000-4000-8000-000000000002', '2026-10-11T01:00:00Z', 'cancelled'],
    ['EXP-test-agent-003', 'run-00000000-0000-4000-8000-000000000003', '2026-10-10T01:00:00Z', 'running'],
  ]
  for (const [experiment, id, created, status] of records) {
    const path = join(root, 'evolution/runs', id)
    mkdirSync(path, { recursive: true })
    writeFileSync(join(path, 'run.yaml'), `run_id: ${id}\nsource_id: business:test-agent\nagent_id: test-agent\nexperiment_id: business:test-agent\ncreated_at: ${created}\nstatus: ${status}\n`)
    writeFileSync(join(path, 'summary.json'), JSON.stringify({ effective_verdict: status === 'completed' ? 'failed' : 'passed' }))
  }
  const domains = {
    instances: async () => ({ ok: false, error: { message: 'Docker 暂不可用' } }),
    mcp: async () => ({ ok: true, value: { connections: [] } }),
  }
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  ctx.provide('platformContext', createPlatformContext(root))
  ctx.provide('platformPersistence', { evaluation: { recent() { assert.fail('文件评测不使用 PostgreSQL') } } })
  ctx.provide('platformWeb', { notify() {}, register(_owner, route, handler) { domains[route] = handler } })
  ctx.provide('webServer', {})
  ctx.provide('connection', { fetch: { register() {} } })
  applyEvaluation(ctx)
  const handler = createPlatformHandler(root, domains)
  const signal = new AbortController().signal
  const response = await handler('home', {}, signal)
  assert.equal(response.ok, true)
  assert.equal(response.value.recent_runs[0].experiment_id, 'business:test-agent')
  assert.equal(response.value.recent_runs[0].status, 'failed')
  assert.equal(response.value.recent_runs[0].agent_id, 'test-agent')
  assert.equal(response.value.recent_runs[0].effective_verdict, null, '失败 Run 的部分 summary 不得提升为业务通过')
  assert.equal(response.value.recent_runs[1].status, 'completed')
  assert.equal(response.value.recent_runs[1].effective_verdict, 'failed')
  assert.equal(response.value.recent_runs[2].effective_verdict, null, '取消 Run 没有整体结论')
  assert.equal(response.value.recent_runs[3].effective_verdict, null, '运行中 Run 没有整体结论')
  assert.equal(response.value.instances.ok, false)
  assert.equal(response.value.mcp.value.connections.length, 0)
  const retiredCandidate = join(root, 'evolution/experiments/business:test-agent/candidate')
  mkdirSync(retiredCandidate, { recursive: true })
  writeFileSync(join(retiredCandidate, 'harness.yaml'), 'agent: {name: 旧目录占位名}\n')
  assert.deepEqual(await handler('home', {}, signal), response, '旧 Candidate 工作树不得影响最近 Run')
  assert.equal(Object.hasOwn(response.value.recent_runs[0], 'agent_name'), false)
  assert.equal((await handler('home', { root: '/etc' }, signal)).error.code, 'invalid_request')
})
