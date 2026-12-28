import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, symlinkSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import assert from 'node:assert/strict'
import test from 'node:test'
import { setTimeout } from 'node:timers/promises'
import { runtimeModule } from '@harness-engineering-platform/hep-context/dsh-runtime'
import { createInstancesHandler } from '../../../../../host/hep-instances/tests/fixtures/entrypoints.mjs'
import { createGitWorkspaceFixture, overrideProgramRoot, temporaryDirectory } from '../../../../../../tests/support/testkit.mts'
import { createAssistant } from '../../../../../host/hep-assistant-tools/src/assistant.ts'
import { redactAssistant } from '../../../../../host/hep-assistant-tools/src/assistant-output.ts'
import { managementSkills } from '../../../../../host/hep-assistant-tools/src/business-assets.ts'
import { assistantMcp } from '../../../../../host/hep-assistant-tools/src/mcp.ts'
import { sha256 } from '../../../../../host/hep-assets/contracts/asset-files.ts'
import { workspaceLocalPath } from '../../../../../host/hep-context/contracts/paths.ts'
import { assistantActions, assistantActionContract } from '../../../../../host/hep-assistant-tools/src/tool-contracts.ts'
import { DECISION_EXTRACTION_CONTRACT } from '@harness-engineering-platform/hep-evaluation/decision-contract'
import { businessCasesSchema } from '@harness-engineering-platform/hep-assistant-tools/business-cases'
import { workspaceIdentity } from '../../../../../host/hep-context/contracts/workspace.ts'

const runtime = process.env.HEP_DSH || process.env.HARNESS_DSH_ENTRY
const { Context } = await runtimeModule('@deepseek-ai/cordis', runtime)
const { SessionStore, appendPluginRecord, pluginRecordOf } = await runtimeModule('@deepseek-ai/dsh-session-store', runtime)
const { SessionProjectionRegistry } = await runtimeModule('@deepseek-ai/dsh-session-projection', runtime)
const { MemorySessionDataService, checkpointRowsOf, createLiveSession, restoreCheckpoint } = await runtimeModule('@deepseek-ai/dsh-agent-loop-testkit', runtime)
const { SystemPrompt } = await runtimeModule('@deepseek-ai/dsh-system-prompt', runtime)
const { apply: applyNativeToolExecutor } = await runtimeModule('@deepseek-ai/dsh-tool-registry-native', runtime)

const expressionFixture = '先说明结果、影响和用户需要采取的行动。保留失败与未知事实。'
function fixture(t, responder, root, scope = {}) {
  const ownsRoot = !root
  const scratch = ownsRoot ? mkdtempSync(join(tmpdir(), 'assistant-data-')) : dirname(root)
  if (!root) root = join(scratch, 'data')
  mkdirSync(root, { recursive: true })
  const home = scope.home ?? join(scratch, 'platform-manager-dsh-home')
  mkdirSync(home, { recursive: true })
  if (!existsSync(join(home, 'AGENTS.md'))) writeFileSync(join(home, 'AGENTS.md'), '你是 Harness 工程平台管理助手。业务工作由数据工作区原则和技能指导。')
  for (const name of managementSkills) {
    const path = join(home, 'skills', name, 'SKILL.md')
    mkdirSync(dirname(path), { recursive: true })
    if (!existsSync(path)) writeFileSync(path, `---\nname: ${name}\ndescription: 测试技能\n---\n${name === 'user-facing-output' ? expressionFixture : `测试 ${name} 业务技能`}`)
  }
  const skills = { async get(name, options) {
    assert.equal(options.cwd, scope.workspace ?? root)
    const path = join(home, 'skills', name, 'SKILL.md')
    if (!existsSync(path)) return undefined
    return { name, path, content: readFileSync(path, 'utf8').replace(/^---\n[\s\S]*?\n---\n/, ''), invocation: { modelInvocable: true } }
  } }

  const ctx = new Context()
  new MemorySessionDataService(ctx)
  new SessionStore(ctx)
  new SessionProjectionRegistry(ctx)
  new SystemPrompt(ctx, SystemPrompt.Config({}))
  const sessions = new Map(), tools = new Map(), calls = [], peers = [], prompts = []
  let count = 0
  ctx.on('session/event', (session, event) => sessions.get(session.id)?.events.push(event))
  async function addSession(id, cwd = root, seed = [], parentSession) {
    const row = { events: [...seed], input: {}, session: undefined }
    sessions.set(id, row)
    row.session = await createLiveSession(ctx, { id, seed, ...(parentSession ? { inheritedEventCount: seed.length } : {}), meta: { cwd, ...(parentSession ? { parentSession, isSeeded: seed.length > 0 } : {}) } })
    return row.session
  }
  const permission = new AbortController()
  const owner = { id: 'authenticated-fixture-owner', principal: { kind: 'owner' }, signal: permission.signal }
  const other = { id: 'authenticated-fixture-other', principal: { kind: 'owner' }, signal: permission.signal }
  const admitted = new Set([owner, other])
  const controller = {
    async create(input) { assert.ok(!(input.cwd && input.workspaceId)); const id = `session-${++count}`; await addSession(id, input.cwd ?? root); sessions.get(id).input = input; return { sessionId: id } },
    async resolveAgent(id) {
      const session = sessions.get(id)?.session
      return session ? { agent: { id, session } } : { error: Object.assign(new Error('会话不存在'), { code: 'session/not-found' }) }
    },
    async prompt(request) {
      if (request.content[0]?.text !== '运行测试工具') prompts.push(request)
      sessions.get(request.sessionId).session.append('user/message', {
        id: request.requestId, role: 'user', source: { kind: 'user', rpcId: request.requestId }, content: request.content,
      }, { surfaceOp: 'append' })
      return { accepted: true }
    },
    cancel() { return { accepted: true } },
  }
  const services = { controller, skills, authenticatedUser: peer => admitted.has(peer) ? peer.id : undefined,
    canReadExistingManagementHistory: peer => peer === owner, projections: ctx.sessionProjections, systemPrompt: ctx.systemPrompt,
    async sessionEvents(id) { return [...(sessions.get(id)?.events ?? [])] },
    record(session, type, data) { appendPluginRecord(session, type, data) }, notify() {} }
  const platform = async (endpoint, input, signal, peer) => {
    calls.push({ endpoint, input })
    peers.push({ endpoint, peer })
    const custom = await responder?.(endpoint, input, signal)
    if (custom !== undefined) return custom
    if (endpoint === 'instances/preview') return { ok: true, value: {
      name: input.name, operation: input.operation, source_id: 'business:test-agent',
      observed_state: 'running', observed_at: '2026-10-21T00:00:00.000Z',
      plan: { source_id: input.source ?? 'business:test-agent', port: 3199,
        ...(input.operation === 'create' ? { business_control: { source_digest: 'sha256:' + 'a'.repeat(64) } } : {}) },
      ...(input.operation === 'create' ? { access_mode: 'anonymous', identity_mode: 'development' } : {}),
      model_selection: { provider: 'fixture', model: 'default' }, model_policy_hash: 'a'.repeat(64),
    } }
    return { ok: true, value: { ok: true, source: endpoint } }
  }
  const create = () => { const assistant = createAssistant(root, platform, services); assistant.registerTools({ register: tool => tools.set(tool.name, tool) }); return assistant }
  let assistant = create()
  const lifetime = new AbortController(), signal = lifetime.signal, executions = new Set()
  let disposal
  const dispose = () => disposal ??= (async () => {
    lifetime.abort()
    permission.abort()
    await Promise.allSettled([...executions])
    await assistant.dispose()
    await ctx.fiber.dispose()
    if (ownsRoot) rmSync(scratch, { recursive: true, force: true })
  })()
  t.after(dispose)
  const rpc = (action, input, requestSignal = signal, peer = owner) => assistant.handler(action, input, requestSignal, peer)
  const sessionAccess = (id, peer = owner) => assistant.nativeSessionScope(peer, signal).access(id)
  const openNative = (id, seed = [], parent) => assistant.nativeSessionWrite(parent ? 'fork' : 'create',
    parent ? { sessionId: parent } : { cwd: scope.workspace ?? root }, signal, owner, async () => {
      const session = await addSession(id, scope.workspace ?? root, seed, parent)
      return { sessionId: session.id }
    })
  const prompt = id => {
    const request = { sessionId: id, requestId: randomUUID(), mode: 'queue', content: [{ type: 'text', text: '运行测试工具' }] }
    return assistant.nativeSessionWrite('prompt', request, signal, owner, active => controller.prompt(request, active))
  }
  const rawExecute = (id, domain, action, input = {}, toolSignal = signal) =>
    tools.get(`platform_${domain}`).execute({ action, input }, { agent: { id, session: sessions.get(id)?.session }, signal: toolSignal })
  const execute = (id, domain, action, input = {}, toolSignal = signal) => {
    const execution = (async () => {
      const session = sessions.get(id)?.session
      if (!session?.snapshotEvents().some(event => event.type === 'user/message')) {
        const admission = await rpc('session', { session_id: id, task: '运行测试工具' })
        if (!admission.ok) throw Object.assign(Error(admission.error.message), { code: admission.error.code })
      }
      return rawExecute(id, domain, action, input, toolSignal)
    })()
    executions.add(execution)
    execution.then(() => executions.delete(execution), () => executions.delete(execution))
    return execution
  }
  const status = async id => (await rpc('status', { session_id: id })).value
  const observed = new Set()
  async function operation(id) {
    const deadline = Date.now() + 30_000
    while (Date.now() < deadline) {
      const value = (await status(id)).proposals.findLast(item => !observed.has(item.id) && ['completed', 'failed', 'cancelled', 'unknown'].includes(item.state))
      if (value) { observed.add(value.id); return (await rpc('confirm', { session_id: id, proposal_id: value.id })).value }
      await setTimeout(10, undefined, { signal })
    }
    assert.fail('30 秒内未出现已结算操作')
  }
  const assembly = id => ctx.systemPrompt.assemble({ agent: { session: sessions.get(id).session } })
  const assemble = async id => (await assembly(id)).sections.filter(item => ['harness-platform/assistant', 'harness-platform/assistant-output'].includes(item.name)).map(item => item.text).filter(Boolean).join('\n')
  return { owner, other, rawExecute, root, home, ctx, sessions, services, tools, calls, peers, prompts, rpc, status, execute, operation, assemble, assembly, addSession, openNative, prompt, dispose,
    sessionAccess, async reload() { await assistant.dispose(); assistant = create() } }
}

test('测试夹具取消在途工具并等待结算后释放会话和临时目录', async t => {
  let started, cancelled = false
  const running = new Promise(resolve => { started = resolve })
  const f = fixture(t, async (endpoint, input, signal) => {
    if (endpoint !== 'instances/run') return undefined
    started()
    try { await setTimeout(30_000, undefined, { signal }) }
    finally { cancelled = signal.aborted; await setTimeout(10) }
  })
  const id = (await f.rpc('session', {})).value.session_id
  const pending = f.execute(id, 'instances', 'run', { operation: 'stop', name: 'isolated' })
  await running
  await f.dispose()
  assert.equal(cancelled, true)
  assert.equal((await pending).state, 'unknown')
  assert.ok(f.sessions.get(id).events.some(event => pluginRecordOf(event)?.data?.state === 'unknown'))
  assert.equal(existsSync(f.root), false)
})

test('管理助手工具以 owner 身份访问平台管理接口', async t => {
  const f = fixture(t)
  const id = (await f.rpc('session', { task: '查看已有实例', context: { skill: 'task-builder' } })).value.session_id
  await f.execute(id, 'instances', 'list')
  const call = f.peers[f.peers.length - 1]
  assert.equal(call.endpoint, 'instances/list')
  assert.equal(call.peer?.principal?.kind, 'owner')
})

test('反馈提炼只能按当前反馈编号读取选轮证据，回执沿用管理身份', async t => {
  const id = 'feedback-11111111-1111-4111-8111-111111111111'
  const other = 'feedback-22222222-2222-4222-8222-222222222222'
  const f = fixture(t)
  const { value } = await f.rpc('session', { task: '提炼本条反馈',
    context: { page: 'evaluation', tab: 'feedback', skill: 'evaluation-review', feedback_id: id } })
  for (const action of ['feedback/candidate-preview', 'feedback/selected-trace']) {
    const endpoint = 'agents/' + action
    const receipt = await f.execute(value.session_id, 'agents', action, { feedback_id: id })
    assert.equal(receipt.state, 'completed')
    assert.deepEqual(f.calls.at(-1), { endpoint, input: { feedback_id: id } })
    assert.equal(f.peers.at(-1).peer?.principal?.kind, 'owner')
    const count = f.calls.length
    await assert.rejects(f.execute(value.session_id, 'agents', action, { feedback_id: other }), /当前任务不一致/)
    await assert.rejects(f.execute(value.session_id, 'agents', action, { feedback_id: id, session_id: 'outside' }), /仅可按反馈编号/)
    assert.equal(f.calls.length, count)
  }
})

test('反馈分析仍可读取本条证据，拒绝误保存用例草稿', async t => {
  const f = fixture(t)
  const feedback_id = 'feedback-11111111-1111-4111-8111-111111111111'
  const { value } = await f.rpc('session', { task: '分析本条反馈',
    context: { page: 'evaluation', tab: 'feedback', workflow: 'feedback-analysis', feedback_id } })
  assert.equal((await f.execute(value.session_id, 'agents', 'feedback/candidate-preview', { feedback_id })).state, 'completed')
  const count = f.calls.length
  await assert.rejects(f.execute(value.session_id, 'agents', 'feedback/draft-save', { feedback_id }), /发起提炼任务/)
  assert.equal(f.calls.length, count)
})

test('MCP 目录模型投影保留状态与版本绑定，流程源码按需读取且不改完整 API 回执', t => {
  const f = fixture(t)
  const large = '真实流程节点与配置'.repeat(20000)
  const binding = { compositionId: 'readonly-summary', versionId: 'version-1', expectedImplementationDigest: 'actual-digest' }
  const catalogue = {
    workspace_id: 'workspace-current', revision: 'revision-current',
    connections: [{ id: 'local-service', kind: 'mcp-http', endpointUrl: 'http://127.0.0.1/mcp', credential_configured: false,
      status: { registered: true, specLoaded: false, toolCallSucceeded: 'unknown' } }],
    compositions: [{ id: binding.compositionId, publishedVersionId: binding.versionId, binding,
      published: { toolName: 'published_tool', title: '已发布', workflow: 'summary', flow: large },
      inputSchema: { description: large }, graphs: { published: { nodes: [{ code: large }] } },
      versions: [{ versionId: binding.versionId, publishedAt: '2026-11-15T00:00:00Z', implementationDigest: 'source-digest', binding, config: { code: large } }] },
    { id: 'draft-summary', draft: { toolName: 'draft_tool', title: '草稿', steps: [{ code: large }] } }],
    draftTools: [{ toolName: 'draft_tool', title: '草稿', inputSchema: { description: large } }],
    publishedService: { id: 'platform-compositions', enabled: true, tools: { mode: 'all', names: ['published_tool', 'get_composition_run'] }, publishedTools: [{ code: large }] },
    extension: { id: 'business-extension', flow: true, workflows: [{ id: 'summary', inputSchema: { description: large } }] },
    implementation: { programCommit: 'program-head', programDirty: true, implementationDigest: 'current-digest', definition: { code: large } },
  }
  const receipt = { kind: 'platform-operation', domain: 'mcp', action: 'list', state: 'completed', result: { ok: true, value: catalogue } }
  const original = structuredClone(receipt), output = f.tools.get('platform_mcp').output
  const text = output.render({ action: 'list' }, receipt)[0].text
  const projected = JSON.parse(text).result.value
  assert.ok(text.length < 4000, '目录不随图、历史配置和重复 schema 正文增长')
  assert.deepEqual(projected.connections, catalogue.connections, '未发现和调用未知不能被摘要改成成功')
  assert.equal(projected.revision, catalogue.revision)
  assert.deepEqual(projected.compositions[0].binding, binding)
  assert.equal(projected.compositions[0].publishedVersionId, binding.versionId)
  assert.equal(projected.compositions[1].draft.toolName, 'draft_tool')
  assert.equal(projected.compositions[0].published.toolName, 'published_tool')
  assert.equal(projected.compositions[0].graphs, undefined)
  assert.equal(projected.compositions[0].versions, undefined)
  assert.equal(projected.implementation.programDirty, true)
  assert.equal(projected.implementation.definition, undefined)
  assert.deepEqual(projected.publishedService.tools.names, ['published_tool', 'get_composition_run'])
  assert.match(projected.model_projection, /compositionGraph.*compositionSource.*test\(serverId\)/)
  assert.deepEqual(output.presentationMeta({ action: 'list', input: {} }, receipt).result.value, projected)
  assert.deepEqual(receipt, original, 'GUI/API 与持久回执保留原始图、配置和 schema')
  const graph = { ok: true, value: { nodes: [{ code: large }] } }
  assert.deepEqual(JSON.parse(output.render({ action: 'compositionGraph' }, graph)[0].text), graph, '显式详情读取仍返回完整结果')
  const failed = { ok: false, error: { code: 'mcp_failed', message: '连接暂不可读', details: {} } }
  assert.deepEqual(JSON.parse(output.render({ action: 'list' }, failed)[0].text), failed, '失败回执不投影成空成功目录')
  const oldLarge = { ...receipt, result: { ok: true, value: { ...catalogue, compositions: Array(60).fill(catalogue.compositions[0]) } } }
  const restored = JSON.parse(output.render({ action: 'list' }, oldLarge)[0].text).result.value
  assert.equal(restored.compositionCount, 60)
  assert.equal(restored.revision, catalogue.revision)
  assert.equal(restored.compositions, undefined)
  const oldWrite = JSON.parse(output.render({ action: 'publishComposition' }, receipt)[0].text).result.value
  assert.equal(oldWrite.revision, catalogue.revision)
  assert.equal(oldWrite.compositions, undefined)
})

test('已注册管理工具发送分区查询、按 ID 读取及写入紧凑回执选项', async t => {
  const id = 'selected-composition'
  const page = { section: 'compositions', items: [{ id }] }
  const f = fixture(t, endpoint => endpoint === 'mcp/catalogPage' ? { ok: true, value: page } : undefined)
  const session = (await f.rpc('session', {})).value.session_id
  const listing = await f.execute(session, 'mcp', 'list', { idPrefix: 'selected-' })
  const render = f.tools.get('platform_mcp').output.render({ action: 'list' }, listing)[0].text
  assert.deepEqual(JSON.parse(render).result.value, page)
  await f.execute(session, 'mcp', 'compositionGet', { compositionId: id })
  await f.execute(session, 'mcp', 'dryRunComposition', { compositionId: id, revision: 'r1', version: 'draft' })
  await f.execute(session, 'mcp', 'withdrawComposition', { compositionId: id, revision: 'r1' })
  assert.deepEqual(f.calls.filter(call => call.endpoint.startsWith('mcp/')), [
    { endpoint: 'mcp/catalogPage', input: { idPrefix: 'selected-' } },
    { endpoint: 'mcp/compositionGet', input: { compositionId: id } },
    { endpoint: 'mcp/dryRunComposition', input: { compositionId: id, revision: 'r1', version: 'draft', receipt: 'compact' } },
    { endpoint: 'mcp/withdrawComposition', input: { compositionId: id, revision: 'r1', confirmed: true, receipt: 'compact' } },
  ])
})

