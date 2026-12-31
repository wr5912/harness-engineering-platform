import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { copyFile, cp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer, request } from 'node:http'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { mcpImplementationFiles } from '../../../packages/host/hep-mcp/contracts/implementation-files.ts'
import { freezeLfxBundle } from '../../../packages/host/hep-mcp/src/lfx-authoring.ts'
import { publishCompositionVersion, publishedCompositionReadBinding, readCompositions, writeCompositions } from '../../../packages/host/hep-mcp/contracts/composition-catalog.ts'
import { compositionContractDigest } from '../../../packages/host/hep-mcp/contracts/composition-contract.ts'
import { contractDigest } from '../../../packages/host/hep-mcp/contracts/contract-catalog.ts'
import { lfxDigest } from '@harness-engineering-platform/hep-mcp/lfx-bundle-digest'
import { lfxRuntimeDirectory, lfxRuntimeResourcePath } from '@harness-engineering-platform/hep-mcp/lfx-runtime-layout'
import * as platformContext from '../../../packages/host/hep-context/src/index.ts'
import { temporaryDirectory } from '../../support/testkit.mts'
import { useFileMcpRegistries, writeMcpFixture } from '../../support/mcp.mts'
import { custom, edge, flow, node, renderNativeFlow } from '../../../packages/host/hep-mcp/tests/lfx/native-engine.mts'
import { buildMcpFixture, buildMcpHostFixture, programRoot as program } from './manager-fixture.mjs'
import { platformTestDependency } from './platform-dependencies.mjs'
import { createRegistry, executeComposition } from '../../../packages/host/hep-mcp/src/executor.ts'
import { contractUpdates } from '../../../packages/host/hep-mcp/src/composition-views.ts'
import { lfxWorkflowCallbacks } from '../../../packages/host/hep-mcp/src/lfx-workflow-callbacks.ts'
import { callLfxPythonMcp, openLfxCallbacks } from '../../../packages/host/hep-mcp/src/lfx-callback-server.ts'
import { callLfxSourceMetadata } from '../../../packages/host/hep-mcp/src/lfx-source-catalog.ts'
import { compositionExecutionDigest, createCompositionExecutionStore } from '@harness-engineering-platform/hep-mcp/execution-receipts'
import { mcpLocalPath } from '@harness-engineering-platform/hep-mcp/local-state-path'
import { workflowRuns } from '@harness-engineering-platform/hep-mcp/workflow-runs'
import { background } from '@harness-engineering-platform/hep-context/background'
import { workspaceConfigPath, workspaceIdentity } from '@harness-engineering-platform/hep-context/workspace'
import { currentBusinessContext, withBusinessContext } from '@harness-engineering-platform/hep-business-control/runtime-control'

const { Context } = await platformTestDependency('@deepseek-ai/cordis')
const { Client, StreamableHTTPClientTransport } = await platformTestDependency('@modelcontextprotocol/client')
const python = process.env.HEP_LFX_PYTHON
const lfx = { skip: !python || !existsSync(python) ? '请通过统一入口准备 LFX Runtime' : false, timeout: 180_000 }
const compositionId = 'policy-change'
const toolName = 'policy_change'
const groupId = 'policy-response-acceptance'
const contractMetaKey = 'io.harness-platform/composition-contract'
const fixtureSource = path => JSON.stringify(join(program, 'packages', path))
const fingerprint = 'fixture-preview-v2'
const draft = { kind: 'workflow', engine: 'lfx', workflow: compositionId, toolName, title: '策略确认测试', description: '固定本地样例' }

const signedTool = 'asset_inventory', signedInput = { asset: 'demo', limit: 2 }

test('LFX 环回回调完整接收跨 HTTP 分块的 UTF-8 产物', async t => {
  const expected = { action: 'stage-artifact', artifact: { body: '原始案内证据。'.repeat(24_000) } }
  const callback = await openLfxCallbacks(async value => value)
  t.after(callback.close)
  const bytes = Buffer.from(JSON.stringify(expected))
  const split = bytes.indexOf(Buffer.from('原')) + 1
  const result = Promise.withResolvers()
  const stream = request(callback.url, { method: 'POST', headers: { authorization: `Bearer ${callback.token}` } }, response => {
    const body = []
    response.on('data', chunk => body.push(chunk))
    response.once('end', () => result.resolve(JSON.parse(Buffer.concat(body).toString('utf8'))))
    response.once('error', result.reject)
  })
  stream.once('error', result.reject)
  stream.write(bytes.subarray(0, split))
  await delay(10)
  stream.end(bytes.subarray(split))
  assert.deepEqual(await result.promise, { value: expected })
})

test('Python MCP 按冻结指纹、显式操作和独立预算读取，漂移时丢弃回包', async () => {
  const signal = AbortSignal.timeout(3000), config = { connections: { direct: 'fixture' } }
  const context = { shared: { connection_fingerprints: { fixture: 'fixed' } }, signal, call: execute => execute() }
  let fingerprint = 'fixed', discovered = 0
  const schema = { type: 'object' }
  const invoke = Object.assign(async (_connection, _operation, _args, actualSignal, expected, timeout) => {
    assert.equal(expected, 'fixed')
    assert.equal(timeout, 125_000)
    assert.notEqual(actualSignal, signal)
    fingerprint = 'changed'
    return { result: 'discarded' }
  }, {
    fingerprint: () => fingerprint,
    async describe(connection, operation) { return { connection, operation, readonly: true, inputSchema: schema, fingerprint } },
    async catalog(_connection, requested) {
      discovered++
      assert.deepEqual(requested, ['fixture_operation'])
      return [{ name: 'fixture_operation', inputSchema: schema, httpOperation: { method: 'POST', path: '/fixture' },
        authorization: 'fixture-private', description: 'fixture-private' }]
    },
  })
  const address = { connection: 'fixture', operation: 'fixture_operation' }
  assert.deepEqual(await callLfxSourceMetadata(config, context, invoke, { ...address, action: 'describe-operation' }),
    { ...address, fingerprint: 'fixed', readonly: true, inputSchema: schema })
  assert.deepEqual(await callLfxSourceMetadata(config, context, invoke, { ...address, action: 'source-catalog', operations: ['fixture_operation'] }),
    [{ name: 'fixture_operation', inputSchema: schema, httpOperation: { method: 'POST', path: '/fixture' } }])
  await assert.rejects(callLfxSourceMetadata(config, context, invoke, { connection: 'other', action: 'source-catalog', operations: ['fixture_operation'] }),
    error => error.failure.outcome === 'not_dispatched')
  assert.equal(discovered, 1)
  await assert.rejects(callLfxPythonMcp(config, context, invoke, { ...address, arguments: {}, timeout_ms: 125_001 }),
    error => error.failure.outcome === 'not_dispatched')
  await assert.rejects(callLfxPythonMcp(config, context, invoke, { ...address, arguments: {}, timeout_ms: 125_000 }),
    error => error.failure.outcome === 'unknown' && error.failure.stage === 'configuration' && error.failure.code === 'connection_changed')
  await assert.rejects(callLfxSourceMetadata(config, context, invoke, { ...address, action: 'describe-operation' }),
    error => error.failure.outcome === 'not_dispatched' && error.failure.code === 'connection_changed')
})

test('Python 回调取消沿用原一次性回执且禁止重复派发', async t => {
  const root = temporaryDirectory(t, 'hep-lfx-effects-')
  const store = createCompositionExecutionStore({ workspaceId: workspaceIdentity(root).id,
    directory: mcpLocalPath(root, 'executions'), scratchRoot: root })
  const abort = new AbortController(), runId = 'run-effect-fixture'
  const context = { nodeId: 'root', runId, signal: abort.signal, async once(key, execute) {
    const binding = { composition_id: 'fixture', revision: 'once', version: 'once', input_sha256: key, config_sha256: key, implementation_sha256: key }
    const receipt = await store.execute(key, binding, async onRun => {
      await onRun(runId)
      return execute()
    })
    return { state: receipt.state, runId: receipt.run_ids[0], result: receipt.result }
  } }
  const pending = lfxWorkflowCallbacks({}, context)
  const granted = await pending({ action: 'reserve-effect', key: 'same-effect' })
  assert.ok(granted.token)
  const second = lfxWorkflowCallbacks({}, { ...context, signal: AbortSignal.timeout(1000) })
  assert.throws(() => second({ action: 'settle-effect', token: granted.token, ok: true, result: 'unexpected' }), /当前回调/)
  assert.equal((await second({ action: 'reserve-effect', key: 'same-effect' })).state, 'running')
  abort.abort()
  await new Promise(resolve => setImmediate(resolve))
  const unknown = await second({ action: 'reserve-effect', key: 'same-effect' })
  assert.deepEqual(unknown, { state: 'unknown', runId, result: undefined })
  assert.deepEqual(store.active(), [])
  assert.throws(() => pending({ action: 'settle-effect', token: granted.token, ok: true, result: 'late' }), { name: 'AbortError' })
})

