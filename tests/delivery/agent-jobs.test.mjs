import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { EventEmitter } from 'node:events'
import { cpSync, existsSync, readFileSync, statSync } from 'node:fs'
import { createRequire, syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { fixture, write } from '../../packages/tooling/hep-deploy/test/agent-fixture.mjs'
import { createDeployments } from '../../packages/host/hep-delivery/src/jobs.ts'
import { writeMcpFixture } from '../support/mcp.mts'
import { overrideProgramRoot } from '../support/testkit.mts'
import { createDeploymentSeed } from '@harness-engineering-platform/hep-deploy/agent-project-seed'
import { workspaceIdentity } from '../../packages/host/hep-context/contracts/workspace.ts'

const withProgram = (t, program) => t.after(overrideProgramRoot(program))
const signal = () => new AbortController().signal

test('已装载的 H08 通过管理 RPC 启动同包正式 Worker 预览独立交付', async t => {
  const f = fixture(t, 'amd64', 'business:alpha@v1')
  withProgram(t, f.program)
  cpSync(f.resources, join(f.program, '.hep/state/deploy-assets/amd64'), { recursive: true })
  const resolvePlugin = createRequire(new URL('../../packages/host/hep-delivery/package.json', import.meta.url))
  const [{ Context }, plugin] = await Promise.all(['@deepseek-ai/cordis', '@harness-engineering-platform/hep-delivery']
    .map(name => import(pathToFileURL(resolvePlugin.resolve(name)))))
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  ctx.provide('platformContext', { dataRoot: f.data, describe: () => ({ dataRoot: f.data, programRoot: f.program }) })
  const fiber = ctx.plugin(plugin)
  await fiber.await()
  const owner = { principal: { kind: 'owner' } }
  const preview = await ctx.get('platformDelivery').request('preview', {
    agent_id: 'alpha', experiment_id: f.id, arch: 'amd64', mode: 'offline',
  }, AbortSignal.timeout(20_000), owner)
  assert.equal(preview.ok, true, JSON.stringify(preview.error))
  assert.equal(preview.value.experimentId, f.id)
  assert.equal(preview.value.resourceReady, true)
  assert.match(preview.value.candidateSha256, /^[a-f0-9]{64}$/)
  assert.equal(JSON.stringify(preview).includes('synthetic-fixture-value'), false)
})

function controlledWorker(t, seed = {}) {
  const f = fixture(t)
  withProgram(t, f.program)
  const child = new EventEmitter(), received = Promise.withResolvers()
  child.send = message => { received.resolve(message); return true }
  const original = childProcess.fork
  t.mock.method(childProcess, 'fork', () => child)
  syncBuiltinESMExports()
  t.after(() => { childProcess.fork = original; syncBuiltinESMExports() })
  const manager = createDeployments(f.data, { seed: async () => ({ seed }) })
  t.after(() => manager.dispose())
  return { child, received: received.promise, manager, input: { agent_id: 'alpha', experiment_id: f.id, arch: 'amd64', mode: 'online' } }
}

test('导出进程先exit时仍接收IPC中的结果，不把尚未关闭的通道判为缺少回执', async t => {
  const { child, received, manager, input } = controlledWorker(t)
  const wrongArch = await manager.handler('preview', { ...input, arch: 'arm64' }, signal())
  assert.equal(wrongArch.ok, false)
  assert.match(wrongArch.error.message, /平台默认.*amd64.*arm64/)
  const pending = manager.handler('preview', { ...input, arch: undefined }, signal())
  const message = await received
  assert.equal(message.command, 'preview')
  assert.equal(message.input.arch, 'amd64')
  let settled = false
  void pending.then(() => { settled = true })
  child.emit('exit', 0, null)
  await delay(0)
  assert.equal(settled, false)
  child.emit('message', { type: 'result', result: { resourceReady: true, issues: [] } })
  child.emit('close', 0, null)
  const result = await pending
  assert.equal(result.ok, true)
  assert.equal(result.value.resourceReady, true)
})

for (const code of [0, 2]) test(`导出进程关闭且没有结果时明确失败，退出码${code}不替代回执`, async t => {
  const { child, received, manager, input } = controlledWorker(t)
  const pending = manager.handler('preview', input, signal())
  await received
  child.emit('exit', code, null)
  child.emit('close', code, null)
  const result = await pending
  assert.equal(result.ok, false)
  assert.match(result.error.message, new RegExp(`导出进程未完成（${code}）`))
})

test('导出Worker报告的错误优先保留并隐藏凭据，不被随后正常关闭覆盖', async t => {
  const secret = 'private-worker-error-fixture'
  const { child, received, manager, input } = controlledWorker(t, { environment: { MODEL_FIXTURE_KEY: secret } })
  const pending = manager.handler('preview', input, signal())
  await received
  child.emit('message', { type: 'error', message: `归档失败：${secret}` })
  child.emit('exit', 0, null)
  child.emit('close', 0, null)
  const result = await pending
  assert.equal(result.ok, false)
  assert.equal(result.error.message, '归档失败：[已隐藏]')
})

test('导出Worker无法启动时明确失败，关闭事件不能覆盖原始阶段', async t => {
  const { child, received, manager, input } = controlledWorker(t)
  const pending = manager.handler('preview', input, signal())
  await received
  child.emit('error', new Error('spawn fixture failure'))
  child.emit('close', null, null)
  const result = await pending
  assert.equal(result.ok, false)
  assert.match(result.error.message, /无法启动导出进程/)
})

test('取消导出后迟到的成功回执不将预览恢复为成功', async t => {
  const { child, received, manager, input } = controlledWorker(t)
  const controller = new AbortController()
  const pending = manager.handler('preview', input, controller.signal)
  await received
  controller.abort()
  child.emit('message', { type: 'result', result: { resourceReady: true, issues: [] } })
  child.emit('exit', 0, null)
  child.emit('close', 0, null)
  const result = await pending
  assert.equal(result.ok, false)
  assert.match(result.error.message, /导出已取消/)
})

for (const hint of [undefined, 'old-source-record']) test(`预览摘要提示${hint ?? '未提供'}仍受理导出，真实Worker错误保留`, async t => {
  const { child, received, manager, input } = controlledWorker(t)
  const pending = manager.handler('export', { ...input, ...(hint === undefined ? {} : { expected_candidate_sha256: hint }) }, signal())
  assert.equal((await received).command, 'pack')
  const accepted = await pending
  assert.equal(accepted.ok, true)
  assert.equal(accepted.value.state, 'running')
  child.emit('message', { type: 'error', message: '实际资源读取失败' })
  child.emit('close', 1, null)
  await delay(20)
  const status = await manager.handler('status', { job_id: accepted.value.id }, signal())
  assert.equal(status.value.state, 'failed')
  assert.match(status.value.error, /实际资源读取失败/)
})

for (const id of ['business:alpha', 'business:alpha@v1', 'business:alpha@release%2Fv2']) test(`独立导出 ${id} 的预览、异步打包、状态恢复与流式下载，公开回执不包含凭据`, async t => {
  const f = fixture(t, 'amd64', id)
  withProgram(t, f.program)
  cpSync(f.resources, join(f.program, '.hep/state/deploy-assets/amd64'), { recursive: true })
  const secret = 'private-deployment-fixture'
  const services = { seed: async () => ({ seed: { environment: { MODEL_FIXTURE_KEY: secret } } }) }
  const manager = createDeployments(f.data, services)
  t.after(() => manager.dispose())
  const input = { agent_id: 'alpha', experiment_id: f.id, arch: 'amd64', mode: 'online' }
  const preview = await manager.handler('preview', input, signal())
  assert.equal(preview.ok, true, JSON.stringify(preview.error))
  assert.equal(preview.value.resourceReady, true)
  assert.equal(JSON.stringify(preview).includes(secret), false)
  const accepted = await manager.handler('export', { ...input, expected_candidate_sha256: preview.value.candidateSha256, expected_image_id: preview.value.image.id }, signal())
  assert.equal(accepted.ok, true, JSON.stringify(accepted.error))
  assert.equal(accepted.value.state, 'running')
  assert.equal(accepted.value.experiment_id, id)
  let job
  for (let attempt = 0; attempt < 400; attempt++) {
    const statuses = await Promise.all(Array.from({ length: 12 }, () => manager.handler('status', { job_id: accepted.value.id }, signal())))
    for (const item of statuses) assert.ok(item.ok && ['running', 'completed'].includes(item.value.state), JSON.stringify(item))
    const status = statuses.at(-1)
    assert.equal(status.ok, true)
    job = status.value
    if (job.state !== 'running') break
    await delay(50)
  }
  assert.equal(job.state, 'completed', job.error)
  assert.equal(job.archive, undefined)
  assert.match(job.filename, /^alpha-.*\.zip$/)
  assert.equal(JSON.stringify(job).includes(secret), false)
  const response = await manager.download(new Request('http://localhost/download?job_id='+job.id))
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.equal(response.headers.get('content-type'), 'application/zip')
  assert.match(response.headers.get('content-disposition'), /filename="alpha-.*\.zip"$/)
  assert.deepEqual([...new Uint8Array(await response.arrayBuffer()).subarray(0, 4)], [0x50, 0x4b, 0x03, 0x04])
  const row = JSON.parse(readFileSync(join(f.data, '.hep/state/artifacts/agent-deployments', job.id, 'state.json')))
  assert.equal(statSync(row.archive).mode & 0o777, 0o600)
  const restored = createDeployments(f.data, services)
  t.after(() => restored.dispose())
  assert.equal((await restored.handler('status', { job_id: job.id }, signal())).value.state, 'completed')
  assert.equal((await restored.download(new Request('http://localhost/download?job_id=../../etc/passwd'))).status, 409)
})

test('导出列表从当前工作区持久状态恢复，按时间排序并逐项报告损坏状态', async t => {
  const f = fixture(t), manager = createDeployments(f.data, { seed: async () => ({ seed: {} }) })
  t.after(() => manager.dispose())
  assert.deepEqual((await manager.handler('list', {}, signal())).value, { workspace_id: workspaceIdentity(f.data).id, jobs: [], warnings: [] })
  const root = join(f.data, '.hep/state/artifacts/agent-deployments')
  for (const [suffix, created_at] of [['1', '2026-11-14'], ['2', '2026-11-15']]) {
    const id = `00000000-0000-4000-8000-00000000000${suffix}`
    write(join(root, id, 'state.json'), JSON.stringify({ id, agent_id: 'alpha', state: 'completed', created_at, archive: join(root, id, `alpha-${suffix}.zip`) }))
  }
  const damaged = '00000000-0000-4000-8000-000000000003'
  write(join(root, damaged, 'state.json'), '{')
  const list = await manager.handler('list', { limit: 1 }, signal())
  assert.equal(list.ok, true)
  assert.equal(list.value.jobs.length, 1)
  assert.equal(list.value.jobs[0].filename, 'alpha-2.zip')
  assert.equal(list.value.jobs[0].archive, undefined)
  assert.match(list.value.jobs[0].download, /job_id=00000000-0000-4000-8000-000000000002$/)
  assert.equal(list.value.warnings[0].job_id, damaged)
  assert.equal((await manager.handler('list', { limit: 101 }, signal())).ok, false)
})

test('取消导出不自动重放；进程中断回读明确区分，原工作区不被改写', async t => {
  const f = fixture(t)
  withProgram(t, f.program)
  cpSync(f.resources, join(f.program, '.hep/state/deploy-assets/amd64'), { recursive: true })
  const manager = createDeployments(f.data, { seed: async () => ({ seed: {} }) })
  t.after(() => manager.dispose())
  const input = { agent_id: 'alpha', experiment_id: f.id, arch: 'amd64', mode: 'online' }
  const preview = await manager.handler('preview', input, signal())
  const original = readFileSync(join(f.candidate, 'dsh/workspace/AGENTS.md'), 'utf8')
  const accepted = await manager.handler('export', { ...input, expected_candidate_sha256: preview.value.candidateSha256 }, signal())
  await manager.handler('cancel', { job_id: accepted.value.id }, signal())
  await manager.dispose()
  const restored = createDeployments(f.data, { seed: async () => ({ seed: {} }) })
  t.after(() => restored.dispose())
  const status = await restored.handler('status', { job_id: accepted.value.id }, signal())
  assert.equal(status.ok, true, JSON.stringify(status.error))
  assert.equal(status.value.state, 'cancelled')
  assert.equal(readFileSync(join(f.candidate, 'dsh/workspace/AGENTS.md'), 'utf8'), original)
  const id = '00000000-0000-4000-8000-000000000001'
  write(join(f.data, '.hep/state/artifacts/agent-deployments', id, 'state.json'), JSON.stringify({ id, ...input, state: 'running' }))
  const interrupted = await restored.handler('status', { job_id: id }, signal())
  assert.equal(interrupted.ok, true, JSON.stringify(interrupted.error))
  assert.equal(interrupted.value.state, 'interrupted')
  assert.equal((await restored.handler('status', { job_id: id }, signal())).value.state, 'interrupted')
})

test('连接种子沿用业务原生MCP连接和环境，不复制平台下游服务或治理配置', async t => {
  const f = fixture(t)
  write(join(f.candidate, 'dsh/workspace/AGENTS.md'), '# 当前业务\n\n使用 mcp__business-group__lookup。\n')
  write(join(f.candidate, 'dsh/managed/alpha.patch.yml'), `- id: mcp-session-manager\n  config:\n    servers:\n      - id: business-platform\n        serverName: business-platform\n        url: http://platform.internal/hep/mcp/groups/business-group/v2\n        tools: { mode: all, names: [] }\n`)
  writeMcpFixture(join(f.data, 'mcp/manager.json'), { sharedToken: 'fixture-shared', servers: [
    { id: 'needed', serverName: 'needed', url: 'http://mcp.internal', headers: [{ name: 'X-Fixture-Key', value: 'fixture-needed' }], tools: { mode: 'all', names: [] } },
    { id: 'other', serverName: 'other', url: 'http://other.internal', headers: [{ name: 'X-Fixture-Key', value: 'fixture-other' }], tools: { mode: 'all', names: [] } },
  ], groups: [{ id: 'business-group', members: [{ serverId: 'needed', names: ['lookup'], resourceUris: [], resourceTemplates: [] }] }] })
  const load = createDeploymentSeed(f.data, async () => ({ policy: { patch: [{ id: 'llm-test' }], default: { provider: 'test', model: 'test' } }, environment: { MODEL_FIXTURE_KEY: 'fixture-model' } }))
  const { seed } = await load({ agent_id: 'alpha', experiment_id: f.id }, signal())
  assert.deepEqual(seed.mcp.servers.map(server => server.id), ['business-platform'])
  assert.deepEqual(seed.mcp.groups, [])
  assert.equal(seed.mcp.servers[0].url, 'http://platform.internal/hep/mcp/groups/business-group/v2')
  assert.equal(JSON.stringify(seed).includes('fixture-needed'), false)
  assert.equal(JSON.stringify(seed).includes('fixture-other'), false)
  assert.equal(seed.environment.MODEL_FIXTURE_KEY, 'fixture-model')
  assert.equal(seed.environment.TEST_MODEL_KEY, 'synthetic-fixture-value')
  assert.equal(seed.agentId, 'alpha')
  await assert.rejects(load({ agent_id: 'other', experiment_id: f.id }, signal()), /不属于/)
})

test('请求回执丢失后相同身份恢复同一任务，拒绝并发错对象或不同选项', async t => {
  const f = fixture(t)
  withProgram(t, f.program)
  cpSync(f.resources, join(f.program, '.hep/state/deploy-assets/amd64'), { recursive: true })
  let seedCalls = 0
  const services = { seed: async () => { seedCalls++; await delay(30); return { seed: {} } } }
  const manager = createDeployments(f.data, services)
  t.after(() => manager.dispose())
  const input = { agent_id: 'alpha', experiment_id: f.id, arch: 'amd64', mode: 'online' }
  const preview = await manager.handler('preview', input, signal())
  const request = { ...input, request_id: 'cd606d91-67f0-4b05-a001-000000000001', expected_candidate_sha256: preview.value.candidateSha256 }
  const [first, retry, wrong] = await Promise.all([
    manager.handler('export', request, signal()), manager.handler('export', request, signal()),
    manager.handler('export', { ...request, mode: 'offline' }, signal()),
  ])
  assert.equal(first.ok, true)
  assert.equal(retry.ok, true)
  assert.equal(first.value.id, retry.value.id)
  assert.equal(wrong.ok, false)
  assert.equal(seedCalls, 2) // 一次预览，一次实际接受。
  let job
  for (let attempt = 0; attempt < 400; attempt++) {
    job = (await manager.handler('status', { job_id: first.value.id }, signal())).value
    if (job.state !== 'running') break
    await delay(50)
  }
  assert.equal(job.state, 'completed', job.error)
  const restored = createDeployments(f.data, services)
  t.after(() => restored.dispose())
  const recovered = await restored.handler('export', request, signal())
  assert.equal(recovered.value.state, 'completed')
  assert.equal(recovered.value.sha256, job.sha256)
  assert.equal(seedCalls, 2)
  assert.equal((await restored.handler('export', { ...request, arch: 'arm64' }, signal())).ok, false)
})