test('实例回执压缩重复的 CLI 输出并保留命令验证事实和完整操作记录', async t => {
  const log = '重复日志与启动诊断'.repeat(2000)
  const loaded = { digest: 'sha256:loaded', verification: 'runtime-observer' }
  const model = { provider: 'registered', model: 'active-model' }
  const actual = { name: 'isolated', agent_id: 'test-agent', port: 3199,
    dsh_running: true, listener_verified: true, base_url: 'http://localhost:3199/',
    model_policy: { sha256: 'model-policy-digest', default: model, extra: log },
    asset_status: { status: 'current', current_digest: loaded.digest, loaded, debug: log } }
  const hint = { hint: log }
  const command = { value: hint, json_objects: [actual, hint], stdout: log, stderr: log,
    workspace_capability: { workspace_mode: 'workspace-write', permission_mode: 'workspace-write' } }
  const receipt = { name: 'isolated', operation: 'start', ok: true, requested_source_id: 'business:test-agent', value: command }
  const f = fixture(t, endpoint => endpoint === 'instances/run' ? { ok: true, value: receipt } : undefined)
  const id = (await f.rpc('session', {})).value.session_id
  const result = await f.execute(id, 'instances', 'run', { name: 'isolated', operation: 'start' })
  const output = f.tools.get('platform_instances').output
  const args = { action: 'run' }
  const rendered = output.render(args, result)[0].text
  const compact = JSON.parse(rendered)
  t.diagnostic(`实例启动回执 ${Buffer.byteLength(JSON.stringify(result))} → ${Buffer.byteLength(rendered)} B`)
  assert.ok(Buffer.byteLength(rendered) < 1500)
  assert.equal(compact.proposal_id, result.proposal_id)
  assert.equal(compact.state, 'completed')
  assert.equal(compact.result.value.requested_source_id, 'business:test-agent')
  assert.deepEqual(compact.result.value.value.value, {
    name: 'isolated', agent_id: 'test-agent', port: 3199, dsh_running: true, listener_verified: true,
    base_url: actual.base_url, model_policy: { sha256: 'model-policy-digest', default: model },
    asset_status: { status: 'current', current_digest: loaded.digest, loaded },
  })
  assert.equal(compact.result.value.value.workspace_capability.workspace_mode, 'workspace-write')
  assert.equal(compact.result.value.value.stdout, undefined)
  assert.deepEqual(output.presentationMeta(args, result).result, compact.result)
  assert.equal((await f.operation(id)).result.value.value.stdout, log)
})

test('实例批量模型回执保留失败、未知、未派发与保留 HOME 的核验结果', t => {
  const f = fixture(t)
  const log = 'CLI detail '.repeat(7000)
  const actual = { name: 'first', stopped: true, home_preserved: true, containers_removed: true }
  const failed = { name: 'second', operation: 'stop', ok: false, status: 'unknown', error: { code: 'operation_failed', message: '未核验' } }
  const undispatched = { ...failed, name: 'third', status: 'not_dispatched', error: { code: 'operation_failed', message: '前项结果未知，本项未派发' } }
  const receipts = [{ name: 'first', operation: 'stop', ok: true,
    value: { value: actual, json_objects: [actual], stdout: log, stderr: log } }, failed, undispatched]
  const result = { kind: 'platform-operation', domain: 'instances', action: 'batch', state: 'failed', proposal_id: 'operation',
    result: { ok: true, value: { ok: false, partial_success: true, receipts } } }
  const output = f.tools.get('platform_instances').output
  const rendered = output.render({ action: 'batch' }, result)[0].text
  assert.ok(Buffer.byteLength(rendered) < 1500)
  const compact = JSON.parse(rendered)
  assert.equal(compact.state, 'failed')
  assert.equal(compact.result.value.partial_success, true)
  assert.deepEqual(compact.result.value.receipts.slice(1), [failed, undispatched])
  assert.deepEqual(compact.result.value.receipts[0].value.value, actual)
  const rejected = { ok: false, error: { code: 'operation_failed', message: '未执行' } }
  assert.deepEqual(JSON.parse(output.render({ action: 'run' }, rejected)[0].text), rejected)
})

test('管理助手实例日志默认只取短尾，显式行数和平台读取保留', async t => {
  const f = fixture(t)
  const id = (await f.rpc('session', {})).value.session_id
  await f.execute(id, 'instances', 'logs', { name: 'isolated' })
  await f.execute(id, 'instances', 'logs', { name: 'isolated', tail: 100 })
  assert.deepEqual(f.calls.filter(item => item.endpoint === 'instances/logs').map(item => item.input), [
    { name: 'isolated', tail: 40 },
    { name: 'isolated', tail: 100 },
  ])
})

test('管理助手 Run 概览走分页摘要，已知 Case 直接读原证据', async t => {
  const f = fixture(t)
  const id = (await f.rpc('session', {})).value.session_id
  const run_id = 'run-11111111-1111-4111-8111-111111111111'
  await f.execute(id, 'agents', 'runs/show', { run_id })
  await f.execute(id, 'agents', 'runs/show', { run_id, case_cursor: 20 })
  await f.execute(id, 'agents', 'runs/show', { run_id, case_id: 'U-CASE-021' })
  assert.deepEqual(f.calls.filter(call => call.endpoint.startsWith('agents/runs/')), [
    { endpoint: 'agents/runs/summary', input: { run_id } },
    { endpoint: 'agents/runs/summary', input: { run_id, case_cursor: 20 } },
    { endpoint: 'agents/runs/show', input: { run_id, case_id: 'U-CASE-021' } },
  ])
})

test('业务访问配置保存保留严格输入，不附加 confirmed 字段', async t => {
  const input = { revision: 'r1', enabled: true, agents: [], operations: [] }
  const f = fixture(t, (endpoint, request) => {
    if (endpoint !== 'mcp/control/saveConfiguration') return
    assert.deepEqual(request, input)
    return { ok: true, value: { revision: 'r2' } }
  })
  const id = (await f.rpc('session', { task: '清理退役服务的业务访问配置' })).value.session_id
  await f.execute(id, 'mcp', 'control/saveConfiguration', input)
  assert.equal((await f.operation(id)).state, 'completed')
})


test('真实 Session 投影隔离上下文、冷恢复固定任务，用户 prompt 保持原文', async t => {
  const f = fixture(t)
  const task = '你好\n保留原始空格  '
  assert.equal((await f.rpc('session', { workspace_id: 'foreign-workspace' })).ok, false)
  const first = (await f.rpc('session', { task, context: { experiment_id: 'EXP-a-001', literal: '{{secret}}' } })).value.session_id
  const second = (await f.rpc('session', { context: { experiment_id: 'EXP-b-001' } })).value.session_id
  assert.notEqual(first, second)
  assert.equal(f.sessions.get(first).input.workspaceId, undefined)
  assert.equal(f.sessions.get(first).input.cwd, f.root)
  assert.deepEqual(f.prompts[0].content[0], { type: 'text', text: task })
  assert.match(f.prompts[0].content[1].text, /EXP-a-001/)
  await f.rpc('context', { session_id: first, context: { experiment_id: 'EXP-a-002' } })
  await f.reload()
  const status = await f.status(first)
  assert.equal(status.context.experiment_id, 'EXP-a-002')
  assert.equal(status.task_context.experiment_id, 'EXP-a-001')
  const a = await f.assemble(first), b = await f.assemble(second)
  assert.equal(a, '')
  assert.equal(b, '')
  assert.equal(f.prompts.length, 1, '页面变化和冷恢复不得触发用户消息')
  await f.addSession('ordinary')
  assert.equal(await f.assemble('ordinary'), '', '普通原生会话不自动注入平台策略')
  await f.addSession('foreign', '/another-project')
  assert.equal((await f.rpc('status', { session_id: 'foreign' })).error.code, 'forbidden')
})

test('旧引导名创建会话后写入规范上下文，配置、describe和模型装配使用工作区入口', async t => {
  const f = fixture(t), context = { skill: 'harness-guided-workflow', agent_id: 'fixed-agent', page: 'agents' }
  const canonical = { ...context, skill: 'workspace-management' }
  assert.equal(existsSync(join(f.home, 'skills/harness-guided-workflow/SKILL.md')), false)
  const config = (await f.rpc('configuration', { context })).value
  assert.equal(config.ready, true)
  assert.equal(config.requested_skill, 'workspace-management')
  const created = await f.rpc('session', { task: '澄清已有智能体的修改目标', context })
  assert.equal(created.ok, true, JSON.stringify(created))
  const id = created.value.session_id
  assert.deepEqual(Object.fromEntries(Object.entries((await f.status(id)).task_context).filter(([key]) => !['context_id', 'workspace_id', 'repository_id'].includes(key))), canonical)
  assert.deepEqual(Object.fromEntries(Object.entries((await f.status(id)).context).filter(([key]) => !['context_id', 'workspace_id', 'repository_id'].includes(key))), canonical)
  assert.equal(context.skill, 'harness-guided-workflow', '新建不改写调用方输入')
  assert.deepEqual(f.prompts[0].content[0], { type: 'text', text: '澄清已有智能体的修改目标' })
  await f.rpc('context', { session_id: id, context: { skill: 'harness-guided-workflow', page: 'instances' } })
  const toolContext = (await f.execute(id, 'agents', 'context')).value
  assert.deepEqual(Object.fromEntries(Object.entries(toolContext.task_context).filter(([key]) => !['context_id', 'workspace_id', 'repository_id'].includes(key))), canonical)
  assert.deepEqual(Object.fromEntries(Object.entries(toolContext.context).filter(([key]) => !['context_id', 'workspace_id', 'repository_id'].includes(key))), { skill: 'workspace-management', page: 'instances' })
  assert.equal((await f.execute(id, 'agents', 'describe', { action: 'list' })).value.action, 'list')
  assert.doesNotMatch(await f.assemble(id), /harness-guided-workflow/)
  assert.equal(await f.assemble(id), '')
  assert.doesNotMatch(JSON.stringify(f.sessions.get(id).events), /harness-guided-workflow/, '新事件只保存当前入口')
  await f.reload()
  assert.deepEqual(Object.fromEntries(Object.entries((await f.status(id)).task_context).filter(([key]) => !['context_id', 'workspace_id', 'repository_id'].includes(key))), canonical)
})

test('旧引导会话以原生记录只读恢复，按规范化的固定目标建立新任务', async t => {
  const original = fixture(t), id = 'legacy-guided-session'
  const context = { skill: 'harness-guided-workflow', agent_id: 'fixed-agent', experiment_id: 'EXP-fixed-agent-001' }
  const session = await original.addSession(id)
  original.services.record(session, 'plugin:harness-platform/assistant', { kind: 'task', task: '原始需求', context })
  original.services.record(session, 'plugin:harness-platform/assistant', { kind: 'context', context: { skill: 'harness-guided-workflow', page: 'instances' } })
  const history = JSON.parse(JSON.stringify(original.sessions.get(id).events)), historical = JSON.stringify(history)
  const checkpoint = checkpointRowsOf(original.ctx, session)
  checkpoint.harnessPlatformAssistant.ver = 5
  checkpoint.harnessPlatformAssistant.val.task_context = context
  checkpoint.harnessPlatformAssistant.val.context = { skill: 'harness-guided-workflow', page: 'instances' }
  const restored = fixture(t, undefined, original.root)
  await restored.addSession(id, original.root, history)
  const canonical = { ...context, skill: 'workspace-management' }
  const rebuilt = restoreCheckpoint(restored.ctx, checkpoint, { header: session.header, events: history, inheritedEventCount: session.inheritedEventCount, eventState: 'detached' })
  assert.deepEqual(Object.fromEntries(Object.entries(rebuilt.checkpoint.harnessPlatformAssistant.val.task_context).filter(([key]) => !['context_id', 'workspace_id', 'repository_id'].includes(key))), canonical)
  assert.equal(rebuilt.checkpoint.harnessPlatformAssistant.val.context.skill, 'workspace-management')
  assert.deepEqual(Object.fromEntries(Object.entries((await restored.status(id)).task_context).filter(([key]) => !['context_id', 'workspace_id', 'repository_id'].includes(key))), canonical)
  assert.equal((await restored.status(id)).context.skill, 'workspace-management')
  assert.doesNotMatch(await restored.assemble(id), /harness-guided-workflow/)
  assert.equal(restored.prompts.length, 0, '恢复和模型装配不得伪造用户消息')
  assert.equal((await restored.rpc('session', { session_id: id, task: '保留固定目标并继续澄清' })).error.code, 'forbidden')
  const { value: { session_id: next } } = await restored.rpc('session', {
    task: '保留固定目标并继续澄清', context: (await restored.status(id)).task_context,
  })
  assert.deepEqual(Object.fromEntries(Object.entries((await restored.execute(next, 'agents', 'context')).value.task_context).filter(([key]) => !['context_id', 'workspace_id', 'repository_id'].includes(key))), canonical)
  assert.equal((await restored.execute(next, 'agents', 'describe', { action: 'list' })).value.action, 'list')
  const lastTask = restored.sessions.get(next).events.map(pluginRecordOf).filter(record => record?.data.kind === 'task').at(-1)
  assert.deepEqual(Object.fromEntries(Object.entries(lastTask.data.context).filter(([key]) => !['context_id', 'workspace_id', 'repository_id'].includes(key))), canonical, '续接的新事件继承规范上下文与原固定目标')
  await restored.reload()
  assert.deepEqual(Object.fromEntries(Object.entries((await restored.status(id)).task_context).filter(([key]) => !['context_id', 'workspace_id', 'repository_id'].includes(key))), canonical)
  assert.equal(JSON.stringify(restored.sessions.get(id).events), historical)
  assert.equal(JSON.stringify(history), historical)
  assert.equal(context.skill, 'harness-guided-workflow')
  assert.match(historical, /harness-guided-workflow/, '历史记录保留真实旧名')
})

test('向已有专用会话追加无context指导保留固定skill与目标，不跟随最新页面', async t => {
  const f = fixture(t), fixed = { skill: 'compute-variant-research', workflow: 'compute-variants', agent_id: 'alpha', experiment_id: 'EXP-alpha-002' }
  const id = (await f.rpc('session', { task: '生成代码变体', context: fixed })).value.session_id
  await f.rpc('context', { session_id: id, context: { page: 'instances', instance_name: 'latest-page-only' } })
  assert.equal((await f.rpc('session', { session_id: id, task: '补充真实Guard探针事实' })).ok, true)
  const status = await f.status(id)
  assert.deepEqual(Object.fromEntries(Object.entries(status.task_context).filter(([key]) => !['context_id', 'workspace_id', 'repository_id'].includes(key))), fixed)
  assert.equal(status.context.instance_name, 'latest-page-only')
  assert.equal(f.prompts.at(-1).sessionId, id)
  assert.deepEqual(f.prompts.at(-1).content, [{ type: 'text', text: '补充真实Guard探针事实' }])
  await f.reload()
  assert.deepEqual(Object.fromEntries(Object.entries((await f.status(id)).task_context).filter(([key]) => !['context_id', 'workspace_id', 'repository_id'].includes(key))), fixed, '保留的固定上下文必须可冷恢复')
  assert.equal((await f.rpc('session', { session_id: id, task: '显式切换普通讨论', context: {} })).ok, true)
  assert.deepEqual(Object.fromEntries(Object.entries((await f.status(id)).task_context).filter(([key]) => !['context_id', 'workspace_id', 'repository_id'].includes(key))), {})
})

test('各类任务沿用原生提示词与工具声明，不重复注入管理原则和 Skill 正文', async t => {
  const f = fixture(t)
  const unregister = f.ctx.systemPrompt.section({ name: 'test/native', order: 640, text: '原生内容' })
  t.after(unregister)
  f.services.skills.get = async () => assert.fail('原生装配不通过平台重复读取 Skill')
  for (const context of [{ page: 'home' }, { skill: 'agent-maintenance', workflow: 'features' }, { skill: 'compute-variant-research', planning_intent: 'plan_only' }, { skill: 'decision-sample-extraction', run_id: 'run-fixed' }]) {
    const id = (await f.rpc('session', { task: '请处理当前任务', context })).value.session_id
    assert.equal(await f.assemble(id), '')
    assert.equal((await f.assembly(id)).sections.find(item => item.name === 'test/native').text, '原生内容')
    assert.doesNotMatch(JSON.stringify(f.sessions.get(id).events), new RegExp(expressionFixture))
  }
  assert.equal(f.calls.length, 0)
})

test('原生 Session 事件冷恢复保留上下文，不新增提示词段落或用户消息', async t => {
  const original = fixture(t)
  const id = (await original.rpc('session', { task: '抽取', context: { skill: 'decision-sample-extraction', run_id: 'run-fixed' } })).value.session_id
  const events = [...original.sessions.get(id).events]
  const restored = fixture(t, undefined, original.root)
  await restored.addSession(id, original.root, events)
  assert.equal((await restored.status(id)).task_context.run_id, 'run-fixed')
  await restored.reload()
  assert.equal(await restored.assemble(id), '')
  assert.equal(restored.prompts.length, 0)
  assert.deepEqual(restored.sessions.get(id).events, events)
})

test('管理资产诊断只报告缺失，不阻断原生装配、续接或工具执行', async t => {
  const f = fixture(t)
  const id = (await f.rpc('session', {})).value.session_id
  rmSync(join(f.home, 'skills/user-facing-output/SKILL.md'))
  rmSync(join(f.home, 'AGENTS.md'))
  assert.equal((await f.rpc('configuration', {})).value.core_ready, false)
  assert.equal((await f.rpc('session', { task: '新任务' })).ok, true)
  assert.equal((await f.rpc('session', { session_id: id, task: '继续' })).ok, true)
  assert.equal(await f.assemble(id), '')
  assert.equal((await f.execute(id, 'instances', 'list')).state, 'completed')
})

test('配置检查区分核心和专项缺失，并拒绝原生注册表同名的程序来源', async t => {
  const f = fixture(t)
  rmSync(join(f.home, 'skills/decision-sample-extraction/SKILL.md'))
  const general = (await f.rpc('configuration', {})).value
  assert.equal(general.ready, true)
  assert.equal(general.tasks['decision-sample-extraction'], false)
  const extraction = (await f.rpc('configuration', { context: { skill: 'decision-sample-extraction' } })).value
  assert.equal(extraction.ready, false)
  assert.equal(extraction.core_ready, true)
  const original = f.services.skills.get
  f.services.skills.get = async (name, options) => name === 'user-facing-output' ? { name, path: '/old-program/platform/skills/user-facing-output/SKILL.md', content: '旧规则' } : original(name, options)
  assert.equal((await f.rpc('configuration', {})).value.core_ready, false)
  assert.equal((await f.rpc('session', { task: '新任务' })).ok, true)
  assert.equal(f.sessions.size, 1)
})

test('原生权限后的工具直接返回真实回执，不生成额外待确认且旧确认不重复写入', async t => {
  const f = fixture(t)
  const id = (await f.rpc('session', { task: '停止实例' })).value.session_id
  await f.execute(id, 'agents', 'eval/status', { job_id: 'same-job' })
  assert.equal(f.calls[0].endpoint, 'agents/eval/status')
  let returned = false
  const operation = f.execute(id, 'instances', 'run', { name: 'isolated', operation: 'stop' }).then(value => { returned = true; return value })
  const proposed = await f.operation(id)
  assert.equal(returned, true)
  assert.equal(f.calls.filter(call => call.endpoint === 'instances/run').length, 1)
  const confirmed = await f.rpc('confirm', { session_id: id, proposal_id: proposed.id })
  assert.equal(confirmed.value.state, 'completed')
  const receipt = await operation
  assert.equal(receipt.kind, 'platform-operation')
  assert.equal(receipt.state, 'completed')
  assert.equal(receipt.preview, undefined, '已结算工具结果不得携带仍要求确认的旧预览')
  assert.equal(receipt.input, undefined)
  assert.equal((await f.status(id)).proposals[0].preview, undefined, '状态查询不重复返回历史预览正文')
  assert.ok(confirmed.value.preview, '原始提案预览仍留在Session，可按需读取')
  assert.equal(receipt.result.value.source, 'instances/run')
  await f.rpc('confirm', { session_id: id, proposal_id: proposed.id })
  assert.equal(f.calls.filter(call => call.endpoint === 'instances/run').length, 1)
  assert.equal(f.calls.find(call => call.endpoint === 'instances/run').input.confirmed, true)
  assert.equal(f.prompts.length, 1)
})