test('Run 诊断检查点同步保存范围、序列与未知尝试，拒绝重写历史', async t => {
  const root = temporaryDirectory(t, 'hep-lfx-checkpoint-'), store = workflowRuns(root, background)
  const input = { asset: { ip: '192.0.2.8' } }, version = { versionId: 'fixed', implementationDigest: 'fixed' }
  const request = { config: { workflow: 'fixture' }, input, catalog: {}, version, compositionId: 'fixture', executionId: 'initial' }
  const workflow = { responseMode: 'complete' }
  const prepare = async () => ({ input, scope: { requested: input }, facts: {}, request_count: 0, rounds: [],
    diagnostic_loop: { round: 0, round_limit: 2, attempts: {} }, connection_fingerprints: { fixture: 'frozen' } })
  const failed = await store.start(request, workflow, async context => {
    const fact = { id: 'fact-1', status: 'observed' }, attempt = { node_id: 'root/check', round: 1, status: 'unknown' }
    context.checkpoint({ facts: { 'fact-1': fact }, request_count: 1, rounds: [{ id: 'round-1' }],
      scope: { asset: { ip: '192.0.2.8', assetId: 8 } }, diagnostic_loop: { round: 1, round_limit: 2, attempts: { pending: attempt } } })
    const recorded = store.read(context.runId)
    assert.deepEqual(recorded.input, input)
    assert.deepEqual(recorded.scope, { requested: input, asset: { ip: '192.0.2.8', assetId: 8 } })
    assert.deepEqual(recorded.snapshot.facts, { 'fact-1': fact })
    assert.equal(recorded.snapshot.diagnostic_loop.attempts.pending.status, 'unknown')
    for (const patch of [{ input: {} }, { evidence_sequence: 0 }, { request_count: 0 }, { facts: { 'fact-1': { status: 'changed' } } }, { rounds: [] },
      { connection_fingerprints: {} }, { scope: { asset: { ip: '192.0.2.8', assetId: 9 } } }, { scope: { requested: {} } }]) {
      assert.throws(() => context.checkpoint(patch), /诊断检查点/)
    }
    assert.deepEqual(store.read(context.runId), recorded)
    throw new Error('测试中断')
  }, prepare)
  assert.equal(failed.status, 'failed')
  assert.equal(failed.error, '测试中断')
  const recovered = await store.start({ ...request, input: { ...input, resume_run_id: failed.run_id }, executionId: 'resume' }, workflow, async context => {
    const loop = context.shared.diagnostic_loop
    assert.match(loop.stop_reason, /禁止自动重发/)
    assert.equal(context.shared.request_count, 1)
    assert.throws(() => context.checkpoint({ diagnostic_loop: { ...loop, stop_reason: null } }), /诊断检查点/)
    assert.throws(() => context.checkpoint({ diagnostic_loop: { ...loop, attempts: {} } }), /诊断检查点/)
    return { result: { parent: context.shared.parent_run_id, remaining: loop.attempts.pending.status } }
  }, prepare)
  assert.deepEqual(recovered.result, { parent: failed.run_id, remaining: 'unknown' })
})

async function writePythonRunFixture(t, root, id, source) {
  const body = ` async def build(self) -> Data:
  from hep_lfx import business
  return Data(data=await business("workflow").execute(payload(self.value)))
`
  const native = await renderNativeFlow(t, flow([node('HepInput', 'input'), custom('finish', body, { output: true })], [edge('input', 'finish')]))
  const code = native.data.nodes[1].data.node.template.code
  code.value = code.value.replace(', callback, component', '')
  const schema = { type: 'object' }
  native.metadata = { hep: { contract: { schemaVersion: 1, inputSchema: schema, outputSchema: schema, responseMode: 'complete' },
    modules: { workflow: 'src/workflow.py' }, hooks: { prepare: 'workflow.prepare' } } }
  const directory = join(root, 'mcp/compositions', id)
  await mkdir(join(directory, 'src'), { recursive: true })
  await writeFile(join(directory, 'src/workflow.py'), source)
  await writeFile(join(directory, 'flow.json'), JSON.stringify(native))
  return { ...draft, workflow: id, toolName: id.replaceAll('-', '_') }
}

const prepareDiagnostic = `
def prepare(value, config, context):
    return {"input": value, "scope": {"requested": value}, "facts": {}, "request_count": 0,
            "diagnostic_loop": {"round": 0, "round_limit": 2, "attempts": {}}}
`