test('原生会话冷恢复能读回源码存档，状态投影与分支会话不携带存档内容', async t => {
  const workspace = temporaryDirectory(t, 'assistant-composition-checkpoint-')
  const { dataRoot } = createGitWorkspaceFixture(workspace)
  const scope = { home: join(workspace, 'platform-manager-dsh-home'), workspace: join(workspace, 'manager-workspace') }
  const f = fixture(t, undefined, dataRoot, scope)
  const opened = await f.rpc('session', { task: '续作本地报告', context: { page: 'mcp', composition_id: 'local-report', version: 'draft' } })
  assert.equal(opened.ok, true, JSON.stringify(opened))
  const id = opened.value.session_id, session = f.sessions.get(id).session
  const taskId = (await f.status(id)).task_context.context_id.slice(4)
  const developmentId = randomUUID(), checkpointId = randomUUID()
  const name = `composition-${developmentId}.flow.json`, content = '{"fixture":"native-resume-content"}\n'
  const flow = { name, sha256: sha256(content) }
  f.services.record(session, 'plugin:harness-platform/assistant', { kind: 'composition-development', owner_session_id: id, task_id: taskId,
    receipt: { id: developmentId, taskId, selection: { id: 'local-report', version: 'draft' }, revision: 'fixture-revision', baseline: 'fixture-baseline', flow, modules: {} },
    workbench: { directory: '/previous/temporary-directory', writable: [name], dependencies: [] },
    checkpoint_id: checkpointId, checkpoint: { developmentId, sources: [{ ...flow, content }], tests: [], changed: [flow] } })
  assert.equal((await f.status(id)).composition_development.checkpoint_id, checkpointId)
  assert.doesNotMatch(JSON.stringify(checkpointRowsOf(f.ctx, session)), /native-resume-content/)

  const history = JSON.parse(JSON.stringify(session.snapshotEvents()))
  const restored = fixture(t, undefined, dataRoot, scope)
  await restored.addSession(id, session.header.cwd, history)
  await restored.prompt(id)
  const prepared = await restored.rawExecute(id, 'mcp', 'development/prepare')
  assert.equal(prepared.ok, true)
  assert.deepEqual(prepared.value.restored_files, [name])
  assert.equal(readFileSync(join(prepared.value.directory, name), 'utf8'), content)
  await restored.openNative('composition-fork', restored.sessions.get(id).session.snapshotEvents(), id)
  assert.equal((await restored.status('composition-fork')).composition_development, undefined)
  assert.equal((await restored.rpc('status', { session_id: id }, undefined, restored.other)).ok, false)
})

test('已结束操作投影只保留摘要，完整回执可从原生历史冷恢复且不重放', async t => {
  const content = 'large-result-'.repeat(180_000)
  const f = fixture(t, endpoint => endpoint === 'instances/run' ? { ok: true, value: { content } } : undefined)
  const id = (await f.rpc('session', { task: '核对大回执' })).value.session_id
  const receipt = await f.execute(id, 'instances', 'run', { name: 'large', operation: 'stop' })
  assert.equal(receipt.result.value.content, content)
  const session = f.sessions.get(id).session
  const checkpoint = checkpointRowsOf(f.ctx, session)
  assert.ok(JSON.stringify(checkpoint.harnessPlatformAssistant).length < 3000)
  assert.ok(JSON.stringify(await f.status(id)).length < 4000)
  const summary = (await f.status(id)).proposals[0]
  assert.equal(summary.result, undefined)
  assert.equal(summary.input, undefined)
  const history = JSON.parse(JSON.stringify(f.sessions.get(id).events))
  const original = JSON.stringify(history)
  checkpoint.harnessPlatformAssistant.ver = 9
  checkpoint.harnessPlatformAssistant.val.proposals[0] = { ...summary, result: receipt.result }
  const restored = fixture(t, undefined, f.root)
  await restored.addSession(id, f.root, history)
  const rebuilt = restoreCheckpoint(restored.ctx, checkpoint, { header: session.header, events: history, inheritedEventCount: session.inheritedEventCount, eventState: 'detached' })
  assert.ok(JSON.stringify(rebuilt.checkpoint.harnessPlatformAssistant).length < 3000)
  const confirmed = await restored.rpc('confirm', { session_id: id, proposal_id: summary.id })
  assert.equal(confirmed.value.result.value.content, content)
  assert.equal(restored.calls.length, 0, '历史确认只读原回执')
  assert.equal(JSON.stringify(restored.sessions.get(id).events), original, '不改写原生历史')
  restored.services.sessionEvents = undefined
  const unavailable = await restored.rpc('confirm', { session_id: id, proposal_id: summary.id })
  assert.equal(unavailable.ok, false)
  assert.match(unavailable.error.message, /无法读取原生会话历史.*未重复执行/)
  assert.equal(restored.calls.length, 0)
})

test('实例创建、启动和重启由助手内部预览冻结来源、端口及模型设置，原生许可后直接执行', async t => {
  const instructions = assistantActionContract('instances', 'run').instructions
  assert.match(instructions, /最新或当前工作树时使用 source=business:<agent-id>/)
  assert.match(instructions, /business\/detail.*实际业务目录.*Git tags/)
  assert.match(instructions, /只有用户选择固定版本时才加 @tag 或 @commit/)
  assert.match(assistantActionContract('agents', 'detail').instructions, /Git tag/)
  const f = fixture(t)
  const id = (await f.rpc('session', { task: '按固定版本办理实例操作' })).value.session_id
  for (const operation of ['create', 'start', 'restart']) {
    const request = { operation, name: `assistant-${operation}`, ...(operation === 'create' ? { source: 'business:test-agent' } : {}),
      expected_model_policy_hash: 'b'.repeat(64) }
    const pending = f.execute(id, 'instances', 'run', request)
    const card = await f.operation(id)
    assert.equal(f.calls.findLast(call => call.endpoint === 'instances/preview').input.name, request.name)
    assert.equal(f.calls.some(call => call.endpoint === 'instances/run' && call.input.name === request.name), true)
    assert.equal(card.input.expected_source_id, 'business:test-agent')
    assert.equal(card.input.port, 3199)
    assert.deepEqual(card.input.model_selection, { provider: 'fixture', model: 'default' })
    assert.equal(card.input.expected_model_policy_hash, 'a'.repeat(64), '模型填入的旧摘要不得覆盖实际预览')
    const confirmed = await f.rpc('confirm', { session_id: id, proposal_id: card.id })
    assert.equal(confirmed.value.state, 'completed')
    assert.equal((await pending).state, 'completed')
    const run = f.calls.find(call => call.endpoint === 'instances/run' && call.input.name === request.name)
    assert.equal(run.input.confirmed, true)
    assert.equal(run.input.expected_model_policy_hash, 'a'.repeat(64))
    await f.rpc('confirm', { session_id: id, proposal_id: card.id })
    assert.equal(f.calls.filter(call => call.endpoint === 'instances/run' && call.input.name === request.name).length, 1)
  }
})

test('助手重载冻结实际来源与代次，批量部分失败和旧确认均不重放', async t => {
  const asset = 'sha256:' + 'b'.repeat(64), generation = 'sha256:' + 'c'.repeat(64)
  const preview = input => ({ ...input, plan: { source_id: 'business:test-agent', current_asset_digest: asset,
    ...(input.name === 'missing-generation' ? {} : { generation_digest: generation }) }, model_policy_hash: 'a'.repeat(64) })
  const f = fixture(t, (endpoint, input) => {
    if (endpoint === 'instances/preview') return { ok: true, value: preview(input) }
    if (endpoint === 'instances/batch-preview') return { ok: true, value: { previews: input.items.map(item => ({ ...item, ok: true, value: preview(item) })) } }
    if (endpoint === 'instances/batch') return { ok: true, value: { receipts: input.items.map(item => ({ ...item, ok: item.name === 'good',
      ...(item.name === 'good' ? {} : { error: { message: '来源发生变化，请重新预览' } }) })) } }
  })
  const id = (await f.rpc('session', { task: '按当前资产重载实例' })).value.session_id
  const request = { name: 'single', operation: 'reload', expected_asset_digest: 'old', expected_generation_digest: 'old' }
  assert.equal((await f.execute(id, 'instances', 'run', request)).state, 'completed')
  const card = await f.operation(id)
  const run = f.calls.find(call => call.endpoint === 'instances/run')
  assert.equal(run.input.expected_source_id, 'business:test-agent')
  assert.equal(run.input.expected_asset_digest, asset)
  assert.equal(run.input.expected_generation_digest, generation)
  assert.equal(run.input.expected_model_policy_hash, 'a'.repeat(64))
  assert.equal(run.input.port, undefined)
  assert.equal(run.input.model_selection, undefined)
  await f.rpc('confirm', { session_id: id, proposal_id: card.id })
  assert.equal(f.calls.filter(call => call.endpoint === 'instances/run').length, 1)
  const result = await f.execute(id, 'instances', 'batch', { items: ['good', 'failed'].map(name => ({ name, operation: 'reload' })) })
  assert.equal(result.state, 'failed')
  const batch = await f.operation(id)
  assert.equal(batch.input.items[1].expected_generation_digest, generation)
  await f.rpc('confirm', { session_id: id, proposal_id: batch.id })
  assert.equal(f.calls.filter(call => call.endpoint === 'instances/batch').length, 1)
  await assert.rejects(() => f.execute(id, 'instances', 'run', { name: 'missing-generation', operation: 'reload' }), /资产|代次/)
  assert.equal(f.calls.filter(call => call.endpoint === 'instances/run').length, 1)
})

test('业务实例创建冻结来源摘要、访问方式并使用统一网关入口', async t => {
  const contract = assistantActionContract('instances', 'run')
  for (const key of ['business_control', 'access_mode', 'identity_mode']) assert.ok(contract.input_schema.properties[key], `${key} 应出现在实例合同`)
  assert.deepEqual(contract.input_schema.properties.workspace_mode.enum, ['read-only', 'workspace-write'])
  assert.deepEqual(contract.input_schema.properties.access_mode.enum, ['authenticated', 'anonymous'])
  assert.deepEqual(contract.input_schema.properties.identity_mode.enum, ['development', 'published'])
  const digest = 'sha256:' + 'b'.repeat(64)
  const providerDigest = 'sha256:' + 'c'.repeat(64)
  const f = fixture(t, async endpoint => {
    if (endpoint === 'instances/preview') return { ok: true, value: {
      name: 'biz-one', operation: 'create', source_id: 'business:test-agent',
      plan: { source_id: 'business:test-agent', port: 18600, business_control: { source_digest: digest, feedback_mode: true } },
      access_mode: 'anonymous', identity_mode: 'development',
      provider_config_sha256: providerDigest,
      model_selection: { provider: 'fixture', model: 'default' }, model_policy_hash: 'a'.repeat(64),
    } }
    if (endpoint === 'instances/url') return { ok: true, value: { url: 'http://172.16.138.228:53105/agents/security-operations-expert/instances/biz-one/', lan_access: true } }
  })
  const id = (await f.rpc('session', { task: '创建业务受控实例' })).value.session_id
  const pending = f.execute(id, 'instances', 'run', { name: 'biz-one', operation: 'create', source: 'business:test-agent', port: 18600,
    provider_bindings: { riskAssessment: 'fixture-risk' }, feedback_mode: true })
  const card = await f.operation(id)
  assert.equal(card.input.business_control, true)
  assert.equal(card.input.expected_source_digest, digest)
  assert.equal(card.input.access_mode, 'anonymous')
  assert.equal(card.input.identity_mode, 'development')
  await f.rpc('confirm', { session_id: id, proposal_id: card.id })
  const receipt = await pending
  assert.equal(receipt.state, 'completed')
  const run = f.calls.find(call => call.endpoint === 'instances/run')
  assert.equal(run.input.business_control, true)
  assert.equal(run.input.expected_source_digest, digest)
  assert.equal(run.input.expected_provider_config_sha256, providerDigest)
  assert.deepEqual(run.input.provider_bindings, { riskAssessment: 'fixture-risk' })
  assert.equal(run.input.feedback_mode, true)
  assert.equal(run.input.access_mode, 'anonymous')
  assert.equal(receipt.result.value.entry_url, 'http://172.16.138.228:53105/agents/security-operations-expert/instances/biz-one/')
})

test('助手创建开发实例时冻结 workspace-write 能力，不能用会话沙箱替代实例挂载', async t => {
  const digest = 'sha256:' + 'c'.repeat(64)
  const capability = { workspace_mode: 'workspace-write', permission_mode: 'workspace-write', project_workspace_path: 'dsh/workspace/project' }
  const f = fixture(t, endpoint => endpoint === 'instances/preview' ? { ok: true, value: {
    name: 'dev-one', operation: 'create', source_id: 'business:test-agent',
    plan: { source_id: 'business:test-agent', port: 18601, business_control: { source_digest: digest } },
    workspace_capability: capability, access_mode: 'anonymous', identity_mode: 'development',
    model_selection: { provider: 'fixture', model: 'default' }, model_policy_hash: 'a'.repeat(64),
  } } : undefined)
  const id = (await f.rpc('session', { task: '创建可写开发实例' })).value.session_id
  const pending = f.execute(id, 'instances', 'run', {
    name: 'dev-one', operation: 'create', source: 'business:test-agent', workspace_mode: 'workspace-write',
  })
  const card = await f.operation(id)
  assert.equal(card.input.workspace_mode, 'workspace-write')
  assert.equal(card.input.expected_source_digest, digest)
  await f.rpc('confirm', { session_id: id, proposal_id: card.id })
  assert.equal((await pending).state, 'completed')
  const run = f.calls.find(call => call.endpoint === 'instances/run')
  assert.equal(run.input.workspace_mode, 'workspace-write')
})

test('实例预览失败、对象变化和批量部分失败均不生成可执行提案', async t => {
  const f = fixture(t, (endpoint, input) => {
    if (endpoint === 'instances/batch-preview') return { ok: true, value: { previews: [
      { name: 'first', operation: 'stop', ok: true, value: { name: 'first', operation: 'stop', source_id: 'business:test-agent', observed_state: 'running', observed_at: '2026-10-21T00:00:00.000Z' } },
      { name: 'second', operation: 'stop', ok: false, error: { message: '状态未知' } },
    ] } }
    if (endpoint === 'instances/preview' && input.name === 'mismatch') return { ok: true, value: { name: 'other', operation: 'create', plan: { source_id: input.source, port: 3199 }, model_selection: { provider: 'fixture', model: 'default' }, model_policy_hash: 'a'.repeat(64) } }
    if (endpoint === 'instances/preview' && input.name === 'failed') return { ok: false, error: { message: '模型不可用' } }
  })
  const id = (await f.rpc('session', { task: '检查实例操作' })).value.session_id
  assert.equal((await f.execute(id, 'instances', 'run', { name: 'failed', operation: 'create', source: 'business:test-agent' })).ok, false)
  await assert.rejects(() => f.execute(id, 'instances', 'run', { name: 'missing-source', operation: 'create' }), /business:/)
  await assert.rejects(() => f.execute(id, 'instances', 'run', { name: 'mismatch', operation: 'create', source: 'business:test-agent' }), /预览与请求对象不一致/)
  await assert.rejects(() => f.execute(id, 'instances', 'batch', { items: [{ name: 'first', operation: 'stop' }, { name: 'second', operation: 'stop' }] }), /预览失败/)
  assert.equal((await f.status(id)).proposals.length, 0)
  assert.equal(f.calls.some(call => ['instances/run', 'instances/batch'].includes(call.endpoint)), false)
})

test('真实实例 handler 接收助手一次确认的冻结参数，策略过期与批量坏项不启动实例', async t => {
  let handler
  const f = fixture(t, (endpoint, input, signal) => endpoint.startsWith('instances/')
    ? handler(endpoint.slice('instances/'.length), input, signal) : undefined)
  const previousState = process.env.HARNESS_INSTANCE_STATE_ROOT
  t.after(overrideProgramRoot(f.root))
  process.env.HARNESS_INSTANCE_STATE_ROOT = join(f.root, '.hep/state/instances')
  t.after(() => {
    if (previousState === undefined) delete process.env.HARNESS_INSTANCE_STATE_ROOT; else process.env.HARNESS_INSTANCE_STATE_ROOT = previousState
  })
  mkdirSync(join(f.root, 'config'), { recursive: true })
  writeFileSync(join(f.root, 'config/repositories.json'), JSON.stringify({ repositories: [{ id: 'business-agents', path: './business-agents' }] }))
  const adapter = join(f.root, 'packages/runtime/hep-business-runtime/adapter')
  writeFileSync(join(f.root, 'config/business-access.json'), JSON.stringify({ schemaVersion: 1, enabled: true, agents: [], gateway: {
    host: '127.0.0.1', port: 53105, publicOrigin: 'http://127.0.0.1:53105', instances: [],
  } }))
  const callsPath = join(f.root, 'managed-instance.calls')
  mkdirSync(adapter, { recursive: true })
  const versionRoot = join(f.root, 'business-agents/agents/real-agent')
  mkdirSync(versionRoot, { recursive: true })
  writeFileSync(join(versionRoot, 'harness.yaml'), 'agent: {id: real-agent}\nloadable_assets:\n  workspace: dsh/workspace\n  preset_root: dsh/presets\n  managed_root: dsh/managed\n  preset_id: real-agent\n  profile_patch: dsh/managed/real.patch.yml\n')
  writeFileSync(join(adapter, 'managed-instance-fixture.cjs'), `const fs = require('node:fs')
const args = process.argv[2] === '--repo' ? process.argv.slice(4) : process.argv.slice(2)
fs.appendFileSync(${JSON.stringify(callsPath)}, JSON.stringify(args) + '\\n')
const option = key => args[args.indexOf(key) + 1]
if (args[0] === 'up') {
  const plan = { name: option('--name'), source_id: option('--source'), agent_id: 'real-agent', asset_root: ${JSON.stringify(f.root)}, port: Number(option('--port')) || 3199, image_tag: 'dsh:fixture', mounts: [], model_policy: { default: { provider: 'fixture', model: 'business' } },
    ...(args.includes('--business-control') ? { web_base_path: '/agents/real-agent/instances/' + option('--name') + '/', business_control: { source_digest: 'sha256:' + 'b'.repeat(64), launch_config_file: option('--business-control'), runtime_generation: 'fixture', origin: 'http://127.0.0.1:3199' } } : {}) }
  if (!args.includes('--dry-run')) {
    const directory = require('node:path').join(process.env.HARNESS_INSTANCE_STATE_ROOT, plan.name)
    fs.mkdirSync(directory, { recursive: true })
    fs.writeFileSync(require('node:path').join(directory, 'instance.json'), JSON.stringify(plan))
    if (plan.business_control) {
      const accessPath = require('node:path').join(plan.asset_root, 'config/business-access.json')
      const access = JSON.parse(fs.readFileSync(accessPath, 'utf8'))
      access.gateway.instances = [...access.gateway.instances.filter(row => row.instanceId !== plan.name),
        { agentId: plan.agent_id, instanceId: plan.name, sourceId: plan.source_id, sourceDigest: plan.business_control.source_digest, accessMode: 'anonymous', identityMode: 'development' }]
      fs.writeFileSync(accessPath, JSON.stringify(access))
    }
  }
  console.log(JSON.stringify(args.includes('--dry-run') ? plan : { name: plan.name, dsh_running: true }))
}
else if (args[0] === 'ps') console.log(JSON.stringify({ instances: [{ name: 'existing', state: 'running', source_id: 'business:real-agent' }] }))
else if (args[0] === 'url') console.log('http://127.0.0.1:53105/agents/real-agent/instances/' + args[1] + '/')
else throw new Error('unexpected command')
`)
  for (const operation of ['up', 'ps', 'url']) symlinkSync('managed-instance-fixture.cjs', join(adapter, `managed-instance-${operation}.mts`))
  mkdirSync(join(f.root, '.hep/state/instances/existing'), { recursive: true })
  writeFileSync(join(f.root, '.hep/state/instances/existing/instance.json'), JSON.stringify({
    name: 'existing', source_id: 'business:real-agent', agent_id: 'real-agent', asset_root: f.root, port: 3198,
    model_policy: { default: { provider: 'fixture', model: 'business' } },
  }))
  let revision = 'current'
  const selected = { provider: 'fixture', model: 'business' }
  handler = createInstancesHandler(f.root, async (agentId, model) => {
    assert.equal(agentId, 'real-agent')
    assert.deepEqual(model ?? selected, selected)
    return { policy: { allowed: [selected], default: selected, revision }, environment: {} }
  })
  const id = (await f.rpc('session', { task: '以最新固定版本创建并启动实例' })).value.session_id
  const source = 'business:real-agent'
  const created = f.execute(id, 'instances', 'run', { operation: 'create', name: 'new-one', source })
  const card = await f.operation(id)
  assert.equal(card.preview.value.plan.source_id, source)
  assert.equal(card.input.expected_source_id, source)
  assert.deepEqual(card.input.model_selection, selected)
  assert.match(card.input.expected_model_policy_hash, /^[0-9a-f]{64}$/)
  assert.equal(f.calls.some(call => call.endpoint === 'instances/run'), true)
  const confirmed = await f.rpc('confirm', { session_id: id, proposal_id: card.id })
  assert.equal(confirmed.value.state, 'completed', JSON.stringify(confirmed))
  assert.equal((await created).state, 'completed')
  assert.equal(f.calls.find(call => call.endpoint === 'instances/run').input.expected_model_policy_hash, card.input.expected_model_policy_hash)
  for (const operation of ['start', 'restart']) {
    const pending = f.execute(id, 'instances', 'run', { operation, name: 'existing' })
    const proposed = await f.operation(id)
    assert.equal(proposed.input.expected_source_id, source)
    assert.equal(proposed.input.port, 3198)
    assert.match(proposed.input.expected_model_policy_hash, /^[0-9a-f]{64}$/)
    await f.rpc('confirm', { session_id: id, proposal_id: proposed.id })
    const settled = await pending
    assert.equal(settled.state, 'completed', JSON.stringify(settled))
  }
  const stalePreview = await handler('preview', { operation: 'create', name: 'stale-one', source }, new AbortController().signal)
  const staleInput = { operation: 'create', name: 'stale-one', source, business_control: true, access_mode: 'anonymous', identity_mode: 'development', expected_source_id: source, expected_source_digest: stalePreview.value.plan.business_control.source_digest, port: stalePreview.value.plan.port, model_selection: stalePreview.value.model_selection, expected_model_policy_hash: stalePreview.value.model_policy_hash }
  const staleCard = { kind: 'proposal', id: 'legacy-stale', owner_session_id: id, domain: 'instances', action: 'run', input: staleInput, preview: stalePreview, state: 'awaiting_confirmation' }
  appendPluginRecord(f.sessions.get(id).session, 'plugin:harness-platform/assistant', staleCard)
  const before = readFileSync(callsPath, 'utf8').split('\n').filter(Boolean).map(JSON.parse).filter(args => args[0] === 'up' && !args.includes('--dry-run')).length
  revision = 'changed'
  assert.equal((await f.rpc('confirm', { session_id: id, proposal_id: staleCard.id })).value.state, 'failed')
  assert.equal(readFileSync(callsPath, 'utf8').split('\n').filter(Boolean).map(JSON.parse).filter(args => args[0] === 'up' && !args.includes('--dry-run')).length, before)
  const batch = await f.execute(id, 'instances', 'batch', { items: [
    { operation: 'create', name: 'good-one', source }, { operation: 'create', name: 'bad-one', source: 'business:missing-agent' },
  ] }).catch(error => error)
  assert.match(String(batch), /预览失败/)
  assert.equal(f.calls.some(call => call.endpoint === 'instances/batch'), false)
})

test('原生记录冷恢复后可确认一次，但不会通过伪用户消息自动启动旧工具', async t => {
  const f = fixture(t)
  const id = (await f.rpc('session', {})).value.session_id
  appendPluginRecord(f.sessions.get(id).session, 'plugin:harness-platform/assistant', {
    kind: 'proposal', id: 'cold-proposal', domain: 'instances', action: 'run',
    input: { name: 'isolated', operation: 'stop' }, preview: {}, state: 'awaiting_confirmation',
  })
  await f.reload()
  const receipt = await f.rpc('confirm', { session_id: id, proposal_id: 'cold-proposal' })
  assert.equal(receipt.value.continuation, 'requires_user_message')
  await f.rpc('confirm', { session_id: id, proposal_id: 'cold-proposal' })
  assert.equal(f.calls.filter(call => call.endpoint === 'instances/run').length, 1)
  assert.equal(f.prompts.length, 0)
})

test('fork 不注入平台上下文，也不继承父会话提案或确认权', async t => {
  const f = fixture(t)
  const parent = (await f.rpc('session', { context: { experiment_id: 'EXP-parent' } })).value.session_id
  appendPluginRecord(f.sessions.get(parent).session, 'plugin:harness-platform/assistant', {
    kind: 'proposal', id: 'legacy-parent-proposal', domain: 'instances', action: 'run', input: {}, state: 'awaiting_confirmation',
  })
  const second = (await f.rpc('session', {})).value.session_id
  await f.openNative('forked', f.sessions.get(parent).events, parent)
  assert.equal(await f.assemble('forked'), '')
  assert.equal((await f.status(parent)).context.experiment_id, 'EXP-parent')
  assert.deepEqual((await f.status('forked')).proposals, [])
  for (const session_id of ['forked', second]) assert.equal((await f.rpc('confirm', { session_id, proposal_id: 'legacy-parent-proposal' })).ok, false)
  assert.equal(f.calls.length, 0)
})

test('冷恢复中断的 running 仅在读取时显示 unknown，不改写记录或自动重试', async t => {
  const f = fixture(t)
  const id = (await f.rpc('session', {})).value.session_id
  appendPluginRecord(f.sessions.get(id).session, 'plugin:harness-platform/assistant', {
    kind: 'proposal', id: 'interrupted-operation', domain: 'instances', action: 'run',
    input: { name: 'isolated', operation: 'stop' }, state: 'running', owner_session_id: id,
  })
  const prior = f.sessions.get(id).events.length
  await f.reload()
  assert.equal((await f.status(id)).proposals[0].state, 'unknown')
  await f.rpc('confirm', { session_id: id, proposal_id: 'interrupted-operation' })
  assert.equal(f.calls.length, 0)
  assert.equal(f.sessions.get(id).events.length, prior)
  assert.equal(f.ctx.sessionProjections.stateOf(f.sessions.get(id).session, 'harnessPlatformAssistant').proposals[0].state, 'running')
})

test('取消旧待确认操作后不能随后确认执行', async t => {
  const f = fixture(t), id = (await f.rpc('session', {})).value.session_id
  appendPluginRecord(f.sessions.get(id).session, 'plugin:harness-platform/assistant', {
    kind: 'proposal', id: 'legacy-stop', owner_session_id: id, domain: 'instances', action: 'run',
    input: { name: 'isolated', operation: 'stop' }, preview: {}, state: 'awaiting_confirmation',
  })
  await f.rpc('cancel', { session_id: id })
  assert.equal((await f.status(id)).proposals[0].state, 'cancelled')
  await f.rpc('confirm', { session_id: id, proposal_id: 'legacy-stop' })
  assert.equal(f.calls.length, 0)
})

test('写入 running 回执期间取消，不执行写入且结算为取消', async t => {
  const f = fixture(t), tool = new AbortController()
  const id = (await f.rpc('session', {})).value.session_id
  const original = f.services.record
  f.services.record = async (session, type, value) => {
    original(session, type, value)
    if (value.state === 'running') tool.abort()
  }
  const operation = await f.execute(id, 'instances', 'run', { name: 'isolated', operation: 'stop' }, tool.signal)
  assert.equal(operation.state, 'cancelled')
  assert.equal((await f.status(id)).proposals[0].state, 'cancelled')
  assert.equal(f.calls.filter(call => call.endpoint === 'instances/run').length, 0)
})

test('业务工具结果脱敏，不产生额外待确认操作', async t => {
  const f = fixture(t)
  const id = (await f.rpc('session', {})).value.session_id
  await f.execute(id, 'agents', 'business/detail', { agent_id: 'a' })
  assert.equal(f.calls[0].input.agent_id, 'a')
  assert.deepEqual((await f.status(id)).proposals.map(item => item.state), ['completed'])
  assert.deepEqual(redactAssistant({ password: 'private', headers: { Authorization: 'Bearer private' }, token: 'private', credential_configured: true }),
    { password: '[已隐藏]', headers: { Authorization: '[已隐藏]' }, token: '[已隐藏]', credential_configured: true })
})

test('MCP 配置使用数据仓库 revision，调试管理复用实际 dispatcher action', async () => {
  const calls = []
  const signal = new AbortController().signal
  const peer = { id: 'mcp-fixture-principal', signal, principal: { kind: 'owner' } }
  const configuration = { revision: 'r9', value: { servers: [{ id: 'soc', enabled: true,
    url: 'http://fixture.invalid/mcp', apiKey: 'opaque-fixture-key', headers: [{ name: 'X-Custom', value: 'opaque-fixture-header' }],
    tools: { mode: 'all', names: [] } }], groups: [{ id: 'g-a', members: [] }, { id: 'g-b', members: [] }], sharedToken: 'opaque-fixture-group' } }
  const invoke = assistantMcp({
    dispatch: async (request, requestSignal, actor) => {
      assert.equal(actor, peer)
      calls.push(request)
      const tool = { name: 'target', inputSchema: { type: 'object' } }
      return { status: 200, value: request.serverId === 'unavailable'
        ? { tools: [], toolsUnavailable: true, toolsError: '上游发现超时' }
        : { tools: [tool, { name: 'unrelated' }], resources: { resources: [{ uri: 'fixture://unused' }] } } }
    },
    control: async (endpoint, payload, requestSignal, actor) => {
      assert.equal(actor, peer)
      return { ok: true, value: { endpoint } }
    },
  }, async (endpoint, input, requestSignal, actor) => {
    assert.equal(actor, peer)
    if (endpoint === 'mcp/configuration') return { ok: true, value: configuration }
    assert.equal(endpoint, 'mcp/saveConfiguration')
    calls.push([input.ops, input.revision])
    return { ok: true, value: { revision: 'r10' } }
  })
  const bridge = (endpoint, payload, requestSignal) => invoke(endpoint, payload, requestSignal, peer)
  const overview = (await bridge('configuration', {}, signal)).value
  assert.deepEqual(overview, { revision: 'r9', serverCount: 1, groupCount: 2 })
  const groups = (await bridge('configuration', { section: 'groups', limit: 1 }, signal)).value
  assert.deepEqual(groups.items, [{ id: 'g-a', index: 0 }])
  assert.deepEqual((await bridge('configuration', { section: 'groups', offset: groups.nextOffset, revision: groups.revision }, signal)).value.items, [{ id: 'g-b', index: 1 }])
  await assert.rejects(bridge('configuration', { section: 'groups', offset: 1, revision: 'r8' }, signal), /配置已变化/)
  const view = (await bridge('configuration', { serverId: 'soc' }, signal)).value
  assert.equal(view.revision, 'r9')
  assert.equal(view.access.headers[0].configured, true)
  for (const secret of ['opaque-fixture-key', 'opaque-fixture-header', 'opaque-fixture-group']) {
    assert.ok(!JSON.stringify(view).includes(secret), '助手配置投影不得回显任意格式的凭据')
  }
  const saved = await bridge('saveConfiguration', { ops: [{ op: 'set', path: ['servers', '0', 'description'], value: '更新' }], revision: 'r9' }, signal)
  assert.deepEqual(saved.value, { revision: 'r10', appliedOperations: 1 })
  assert.equal(calls[0][1], 'r9')
  await assert.rejects(bridge('saveConfiguration', { ops: [{ op: 'set', path: ['servers'], value: [view.server] }], revision: 'r9' }, signal), /整体替换/)
  await assert.rejects(bridge('saveConfiguration', { ops: [{ op: 'set', path: ['servers', '0', 'headers'], value: [] }], revision: 'r9' }, signal), /凭据/)
  for (const op of [
    { op: 'set', path: ['sharedToken'], value: 'opaque-fixture-group' },
    { op: 'set', path: ['servers', '0', 'loginUsername'], value: 'opaque-fixture-login' },
    { op: 'set', path: ['servers', '1'], value: { id: 'next', headers: [{ name: 'X-Custom', value: 'opaque-fixture-header' }] } },
    { op: 'set', path: ['servers', '1'], value: { id: 'next', apiKey: 'opaque-fixture-key' } },
  ]) await assert.rejects(bridge('saveConfiguration', { ops: [op], revision: 'r9' }, signal), /凭据/)
  assert.equal(calls.length, 1, '直接桥接拒绝凭据修改，不调用配置保存')
  await bridge('sources/list', { serverId: 'soc' }, signal)
  assert.equal(calls[1].action, 'sources')
  const tested = await bridge('test', { serverId: 'soc', toolName: 'target' }, signal)
  assert.deepEqual(tested.value, { serverId: 'soc', tool: { name: 'target', inputSchema: { type: 'object' } } })
  assert.match((await bridge('test', { serverId: 'unavailable', toolName: 'target' }, signal)).error.message, /上游发现超时/)
  assert.deepEqual(await bridge('control/status', {}, signal), { ok: true, value: { endpoint: 'status' } })
})

test('MCP 调试错误保留调度状态和上游原因', async () => {
  const bridge = assistantMcp({
    dispatch: async () => ({ status: 502, value: { message: '依赖工具发现失败；连接=fixture；阶段=discovery；操作=inspection_routine' } }),
  }, () => assert.fail('调试状态不查询配置'))
  const result = await bridge('sources/test', {}, new AbortController().signal)
  assert.equal(result.ok, false)
  assert.match(result.error.message, /依赖工具发现失败.*MCP调度状态=502/u)
  assert.deepEqual(result.error.details, { action: 'test', status: 502 })
})

test('源码变量式凭据引用可以编辑，读回正文和摘要保持一致', async t => {
  const content = 'export const auth = options => `Bearer ${options.token}`;\n'
  const f = fixture(t, endpoint => endpoint === 'agents/edit/read' ? { ok: true, value: { content, sha256: sha256(content), content_sha256: sha256(content), editable: true, redacted: false } } : undefined)
  const id = (await f.rpc('session', {})).value.session_id
  const read = await f.execute(id, 'agents', 'edit/read', { source_id: 'business:test-agent', path: 'agents/test-agent/dsh/managed/bridge.ts' })
  assert.equal(read.result.value.content, content)
  assert.equal(read.result.value.sha256, sha256(content))
  const saved = await f.execute(id, 'agents', 'edit/apply', { source_id: 'business:test-agent', edits: [{ path: 'agents/test-agent/dsh/managed/bridge.ts', content, expected_sha256: sha256(content) }] })
  assert.equal(saved.state, 'completed')
  assert.equal(f.calls.find(call => call.endpoint === 'agents/edit/apply').input.edits[0].content, content)
})

test('资产编辑经业务预览拒绝旧来源，原生业务编辑照常执行', async t => {
  const f = fixture(t, (endpoint, input) => {
    if (endpoint === 'agents/fusion/status') return { ok: true, value: { creation: { status: 'integrating', assistant_session_id: 'session-1' } } }
    if (endpoint === 'agents/edit/preview' && input.experiment_id) return { ok: false, error: { code: 'retired', message: '请选择 business-agents 中的 Harness 资产', details: {} } }
  })
  const id = (await f.rpc('session', {})).value.session_id
  const legacy = await f.execute(id, 'agents', 'edit/apply', { experiment_id: 'EXP-a-002', edits: [{ path: 'candidate/dsh/workspace/AGENTS.md', content: '旧来源' }] })
  assert.equal(legacy.error?.code, 'retired')
  const native = await f.execute(id, 'agents', 'edit/apply', { source_id: 'business:a', edits: [{ path: 'agents/a/dsh/workspace/AGENTS.md', content: '业务来源' }] })
  assert.equal(native.state, 'completed')
  assert.deepEqual(f.calls.map(call => call.endpoint), ['agents/edit/preview', 'agents/edit/preview', 'agents/edit/apply'])
  await assert.rejects(f.execute(id, 'mcp', 'saveConfiguration', { revision: 1, ops: [{ op: 'set', path: ['servers', '0', 'apiKey'], value: 'fixture-secret' }] }), /凭据/)
  assert.ok(!JSON.stringify(f.sessions.get(id).events).includes('fixture-secret'))
})

for (const action of ['callPublishedComposition', 'callTool']) test(`${action} 提案冻结实际发布版本，后续发布不改变确认目标`, async t => {
  const originalVersion = '1'.repeat(64), nextVersion = '2'.repeat(64)
  const entry = { id: 'composition-fixed', publishedVersionId: originalVersion, published: { toolName: 'basic_status', title: '原版基础状态', description: '固定基础模拟数据' } }
  const f = fixture(t, (endpoint, input) => endpoint === 'mcp/compositionGet'
    ? { ok: true, value: { composition: entry } }
    : endpoint === 'mcp/callPublishedComposition' ? { ok: true, value: { executed_version: input.versionId } } : undefined)
  const id = (await f.rpc('session', {})).value.session_id
  const input = action === 'callTool' ? { serverId: 'platform-compositions', toolName: 'basic_status', arguments: { asset: 'test' } }
    : { toolName: 'basic_status', input: { asset: 'test' }, compositionId: 'model-supplied', versionId: nextVersion }
  const before = structuredClone(input)
  const operation = f.execute(id, 'mcp', action, Object.freeze(input))
  const card = await f.operation(id)
  assert.equal(card.action, 'callPublishedComposition')
  assert.equal(card.preview.title, '原版基础状态')
  assert.equal(card.preview.versionId, originalVersion)
  assert.equal(card.input.compositionId, entry.id)
  assert.deepEqual(input, before)
  entry.publishedVersionId = nextVersion
  entry.published = { ...entry.published, title: '后来发布的版本' }
  const confirmed = await f.rpc('confirm', { session_id: id, proposal_id: card.id })
  assert.equal(confirmed.value.result.value.executed_version, originalVersion)
  assert.equal((await operation).state, 'completed')
  await f.rpc('confirm', { session_id: id, proposal_id: card.id })
  assert.deepEqual(f.calls.filter(call => call.endpoint !== 'mcp/callPublishedComposition'), [{ endpoint: 'mcp/compositionGet', input: { toolName: 'basic_status', publishedOnly: true } }])
  assert.deepEqual(f.calls.filter(call => call.endpoint === 'mcp/callPublishedComposition').map(call => call.input), [{
    toolName: 'basic_status', compositionId: entry.id, versionId: originalVersion, input: { asset: 'test' }, confirmed: true,
  }])
})

test('冷恢复的旧组合卡片缺少固定版本时拒绝执行', async t => {
  const f = fixture(t), id = (await f.rpc('session', {})).value.session_id
  for (const action of ['callPublishedComposition', 'callTool']) {
    appendPluginRecord(f.sessions.get(id).session, 'plugin:harness-platform/assistant', {
      kind: 'proposal', id: action, owner_session_id: id, domain: 'mcp', action,
      input: { serverId: 'platform-compositions', toolName: 'basic_status', input: {} }, state: 'awaiting_confirmation',
    })
    const response = await f.rpc('confirm', { session_id: id, proposal_id: action })
    assert.equal(response.ok, false)
    assert.match(response.error.message, /固定组合版本/)
  }
  assert.deepEqual(f.calls, [])
})

test('URL 用户信息及查询凭据在写提案前拒绝，查询、上下文和错误展示均脱敏', async t => {
  const credentials = [
    'https://demo-user:dummy-password@fixture.invalid/spec',
    'https://fixture.invalid/spec?token=dummy-token',
    'https://fixture.invalid/spec?api_key=dummy-api-key',
    'wss://fixture.invalid/mcp?access_token=dummy-access-token',
    "https://fixture.invalid/spec?token=dummy-quoted'token",
  ]
  const f = fixture(t, () => ({ ok: true, value: { url: credentials[0], message: `请求失败：${credentials[1]}`, nested: [{ endpoint: credentials[2] }] } }))
  const id = (await f.rpc('session', {})).value.session_id
  for (const url of credentials) await assert.rejects(f.execute(id, 'mcp', 'saveConfiguration', {
    revision: 1, ops: [{ op: 'set', path: ['servers', '0', 'specUrl'], value: url }],
  }), /凭据请通过 MCP 管理页面维护/)
  assert.equal((await f.status(id)).proposals.length, 0)
  assert.equal(f.calls.length, 0)
  await f.rpc('context', { session_id: id, context: { url: credentials[0] } })
  const read = await f.execute(id, 'mcp', 'list')
  assert.ok(!JSON.stringify(read).includes('dummy-'))
  assert.ok(!JSON.stringify(f.sessions.get(id).events).includes('dummy-'))
  assert.ok(!(await f.assemble(id)).includes('dummy-'))
  const ordinary = 'https://EXAMPLE.invalid:443/spec?q=basic&page=2#view'
  assert.equal(redactAssistant(ordinary), ordinary, '普通 URL 原样保留，不因规范化误判凭据')
  const throwing = fixture(t, () => { throw new Error(`上游连接失败：${credentials[1]}`) })
  const throwingId = (await throwing.rpc('session', {})).value.session_id
  await assert.rejects(throwing.execute(throwingId, 'mcp', 'list'), error => !error.message.includes('dummy-') && !error.stack.includes('dummy-'))
  const previewFailure = fixture(t, () => ({ ok: false, error: { message: `预览连接失败：${credentials[1]}` } }))
  const previewId = (await previewFailure.rpc('session', {})).value.session_id
  assert.ok(!JSON.stringify(await previewFailure.execute(previewId, 'instances', 'run', { name: 'fixture', operation: 'stop' })).includes('dummy-'))
  appendPluginRecord(f.sessions.get(id).session, 'plugin:harness-platform/assistant', {
    kind: 'proposal', id: 'legacy-credential', owner_session_id: id, domain: 'mcp', action: 'saveConfiguration',
    input: { revision: 1, ops: [{ op: 'set', path: ['servers', '0', 'specUrl'], value: credentials[0] }] }, state: 'awaiting_confirmation',
  })
  assert.ok(!JSON.stringify(await f.status(id)).includes('dummy-'))
  assert.equal((await f.rpc('confirm', { session_id: id, proposal_id: 'legacy-credential' })).ok, false)
  f.services.controller.resolveAgent = async () => { throw new Error(`连接失败：${credentials[1]}`) }
  const failure = await f.rpc('status', { session_id: id })
  assert.ok(!JSON.stringify(failure).includes('dummy-'))
  // 恢复内存夹具，便于正常释放原生投影。
  f.services.controller.resolveAgent = async sessionId => ({ agent: { session: f.sessions.get(sessionId).session } })
})