test('官方 LFX Worker 经过原 Run 授权、固定子组合、一次性回执和产物交付', { skip: !python, timeout: 60_000 }, async t => {
  const root = temporaryDirectory(t, 'hep-lfx-python-run-'), runs = workflowRuns(root, background)
  const sourceId = 'fixture-source', id = 'fixture-parent', childId = 'fixture-child'
  const actor = { subject: { id: 'fixture-subject' }, scope: { workspaceId: workspaceIdentity(root).id,
    agentId: 'fixture', instanceId: 'fixture-instance', sessionId: 'fixture-session' }, callerModel: 'fixture-model' }
  const { workspaceId, agentId, instanceId, sessionId } = actor.scope
  const owner = compositionExecutionDigest([workspaceId, agentId, instanceId, sessionId, actor.subject.id])
  const original = await runs.start({ config: { workflow: sourceId }, input: {}, catalog: {}, version: {},
    compositionId: sourceId, executionId: 'source-run', owner }, { responseMode: 'complete' }, async context => {
    context.stageArtifact({ id: 'frozen', filename: 'frozen.json', contentType: 'application/json', body: '{"marker":"private fixture"}', internal: true })
    return { result: { sourceReady: true } }
  })
  const catalog = { schema_version: '1.0', compositions: [] }
  await mkdir(join(root, 'mcp'), { recursive: true })
  await writeFile(join(root, 'mcp', 'manager.json'), '{}')
  const child = await writePythonRunFixture(t, root, childId, `from hep_lfx import checkpoint
${prepareDiagnostic}
async def execute(value):
    await checkpoint({"request_count": 2})
    return {"childChecked": value["value"]}
`)
  const childEntry = { id: childId }
  publishCompositionVersion(childEntry, { ...child, flowDigest: freezeLfxBundle(root, childId, child) })
  catalog.compositions.push(childEntry)
  await writeFile(join(root, 'mcp', 'compositions.json'), JSON.stringify(catalog))
  const parent = await writePythonRunFixture(t, root, id, `import json
from hep_lfx import McpInvocationError, checkpoint, current_run, describe_operation, fixed_composition, input_artifact, invoke, once, source_catalog, stage_artifact
${prepareDiagnostic.replace('def prepare(', 'def initial(')}
async def prepare(value, config, context):
    assert current_run.get()["session_scoped"] is True
    assert current_run.get()["caller_model"] == "fixture-model"
    metadata = await describe_operation("mock", "fixture-observation")
    assert metadata["readonly"] and metadata["fingerprint"] == "fixture-fingerprint"
    return initial(value, config, context)

async def execute(value):
    assert current_run.get()["session_scoped"] is True
    assert current_run.get()["caller_model"] == "fixture-model"
    if "run_id" not in value:
        async def simulated():
            return "new authorised effect"
        receipt = await once("without-original-run", simulated)
        try:
            await input_artifact("${sourceId}", "frozen", "${original.run_id}")
        except RuntimeError:
            return {"effect": receipt["result"], "artifactDenied": True}
    spec = await source_catalog("mock", ["fixture-observation"])
    assert spec[0]["httpOperation"]["method"] == "GET"
    original = await input_artifact("${sourceId}", "frozen")
    checked = await fixed_composition("${childId}", "${childEntry.publishedVersionId}", {"value": "fixed fixture"})
    await checkpoint({"request_count": 1})
    async def effect():
        return await invoke("mock", "simulated-effect", {}, timeout_ms=2000)
    receipt = await once("same-fixture-effect", effect)
    repeated = await once("same-fixture-effect", effect)
    unavailable = {}
    for operation in ["catalog-failure", "explicit-refusal", "lost-response", "unbound"]:
        try:
            await invoke("missing" if operation == "unbound" else "mock", operation, {})
        except McpInvocationError as failure:
            unavailable[operation] = {"name": failure.name, "stage": failure.stage, "status": failure.status,
                                      "http_status": failure.http_status, "outcome": failure.outcome, "message": str(failure)}
    await stage_artifact({"id": "result", "filename": "result.json", "contentType": "application/json", "body": "{}"})
    await stage_artifact({"id": "private", "filename": "private.json", "contentType": "application/json", "body": original["body"], "internal": True})
    return {**checked, "effect": receipt["result"], "sameReceipt": repeated == receipt, "available": bool(json.loads(original["body"])), "unavailable": unavailable}
`)
  const selected = { ...parent, connections: { mock: 'mock' }, options: { fixedDependencies: [{ compositionId: childId, versionId: childEntry.publishedVersionId }] } }
  const calls = []
  const invoke = Object.assign(async (_connection, operation, _args, _signal, _fingerprint, timeout) => {
    calls.push(operation)
    if (operation === 'simulated-effect') {
      assert.equal(timeout, 2000)
      return 'simulated'
    }
    const error = new Error('fixture-private-token-123')
    if (operation === 'catalog-failure') throw Object.assign(error, { stage: 'discovery', status: 400 })
    if (operation === 'explicit-refusal') throw Object.assign(error, { stage: 'invocation', status: 400,
      receipt: { details: { stage: 'operation', httpStatus: 403 } } })
    throw Object.assign(error, { stage: 'invocation', status: 400,
      receipt: { details: { stage: 'operation', code: 'ECONNRESET' } } })
  }, {
    fingerprint: () => 'fixture-fingerprint',
    async describe(connection, operation) { return { connection, operation, readonly: true, inputSchema: { type: 'object' }, fingerprint: 'fixture-fingerprint' } },
    async catalog() { return [{ name: 'fixture-observation', inputSchema: { type: 'object' }, httpOperation: { path: '/fixture', method: 'GET' } }] },
  })
  const registry = createRegistry(root)
  registry.mcp.set('mock', { id: 'mock', endpointUrl: 'http://127.0.0.1:1/mcp' })
  registry.extension = { lfxAdapter: invoke }
  const reads = []
  registry.access = { context: currentBusinessContext, assertRunRead(context, runId) { reads.push([context.scope.sessionId, runId]) }, bindRun() {} }
  const call = authority => withBusinessContext(authority, () => executeComposition(registry, root, selected,
    { run_id: original.run_id }, AbortSignal.timeout(30_000), catalog))
  const denied = await call({ ...actor, scope: { ...actor.scope, sessionId: 'another-session' } })
  assert.equal(denied.ok, false)
  assert.match(denied.error.message, /会话权限不匹配/)
  assert.deepEqual(calls, [])
  const accepted = await call(actor)
  assert.equal(accepted.ok, true, JSON.stringify(accepted.error))
  const { result } = accepted
  assert.equal(result.childChecked, 'fixed fixture')
  assert.equal(result.available, true)
  assert.equal(result.sameReceipt, true)
  assert.equal(result.effect, 'simulated')
  assert.deepEqual(calls, ['simulated-effect', 'catalog-failure', 'explicit-refusal', 'lost-response'])
  assert.deepEqual(Object.values(result.unavailable).map(item => item.outcome), ['not_dispatched', 'rejected', 'unknown', 'not_dispatched'])
  assert.equal(result.unavailable['explicit-refusal'].http_status, 403)
  assert.equal(result.unavailable['explicit-refusal'].status, 400)
  assert.doesNotMatch(JSON.stringify(result), /fixture-private-token-123|private fixture/)
  assert.ok(reads.every(([, runId]) => runId === original.run_id))
  for (const authorizedSession of ['another-session', sessionId]) assert.ok(reads.filter(([session]) => session === authorizedSession).length >= 2)
  assert.deepEqual(runs.inspect(result.run_id, true).artifacts.map(item => item.id), ['result'])
  assert.equal(runs.inspect(result.run_id, true).child_snapshots, undefined)
  assert.equal(runs.read(result.run_id).snapshot.request_count, 1)
  assert.equal(runs.read(result.run_id).child_snapshots['root/availability'].request_count, 2)
  assert.throws(() => runs.artifact(result.run_id, 'private'), /产物不存在/)
  assert.equal(runs.inputArtifact(result.run_id, id, 'private', owner).body, '{"marker":"private fixture"}')
  const store = createCompositionExecutionStore({ workspaceId, directory: mcpLocalPath(root, 'executions') })
  const receipt = store.read(`effect-${compositionExecutionDigest([id, 'same-fixture-effect'])}`)
  assert.equal(receipt.state, 'responded')
  assert.deepEqual(receipt.run_ids, [result.run_id])
  assert.equal(receipt.result, 'simulated')
  const independent = await withBusinessContext(actor, () => executeComposition(registry, root, selected, {}, AbortSignal.timeout(30_000), catalog))
  assert.equal(independent.ok, true, JSON.stringify(independent.error))
  assert.equal(independent.result.effect, 'new authorised effect')
  assert.equal(independent.result.artifactDenied, true)
})

async function sdkSignedHttpFixture(t) {
  const requested = [], state = { redirect: false, repeat: false }
  const operation = (operationId, fields) => ({ operationId,
    parameters: Object.entries(fields).map(([name, type]) => ({ name, in: 'query', required: true, schema: { type } })),
    responses: { 200: { description: 'Fixture response', content: { 'application/json': { schema: { type: 'object' } } } } },
  })
  let origin
  const server = createServer((req, res) => {
    if (req.method !== 'GET') return res.writeHead(405).end()
    const url = new URL(req.url, origin)
    if (url.pathname === '/spec') return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
      openapi: '3.0.3', info: { title: 'Synthetic readonly data', version: '1' }, servers: [{ url: origin }],
      paths: { '/assets': { get: operation('get_asset', { asset: 'string' }) }, '/alerts': { get: operation('list_alerts', { assetId: 'string', limit: 'integer' }) } },
    }))
    requested.push(req.url)
    if (url.pathname === '/assets' && state.redirect) return res.writeHead(302, { Location: '/unexpected' }).end()
    const body = url.pathname === '/assets' ? { id: 'sample-7' } : { alerts: [{ id: 'sample-alert' }] }
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(body))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  origin = 'http://127.0.0.1:' + server.address().port
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections() }))
  return { origin, requested, state }
}