test('MCP 服务凭据和任意 Header 值在提案持久化前拒绝', async t => {
  const f = fixture(t)
  const id = (await f.rpc('session', {})).value.session_id
  const opaque = 'opaque-fixture-private-value'
  for (const op of [
    { op: 'set', path: ['servers', '0', 'headers'], value: [{ name: 'X-Custom', value: opaque }] },
    { op: 'set', path: ['servers', '0', 'loginUsername'], value: opaque },
    { op: 'set', path: ['servers', '1'], value: { id: 'next', headers: [{ name: 'X-Custom', value: opaque }] } },
    { op: 'set', path: ['servers', '1'], value: { id: 'next', loginUsername: opaque } },
    { op: 'set', path: ['sharedToken'], value: opaque },
  ]) await assert.rejects(f.execute(id, 'mcp', 'saveConfiguration', { revision: 'r9', ops: [op] }), /凭据请通过 MCP 管理页面维护/)
  assert.equal((await f.status(id)).proposals.length, 0)
  assert.equal(f.calls.length, 0)
  assert.ok(!JSON.stringify(f.sessions.get(id).events).includes(opaque))
})

test('决策抽取预览使用当前真实请求模型和固定 Run，AI 不能自行把标签标为人员复核', async t => {
  const f = fixture(t)
  const runId = 'run-11111111-1111-4111-8111-111111111111'
  const id = (await f.rpc('session', { task: '抽取决策样本', context: { run_id: runId } })).value.session_id
  const route = { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'off' }
  f.sessions.get(id).session.append('request/header', { header: { config: { ...route, apiKey: 'fixture-private-model-key' } }, reason: 'initial' })
  await f.reload()
  await f.prompt(id)
  const input = Object.freeze({ run_id: runId, path: 'evidence/U-BASIC-001/trace.jsonl', source_sha256: 'a'.repeat(64), samples: [], assistant_session_id: 'model-supplied-owner', assistant_model: { model: 'model-supplied-route' } })
  await f.execute(id, 'agents', 'datasets/preview', input)
  const call = f.calls.find(item => item.endpoint === 'agents/datasets/preview')
  assert.deepEqual(call.input.assistant_model, route)
  assert.equal(call.input.assistant_session_id, id)
  assert.equal(input.assistant_session_id, 'model-supplied-owner', '不得修改被冻结的模型工具入参')
  assert.ok(!JSON.stringify(call.input).includes('fixture-private-model-key'))
  assert.equal(f.tools.get('platform_agents').parameters.properties.action.enum.includes('datasets/update'), false)
  await assert.rejects(f.execute(id, 'agents', 'datasets/update', { label_status: 'reviewed' }), /未知的领域操作/)
  await f.rpc('context', { session_id: id, context: { run_id: 'run-22222222-2222-4222-8222-222222222222' } })
  await f.execute(id, 'agents', 'datasets/preview', { ...input, run_id: 'run-22222222-2222-4222-8222-222222222222' })
  assert.equal(f.calls.filter(item => item.endpoint === 'agents/datasets/preview').length, 2)
  assert.equal(f.calls.at(-1).input.run_id, 'run-22222222-2222-4222-8222-222222222222')
})

test('AI 决策样本预览后仅携原 owner 保存一次，旧提案取消不写数据集', async t => {
  const f = fixture(t, (endpoint, input) => endpoint === 'agents/datasets/preview' ? { ok: true, value: { preview_id: `preview-${input.assistant_session_id}`, count: 1, status: 'suggested', records: [{ _meta: { label_status: 'suggested' } }] } } : undefined)
  const runId = 'run-11111111-1111-4111-8111-111111111111'
  const id = (await f.rpc('session', { task: '抽取样本', context: { run_id: runId } })).value.session_id
  const operation = f.execute(id, 'agents', 'datasets/preview', { run_id: runId, samples: [] })
  const proposed = await f.operation(id)
  assert.equal(proposed.action, 'datasets/apply')
  assert.equal(proposed.owner_session_id, id)
  assert.equal(proposed.input.assistant_session_id, id)
  assert.equal(proposed.preview.records[0]._meta.label_status, 'suggested')
  assert.equal(f.calls.filter(item => item.endpoint === 'agents/datasets/apply').length, 1)
  const other = (await f.rpc('session', {})).value.session_id
  assert.equal((await f.rpc('confirm', { session_id: other, proposal_id: proposed.id })).ok, false)
  await f.rpc('confirm', { session_id: id, proposal_id: proposed.id })
  assert.equal((await operation).state, 'completed')
  await f.rpc('confirm', { session_id: id, proposal_id: proposed.id })
  const saved = f.calls.filter(item => item.endpoint === 'agents/datasets/apply')
  assert.equal(saved.length, 1)
  assert.equal(saved[0].input.assistant_session_id, id)
  assert.equal(saved[0].input.preview_id, proposed.input.preview_id)
  const cancelId = (await f.rpc('session', { task: '抽取但取消', context: { run_id: runId } })).value.session_id
  appendPluginRecord(f.sessions.get(cancelId).session, 'plugin:harness-platform/assistant', {
    kind: 'proposal', id: 'cancel-dataset', owner_session_id: cancelId, domain: 'agents', action: 'datasets/apply',
    input: { preview_id: 'legacy-preview', assistant_session_id: cancelId }, state: 'awaiting_confirmation',
  })
  await f.rpc('cancel', { session_id: cancelId })
  await f.rpc('confirm', { session_id: cancelId, proposal_id: 'cancel-dataset' })
  assert.equal(f.calls.filter(item => item.endpoint === 'agents/datasets/apply').length, 1)
})


test('独立工作区固化助手身份、迁移旧 Session 归属且不改写原始事件', async t => {
  const root = mkdtempSync(join(tmpdir(), 'assistant workspace '))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  writeFileSync(join(root, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: 'workspace-fixture', legacyRoots: ['/old-platform'] }))
  const f = fixture(t, undefined, root)
  await f.addSession('legacy', '/old-platform')
  appendPluginRecord(f.sessions.get('legacy').session, 'plugin:harness-platform/assistant', { kind: 'task', task: '读取旧任务', context: { agent_id: 'business-agent' } })
  const before = [...f.sessions.get('legacy').events]
  assert.equal((await f.rpc('status', { session_id: 'legacy' })).ok, true)
  await f.reload()
  assert.equal((await f.rpc('status', { session_id: 'legacy' })).ok, true)
  assert.equal(f.sessions.get('legacy').session.header.cwd, '/old-platform')
  assert.deepEqual(f.sessions.get('legacy').events, before)
  const prompt = await f.assemble('legacy')
  assert.equal(prompt, '')
  const created = await f.rpc('session', { task: '读取业务数据', context: { agent_id: 'business-agent' } })
  assert.equal(f.sessions.get(created.value.session_id).input.cwd, root)
  await f.addSession('other', '/old-platform/unrelated')
  assert.equal((await f.rpc('status', { session_id: 'other' })).error.code, 'forbidden')
  assert.equal(await f.assemble('other'), '')
})


test('迁移后原生 Session 按当前工作目录区分拥有者和历史读取', async t => {
  const scratch = temporaryDirectory(t, 'assistant-relocated-workspace-')
  const before = join(scratch, 'before'), after = join(scratch, 'after')
  const { dataRoot: legacy } = createGitWorkspaceFixture(before)
  const scope = root => ({ home: join(root, 'platform-manager-dsh-home'), workspace: join(root, 'manager-workspace') })
  const descriptor = { schemaVersion: 1, id: 'workspace-fixture' }
  writeFileSync(join(legacy, 'workspace.json'), JSON.stringify(descriptor))
  const original = fixture(t, undefined, legacy, scope(before))
  const id = 'archived-manager'
  await original.openNative(id)
  await original.prompt(id)
  const session = original.sessions.get(id).session
  const cwd = session.header.cwd, history = JSON.parse(JSON.stringify(session.snapshotEvents()))
  assert.equal(cwd, scope(before).workspace)
  assert.equal(await original.sessionAccess(id), 'owner')
  await original.dispose()

  renameSync(before, after)
  const current = join(after, relative(before, legacy))
  writeFileSync(join(current, 'workspace.json'), JSON.stringify({ ...descriptor, legacyRoots: [legacy] }))
  const restored = fixture(t, undefined, current, scope(after))
  const replayed = await restored.addSession(id, cwd, history)
  const replayedEvents = JSON.parse(JSON.stringify(replayed.snapshotEvents()))
  assert.deepEqual(replayedEvents.slice(0, history.length), history)
  assert.equal((await restored.rpc('status', { session_id: id })).ok, true)
  assert.equal(await restored.sessionAccess(id), 'history')
  assert.equal(await restored.sessionAccess(id, restored.other), undefined)
  await assert.rejects(restored.prompt(id), { code: 'forbidden' })
  assert.deepEqual(replayed.snapshotEvents(), replayedEvents)

  const next = await restored.rpc('session', { task: '在当前工作区开始新任务' })
  assert.equal(next.ok, true, JSON.stringify(next))
  assert.equal(await restored.sessionAccess(next.value.session_id), 'owner')
})

test('原生新会话和 fork 由认证的用户绑定，每次重载后沿原生输入续作', async t => {
  const f = fixture(t)
  const parent = (await f.rpc('session', { task: '父任务' })).value.session_id
  const parentContext = (await f.status(parent)).task_context.context_id
  for (const [id, seed, source] of [['ordinary', [], undefined], ['fork', f.sessions.get(parent).events, parent]]) {
    await f.openNative(id, seed, source)
    assert.equal(f.sessions.get(id).session.header.parentSession, source)
    assert.equal(f.sessions.get(id).session.inheritedEventCount, seed.length)
    assert.deepEqual((await f.status(id)).task_context, {})
    await f.prompt(id)
    assert.ok((await f.status(id)).task_context.context_id)
    assert.notEqual((await f.status(id)).task_context.context_id, parentContext)
    assert.equal((await f.execute(id, 'instances', 'list')).state, 'completed')
    assert.equal((await f.execute(id, 'agents', 'describe', { action: 'cases/reorder' })).value.action, 'cases/reorder')
    const history = structuredClone(f.sessions.get(id).events)
    await f.reload()
    await assert.rejects(f.rawExecute(id, 'mcp', 'list'), { code: 'forbidden' })
    await f.prompt(id)
    assert.equal((await f.execute(id, 'mcp', 'list')).state, 'completed')
    assert.deepEqual(f.sessions.get(id).events.slice(0, history.length), history)
  }
})

test('管理工具不再公开或执行可变 Candidate 比较，固定历史回读仍可执行', async t => {
  const f = fixture(t)
  const id = (await f.rpc('session', {})).value.session_id
  const action = 'assets/diff'
  const input = { agent_id: 'basic', experiment_id: 'EXP-basic-001', ref: `git:${'a'.repeat(40)}` }
  await assert.rejects(f.execute(id, 'agents', action, input), /未知的领域操作/)
  await assert.rejects(f.execute(id, 'agents', 'describe', { action }), /未知的领域操作/)
  const allowed = f.tools.get('platform_agents').parameters.properties.action.enum
  assert.equal(allowed.includes(action), false)
  assert.equal(allowed.includes('assets/read-fixed'), true)
  assert.equal(f.calls.some(call => call.endpoint === 'agents/assets/diff'), false)
  assert.equal((await f.execute(id, 'agents', 'assets/read-fixed', input)).state, 'completed')
  assert.deepEqual(f.calls.filter(call => call.endpoint === 'agents/assets/read-fixed'), [
    { endpoint: 'agents/assets/read-fixed', input },
  ])
})

test('业务用例更新可达，写操作经原生许可后只执行一次', async t => {
  const f = fixture(t)
  const id = (await f.rpc('session', { context: { skill: 'agent-maintenance', workflow: 'research' } })).value.session_id
  const action = 'cases/update'
  const input = { experiment_id: 'EXP-basic-001', case_id: 'U-BASIC-001', expected_sha256: 'a'.repeat(64), title: '基本输入', inputs: ['读取基本状态'], expected_behavior: '引用实际状态', fast: true }
  const operation = f.execute(id, 'agents', action, input)
  const proposed = await f.operation(id)
  assert.equal(proposed.action, action)
  assert.equal(f.calls.filter(call => call.endpoint === 'agents/cases/update').length, 1)
  await f.rpc('confirm', { session_id: id, proposal_id: proposed.id })
  assert.equal((await operation).state, 'completed')
  await f.rpc('confirm', { session_id: id, proposal_id: proposed.id })
  assert.equal(f.calls.filter(call => call.endpoint === 'agents/cases/update').length, 1)
  assert.equal((await f.execute(id, 'agents', 'assets/read-fixed', { agent_id: 'basic', experiment_id: 'EXP-basic-001', ref: `git:${'a'.repeat(40)}` })).state, 'completed')
  for (const action of ['compositionRun', 'compositionArtifact', 'compositionDetails', 'withdrawComposition', 'deleteComposition']) {
    const response = await f.execute(id, 'mcp', action, { run_id: 'basic-run', artifactId: 'summary' })
    assert.equal(response.state, 'completed')
  }
})

test('MCP 编排详情与运行制品查询直接读取，不产生写操作回执', async t => {
  const f = fixture(t)
  const id = (await f.rpc('session', {})).value.session_id
  for (const action of ['compositionDetails', 'compositionRun', 'compositionArtifact']) {
    assert.equal((await f.execute(id, 'mcp', action, { compositionId: 'basic', run_id: 'basic-run', artifactId: 'summary' })).state, 'completed')
  }
  assert.deepEqual((await f.status(id)).proposals, [])
})

test('任务目标只补齐缺省参数，显式目标和其他领域动作不被平台限制', async t => {
  const f = fixture(t)
  const id = (await f.rpc('session', { task: '整理特性', context: { skill: 'agent-maintenance', workflow: 'features', agent_id: 'basic', experiment_id: 'EXP-basic-001' } })).value.session_id
  await f.rpc('context', { session_id: id, context: { experiment_id: 'EXP-basic-002' } })
  await f.execute(id, 'agents', 'edit/read', { path: 'dsh/workspace/AGENTS.md' })
  assert.equal(f.calls.at(-1).input.experiment_id, 'EXP-basic-001')
  await f.execute(id, 'agents', 'edit/read', { experiment_id: 'EXP-basic-002', path: 'dsh/workspace/AGENTS.md' })
  assert.equal(f.calls.at(-1).input.experiment_id, 'EXP-basic-002')
  assert.equal((await f.execute(id, 'instances', 'list')).state, 'completed')
  assert.equal((await f.execute(id, 'agents', 'edit/preview', { experiment_id: 'EXP-basic-002', edits: [] })).state, 'completed')
})

test('业务评测启动保留用例与预留 Run', async t => {
  const f = fixture(t)
  const id = (await f.rpc('session', {})).value.session_id
  const input = { source: 'business:basic', cases: ['U-BASIC-001'], run_id: 'run-11111111-1111-4111-8111-111111111111' }
  const started = await f.execute(id, 'agents', 'eval/start', input)
  assert.equal(started.state, 'completed')
  assert.deepEqual(f.calls, [{ endpoint: 'agents/eval/start', input: { ...input, confirmed: true } }])
})

test('资产写入保留预览，评测直接由启动接口核对原Run预留而不自动补号', async t => {
  const f = fixture(t, endpoint => ['agents/edit/preview', 'agents/eval/start'].includes(endpoint) ? { ok: false, error: { code: 'creation_expired', message: '原预留已过期，请重新预览', details: {} } } : undefined)
  const id = (await f.rpc('session', {})).value.session_id
  for (const [action, input] of [['edit/apply', { experiment_id: 'EXP-basic-001', edits: [] }], ['eval/start', { source: 'experiment:EXP-basic-001' }]]) {
    const response = await f.execute(id, 'agents', action, input)
    assert.equal(response.result?.ok ?? response.ok, false)
    assert.equal(f.calls.some(call => call.endpoint === `agents/${action}`), action === 'eval/start')
  }
  const settled = (await f.status(id)).proposals
  assert.equal(settled.length, 1)
  assert.equal(settled[0].state, 'failed')
  assert.equal((await f.rpc('confirm', { session_id: id, proposal_id: settled[0].id })).value.result.error.code, 'creation_expired')
  assert.equal(f.calls.some(call => call.endpoint === 'agents/eval/preview'), false)
})

test('评测工具只声明唯一Run身份，旧Skill得到当前合同且SDK请求身份保持原用途', () => {
  const start = assistantActionContract('agents', 'eval/start')
  assert.deepEqual(start.input_schema.required, ['source', 'run_id'])
  assert.ok(start.input_schema.properties.run_id)
  assert.equal(start.input_schema.properties.request_id, undefined)
  assert.match(start.instructions, /旧 Skill.*当前合同/)
  for (const action of ['eval/status', 'eval/cancel']) assert.deepEqual(assistantActionContract('agents', action).input_schema.required, ['run_id'])
  assert.ok(assistantActionContract('agents', 'sdk/start').input_schema.properties.request_id)
  assert.ok(assistantActionContract('agents', 'eval/batch-start').input_schema.properties.requests.items.required.includes('run_id'))
})

test('MCP 草稿复用真实结构校验，无效包装在提案前拒绝', async t => {
  const f = fixture(t)
  const id = (await f.rpc('session', { task: '新增只读组合', context: { skill: 'mcp-composition' } })).value.session_id
  const draft = { toolName: 'basic_read', title: '基础查询', description: '仅基础模拟数据', connectionId: 'mock-basic' }
  await assert.rejects(() => f.execute(id, 'mcp', 'saveCompositionDraft', { revision: 'before', draft: { config: draft, graph: {} } }), /工具名称/)
  assert.equal((await f.status(id)).proposals.length, 0)
  const operation = f.execute(id, 'mcp', 'saveCompositionDraft', { revision: 'before', draft })
  const proposed = await f.operation(id)
  assert.deepEqual(proposed.input.draft, draft)
  assert.equal(f.calls.length, 1, '原生权限通过后直接保存')
  await f.rpc('confirm', { session_id: id, proposal_id: proposed.id })
  const result = await operation
  assert.equal(result.state, 'completed')
  assert.equal(result.preview, undefined)
  assert.equal(f.calls.filter(call => call.endpoint === 'mcp/saveCompositionDraft').length, 1)
})

test('智能体详情缺省使用固定会话上下文，显式来源保持不变', async t => {
  const f = fixture(t)
  const id = (await f.rpc('session', { task: '改进所选版本', context: { skill: 'task-builder', agent_id: 'test-agent', experiment_id: 'EXP-test-agent-000' } })).value.session_id
  await f.execute(id, 'agents', 'detail', { agent_id: 'test-agent' })
  assert.equal(f.calls.at(-1).input.experiment_id, 'EXP-test-agent-000')
  await f.execute(id, 'agents', 'detail', { agent_id: 'test-agent', experiment_id: 'EXP-test-agent-002' })
  assert.equal(f.calls.at(-1).input.experiment_id, 'EXP-test-agent-002')
  const other = (await f.rpc('session', { task: '查看智能体' })).value.session_id
  await f.execute(other, 'agents', 'detail', { agent_id: 'test-agent' })
  assert.equal(f.calls.at(-1).input.experiment_id, undefined)
})