async function sdkSignedFixture(t) {
  const root = temporaryDirectory(t, 'hep-mcp-sdk-signed-')
  const { origin, requested, state } = await sdkSignedHttpFixture(t)
  const hash = createHash('sha256')
  for (const path of mcpImplementationFiles(program)) hash.update(path).update('\0').update(readFileSync(join(program, path)))
  const fixture = await import(await buildMcpFixture(root, [
    `export { createManagedMcpHandler } from ${fixtureSource('host/hep-mcp/src/managed-composition.ts')}`,
    `export { createPublishedCompositionClient } from ${fixtureSource('host/hep-mcp/src/composition-protocol.ts')}`,
    "export { createSdkPublishedReadFromConfiguration } from '@harness-engineering-platform/hep-mcp/sdk-published-read'",
    `export { createStandaloneSignedCompositionClient } from ${fixtureSource('host/hep-mcp/src/sdk-standalone-signed.ts')}`,
    `export { openStandaloneSdkPublication } from ${fixtureSource('runtime/hep-business-runtime/adapter/standalone-sdk-publication.mts')}`,
    `export { probeMcpContract } from ${fixtureSource('host/hep-mcp/src/contract-probe.ts')}`,
    "export { configureBusinessControlStateRoot, managementDispatch } from '@harness-engineering-platform/hep-business-control/runtime-control'",
  ].join('\n'), { define: { __PLATFORM_MCP_IMPLEMENTATION_DIGEST__: JSON.stringify(hash.digest('hex')) } }))
  let server = { id: 'sample-openapi', enabled: true, specUrl: origin + '/spec' }
  const { catalog } = await fixture.probeMcpContract(server)
  assert.equal(catalog.tools.length, 2)
  const drift = []
  const contracts = { status: async () => new Map([[server.id, { state: 'ready', lkgDigest: contractDigest(catalog), drift }]]),
    catalogs: async () => new Map([[server.id, catalog]]) }
  const file = workspaceConfigPath(root, 'mcp-compositions.json')
  const access = workspaceConfigPath(root, 'business-access.json')
  await mkdir(dirname(file), { recursive: true })
  await mkdir(dirname(access), { recursive: true })
  await writeFile(file, JSON.stringify({ schema_version: '1.0', compositions: [] }))
  const operations = catalog.tools.map(tool => ({ serverId: server.id, operationId: tool.name, kind: 'read', method: 'GET',
    target: tool.publication.tool.httpOperation.urlTemplate, queryParameters: Object.keys(tool.fields) }))
  await writeFile(access, JSON.stringify({ schemaVersion: 1, enabled: true, agents: [], operations }))
  fixture.configureBusinessControlStateRoot(root, join(root, 'control-state'))
  const entry = { id: 'inventory', draft: { toolName: signedTool, title: '资产与告警样例', description: '', connectionId: server.id } }
  const { revision } = writeCompositions(file, { schema_version: '1.0', compositions: [entry] }, readCompositions(file).revision)
  const handler = fixture.createManagedMcpHandler(root, () => [server], { contracts,
    async observeInvocation(_serverId, _operationId, dispatch) {
      const result = await dispatch()
      if (state.repeat) return dispatch()
      return result
    },
  })
  const published = await fixture.managementDispatch(root, () => handler('publishComposition', {
    compositionId: entry.id, version: 'draft', revision, input: signedInput, receipt: 'compact',
  }, new AbortController().signal))
  assert.equal(published.ok, true, JSON.stringify(published.error))
  const binding = publishedCompositionReadBinding(readCompositions(file).catalog.compositions[0])
  assert.ok(binding?.readProofDigest)
  return { binding, client: fixture.createPublishedCompositionClient(root, handler), requested, origin, drift, state,
    createSdkPublishedReadFromConfiguration: fixture.createSdkPublishedReadFromConfiguration,
    createStandaloneSignedCompositionClient: fixture.createStandaloneSignedCompositionClient,
    openStandaloneSdkPublication: fixture.openStandaloneSdkPublication,
    inputs: { file, operations, servers: () => [server], contracts },
    replaceServer() { server = { ...server, specUrl: origin + '/replacement' } } }
}

test('SDK 的真实签发组合逐叶检查冻结证明、业务实参及重新授权', async t => {
  const { binding, client, requested, origin } = await sdkSignedFixture(t)
  const scope = { agentId: 'sdk-fixture', instanceId: 'fixture-1' }
  const signal = new AbortController().signal
  const selected = new Map([[signedTool, binding]])
  assert.deepEqual((await client.listSignedReadTools(selected, signal)).tools, [])
  assert.equal((await client.callSignedReadTool(signedTool, signedInput, binding, async () => assert.fail(), signal)).isError, true)
  assert.deepEqual(requested, [])
  assert.deepEqual((await client.listSignedReadTools(selected, signal, scope)).tools.map(tool => tool.name), [signedTool])
  const order = []
  const result = await client.callSignedReadTool(signedTool, signedInput, binding, async () => { order.push('root') }, signal, {
    scope, async authorizeLeaf(leaf, proofDigest) {
      assert.equal(proofDigest, binding.readProofDigest)
      assert.equal(leaf.kind, 'read')
      assert.equal(leaf.method, 'GET')
      assert.equal(leaf.serverId, 'sample-openapi')
      assert.match(leaf.schemaDigest, /^[a-f0-9]{64}$/)
      assert.equal(new URL(leaf.target).origin, origin)
      order.push([leaf.operationId, leaf.args, requested.length])
    },
  })
  assert.deepEqual(order, ['root', ['get_asset', { asset: 'demo' }, 0], 'root', ['list_alerts', { assetId: 'sample-7', limit: 2 }, 1]])
  assert.deepEqual(requested, ['/assets?asset=demo', '/alerts?assetId=sample-7&limit=2'])
  assert.equal(result.structuredContent.result.alerts[0].id, 'sample-alert')
})

test('H03 SDK 只读配置的公开入口使用实时组范围和相同逐叶授权', async t => {
  const { binding, client, requested, createSdkPublishedReadFromConfiguration } = await sdkSignedFixture(t)
  const scope = { agentId: 'sdk-fixture', instanceId: 'configuration-reader' }
  const signal = AbortSignal.timeout(5000), lifetime = new AbortController()
  const compositionServer = { id: 'platform-compositions', enabled: true, platformComposition: true,
    publishedTools: [{ toolName: signedTool }], publishedToolVersions: { [signedTool]: binding.versionId },
    publishedReadTools: { [signedTool]: binding }, tools: { mode: 'all', names: [] } }
  let groups = [{ id: groupId, members: [{ serverId: compositionServer.id, names: [signedTool] }] }]
  const read = createSdkPublishedReadFromConfiguration({
    readConfiguration: () => ({ groups, servers: [compositionServer] }), platformClient: client,
  }, lifetime.signal)
  const selector = { groupId, toolName: signedTool, arguments: signedInput }
  assert.deepEqual(await read.list([groupId], signal), [])
  assert.equal(await read.resolve(selector, signal), undefined)
  assert.deepEqual(await read.list(['other-group'], signal, scope), [])
  assert.equal(await read.resolve({ ...selector, toolName: 'list_mcp_resources' }, signal, scope), undefined)
  assert.deepEqual(requested, [])
  assert.deepEqual((await read.list([groupId], signal, scope)).map(item => item.toolName), [signedTool])
  const publication = await read.resolve(selector, signal, scope)
  assert.equal(publication.readProofDigest, binding.readProofDigest)
  const leaves = []
  const composition = { scope, async authorizeLeaf(operation, digest) {
    assert.equal(digest, binding.readProofDigest)
    leaves.push([operation.operationId, requested.length])
  } }
  await assert.rejects(read.dispatch(publication, signal, async () => {}), /缺少发布校验的逐叶只读范围/)
  assert.deepEqual(requested, [])
  const result = await read.dispatch(publication, signal, async () => {}, composition)
  assert.deepEqual(leaves, [['get_asset', 0], ['list_alerts', 1]])
  assert.deepEqual(requested.splice(0), ['/assets?asset=demo', '/alerts?assetId=sample-7&limit=2'])
  assert.equal(result.structuredContent.result.alerts[0].id, 'sample-alert')
  groups = []
  await assert.rejects(read.dispatch(publication, signal, async () => {}, composition), /当前发布不匹配/)
  assert.deepEqual(requested, [])
  lifetime.abort()
  await assert.rejects(read.list([groupId], signal, scope), { name: 'AbortError' })
})