test('所有平台工具回执元信息保留真实动作与定位字段，不重复附带文件正文', t => {
  const f = fixture(t)
  const value = f.tools.get('platform_agents').output.presentationMeta({ action: 'edit/apply', input: { experiment_id: 'EXP-test-agent-001', edits: [{ path: 'candidate/dsh/workspace/AGENTS.md', content: '无需重复传入的正文' }] } }, { kind: 'platform-operation', domain: 'agents', action: 'edit/apply', state: 'completed', result: { ok: true, value: { updated: 1 } } })
  assert.equal(value.action, 'edit/apply')
  assert.equal(value.input.experiment_id, 'EXP-test-agent-001')
  assert.equal(value.input.edits[0].path, 'candidate/dsh/workspace/AGENTS.md')
  assert.equal(value.input.edits[0].content, undefined)
  assert.match(assistantActionContract('agents', 'edit/apply').input_schema.properties.edits.items.properties.content.description, /修改后完整文件正文/)
})

test('用户可仅拒绝当前旧待确认操作，另一个操作可确认一次且不重放', async t => {
  const f = fixture(t), id = (await f.rpc('session', {})).value.session_id
  for (const name of ['first', 'second']) appendPluginRecord(f.sessions.get(id).session, 'plugin:harness-platform/assistant', {
    kind: 'proposal', id: name, owner_session_id: id, domain: 'instances', action: 'run',
    input: { name, operation: 'stop' }, preview: {}, state: 'awaiting_confirmation',
  })
  assert.equal((await f.rpc('reject', { session_id: id, proposal_id: 'first' })).ok, true)
  assert.equal((await f.status(id)).proposals.find(item => item.id === 'first').state, 'cancelled')
  assert.equal(f.calls.length, 0)
  assert.equal((await f.status(id)).proposals.find(item => item.id === 'second').state, 'awaiting_confirmation')
  assert.equal((await f.rpc('confirm', { session_id: id, proposal_id: 'second' })).value.continuation, 'requires_user_message')
  await f.rpc('confirm', { session_id: id, proposal_id: 'second' })
  assert.equal(f.calls.filter(call => call.endpoint === 'instances/run').length, 1)
  assert.equal((await f.rpc('reject', { session_id: id, proposal_id: 'second' })).ok, false)
})

test('Skill 和仅策划上下文不增加原生工具或研究资料白名单', async t => {
  const f = fixture(t)
  for (const context of [{ skill: 'decision-sample-extraction', run_id: 'run-fixed' }, { skill: 'compute-variant-research', planning_intent: 'plan_only' }]) {
    const id = (await f.rpc('session', { task: '仅讨论方案', context })).value.session_id
    for (const topic of ['decision-samples', 'compute-variants', 'evaluation-and-evidence']) {
      assert.equal((await f.execute(id, 'agents', 'research/read-reference', { topic })).state, 'completed')
    }
    for (const domain of ['agents', 'instances', 'mcp']) {
      assert.equal((await f.execute(id, domain, 'list')).state, 'completed')
      assert.equal((await f.execute(id, domain, 'describe', { action: 'list' })).value.action, 'list')
    }
  }
})

test('真实原生 assemble 保留同步 section，不触发平台资产预检或异步提示词钩子', async t => {
  const f = fixture(t)
  const id = (await f.rpc('session', { task: '第一次任务' })).value.session_id
  const unregister = f.ctx.systemPrompt.section({ name: 'test/native', order: 640, text: () => '原生同步内容' })
  t.after(unregister)
  f.services.skills.get = async () => assert.fail('不应触发平台预检')
  const assembled = await f.assembly(id)
  assert.equal(assembled.sections.find(item => item.name === 'test/native').text, '原生同步内容')
  assert.equal(assembled.sections.some(item => item.name.startsWith('harness-platform/assistant')), false)
})

test('动作合同可按需查询，describe 不改变原生工具 Schema 或解锁动作', async t => {
  const f = fixture(t)
  const { createRequire } = await import('node:module')
  const { pathToFileURL } = await import('node:url')
  const require = createRequire(import.meta.url)
  const sdk = createRequire(require.resolve('@deepseek-ai/dsh-api-session-controller'))
  const { ToolRuntime, assertSupportedJsonSchema } = await import(pathToFileURL(sdk.resolve('@deepseek-ai/dsh-tools')).href)
  new ToolRuntime(f.ctx)
  applyNativeToolExecutor(f.ctx)
  for (const tool of f.tools.values()) f.ctx.tools.register(tool)
  const id = (await f.rpc('session', { context: { skill: 'compute-variant-research', planning_intent: 'plan_only' } })).value.session_id
  const schema = async () => (await f.assembly(id)).tools.filter(tool => tool.name.startsWith('platform_'))
  const original = await schema()
  for (const [domain, actions] of Object.entries(assistantActions)) {
    assert.deepEqual(original.find(tool => tool.name === `platform_${domain}`).parameters.properties.action.enum, ['context', 'describe', ...actions])
    for (const action of actions) assert.equal((await f.execute(id, domain, 'describe', { action })).value.action, action)
  }
  for (const tool of original) assert.doesNotThrow(() => assertSupportedJsonSchema(tool.parameters))
  assert.deepEqual(await schema(), original)
  await f.reload()
  assert.deepEqual(await schema(), original)
  assert.equal(f.calls.length, 0)
  assert.equal(assistantActionContract('agents', 'cases/reorder').input_schema.properties.expected_sha256.type, 'string')
  assert.equal(assistantActionContract('agents', 'cases/reorder').input_schema.properties.case_ids.items.type, 'string')
  assert.throws(() => assistantActionContract('agents', 'decision/update'), /已停用/)
  assert.equal(assistantActionContract('agents', 'runs/delete').input_schema.properties.run_ids.type, 'array')
  assert.ok(assistantActionContract('mcp', 'compositionGraph').input_schema.properties.versionId)
  assert.equal(f.tools.has('platform_task'), false)
})

test('固定 Run 抽样自动保存并回读，省略 Run 由服务器绑定且不会生成确认提案', async t => {
  const run_id = 'run-11111111-1111-4111-8111-111111111111'
  const dataset_id = 'decision-dataset-11111111-1111-4111-8111-111111111111'
  const records = [{ workflow: '材料核对', targets: { sufficient: { label: false, status: 'suggested', decision_time_reviewed: false } }, _meta: { id: 'sample-fixed' } }]
  let stored = false
  const f = fixture(t, endpoint => {
    if (endpoint === 'agents/datasets/preview') return { ok: true, value: stored ? { count: 0, skipped: ['相同题目已存在'] } : { preview_id: 'fixed', run_id, records, count: 1, file: `evolution/datasets/${dataset_id}.json` } }
    if (endpoint === 'agents/datasets/apply') { stored = true; return { ok: true, value: { dataset: { id: dataset_id, records } } } }
    if (endpoint === 'agents/datasets/read') return { ok: true, value: { dataset: { id: dataset_id, records } } }
  })
  const id = (await f.rpc('session', { task: '抽取样本', context: { skill: 'decision-sample-extraction', run_id } })).value.session_id
  assert.match((await f.execute(id, 'agents', 'context')).value.next, /datasets\/source/)
  const saved = await f.execute(id, 'agents', 'datasets/preview', { samples: [] })
  assert.equal(saved.state, 'completed')
  assert.equal(saved.action, 'datasets/apply')
  assert.equal(saved.result.value.dataset.records[0].targets.sufficient.status, 'suggested')
  assert.equal(f.calls.find(call => call.endpoint === 'agents/datasets/preview').input.run_id, run_id)
  assert.equal(f.calls.find(call => call.endpoint === 'agents/datasets/apply').input.assistant_session_id, id)
  assert.deepEqual((await f.status(id)).proposals, [])
  assert.equal((await f.status(id)).automatic_save.expected, undefined, '恢复检查仅保存目标和摘要，不复制另一份样本正文')
  await f.execute(id, 'agents', 'datasets/preview', { samples: [] })
  assert.equal(f.calls.filter(call => call.endpoint === 'agents/datasets/apply').length, 1)
  await f.execute(id, 'agents', 'datasets/source', { run_id: 'run-other' })
  assert.equal(f.calls.at(-1).input.run_id, 'run-other')
})

test('自动保存遇到未知回执只核查原目标，冷恢复不重放写入', async t => {
  const run_id = 'run-11111111-1111-4111-8111-111111111111', dataset_id = 'decision-dataset-22222222-2222-4222-8222-222222222222'
  const records = [{ _meta: { id: 'sample' }, workflow: '记录整理' }]
  let readable = false
  const f = fixture(t, endpoint => {
    if (endpoint === 'agents/datasets/preview') return { ok: true, value: { preview_id: 'fixed', run_id, records, count: 1, file: `evolution/datasets/${dataset_id}.json` } }
    if (endpoint === 'agents/datasets/apply') throw Object.assign(new Error('保存响应中断 Bearer confidential-value'), { code: 'ECONNRESET' })
    if (endpoint === 'agents/datasets/read') return readable ? { ok: true, value: { dataset: { id: dataset_id, run_id, records } } } : { ok: false, error: { message: '暂不能读取' } }
  })
  const id = (await f.rpc('session', { task: '抽取样本', context: { skill: 'decision-sample-extraction', run_id } })).value.session_id
  assert.equal((await f.execute(id, 'agents', 'datasets/preview', { samples: [] })).state, 'unknown')
  const failure = (await f.status(id)).automatic_save.failure
  assert.deepEqual(failure, { phase: 'apply', message: '保存响应中断 Bearer [已隐藏]' })
  await f.reload()
  await f.prompt(id)
  assert.equal((await f.execute(id, 'agents', 'datasets/preview', { samples: [] })).state, 'unknown')
  assert.deepEqual((await f.status(id)).automatic_save.failure, failure, '回读失败不覆盖最初保存失败的证据')
  readable = true
  assert.equal((await f.execute(id, 'agents', 'datasets/preview', { samples: [] })).state, 'completed')
  assert.equal(f.calls.filter(call => call.endpoint === 'agents/datasets/apply').length, 1)
  assert.equal(f.calls.filter(call => call.endpoint === 'agents/datasets/preview').length, 1)
  assert.deepEqual((await f.status(id)).proposals, [])
})

test('旧特性未知保存冷恢复后自然读取详情可核实，同目标新内容不能结算旧写入', async t => {
  for (const matches of [true, false]) await t.test(matches ? '原内容一致' : '内容已由后续任务改变', async t => {
    const original = [{ id: 'basic', title: '基础清单', description: '整理模拟台账', source_refs: [], evidence_refs: [] }]
    const current = matches ? original : [{ ...original[0], description: '后续任务的新说明' }]
    const f = fixture(t, (endpoint, input) => {
      assert.equal(endpoint, 'agents/detail', '自然恢复只使用已请求的详情，不重复预览、保存或取数')
      assert.deepEqual(input, { agent_id: 'basic', experiment_id: 'EXP-basic-001' })
      return { ok: true, value: { features: current } }
    })
    const id = (await f.rpc('session', { task: '续办特性核对', context: { skill: 'agent-maintenance', workflow: 'features', agent_id: 'basic', experiment_id: 'EXP-basic-001' } })).value.session_id
    const failure = { phase: 'readback', code: 'invalid_request', message: '缺少 agent_id' }
    const saved = { kind: 'automatic-save', owner_session_id: id, action: 'features/apply', target: { experiment_id: 'EXP-basic-001' }, expected_sha256: sha256(JSON.stringify(original)), state: 'unknown', failure }
    appendPluginRecord(f.sessions.get(id).session, 'plugin:harness-platform/assistant', saved)
    await f.reload()
    assert.equal((await f.status(id)).automatic_save.state, 'unknown')
    assert.equal(f.calls.length, 0, 'status 轮询不额外读取业务数据')
    await f.prompt(id)
    const result = await f.execute(id, 'agents', 'detail')
    assert.deepEqual(result.result.value.features, current)
    assert.equal(result.result.value.automatic_save.state, matches ? 'completed' : 'unknown')
    assert.equal((await f.status(id)).automatic_save.state, matches ? 'completed' : 'unknown')
    assert.deepEqual((await f.status(id)).automatic_save.failure, failure)
    const records = f.sessions.get(id).events.filter(event => event.data?.kind === 'automatic-save')
    assert.equal(records.length, matches ? 2 : 1, '保留原失败；状态未变不追加重复记录')
    assert.equal(records[0].data.state, 'unknown')
    assert.equal(f.calls.length, 1)
    assert.equal((await f.status(id)).model_calls_observed, undefined)
  })
})

test('抽样自然读取固定Run目录后只核实原批次，取消时不结算也不重写', async t => {
  for (const cancelled of [false, true]) await t.test(cancelled ? '回读时取消' : '同批次内容一致', async t => {
    const run_id = 'run-11111111-1111-4111-8111-111111111111', dataset_id = 'decision-dataset-33333333-3333-4333-8333-333333333333'
    const records = [{ workflow: '台账核对', _meta: { id: 'basic' } }]
    const controller = new AbortController()
    const f = fixture(t, (endpoint, input) => {
      if (endpoint === 'agents/datasets/list') {
        assert.equal(input.run_id, run_id)
        return { ok: true, value: { datasets: [{ id: dataset_id, run_id, count: 1 }] } }
      }
      assert.equal(endpoint, 'agents/datasets/read')
      assert.deepEqual(input, { dataset_id })
      if (cancelled) controller.abort(new Error('用户取消'))
      return { ok: true, value: { dataset: { id: dataset_id, records } } }
    })
    const id = (await f.rpc('session', { task: '核实已保存样本', context: { skill: 'decision-sample-extraction', run_id } })).value.session_id
    const saved = { kind: 'automatic-save', owner_session_id: id, action: 'datasets/apply', target: { dataset_id }, expected_sha256: sha256(JSON.stringify(records)), state: 'unknown', failure: { phase: 'apply', message: '响应中断' } }
    appendPluginRecord(f.sessions.get(id).session, 'plugin:harness-platform/assistant', saved)
    await f.reload()
    await f.prompt(id)
    const operation = f.execute(id, 'agents', 'datasets/list', {}, controller.signal)
    if (cancelled) await assert.rejects(operation, /用户取消/)
    else assert.equal((await operation).result.value.automatic_save.state, 'completed')
    assert.equal((await f.status(id)).automatic_save.state, cancelled ? 'unknown' : 'completed')
    assert.deepEqual((await f.status(id)).automatic_save.failure, saved.failure)
    assert.deepEqual(f.calls.map(call => call.endpoint), ['agents/datasets/list', 'agents/datasets/read'])
  })
})

test('普通管理读取其他版本不会结算原未知保存，并发同目标回读只追加一次核实', async t => {
  const f = fixture(t, endpoint => {
    assert.equal(endpoint, 'agents/detail')
    return { ok: true, value: { features: [] } }
  })
  const id = (await f.rpc('session', { task: '核对版本' })).value.session_id
  const saved = { kind: 'automatic-save', owner_session_id: id, action: 'features/apply', target: { agent_id: 'basic', experiment_id: 'EXP-basic-001' }, expected_sha256: sha256('[]'), state: 'unknown' }
  appendPluginRecord(f.sessions.get(id).session, 'plugin:harness-platform/assistant', saved)
  await f.execute(id, 'agents', 'detail', { agent_id: 'other', experiment_id: 'EXP-other-001' })
  assert.equal((await f.status(id)).automatic_save.state, 'unknown')
  await Promise.all([1, 2].map(() => f.execute(id, 'agents', 'detail', { agent_id: 'basic', experiment_id: 'EXP-basic-001' })))
  assert.equal((await f.status(id)).automatic_save.state, 'completed')
  assert.equal(f.sessions.get(id).events.filter(event => event.data?.kind === 'automatic-save' && event.data.state === 'completed').length, 1)
  assert.equal(f.calls.length, 3)
})

test('逐题抽样仅适配模型工具入口，固定Run与原公开source和批量samples保持一致', async t => {
  const run_id = 'run-11111111-1111-4111-8111-111111111111'
  const source = { run_id, extraction_contract: DECISION_EXTRACTION_CONTRACT, files: [{ path: 'trace.jsonl' }] }
  const f = fixture(t, endpoint => endpoint === 'agents/datasets/source' ? { ok: true, value: source } : { ok: true, value: { count: 0, skipped: [] } })
  const id = (await f.rpc('session', { task: '逐题抽取', context: { skill: 'decision-sample-extraction', run_id } })).value.session_id
  const projected = (await f.execute(id, 'agents', 'datasets/source')).result.value.extraction_contract
  assert.equal(projected.model_submission.transport, 'single-question-v1')
  assert.equal(projected.preview, undefined); assert.equal(projected.sample_fields, undefined)
  assert.deepEqual(projected.types, DECISION_EXTRACTION_CONTRACT.types)
  assert.equal(source.extraction_contract.model_submission, undefined, '不能改变公共API原对象')
  assert.deepEqual(source.extraction_contract.preview.required_fields, ['run_id', 'path', 'source_sha256', 'samples'])
  const flat = { path: 'trace.jsonl', source_sha256: 'a'.repeat(64), decision_id: 'decision-fixed', action_name: 'respond', workflow: '材料核对', task: { id: 'check-input', semantics: 'recommended_decision' }, question_name: 'enough', question: { type: 'noul', instructions: '当前材料足够吗？' }, target: { label: true, basis: '用户已提供必要材料。' } }
  await f.execute(id, 'agents', 'datasets/preview', flat)
  const input = f.calls.at(-1).input
  assert.equal(input.run_id, run_id); assert.equal(input.assistant_session_id, id)
  assert.deepEqual(input.samples, [{ decision_id: flat.decision_id, action_name: flat.action_name, workflow: flat.workflow, task: flat.task, questions: { enough: flat.question }, targets: { enough: flat.target } }])
  for (const field of ['question_name', 'question', 'target']) assert.equal(Object.hasOwn(input, field), false)
  const legacy = { run_id, path: flat.path, source_sha256: flat.source_sha256, samples: input.samples }
  await f.execute(id, 'agents', 'datasets/preview', legacy)
  assert.deepEqual(f.calls.at(-1).input.samples, legacy.samples)
  await f.execute(id, 'agents', 'datasets/preview', { path: flat.path, source_sha256: flat.source_sha256, skipped: ['材料不足'] })
  assert.deepEqual(f.calls.at(-1).input.samples, [])
  const dispatched = f.calls.length
    await assert.rejects(() => f.execute(id, 'agents', 'datasets/preview', { ...flat, samples: [] }), /不能混用/)
  await assert.rejects(() => f.execute(id, 'agents', 'datasets/preview', '{"question":{'), /请求必须是对象/)
  assert.equal(f.calls.length, dispatched); assert.deepEqual((await f.status(id)).proposals, [])
  const general = (await f.rpc('session', { task: '只读查看来源' })).value.session_id
  assert.deepEqual((await f.execute(general, 'agents', 'datasets/source', { run_id })).result.value.extraction_contract, DECISION_EXTRACTION_CONTRACT)
})

test('抽样正文分片不重复合同或目录，专项保留服务器来源身份及续读摘要', async t => {
  const run_id = 'run-11111111-1111-4111-8111-111111111111'
  const fragment = { kind: 'decision_fragment', agent_id: 'alpha', experiment_id: 'EXP-alpha-001-r0123456789ab', run_id,
    path: 'evidence/U-BASIC-001/trace.jsonl', source_sha256: 'a'.repeat(64), decision_id: 'decision-real',
    content_sha256: 'b'.repeat(64), cursor: 0, next_cursor: 4000, complete: false, fragment: '{"state":"Authorization: Bearer [REDACTED]"' }
  const f = fixture(t, endpoint => endpoint === 'agents/datasets/source' ? { ok: true, value: fragment } : undefined)
  const id = (await f.rpc('session', { task: '读取完整决策', context: { skill: 'decision-sample-extraction', run_id } })).value.session_id
  const value = (await f.execute(id, 'agents', 'datasets/source', { path: fragment.path, source_sha256: fragment.source_sha256, decision_id: fragment.decision_id, cursor: 0 })).result.value
  assert.deepEqual(value, fragment)
  assert.equal(value.extraction_contract, undefined)
  assert.equal(value.files, undefined)
})