test('独立宿主签发组合只读显式目录并沿同一授权检查逐叶派发', async t => {
  const { binding, requested, drift, inputs, createStandaloneSignedCompositionClient } = await sdkSignedFixture(t)
  const assetRoot = temporaryDirectory(t, 'hep-sdk-signed-standalone-')
  await mkdir(join(assetRoot, 'config'))
  const compositionsFile = join(assetRoot, 'config', 'local-published.json')
  const { catalog } = readCompositions(inputs.file)
  await writeFile(compositionsFile, JSON.stringify(catalog), { mode: 0o600 })
  await writeFile(join(assetRoot, 'workspace.json'), '不能作为本次工作区身份')
  await writeFile(join(assetRoot, 'config', 'business-access.json'),
    JSON.stringify({ schemaVersion: 1, enabled: true, agents: [], operations: inputs.operations }), { mode: 0o600 })
  const options = { assetRoot, compositionsFile, workspaceId: 'workspace-standalone-sdk-fixture',
    stateRoot: join(assetRoot, 'authority'), executionsDirectory: join(assetRoot, 'evidence'),
    servers: inputs.servers, contracts: inputs.contracts }
  await mkdir(options.stateRoot, { mode: 0o700 })
  assert.throws(() => createStandaloneSignedCompositionClient({ ...options, compositionsFile: inputs.file }), /独立工作区/)
  assert.throws(() => createStandaloneSignedCompositionClient({ ...options, contracts: { status: inputs.contracts.status } }), /已接受的叶合同/)
  const foreign = join(assetRoot, 'config', 'foreign.json')
  await symlink(inputs.file, foreign)
  assert.throws(() => createStandaloneSignedCompositionClient({ ...options, compositionsFile: foreign }), /实体文件/)
  const client = createStandaloneSignedCompositionClient(options)
  assert.deepEqual(Object.keys(client), ['supportsSdkSignedRead', 'listSignedReadTools', 'callSignedReadTool'])
  const selected = new Map([[signedTool, binding]])
  const scope = { agentId: 'sdk-fixture', instanceId: 'standalone-instance' }
  const signal = AbortSignal.timeout(5000), recheck = async () => {}
  await assert.rejects(client.listSignedReadTools(selected, signal), /缺少机器作用域/)
  await assert.rejects(client.callSignedReadTool(signedTool, signedInput, binding, recheck, signal), /缺少机器逐叶授权/)
  assert.deepEqual(requested, [])
  assert.deepEqual((await client.listSignedReadTools(selected, signal, scope)).tools.map(tool => tool.name), [signedTool])
  const invoke = authorizeLeaf => client.callSignedReadTool(signedTool, signedInput, binding, recheck, signal, { scope, authorizeLeaf })
  const result = await invoke(async (operation, digest) => {
    assert.equal(operation.method, 'GET')
    assert.equal(digest, binding.readProofDigest)
  })
  assert.equal(result.structuredContent.result.alerts[0].id, 'sample-alert')
  assert.deepEqual(requested.splice(0), ['/assets?asset=demo', '/alerts?assetId=sample-7&limit=2'])
  await assert.rejects(invoke(async operation => {
    if (operation.operationId === 'list_alerts') throw new Error('末叶撤权')
  }), /未完整通过执行检查/)
  assert.deepEqual(requested.splice(0), ['/assets?asset=demo'])
  drift.push('list_alerts')
  assert.deepEqual((await client.listSignedReadTools(selected, signal, scope)).tools, [])
  assert.deepEqual(requested, [])
  assert.equal(existsSync(options.executionsDirectory), false)
})

test('SDK 的真实签发组合拒绝旧证明、末叶撤权、连接换代、重定向和同叶重放', async t => {
  const fixture = await sdkSignedFixture(t)
  const { binding, client, requested, drift, state, replaceServer } = fixture
  const scope = { agentId: 'sdk-fixture', instanceId: 'fixture-2' }
  const signal = new AbortController().signal
  const invoke = (authorizeLeaf, proof = binding) => client.callSignedReadTool(signedTool, signedInput, proof, async () => {}, signal, { scope, authorizeLeaf })
  await assert.rejects(invoke(async () => assert.fail('旧证明不应进入逐叶授权'), { ...binding, readProofDigest: '7'.repeat(64) }), /未完整通过/)
  assert.deepEqual(requested, [])
  drift.push('list_alerts')
  await assert.rejects(invoke(async () => assert.fail('漂移不应进入逐叶授权')), /未完整通过/)
  assert.deepEqual(requested, [])
  drift.length = 0
  await assert.rejects(invoke(async leaf => {
    if (leaf.operationId === 'list_alerts') throw new Error('Fixture refused')
  }), /未完整通过/)
  assert.deepEqual(requested.splice(0), ['/assets?asset=demo'])
  state.redirect = true
  await assert.rejects(invoke(async () => {}), /未完整通过/)
  assert.deepEqual(requested.splice(0), ['/assets?asset=demo'])
  state.redirect = false
  state.repeat = true
  await assert.rejects(invoke(async () => {}), /未完整通过/)
  assert.deepEqual(requested.splice(0), ['/assets?asset=demo'])
  state.repeat = false
  await assert.rejects(invoke(async () => replaceServer()), /未完整通过/)
  assert.deepEqual(requested, [])
})

test('独立 SDK 从私有配置装配签发组，已接受合同变化后零派发', async t => {
  const { requested, inputs, openStandaloneSdkPublication } = await sdkSignedFixture(t)
  const root = temporaryDirectory(t, 'hep-sdk-signed-publication-')
  await mkdir(join(root, 'config'), { mode: 0o700 })
  await mkdir(join(root, 'state'), { mode: 0o700 })
  const save = (name, value) => writeFile(join(root, 'config', name), JSON.stringify(value), { mode: 0o600 })
  const { catalog } = readCompositions(inputs.file)
  const [server] = inputs.servers()
  const status = (await inputs.contracts.status()).get(server.id)
  const lkg = (await inputs.contracts.catalogs()).get(server.id)
  await save('mcp-compositions.json', catalog)
  await save('business-access.json', { schemaVersion: 1, enabled: true, agents: [], operations: inputs.operations })
  await save('mcp-manager.json', { schemaVersion: 2, publicationAuth: { bearerToken: '' },
    servers: [{ ...server, tools: { mode: 'all', names: [] }, auth: { type: 'none' } }],
    groups: [{ id: groupId, members: [{ serverId: 'platform-compositions', names: [signedTool] }] }] })
  await save('mcp-contracts.json', { schemaVersion: 1, services: [{ serverId: server.id, status, catalog: lkg }] })

  const signal = AbortSignal.timeout(5000), scope = { agentId: 'sdk-fixture', instanceId: 'private-publication' }
  const read = openStandaloneSdkPublication(root, [groupId], signal, 'workspace-sdk-private-publication')
  assert.deepEqual((await read.list([groupId], signal, scope)).map(tool => tool.toolName), [signedTool])
  const selector = { groupId, toolName: signedTool, arguments: signedInput }
  const grant = await read.resolve(selector, signal, scope)
  const dispatched = await read.dispatch(grant, signal, async () => {}, { scope, authorizeLeaf: async () => {} })
  assert.equal(dispatched.structuredContent.result.alerts[0].id, 'sample-alert')
  assert.deepEqual(requested.splice(0), ['/assets?asset=demo', '/alerts?assetId=sample-7&limit=2'])

  await save('mcp-contracts.json', { schemaVersion: 1, services: [] })
  await assert.rejects(read.dispatch(grant, signal, async () => {}, { scope, authorizeLeaf: async () => assert.fail() }), /发布目录已变化/)
  assert.deepEqual(requested, [])
})

async function openGroup(t, root, adapter, names) {
  const previous = process.env.HARNESS_ASSET_ROOT
  process.env.HARNESS_ASSET_ROOT = root
  t.after(() => { if (previous === undefined) delete process.env.HARNESS_ASSET_ROOT; else process.env.HARNESS_ASSET_ROOT = previous })

  const hash = createHash('sha256')
  for (const file of mcpImplementationFiles(program)) hash.update(file).update('\0').update(readFileSync(join(program, file)))
  const module = await buildMcpHostFixture(root,
    `export * from ${fixtureSource('host/hep-mcp/src/index.ts')}; export { managementDispatch } from '@harness-engineering-platform/hep-business-control/runtime-control'`,
    { __PLATFORM_MCP_IMPLEMENTATION_DIGEST__: JSON.stringify(hash.digest('hex')) })
  const manager = await import(module)

  const isolatedProgram = useFileMcpRegistries(t)
  const resources = join(isolatedProgram, lfxRuntimeResourcePath)
  await cp(lfxRuntimeDirectory(program), resources, { recursive: true })
  await copyFile(join(program, 'packages/host/hep-mcp/package.json'), join(dirname(dirname(resources)), 'package.json'))
  assert.equal(lfxRuntimeDirectory(isolatedProgram), resources)
  const token = '1'.repeat(64)
  const routes = []
  const server = createServer((request, response) => {
    const path = new URL(request.url, 'http://localhost').pathname
    if (path === '/fixture-spec') {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ openapi: '3.0.3', info: { title: '本地夹具', version: '1' }, paths: {} }))
      return
    }
    const route = routes.find(value => value.kind === 'exact' ? path === value.path : path.startsWith(value.path))
    if (!route) return response.writeHead(404).end()
    Promise.resolve(route.handler(request, response)).catch(() => response.destroy())
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) })
  const specUrl = `http://127.0.0.1:${server.address().port}/fixture-spec`
  const config = { servers: [{ id: 'fixture', enabled: true, specUrl, tools: { mode: 'all', names: [] }, auth: { type: 'none' } }],
    groups: [{ id: groupId, members: [{ serverId: 'platform-compositions', names }] }], sharedToken: token }
  writeMcpFixture(join(root, 'mcp/manager.json'), config)
  const context = new Context()
  const workspaceFiber = await context.plugin(platformContext)
  t.after(() => workspaceFiber.dispose())
  context.provide('platformPersistence', { mcpContracts: () => undefined })
  context.provide('agents', {})
  context.provide('tools', {})
  context.provide('webServer', { port: server.address().port, register: route => { routes.push(route); return () => routes.splice(routes.indexOf(route), 1) } })
  context.provide('connection', { requestRejection() {} })
  const managerFiber = await context.plugin(manager, config)
  t.after(() => managerFiber.dispose())
  const extension = context.platformMcp.compositionExtension
  Object.assign(extension, { id: 'fixture-note-policy', sourceDigest: 'a'.repeat(64), lfxAdapter: adapter })

  const client = new Client({ name: 'composition-version-fixture', version: '1' })
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${server.address().port}/mcp/groups/${groupId}/v2`),
    { requestInit: { headers: { Authorization: `Bearer ${token}` } } }))
  t.after(() => client.close())
  const handler = (...args) => manager.managementDispatch(root, () => context.platformMcp.compositionHandler(...args))
  return { client, context, extension, handler }
}

async function workspace(t) {
  const root = temporaryDirectory(t, 'hep-composition-version-')
  const source = join(root, 'mcp/compositions', compositionId, 'src')
  const catalog = join(root, 'mcp/compositions.json')
  await mkdir(source, { recursive: true })
  await writeFile(catalog, JSON.stringify({ schema_version: '2.0', compositions: [] }))
  return { root, catalog, source: join(source, 'policy.py') }
}

function objectSchema(properties, required = Object.keys(properties)) {
  return { type: 'object', properties, required, additionalProperties: false }
}

function policyContract(current, description = '测试输入') {
  const label = current ? 'policyLabel' : 'oldLabel'
  const result = current ? 'policyResult' : 'oldResult'
  const str = { type: 'string', minLength: 1 }
  const input = objectSchema({ [label]: { ...str, description }, ...(current ? {
    stop: { type: 'string', enum: ['preview', 'apply'] },
    dispatchPreviewFingerprint: str, riskAck: objectSchema({ reason: str }),
  } : {}) }, [label])
  const output = objectSchema({ [result]: str, ...(current ? { stage: str, dispatchPreviewFingerprint: str } : {}) })
  return { schemaVersion: 1, inputSchema: input, outputSchema: output, responseMode: 'complete' }
}

const pythonDraft = { ...draft, connections: { fixture: 'fixture' } }

async function writePythonPolicy(t, source, { description, invalidOutput = false, firstSchema = false } = {}) {
  const body = ` async def build(self)->Data:
  from hep_lfx import business
  return Data(data=await business("policy").render(payload(self.value)))
`
  const native = await renderNativeFlow(t, flow([node('HepInput', 'input'), custom('result', body, { output: true })], [edge('input', 'result')]))
  const code = native.data.nodes.find(node => node.id === 'result').data.node.template.code
  code.value = code.value.replace(', callback, component\n', '\n')
  native.metadata = { hep: { contract: policyContract(!firstSchema, description), modules: { policy: 'src/policy.py' },
    hooks: { prepare: 'policy.prepare', artifacts: 'policy.artifacts' } } }
  const sourceDirectory = dirname(source)
  await writeFile(join(sourceDirectory, '../flow.json'), JSON.stringify(native))
  await writeFile(join(sourceDirectory, 'policy.py'), `from hep_lfx import current_run, invoke

async def prepare(value, config, context):
    label = value["${firstSchema ? 'oldLabel' : 'policyLabel'}"]
    if label == "等待受理的旧请求":
        await invoke("fixture", "preview", {"label": label})
        label = "等待发布的旧请求"
    return {"selected_label": label}

def artifacts(value, config, context):
    return [{"id": "report", "filename": "report.txt", "contentType": "text/plain",
             "body": value["${firstSchema ? 'oldResult' : 'policyResult'}"] + ":" + context["runId"]}]

async def render(value):
    label = current_run.get()["shared"]["selected_label"]
    policy = await invoke("fixture", "preview", {"label": label})
    ${firstSchema ? 'return {"oldResult": policy["label"]}' : `reply = {"policyResult": ${invalidOutput ? '123' : 'policy["label"]'}, "dispatchPreviewFingerprint": policy["fingerprint"]}
    if value.get("stop") != "apply":
        return {**reply, "stage": "preview"}
    if value.get("dispatchPreviewFingerprint") != policy["fingerprint"]:
        return {**reply, "stage": "preview-required"}
    reason = value.get("riskAck", {}).get("reason")
    if policy["risky"] and not reason:
        return {**reply, "stage": "reason-required"}
    await invoke("fixture", "applyMock", {"reason": reason})
    return {**reply, "stage": "applied-mock"}`}