test('大样本自动保存仍按全文回读校验，原生模型输出只投影保存身份且不再次溢出', async t => {
  const run_id = 'run-11111111-1111-4111-8111-111111111111', dataset_id = 'decision-dataset-33333333-3333-4333-8333-333333333333'
  const records = [{ state: { messages: [{ role: 'user', content: '完整决策前缀'.repeat(9000) }] }, questions: { route: { type: 'noul', instructions: '材料是否足够？' } },
    targets: { route: { label: true, status: 'suggested' } }, _meta: { id: 'decision-source-record', decision_id: 'source-cutoff' } }]
  let reads = 0, writes = 0
  const dataset = { schema_version: 2, id: dataset_id, agent_id: 'alpha', experiment_id: 'EXP-alpha-001-r0123456789ab', run_id, path: 'trace.jsonl', source_sha256: 'a'.repeat(64), records }
  const f = fixture(t, endpoint => {
    if (endpoint === 'agents/datasets/preview') return { ok: true, value: { preview_id: 'large-preview', run_id, records, count: 1, file: `evolution/datasets/${dataset_id}.json` } }
    if (endpoint === 'agents/datasets/apply') { writes++; return { ok: true, value: { dataset } } }
    if (endpoint === 'agents/datasets/read') { reads++; return { ok: true, value: { dataset, sha256: 'saved-dataset-sha', eligibility: { counts: { candidates: 1, training: 0 }, records: [{ record_id: 'decision-source-record' }] } } } }
  })
  const id = (await f.rpc('session', { task: '保存完整前缀', context: { skill: 'decision-sample-extraction', run_id } })).value.session_id
  const result = await f.execute(id, 'agents', 'datasets/preview', { samples: [] })
  assert.equal(result.state, 'completed'); assert.equal(writes, 1); assert.equal(reads, 1)
  assert.deepEqual(result.result.value.dataset.records, records, '自动保存与回读保留全文')
  const output = f.tools.get('platform_agents').output
  const rendered = JSON.parse(output.render({ action: 'datasets/preview' }, result)[0].text)
  assert.ok(JSON.stringify(rendered).length < 12000)
  assert.equal(rendered.result.value.dataset.records[0]._meta.id, 'decision-source-record')
  assert.equal(rendered.result.value.dataset.records[0]._meta.decision_id, 'source-cutoff')
  assert.equal(rendered.result.value.dataset.records[0].state, undefined)
  assert.equal(rendered.result.value.dataset.experiment_id, dataset.experiment_id)
  assert.equal(rendered.result.value.sha256, 'saved-dataset-sha')
  assert.deepEqual(rendered.result.value.eligibility.counts, { candidates: 1, training: 0 })
  assert.match(rendered.result.value.model_projection, /完整样本已保存.*回读核对/)
  assert.equal(output.presentationMeta({ action: 'datasets/preview' }, result).result.value.dataset.records[0].state, undefined)
})

function reviewDataset(state = { messages: [{ role: 'user', content: '人工合成的决策前任务' }], available_tools: [] }) {
  const dataset = { id: 'synthetic-dataset', run_id: 'synthetic-run', path: 'evidence/U-1/trace.jsonl', source_sha256: 'a'.repeat(64), source_bundle: { sha256: 'b'.repeat(64) }, extractor: { session_id: 'extractor' } }
  dataset.records = [{ state, workflow: '流程', task: { id: 'route', semantics: 'recommended_decision' }, questions: { route: { type: 'noul' } }, targets: { route: { label: true } },
    _meta: { id: 'record-1', decision_id: 'cutoff-1', run_id: dataset.run_id, trace_path: dataset.path, trace_sha256: dataset.source_sha256 } }]
  return dataset
}
function nativeReadResult(session, callId, action, input, value) {
  session.append('tool/call', { callId, name: 'platform_agents', arguments: { action, input } })
  session.append('tool/result', { message: { id: `${callId}-result`, role: 'tool', toolCallId: callId, isError: false, source: { kind: 'tool', callId }, content: [{ type: 'text', text: JSON.stringify({ domain: 'agents', action, state: 'completed', result: { ok: true, value } }) }] } }, { surfaceOp: 'append' })
}

test('普通管理助手受托复核注入真实会话模型及阅读证明，抽取专项不能调用', async t => {
  const dataset = reviewDataset(), f = fixture(t, endpoint => endpoint === 'agents/datasets/read' ? { ok: true, value: { dataset } } : undefined)
  const id = (await f.rpc('session', { task: '按授权复核候选，仅功能验证' })).value.session_id
  const session = f.sessions.get(id).session
  session.append('request/header', { header: { config: { provider: 'fixture', model: 'reviewer', reasoningEffort: 'high' } }, reason: 'initial' })
  const input = { dataset_id: dataset.id, expected_sha256: 'a'.repeat(64), record_id: 'record-1', workflow: '合成流程',
    task: { id: 'route', semantics: 'recommended_decision' }, questions: { route: { type: 'noul', instructions: '是否继续？' } },
    targets: { route: { label: true, basis: '合成依据', status: 'reviewed', decision_time_reviewed: true } }, group_id: 'synthetic-group', split: 'unassigned',
    assistant_session_id: 'forged-session', assistant_model: { provider: 'forged', model: 'forged' }, assistant_input_evidence: { session_id: 'forged' } }
  await assert.rejects(() => f.execute(id, 'agents', 'datasets/review', input), /尚未完整读取/)
  assert.equal(f.calls.some(call => call.endpoint === 'agents/datasets/review'), false, '内部读取不能冒充模型已阅读')
  nativeReadResult(session, 'synthetic-complete-read', 'datasets/read', { dataset_id: dataset.id }, { dataset })
  await assert.rejects(() => f.execute(id, 'agents', 'datasets/review', input), /尚未完整读取/, '同一步生成的复核参数尚未看到新读取')
  session.append('step/start', { id: 'synthetic-review-step' })
  assert.equal((await f.execute(id, 'agents', 'datasets/review', input)).state, 'completed')
  const sent = f.calls.find(call => call.endpoint === 'agents/datasets/review').input
  assert.equal(sent.assistant_session_id, id)
  assert.deepEqual(sent.assistant_model, { provider: 'fixture', model: 'reviewer', reasoningEffort: 'high' })
  assert.equal(sent.assistant_input_evidence.session_id, id)
  assert.equal(sent.assistant_input_evidence.state_sha256, sha256(JSON.stringify(dataset.records[0].state)))
  assert.equal(sent.assistant_input_evidence.receipt_refs[0].call_id, 'synthetic-complete-read')
  const contract = assistantActionContract('agents', 'datasets/review')
  assert.equal(contract.input_schema.properties.targets.type, 'object')
  assert.equal(contract.input_schema.properties.assistant_session_id, undefined)
  assert.match(contract.instructions, /AI 委托.*functional_validation/)
  const scoped = (await f.rpc('session', { task: '抽取候选', context: { skill: 'decision-sample-extraction', run_id: 'run-fixed' } })).value.session_id
  await assert.rejects(() => f.execute(scoped, 'agents', 'datasets/review', input), /尚未完整读取/)
  assert.equal(f.calls.filter(call => call.endpoint === 'agents/datasets/review').length, 1)
})

test('大样本read及review保留监督和身份，仅模型投影省略state并提供完整来源续读入口', async t => {
  const state = { messages: [{ role: 'user', content: '真实决策前材料'.repeat(9000) }], available_tools: [] }
  const dataset = reviewDataset(state)
  const f = fixture(t, endpoint => ['agents/datasets/read', 'agents/datasets/review'].includes(endpoint) ? { ok: true, value: { dataset, sha256: 'actual-read-sha', eligibility: { counts: { training: 0 } } } } : undefined)
  const id = (await f.rpc('session', { task: '读取再复核' })).value.session_id
  const session = f.sessions.get(id).session
  session.append('step/start', { id: 'synthetic-source-read-step' })
  const content = JSON.stringify({ run_id: dataset.run_id, decision_id: 'cutoff-1', state }), contentHash = sha256(content), identity = 'c'.repeat(64)
  for (let cursor = 0; cursor < content.length; cursor += 4000) {
    const end = Math.min(cursor + 4000, content.length)
    nativeReadResult(session, `synthetic-fragment-${cursor}`, 'datasets/source', { run_id: dataset.run_id, path: dataset.path, decision_id: 'cutoff-1', cursor, limit: 4000,
      source_sha256: dataset.source_sha256, source_identity_sha256: identity, content_sha256: contentHash },
    { kind: 'decision_fragment', run_id: dataset.run_id, path: dataset.path, decision_id: 'cutoff-1', source_sha256: dataset.source_sha256, source_identity_sha256: identity,
      content_sha256: contentHash, fragment: content.slice(cursor, end), total_characters: content.length, cursor, next_cursor: end < content.length ? end : null, complete: end === content.length })
  }
  session.append('step/start', { id: 'synthetic-after-source-read-step' })
  for (const action of ['datasets/read', 'datasets/review']) {
    const result = await f.execute(id, 'agents', action, { dataset_id: dataset.id, record_id: 'record-1' })
    assert.deepEqual(result.result.value.dataset.records[0].state, state, '实际持久操作回执保留全文')
    const output = f.tools.get('platform_agents').output
    const rendered = JSON.parse(output.render({ action }, result)[0].text).result.value
    assert.ok(JSON.stringify(rendered).length < 12000)
    assert.equal(rendered.sha256, 'actual-read-sha')
    assert.deepEqual(rendered.dataset.records[0].questions, dataset.records[0].questions)
    assert.deepEqual(rendered.dataset.records[0].targets, dataset.records[0].targets)
    assert.equal(rendered.dataset.records[0].state, undefined)
    assert.equal(rendered.dataset.records[0].state_sha256, sha256(JSON.stringify(state)))
    assert.deepEqual(rendered.dataset.records[0].read_input, { run_id: dataset.run_id, path: dataset.path, decision_id: 'cutoff-1', cursor: 0, limit: 4000 })
    assert.match(rendered.model_projection, /不代表已经读取或核对完整输入/)
    assert.equal(output.presentationMeta({ action }, result).result.value.dataset.records[0].state, undefined)
  }
})

test('普通大样本apply只报告实际保存成功，不冒称专项全文回读已完成', async t => {
  const dataset = { id: 'decision-dataset-33333333-3333-4333-8333-333333333333', run_id: 'run-11111111-1111-4111-8111-111111111111',
    records: [{ state: { messages: [{ role: 'user', content: '原始状态'.repeat(9000) }] }, questions: { route: { type: 'noul' } }, _meta: { id: 'ordinary-record', decision_id: 'ordinary-decision' } }] }
  let writes = 0, reads = 0
  const f = fixture(t, endpoint => {
    if (endpoint === 'agents/datasets/apply') { writes++; return { ok: true, value: { dataset, sha256: 'ordinary-saved-sha' } } }
    if (endpoint === 'agents/datasets/read') { reads++; assert.fail('普通apply不应为文案补造回读') }
  })
  const id = (await f.rpc('session', { task: '保存已预览批次' })).value.session_id
  const result = await f.execute(id, 'agents', 'datasets/apply', { preview_id: 'ordinary-preview', assistant_session_id: id })
  assert.equal(result.state, 'completed'); assert.equal(writes, 1); assert.equal(reads, 0)
  const output = f.tools.get('platform_agents').output
  const rendered = JSON.parse(output.render({ action: 'datasets/apply' }, result)[0].text)
  assert.equal(rendered.result.value.dataset.records[0]._meta.id, 'ordinary-record')
  assert.equal(rendered.result.value.sha256, 'ordinary-saved-sha')
  assert.match(rendered.result.value.model_projection, /保存接口返回成功.*不代表另行全文回读核对/)
  assert.doesNotMatch(rendered.result.value.model_projection, /已保存并按完整内容回读核对/)
  assert.equal(output.presentationMeta({ action: 'datasets/apply' }, result).result.value.model_projection, rendered.result.value.model_projection)
})

test('显式切换固定目标后，旧自动保存只读核实不能代替新目标预览', async t => {
  for (const dataset of [true]) for (const readable of [false, true]) await t.test(`${dataset ? '跨Run' : '跨Experiment'}：旧回执${readable ? '可核实' : '仍未知'}`, async t => {
    const oldId = dataset ? 'run-11111111-1111-4111-8111-111111111111' : 'EXP-basic-001'
    const newId = dataset ? 'run-22222222-2222-4222-8222-222222222222' : 'EXP-basic-002'
    const datasetId = target => `decision-dataset-${target.slice(4)}`
    const content = target => dataset ? [{ workflow: target, _meta: { id: `sample-${target}` } }]
      : [{ id: target, title: '版本特性', description: '基础模拟内容', source_refs: [], evidence_refs: [] }]
    const context = target => dataset ? { skill: 'decision-sample-extraction', run_id: target }
      : { skill: 'agent-maintenance', workflow: 'features', agent_id: 'basic', experiment_id: target }
    const action = dataset ? 'datasets/preview' : 'features/preview', writes = []
    let oldReadable = false
    const f = fixture(t, (endpoint, input) => {
      if (endpoint === `agents/${action}`) {
        const target = dataset ? input.run_id : input.experiment_id
        return { ok: true, value: { preview_id: target, ...(dataset
          ? { run_id: target, records: content(target), count: 1, file: `evolution/datasets/${datasetId(target)}.json` }
          : { experiment_id: target, features: content(target) }) } }
      }
      if (endpoint === `agents/${dataset ? 'datasets/apply' : 'features/apply'}`) {
        writes.push(input.preview_id)
        return { ok: true, value: { saved: true } }
      }
      assert.equal(endpoint, dataset ? 'agents/datasets/read' : 'agents/detail')
      const target = dataset ? `run-${input.dataset_id.slice('decision-dataset-'.length)}` : input.experiment_id
      if (target === oldId && !oldReadable) return { ok: false, error: { message: '旧批次暂不可读取' } }
      return { ok: true, value: dataset ? { dataset: { id: datasetId(target), run_id: target, records: content(target) } } : { features: content(target) } }
    })
    const id = (await f.rpc('session', { task: '整理旧目标', context: context(oldId) })).value.session_id
    assert.equal((await f.execute(id, 'agents', action, {})).state, 'unknown')
    const original = structuredClone((await f.status(id)).automatic_save)
    const originalEvents = structuredClone(f.sessions.get(id).session.snapshotEvents())
    assert.equal((await f.rpc('session', { session_id: id, task: '明确改为新目标', context: context(newId) })).ok, true)
    await f.reload()
    await f.prompt(id)
    oldReadable = readable
    const result = await f.execute(id, 'agents', action, {})
    assert.deepEqual(f.sessions.get(id).session.snapshotEvents().slice(0, originalEvents.length), originalEvents, '原未知写入与失败事件不改写')
    const saves = f.sessions.get(id).events.filter(event => event.data?.kind === 'automatic-save').map(event => event.data)
    if (readable) {
      assert.equal(result.state, 'completed')
      assert.deepEqual(dataset ? result.result.value.dataset.records : result.result.value.features, content(newId), '本次结果必须来自新目标')
      assert.deepEqual(writes, [oldId, newId], '只核实旧写入，新目标独立保存一次')
      assert.ok(saves.some(save => save.state === 'completed' && save.expected_sha256 === original.expected_sha256 && save.failure.message === original.failure.message))
      assert.notEqual((await f.status(id)).automatic_save.expected_sha256, original.expected_sha256)
    } else {
      assert.equal(result.state, 'unknown')
      assert.match(result.result.error.message, /本次预览尚未执行/)
      assert.deepEqual(result.result.error.target, original.target)
      assert.deepEqual(writes, [oldId])
      assert.equal(f.calls.filter(call => call.endpoint === `agents/${action}`).length, 1, '旧结果未知时不预览或保存新目标')
      assert.deepEqual((await f.status(id)).automatic_save, original)
    }
    assert.deepEqual((await f.status(id)).proposals, [])
  })
})

test('旧额度耗尽会话冷恢复后可继续普通对话和工具操作，保留原始历史', async t => {
  const f = fixture(t), id = 'legacy-budget-session'
  const session = await f.addSession(id)
  const context = { skill: 'task-builder', agent_id: 'fixed-agent', experiment_id: 'EXP-fixed-agent-001' }
  const record = data => f.services.record(session, 'plugin:harness-platform/assistant', data)
  record({ kind: 'task', task: '创建日常聊天助手', context })
  record({ kind: 'execution', execution: { state: 'budget_exhausted', deadline_at: '2020-01-01T00:00:00Z', model_calls: 60, repair_round: 3 } })
  record({ kind: 'model-call', count: 60 })
  record({ kind: 'proposal', id: 'retired-task', domain: 'task', action: 'start', state: 'awaiting_confirmation', owner_session_id: id })
  record({ kind: 'proposal', id: 'retired-delivery', domain: 'agents', action: 'tasks/delivery', state: 'awaiting_confirmation', owner_session_id: id })
  const history = JSON.parse(JSON.stringify(f.sessions.get(id).events))
  const checkpoint = checkpointRowsOf(f.ctx, session)
  checkpoint.harnessPlatformAssistant.ver = 7
  checkpoint.harnessPlatformAssistant.val.execution = { state: 'budget_exhausted' }
  const restored = fixture(t, undefined, f.root)
  await restored.addSession(id, f.root, history)
  const rebuilt = restoreCheckpoint(restored.ctx, checkpoint, { header: session.header, events: history, inheritedEventCount: session.inheritedEventCount, eventState: 'detached' })
  assert.equal(rebuilt.checkpoint.harnessPlatformAssistant.val.execution, undefined)
  const state = await restored.status(id)
  assert.equal(state.execution, undefined)
  assert.equal(state.model_calls_observed, undefined)
  assert.deepEqual(state.proposals, [])
  assert.deepEqual(state.task_context, context)
  assert.equal(restored.tools.has('platform_task'), false)
  assert.equal((await restored.rpc('task/resume', { session_id: id })).ok, false)
  await assert.rejects(restored.prompt(id), { code: 'forbidden' })
  assert.equal(restored.prompts.length, 0, '冷恢复不自动重放旧任务')
  const { value: { session_id: next } } = await restored.rpc('session', { task: '继续创建日常聊天助手', context: state.task_context })
  assert.equal((await restored.execute(next, 'agents', 'list')).state, 'completed')
  assert.equal((await restored.execute(next, 'agents', 'edit/apply', { experiment_id: context.experiment_id, edits: [] })).state, 'completed')
  assert.doesNotMatch(await restored.assemble(id), /platform_task|额度|预算耗尽|begin-repair/)
  assert.deepEqual(f.sessions.get(id).events, history)
  assert.deepEqual(restored.sessions.get(id).events, history)
})

test('移除任务机制后新建智能体仍验证业务用例边界', () => {
  const valid = { id: 'U-CHAT-001', title: '日常问候', inputs: '你好', expected_behavior: '自然回应问候' }
  assert.equal(businessCasesSchema.safeParse([valid]).success, true)
  for (const cases of [[], [valid, valid], [{ ...valid, id: 'CHAT-GREET', fast: true }], [{ ...valid, id: 'U-IDENTITY-001' }], [{ ...valid, title: '多行\n标题' }], [{ ...valid, expected_behavior: '# 额外标题' }], [{ ...valid, inputs: '中'.repeat(9000) }]]) {
    assert.equal(businessCasesSchema.safeParse(cases).success, false)
  }
})

test('助手省略网关参数也拒绝缺少网关来源摘要的直连创建预览', async t => {
  const f = fixture(t, endpoint => endpoint === 'instances/preview' ? { ok: true, value: {
    name: 'no-direct', operation: 'create', plan: { source_id: 'business:test-agent', port: 18500 },
    model_selection: { provider: 'fixture', model: 'default' }, model_policy_hash: 'a'.repeat(64),
  } } : undefined)
  const id = (await f.rpc('session', { task: '创建业务实例' })).value.session_id
  await assert.rejects(() => f.execute(id, 'instances', 'run', { operation: 'create', name: 'no-direct', source: 'business:test-agent' }), /业务实例预览缺少来源摘要/)
  assert.equal(f.calls.some(call => call.endpoint === 'instances/run'), false)
})