`)
}

function mockAdapter() {
  const calls = [], started = Promise.withResolvers(), resume = Promise.withResolvers()
  const preparing = Promise.withResolvers(), finishPreparation = Promise.withResolvers()
  return { calls, started: started.promise, resume: resume.resolve, preparing: preparing.promise, finishPreparation: finishPreparation.resolve,
    invoke: async (connection, operation, args) => {
    assert.equal(connection, 'fixture')
    calls.push({ operation, args })
    if (operation === 'applyMock') return { ok: true }
    assert.equal(operation, 'preview')
    if (args.label === '等待受理的旧请求') { preparing.resolve(); await finishPreparation.promise }
    if (args.label === '等待发布的旧请求') { started.resolve(); await resume.promise }
    return { label: args.label, fingerprint, risky: true }
  } }
}

test('草稿仅修改 Python 源码时提醒版本随实际候选变化', lfx, async t => {
  const { root, catalog, source } = await workspace(t)
  await writePythonPolicy(t, source)
  writeCompositions(catalog, { schema_version: '1.0', compositions: [{ id: compositionId, draft: pythonDraft }] }, readCompositions(catalog).revision)
  const registry = createRegistry()
  registry.openapi.set('fixture', { id: 'fixture', specUrl: 'http://127.0.0.1:1/fixture-spec' })
  registry.extension = { id: 'fixture-note-policy', sourceDigest: 'a'.repeat(64), lfxAdapter: mockAdapter().invoke }
  registry.contracts = { status: async () => new Map([['fixture', { state: 'spec_drift', drift: ['preview'] }]]) }
  const read = async () => (await contractUpdates(registry, root, catalog)).updates[0].consumers[0]
  const before = await read()
  assert.match(before.revision, /^[a-f0-9]{64}$/)
  const directoryRevision = readCompositions(catalog).revision
  await writeFile(source, (await readFile(source, 'utf8')) + '\n# 工作流源码修订\n')
  const after = await read()
  assert.deepEqual(after.impact, before.impact)
  assert.equal(readCompositions(catalog).revision, directoryRevision)
  assert.notEqual(after.revision, before.revision)
})

function actions(handler) {
  const success = async (endpoint, payload = {}) => {
    const result = await handler(endpoint, payload)
    assert.equal(result.ok, true, JSON.stringify(result.error))
    return result.value
  }
  const save = async (id, config) => {
    const state = await success('list')
    const key = state.compositions.some(entry => entry.id === id) ? 'compositionId' : 'newId'
    const saved = await success('saveCompositionDraft', { [key]: id, revision: state.revision, draft: config })
    return { compositionId: id, version: 'draft', revision: saved.revision }
  }
  const preview = async (selection, input) => {
    const result = await success('dryRunComposition', { ...selection, input })
    assert.match(result.candidateDigest, /^[a-f0-9]{64}$/)
    assert.match(result.candidateVersionId, /^[a-f0-9]{64}$/)
    return { ...selection, input, expectedCandidateDigest: result.candidateDigest,
      expectedVersionId: result.candidateVersionId, expectedImplementationDigest: result.version.implementationDigest }
  }
  const publish = async request => {
    const result = await success('publishComposition', request)
    assert.equal(result.publication.versionId, request.expectedVersionId)
    return result
  }
  return { success, save, preview, publish }
}

async function discover(client, name = toolName) {
  const tool = (await client.listTools()).tools.find(item => item.name === name)
  assert.ok(tool, `MCP 分组未发现 ${name}`)
  return tool
}

function call(client, args, tool, name = toolName) {
  return client.callTool({ name, arguments: args, ...(tool ? { _meta: { harness: tool._meta.harness } } : {}) }, { timeout: 60_000 })
}

function successfulReply(reply, tool) {
  assert.equal(reply.isError, false, JSON.stringify(reply.content))
  assert.deepEqual(reply.structuredContent, JSON.parse(reply.content[0].text))
  assert.equal(reply.structuredContent.version.versionId, tool._meta.harness.versionId)
  assert.equal(reply.structuredContent.version.contractDigest, tool._meta[contractMetaKey].digest)
  return reply.structuredContent.result
}

function publishedVersion(file, id = compositionId) {
  return readCompositions(file).catalog.compositions.find(entry => entry.id === id).publishedVersionId
}

async function rejectRetiredChild(t, root, { save }, handler, first, mock) {
  const parent = join(root, 'mcp/compositions/fixture-parent')
  await mkdir(join(parent, 'src'), { recursive: true })
  const str = { type: 'string' }
  const parentInput = objectSchema({ oldLabel: str, policyLabel: str }, [])
  const parentOutput = objectSchema({ oldResult: str })
  const output = node('HepChild', 'result', { output: true, composition_id: compositionId, version_id: first._meta.harness.versionId })
  const native = await renderNativeFlow(t, flow([node('HepInput', 'input'), output], [edge('input', 'result')]))
  native.metadata = { hep: { contract: { schemaVersion: 1, inputSchema: parentInput, outputSchema: parentOutput, responseMode: 'complete' } } }
  await writeFile(join(parent, 'flow.json'), JSON.stringify(native))
  const name = 'fixture_parent'
  const parentDraft = { ...draft, workflow: 'fixture-parent', toolName: name }
  const selection = await save('fixture-parent', parentDraft)
  const before = mock.calls.length
  const refused = await handler('dryRunComposition', { ...selection, input: { oldLabel: '子组合原参数' } })
  assert.equal(refused.ok, false)
  assert.match(refused.error.message, /未发布所选版本/)
  assert.equal(mock.calls.length, before)
}

test('真实 MCP 分组等待在途 Run 后更换当前发布，旧请求拒绝派发且原 Run 回执可读', lfx, async t => {
  const { root, catalog, source } = await workspace(t), mock = mockAdapter()
  await writePythonPolicy(t, source, { firstSchema: true })
  const { client, context, extension, handler } = await openGroup(t, root, mock.invoke, [toolName, 'fixture_parent'])
  const management = actions(handler)
  const { save, preview } = management
  await management.publish(await preview(await save(compositionId, pythonDraft), { oldLabel: '第一页' }))
  const first = await discover(client)
  assert.deepEqual(first.inputSchema.required, ['oldLabel'])
  assert.deepEqual(first._meta[contractMetaKey].outputSchema.required, ['oldResult'])
  const original = readCompositions(catalog).catalog.compositions[0].published
  const oldBundle = join(root, 'mcp/compositions', compositionId, 'versions', original.flowDigest, 'bundle.json')
  const inFlight = call(client, { oldLabel: '等待受理的旧请求' }, first)
  inFlight.catch(() => {})
  const revision = (await management.success('list')).revision
  const withdraw = { compositionId, revision }
  try {
    await Promise.race([mock.preparing, inFlight.then(value => assert.fail(JSON.stringify(value)))])
    const parallelDraft = await handler('saveCompositionDraft', { ...withdraw, draft: pythonDraft })
    assert.equal(parallelDraft.error.code, 'composition_published')
    const preparing = await handler('withdrawComposition', withdraw)
    assert.equal(preparing.error.code, 'composition_running')
    mock.finishPreparation()
    await Promise.race([mock.started, inFlight.then(value => assert.fail(JSON.stringify(value)))])
    const running = await handler('withdrawComposition', withdraw)
    assert.equal(running.ok, false)
    assert.equal(running.error.code, 'composition_running')
    assert.ok(existsSync(oldBundle))
    assert.equal(publishedVersion(catalog), first._meta.harness.versionId)
  } finally { mock.finishPreparation(); mock.resume() }
  const originalRun = successfulReply(await inFlight, first)
  assert.equal(originalRun.oldResult, '等待发布的旧请求')
  await management.success('withdrawComposition', withdraw)
  const withdrawn = readCompositions(catalog).catalog.compositions[0]
  assert.ok(withdrawn.draft)
  assert.equal(withdrawn.published, undefined)
  assert.equal(withdrawn.versions, undefined)
  assert.equal(existsSync(oldBundle), false)
  await writePythonPolicy(t, source)
  const selection = await save(compositionId, pythonDraft)
  const oldExample = await handler('publishComposition', { ...selection, input: { oldLabel: '旧例子' } })
  assert.equal(oldExample.ok, false)
  const stale = await preview(selection, { policyLabel: '新版示例' })
  await writePythonPolicy(t, source, { description: '已更新的测试输入' })
  const conflict = await handler('publishComposition', stale)
  assert.equal(conflict.error.code, 'conflict')
  const request = await preview(selection, { policyLabel: '新版示例' })
  const publishing = await Promise.all([handler('publishComposition', request), handler('publishComposition', request)])
  assert.equal(publishing.filter(result => result.ok).length, 1)
  assert.equal(publishing.find(result => result.ok).value.publication.versionId, request.expectedVersionId)
  assert.match(publishing.find(result => !result.ok).error.message, /目录已变化|正在保存/)
  assert.equal(context.platformMcp.compositionExtension, extension)
  assert.equal(extension.lfxAdapter, mock.invoke)
  assert.equal(extension.sourceDigest, 'a'.repeat(64))
  assert.equal(existsSync(oldBundle), false)
  assert.equal((await management.success('compositionRun', { run_id: originalRun.run_id })).version.versionId, first._meta.harness.versionId)
  assert.equal((await management.success('compositionArtifact', { run_id: originalRun.run_id, artifactId: 'report' })).body,
    `等待发布的旧请求:${originalRun.run_id}`)

  const second = await discover(client)
  assert.deepEqual(second.inputSchema.required, ['policyLabel'])
  assert.deepEqual(second.outputSchema, first.outputSchema)
  assert.ok(second.inputSchema.properties.dispatchPreviewFingerprint)
  assert.deepEqual(second.inputSchema.properties.riskAck.required, ['reason'])
  assert.ok(second._meta[contractMetaKey].outputSchema.properties.dispatchPreviewFingerprint)
  assert.notEqual(second._meta.harness.contractDigest, first._meta.harness.contractDigest)
  const before = mock.calls.length
  assert.equal((await call(client, { oldLabel: '显式旧版' }, first)).isError, true)
  assert.equal((await call(client, { oldLabel: '未固定的旧参数' })).isError, true)
  assert.equal((await call(client, { policyLabel: '新版参数调旧版' }, first)).isError, true)
  assert.equal(mock.calls.length, before)
  const result = successfulReply(await call(client, { policyLabel: '新版预览' }), second)
  assert.equal(result.dispatchPreviewFingerprint, fingerprint)
  assert.equal(result.stage, 'preview')
  const artifact = await management.success('compositionArtifact', { run_id: result.run_id, artifactId: 'report' })
  assert.equal(artifact.body, '新版预览:' + result.run_id)
  const apply = { policyLabel: '新版预览', stop: 'apply' }
  const mismatched = successfulReply(await call(client, { ...apply, dispatchPreviewFingerprint: 'fixture-stale' }, second), second)
  assert.equal(mismatched.stage, 'preview-required')
  const noReason = successfulReply(await call(client, { ...apply, dispatchPreviewFingerprint: fingerprint }, second), second)
  assert.equal(noReason.stage, 'reason-required')
  assert.equal((await call(client, { ...apply, dispatchPreviewFingerprint: fingerprint, riskAck: {} }, second)).isError, true)
  assert.equal(mock.calls.filter(item => item.operation === 'applyMock').length, 0)
  await rejectRetiredChild(t, root, management, handler, first, mock)

  const state = await management.success('list')
  const rollback = await handler('rollbackComposition', { compositionId, versionId: first._meta.harness.versionId,
    revision: state.revision, input: { oldLabel: '回退预检' } })
  assert.equal(rollback.ok, false)
  assert.equal(publishedVersion(catalog), second._meta.harness.versionId)

  extension.sourceDigest = 'b'.repeat(64)
  const callsBeforeDrift = mock.calls.length
  const rejected = await call(client, { policyLabel: '适配器更新前的发现' }, second)
  assert.equal(rejected.isError, true)
  assert.match(JSON.stringify(rejected.content), /固定组合实现已变化/)
  assert.equal(mock.calls.length, callsBeforeDrift)
  const refreshed = (await discover(client))._meta.harness
  assert.equal(refreshed.contractDigest, second._meta.harness.contractDigest)
  assert.notEqual(refreshed.expectedImplementationDigest, second._meta.harness.expectedImplementationDigest)
})

test('损坏的冻结版本在访问上游前拒绝，真实 LFX 输出不符时保留已发生请求', lfx, async t => {
  const { root, catalog, source } = await workspace(t), mock = mockAdapter()
  const { client, handler } = await openGroup(t, root, mock.invoke, [toolName, 'get_composition_run'])
  const { success, save, preview, publish } = actions(handler)
  const input = { policyLabel: '输出合同' }
  await writePythonPolicy(t, source, { invalidOutput: true })
  await publish(await preview(await save(compositionId, pythonDraft), input))
  const tool = await discover(client)
  const { flowDigest } = readCompositions(catalog).catalog.compositions[0].published
  const badOutput = await call(client, input, tool)
  assert.equal(badOutput.isError, true)
  assert.equal(badOutput.structuredContent.error.code, 'composition_output_invalid')
  assert.equal(badOutput.structuredContent.result.policyResult, 123)
  const query = { run_id: badOutput.structuredContent.result.run_id }
  await assert.rejects(call(client, query, undefined, 'get_composition_run'), /当前 MCP 范围/)
  const receipt = await success('compositionRun', query)
  assert.equal(receipt.status, 'failed')
  assert.equal(receipt.version.contractDigest, tool._meta.harness.contractDigest)
  assert.equal(receipt.version.flowDigest, flowDigest)
  assert.equal(mock.calls.length, 1)

  const bundle = join(root, 'mcp/compositions', compositionId, 'versions', flowDigest, 'bundle.json')
  const validBytes = await readFile(bundle, 'utf8')
  const changed = JSON.parse(validBytes)
  changed.contract.outputSchema = { type: 'object' }
  await writeFile(bundle, JSON.stringify(changed))
  const invoke = () => handler('callPublishedComposition', { ...tool._meta.harness, toolName, input })
  const mismatch = await invoke()
  assert.equal(mismatch.ok, false)
  assert.match(mismatch.error.message, /摘要/)
  const publicTools = (await client.listTools()).tools.map(item => item.name)
  assert.deepEqual(publicTools, [])
  await rm(bundle)
  const missing = await invoke()
  assert.equal(missing.ok, false)
  assert.match(missing.error.message, /缺失|ENOENT|未找到/)
  const withoutContract = JSON.parse(validBytes)
  delete withoutContract.contract
  const invalidDigest = lfxDigest(withoutContract)
  const invalidVersion = join(root, 'mcp/compositions', compositionId, 'versions', invalidDigest)
  await mkdir(invalidVersion)
  await writeFile(join(invalidVersion, 'bundle.json'), JSON.stringify(withoutContract))
  const state = readCompositions(catalog), entry = state.catalog.compositions[0]
  publishCompositionVersion(entry, { ...entry.published, flowDigest: invalidDigest })
  writeCompositions(catalog, state.catalog, state.revision)
  const empty = await handler('callPublishedComposition', { toolName, input })
  assert.equal(empty.ok, false)
  assert.match(empty.error.message, /合同/)
  assert.equal(mock.calls.length, 1)
})

test('纯 Python 旧包只有补录经原制品摘要核对的历史合同才可调用', lfx, async t => {
  const { root, catalog } = await workspace(t), mock = mockAdapter()
  const id = 'fixture-legacy', name = 'fixture_legacy', entry = { id }
  const { client, handler, extension } = await openGroup(t, root, mock.invoke, [name, 'get_composition_run', 'get_composition_details'])
  const { success } = actions(handler)
  const native = await renderNativeFlow(t, flow([node('HepInput', 'input', { output: true })], []))
  const bundle = { engine: 'lfx==1.13.1', flow: native, modules: {}, children: {} }
  const flowDigest = lfxDigest(bundle)
  const folder = join(root, 'mcp/compositions', id, 'versions', flowDigest)
  await mkdir(folder, { recursive: true })
  await writeFile(join(folder, 'bundle.json'), JSON.stringify(bundle))
  const schema = objectSchema({ label: { type: 'string' } })
  extension.workflows = { [id]: { inputSchema: schema, outputSchema: schema, connections: () => [], execute: () => assert.fail('不能回退到当前工厂') } }
  publishCompositionVersion(entry, { ...draft, toolName: name, workflow: id, flowDigest })
  const state = readCompositions(catalog)
  state.catalog.compositions.push(entry)
  writeCompositions(catalog, state.catalog, state.revision)
  const input = { label: '来自旧包的固定输入' }
  const undiscovered = await client.listTools()
  assert.deepEqual(undiscovered.tools, [])
  const missing = await handler('callPublishedComposition', { toolName: name, compositionId: id, versionId: entry.publishedVersionId, input })
  assert.equal(missing.ok, false)
  assert.match(missing.error.message, /缺少可核验的历史编排合同/)
  assert.equal(mock.calls.length, 0)

  const version = entry.versions[0]
  const contract = { schemaVersion: 1, inputSchema: schema, outputSchema: schema, responseMode: 'accepted' }
  version.legacyContract = { contract, contractDigest: compositionContractDigest(contract), sourceDigest: flowDigest }
  writeCompositions(catalog, state.catalog, readCompositions(catalog).revision)
  assert.equal(publishedVersion(catalog, id), entry.publishedVersionId)
  const restored = await discover(client, name)
  const accepted = successfulReply(await call(client, input, restored, name), restored)
  assert.equal(accepted.status, 'accepted')
  assert.equal(accepted.result, undefined)
  const query = { run_id: accepted.run_id }, signal = AbortSignal.timeout(30_000)
  await assert.rejects(call(client, { ...query, node_id: 'root' }, undefined, 'get_composition_details'), /当前 MCP 范围/)
  let run
  do {
    await delay(40, undefined, { signal })
    run = await success('compositionRun', query)
  } while (run.status === 'accepted' || run.status === 'running')
  assert.equal(run.status, 'completed', JSON.stringify(run.error))
  assert.equal(run.version.contractDigest, version.legacyContract.contractDigest)
  const details = await success('compositionDetails', { ...query, node_id: 'root' })
  assert.deepEqual(details.items, [input])
  assert.equal(mock.calls.length, 0)
})