test('普通管理会话文档读取绑定当前 Agent，保持只读并公开准确分页合同', async t => {
  const f = fixture(t)
  const id = (await f.rpc('session', { task: '整理为 LLM Wiki' })).value.session_id
  const controller = new AbortController(), { signal } = controller
  const calls = []
  f.services.readDocument = async (input, agent, requestSignal) => {
    calls.push({ input, agent, requestSignal })
    return { filename: 'guide.pdf', blocks: [{ kind: 'page', ordinal: 1, text: '规范正文' }], has_more: true, next_cursor: 'opaque', source_sha256: 'a'.repeat(64) }
  }
  const contract = await f.execute(id, 'agents', 'describe', { action: 'documents/read' })
  assert.equal(contract.value.input_schema.properties.cursor.type, 'string')
  const result = await f.execute(id, 'agents', 'documents/read', { path: 'guide.pdf' }, signal)
  assert.equal(result.value.filename, 'guide.pdf')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].agent.session, f.sessions.get(id).session)
  assert.equal(calls[0].requestSignal.aborted, false)
  const reason = new Error('取消文档读取')
  controller.abort(reason)
  assert.equal(calls[0].requestSignal.reason, reason)
  assert.deepEqual(calls[0].input, { path: 'guide.pdf' })
  assert.equal(f.calls.filter(call => call.endpoint === 'agents/documents/read').length, 0)
  assert.deepEqual((await f.status(id)).proposals, [])
  await assert.rejects(f.tools.get('platform_agents').execute({ action: 'documents/read', input: {} }, { signal }), /原生 Session/)
})

test('专项任务沿用相同文档读取能力，不设置额外白名单', async t => {
  const f = fixture(t)
  f.services.readDocument = async input => ({ filename: input.path })
  for (const skill of ['decision-sample-extraction', 'compute-variant-research', 'agent-maintenance']) {
    const id = (await f.rpc('session', { context: { skill } })).value.session_id
    assert.equal((await f.execute(id, 'agents', 'documents/read', { path: 'guide.pdf' })).value.filename, 'guide.pdf')
    assert.equal((await f.execute(id, 'agents', 'describe', { action: 'documents/read' })).value.action, 'documents/read')
  }
})

test('文档变量引用在工具与呈现中保留原文，凭据启发式脱敏明确标记', async t => {
  const f = fixture(t)
  const id = (await f.rpc('session', { task: '阅读技术文档' })).value.session_id
  const technical = '接口使用 Bearer ${TOKEN} 验证请求；示例地址 https://example.test/?token=${TOKEN}'
  f.services.readDocument = async () => ({ filename: 'guide.txt', blocks: [
    { kind: 'paragraph', ordinal: 1, text: technical, start_offset: 0, end_offset: technical.length },
    { kind: 'paragraph', ordinal: 2, text: 'Bearer abcdefghijklmnop', start_offset: 0, end_offset: 23 },
  ], warnings: [], has_more: false })
  const receipt = await f.execute(id, 'agents', 'documents/read', { path: 'guide.txt' })
  assert.equal(receipt.value.blocks[0].text, technical)
  assert.equal(receipt.value.blocks[0].redacted, false)
  assert.equal(receipt.value.blocks[1].redacted, true)
  assert.equal(receipt.value.blocks[1].text, 'Bearer [已隐藏]')
  assert.match(receipt.value.blocks[1].note, /偏移对应原始正文/)
  const presentation = f.tools.get('platform_agents').output.presentationMeta({ action: 'documents/read', input: { path: 'guide.txt' } }, receipt)
  assert.equal(presentation.result.value.blocks[0].text, technical)
  assert.equal(presentation.result.value.blocks[1].redacted, true)
})


test('普通管理上下文提供当前真实复核主体，冷恢复保持原生模型事实且不泄露配置凭据', async t => {
  const f = fixture(t)
  const id = (await f.rpc('session', { task: '端到端IR功能复核', context: { assistant: { session_id: 'forged', model: 'forged' } } })).value.session_id
  assert.deepEqual((await f.execute(id, 'agents', 'context')).value.assistant, { session_id: id, model: null })
  const model = { provider: 'fixture', model: 'actual-reviewer', reasoningEffort: 'high' }
  f.sessions.get(id).session.append('request/header', { header: { config: { ...model, apiKey: 'fixture-private-key' } }, reason: 'initial' })
  await f.reload()
  await f.prompt(id)
  const value = (await f.execute(id, 'agents', 'context')).value
  assert.deepEqual(value.assistant, { session_id: id, model })
  assert.equal(JSON.stringify(value).includes('fixture-private-key'), false)
})

test('普通管理context从原生公共目录投影业务路由、推理档位和默认值，不泄露连接凭据', async t => {
  const rawSecret = 'private-connection-material', catalog = {
    groups: [{ id: 'business-provider', name: '业务模型连接', apiKey: rawSecret, models: [
      { id: 'deepseek-flash', name: 'Flash', reasoning: { efforts: [{ id: 'high', name: '高', token: rawSecret }, { id: 'max', name: '最高' }], defaultEffort: 'max' }, headers: { authorization: rawSecret } },
    ] }, { id: 'missing-key', models: [{ id: 'another-model' }] }, { id: 'platform-account', models: [{ id: 'account-only-model' }] }],
    failures: [{ message: rawSecret }],
  }
  const f = fixture(t, endpoint => endpoint === 'models/list' ? { ok: true, value: {
    catalog, business_allowed: [{ provider: 'business-provider', model: 'deepseek-flash' }, { provider: 'missing-key', model: 'another-model' }],
    business_default: { provider: 'business-provider', model: 'deepseek-flash', reasoningEffort: 'max', apiKey: rawSecret },
    provider_readiness: { 'business-provider': { state: 'runtime_check', message: rawSecret }, 'missing-key': { state: 'missing_api_key', message: rawSecret } },
    connections: { endpoint: 'https://private.invalid', apiKey: rawSecret },
  } } : undefined)
  const id = (await f.rpc('session', { task: '迁移外部智能体', context: { workflow: 'migration' } })).value.session_id
  const result = (await f.execute(id, 'agents', 'context')).value.model_catalog
  assert.equal(result.status, 'available'); assert.equal(result.source, 'models/list'); assert.equal(result.runtime_verified, false)
  assert.deepEqual(result.models[0], { provider: 'business-provider', model: 'deepseek-flash', provider_name: '业务模型连接', name: 'Flash',
    reasoning: { efforts: [{ id: 'high', name: '高' }, { id: 'max', name: '最高' }], defaultEffort: 'max' }, readiness: 'runtime_check' })
  assert.equal(result.models[1].readiness, 'missing_api_key')
  assert.equal(result.models.some(model => model.model === 'account-only-model'), false)
  assert.deepEqual(result.business_default, { provider: 'business-provider', model: 'deepseek-flash', reasoningEffort: 'max' })
  assert.equal(result.partial, true)
  assert.doesNotMatch(JSON.stringify(result), /private-connection-material|private\.invalid|apiKey|authorization/)
  assert.equal((await f.status(id)).proposals.length, 0)
  assert.deepEqual(f.calls.map(call => call.endpoint), ['models/list'])
  assert.equal(f.peers[0].peer.principal.kind, 'owner')
  assert.match(f.tools.get('platform_agents').description, /model_catalog/)
  assert.equal(assistantActionContract('agents', 'eval/start').input_schema.properties.model_selection.type, 'object')
  catalog.groups[0].models[0].reasoning.defaultEffort = 'high'
  assert.equal((await f.execute(id, 'agents', 'context')).value.model_catalog.models[0].reasoning.defaultEffort, 'high')
  const extraction = (await f.rpc('session', { task: '抽取限定Run', context: { skill: 'decision-sample-extraction', run_id: 'run-fixed' } })).value.session_id
  const before = f.calls.length, context = (await f.execute(extraction, 'agents', 'context')).value
  assert.equal(context.model_catalog.status, 'available'); assert.equal(f.calls.length, before + 1)
})

test('原生模型目录读取失败保留管理上下文并明确未知，取消不被转换为空目录', async t => {
  const cancel = new AbortController()
  let cancelled = false
  const f = fixture(t, endpoint => {
    if (endpoint !== 'models/list') return undefined
    if (cancelled) cancel.abort()
    throw new Error('Authorization: private-model-directory-credential')
  })
  const id = (await f.rpc('session', { task: '迁移智能体', context: { workflow: 'migration', agent_id: 'source-agent' } })).value.session_id
  const context = (await f.execute(id, 'agents', 'context')).value
  assert.equal(context.task_context.agent_id, 'source-agent')
  assert.equal(context.model_catalog.status, 'unavailable'); assert.deepEqual(context.model_catalog.models, [])
  assert.doesNotMatch(JSON.stringify(context.model_catalog), /private-model-directory-credential|Authorization/)
  cancelled = true
  await assert.rejects(() => f.execute(id, 'agents', 'context', {}, cancel.signal), /abort/i)
})

test('助手稳定提交身份跨并发和服务恢复只投递一次，内容变化明确拒绝', async t => {
  const f = fixture(t), request = { task: '读取既有业务版本', request_id: 'submission-fixed', context: { page: 'agents' } }
  const first = await f.rpc('session', request)
  assert.equal(first.ok, true)
  const session_id = first.value.session_id
  assert.match(first.value.context_id, /^ctx-/)
  assert.equal(first.value.operation_id, request.request_id)
  await Promise.all([f.rpc('session', { ...request, session_id }), f.rpc('session', { ...request, session_id })])
  assert.equal(f.prompts.length, 1)
  assert.notEqual(f.prompts[0].requestId, request.request_id)
  await f.reload()
  const status = await f.rpc('status', { session_id, request_id: request.request_id })
  assert.equal(status.value.submission.state, 'accepted')
  assert.equal(status.value.submission.context_id, first.value.context_id)
  assert.equal(status.value.submission.operation_id, first.value.operation_id)
  assert.equal(status.value.submission.native_request_id, f.prompts[0].requestId)
  assert.equal(status.value.submission.frozen_context.context_id, first.value.context_id)
  assert.equal((await f.rpc('session', { ...request, session_id })).ok, true)
  assert.equal(f.prompts.length, 1)
  const changed = await f.rpc('session', { ...request, session_id, task: '不同的任务' })
  assert.equal(changed.ok, false)
  assert.match(changed.error.message, /内容已改变/)
  const changedContext = await f.rpc('session', { ...request, session_id, context: { page: 'mcp' } })
  assert.equal(changedContext.ok, false)
  assert.match(changedContext.error.message, /内容已改变/)
  assert.equal(f.prompts.length, 1)
})

test('原生受理后写回执失败可由实际user/message恢复；未知身份不冒充已受理', async t => {
  const f = fixture(t)
  const session_id = (await f.rpc('session', {})).value.session_id
  f.services.controller.prompt = async request => {
    f.prompts.push(request)
    f.sessions.get(session_id).session.append('user/message', { id: 'submitted-message', role: 'user', source: { kind: 'user', rpcId: request.requestId }, content: [{ type: 'text', text: '已受理正文' }] }, { surfaceOp: 'append' })
    throw new Error('模拟原生受理后回执中断')
  }
  const submitted = await f.rpc('session', { session_id, request_id: 'recover-native', task: '已受理正文' })
  assert.equal(submitted.ok, false)
  const found = await f.rpc('status', { session_id, request_id: 'recover-native' })
  assert.equal(found.value.submission.state, 'accepted')
  const missing = await f.rpc('status', { session_id, request_id: 'not-sent' })
  assert.equal(missing.value.submission.state, 'not_received')
  const nativeOnly = await f.rpc('status', { session_id, request_id: f.prompts[0].requestId })
  assert.equal(nativeOnly.value.submission.state, 'not_received')
})

test('任务切换后，旧提交仅回读原生已受理回执，当前任务仍可调用工具', async t => {
  const f = fixture(t)
  const session_id = (await f.rpc('session', {})).value.session_id
  const prompt = f.services.controller.prompt
  const accepted = { session_id, request_id: 'accepted-previous', task: '第一次已受理' }
  const absent = { session_id, request_id: 'absent-previous', task: '第二次未受理' }
  f.services.controller.prompt = async request => {
    if (request.content[0].text === accepted.task) {
      await prompt(request)
      throw new Error('回执中断')
    }
    if (request.content[0].text === absent.task) throw new Error('投递中断')
    return prompt(request)
  }
  for (const previous of [accepted, absent]) assert.equal((await f.rpc('session', previous)).ok, false)
  const active = await f.rpc('session', { session_id, request_id: 'active', task: '查看新任务' })
  assert.equal(active.ok, true, active.error?.message)
  assert.equal((await f.rpc('session', accepted)).ok, true)
  assert.match((await f.rpc('session', absent)).error.message, /已被后续任务替代/)
  assert.deepEqual(f.prompts.map(request => request.content[0].text), [accepted.task, '查看新任务'])
  assert.equal((await f.status(session_id)).task_context.context_id, active.value.context_id)
  assert.equal((await f.rawExecute(session_id, 'instances', 'list')).state, 'completed')
})

test('停用研究动作在管理助手入口直接报未知，不向业务接口发请求', async t => {
  const f = fixture(t)
  const id = (await f.rpc('session', {})).value.session_id
  for (const action of ['versions/migration-apply', 'fusion/prepare', 'features/preview', 'compute-variants/create', 'create']) {
    await assert.rejects(() => f.execute(id, 'agents', action, {}), /未知的领域操作/)
  }
  assert.equal(f.calls.length, 0)
})

test('原生管理任务核对代表 Run，并只将已授权草稿固定和自动登记', async t => {
  const { createBusinessRepository } = await import('../../../../../../tests/support/business-workspace.mjs')
  const { businessAsset, businessEdit } = await import('@harness-engineering-platform/hep-assets/source')
  const environment = { ...process.env }
  const root = mkdtempSync(join(tmpdir(), 'assistant-variant-generation-'))
  let f
  t.after(async () => {
    await f?.dispose()
    for (const key of Object.keys(process.env)) if (!(key in environment)) delete process.env[key]
    Object.assign(process.env, environment)
    rmSync(root, { recursive: true, force: true })
  })
  const fx = createBusinessRepository(root, { nativeVersion: '3.0' })
  delete process.env.HARNESS_MANAGER_WORKSPACE_ROOT
  const run = 'run-11111111-1111-4111-8111-111111111111'
  let digest = 'a'.repeat(64)
  f = fixture(t, async (endpoint, input, signal) => {
    if (endpoint === 'agents/runs/show') {
      assert.equal(input.run_id, run)
      return { ok: true, value: { run_id: run, manifest: { agent_id: 'alpha', status: 'completed' },
        source: { source_id: 'business:alpha@' + fx.commit, source_ref: 'git:' + fx.commit, candidate_sha256: digest } } }
    }
    if (endpoint === 'agents/edit/read') return { ok: true, value: businessAsset(root, input.experiment_id, input.path) }
    if (endpoint === 'agents/edit/apply') return { ok: true, value: await businessEdit(root, input.experiment_id, input.edits, false, signal) }
    if (endpoint === 'agents/compute-variants/resolve') {
      const { businessVariantPath } = await import('@harness-engineering-platform/hep-compute-variants/variant-generation')
      return { ok: true, value: businessVariantPath(root, input) }
    }
  }, root)
  const id = (await f.rpc('prepare-session', {})).value.session_id
  const context = { workflow: 'compute-variants', skill: 'compute-variant-research', generation_intent: 'implement',
    source_id: 'business:alpha', source_commit: fx.commit, source_dirty: false, agent_id: 'alpha',
    candidate_sha256: fx.sourceVersion.candidate_sha256, source_run_ids: [run], variant_name: '授权变体', compute_tier: 'low' }
  const payload = { session_id: id, request_id: 'native-variant-task', task: '执行变体任务', context }
  const rejected = await f.rpc('session', payload)
  assert.equal(rejected.ok, false)
  assert.equal(existsSync(join(fx.agent, 'variants')), false)
  digest = fx.sourceVersion.candidate_sha256
  const submitted = await f.rpc('session', payload)
  assert.equal(submitted.ok, true, JSON.stringify(submitted))
  assert.equal(f.prompts.length, 1)
  const status = (await f.execute(id, 'agents', 'compute-variants/status', { request_id: payload.request_id })).result.value
  const forged = { principal: { kind: 'owner' }, signal: f.owner.signal }
  const recovery = { request_id: payload.request_id, agent_id: 'alpha' }
  assert.equal((await f.rpc('variant-generation/status', recovery, undefined, null)).error.code, 'forbidden')
  assert.equal((await f.rpc('variant-generation/status', recovery, undefined, forged)).error.code, 'forbidden')
  assert.equal((await f.rpc('variant-generation/status', { ...recovery, agent_id: 'other' })).ok, false)
  assert.deepEqual((await f.rpc('variant-generation/status', recovery)).value, status)
  assert.equal((await f.rpc('variant-generation/recover', recovery)).ok, false)
  assert.ok(status.working_source_id.startsWith('business:alpha/variants/VAR-'))
  assert.ok(f.prompts[0].content.some(row => row.text.includes(status.source_path)))
  await assert.rejects(f.execute(id, 'agents', 'edit/apply', { experiment_id: 'business:alpha', edits: [] }), /已分配的变体草稿/)
  await assert.rejects(f.execute(id, 'agents', 'assets/build', {
    source_id: status.working_source_id, experiment_id: 'business:alpha',
  }), /已分配的变体草稿/)
  const path = 'dsh-home/AGENTS.md'
  const prior = (await f.execute(id, 'agents', 'edit/read', { experiment_id: status.working_source_id, path })).result.value
  const declaration = (await f.execute(id, 'agents', 'edit/read', { experiment_id: status.working_source_id, path: 'harness.yaml' })).result.value
  const configured = declaration.content + '\nmodel_bindings:\n  main: {provider: harness-code-only, model: workflow-v1, reasoningEffort: "off"}\n'
  const edited = await f.execute(id, 'agents', 'edit/apply', { experiment_id: status.working_source_id,
    edits: [{ path, content: '# 变体行为\n', expected_sha256: prior.sha256 },
      { path: 'harness.yaml', content: configured, expected_sha256: declaration.sha256 }] })
  assert.equal(edited.state, 'completed')
  const resolved = (await f.execute(id, 'agents', 'compute-variants/resolve', { source_id: status.working_source_id })).result.value
  const registered = (await f.execute(id, 'agents', 'compute-variants/finalize', {
    request_id: payload.request_id, expected_candidate_sha256: resolved.asset_sha256,
  })).result.value
  assert.equal(registered.status, 'registered')
  assert.equal(registered.fixed_source_id, registered.variant.source_id)
  assert.equal((await f.rpc('session', payload)).ok, true)
  const receiptPath = workspaceLocalPath(root, 'artifacts', 'variant-generations', payload.request_id + '.json')
  const { variant: _settled, ...partiallySaved } = JSON.parse(readFileSync(receiptPath, 'utf8'))
  writeFileSync(receiptPath, JSON.stringify(partiallySaved))
  const beforeRecovery = fx.git(['rev-parse', 'HEAD'])
  await f.reload()
  const reconnected = await f.rpc('variant-generation/recover', { ...recovery,
    expected_candidate_sha256: resolved.asset_sha256 })
  assert.deepEqual(reconnected.value, registered)
  assert.equal((await f.rpc('variant-generation/recover', { ...recovery, expected_candidate_sha256: '0'.repeat(64) })).ok, false)
  f.sessions.delete(id)
  assert.equal((await f.rpc('variant-generation/recover', { ...recovery,
    expected_candidate_sha256: resolved.asset_sha256 })).ok, false)
  assert.equal(fx.git(['rev-parse', 'HEAD']), beforeRecovery)
  assert.equal(f.prompts.length, 1)
  assert.equal(fx.git(['diff', 'HEAD~2', 'HEAD', '--name-only']).split('\n').every(file => file.startsWith(status.source_path + '/')), true)
})

test('用户工具与确认使用提交者的真实 Peer，并拒绝另一登录人的会话访问', async t => {
  const f = fixture(t)
  const created = await f.rpc('session', { task: '查询实例', request_id: 'public-request' })
  assert.equal(created.ok, true, created.error?.message)
  const id = created.value.session_id
  assert.notEqual(f.prompts[0].requestId, 'public-request')
  const attack = await f.rpc('status', { session_id: id }, undefined, f.other)
  assert.equal(attack.error.code, 'forbidden')
  const forge = await f.rpc('status', { session_id: id }, undefined, { ...f.owner })
  assert.equal(forge.error.code, 'forbidden')
  await f.rawExecute(id, 'instances', 'list')
  assert.equal(f.peers.find(receipt => receipt.endpoint === 'instances/list').peer, f.owner)
  const session = f.sessions.get(id).session
  session.append('user/message', { id: 'untrusted', role: 'user', source: { kind: 'user', rpcId: 'public-request' },
    content: [{ type: 'text', text: '越权草稿' }] }, { surfaceOp: 'append' })
  await assert.rejects(f.rawExecute(id, 'instances', 'list'), { code: 'forbidden' })
})
