import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { build } from 'esbuild'
import { mcpImplementationFiles } from '../src/mcp/implementation-files.mts'
import { publishCompositionVersion, readCompositions, writeCompositions } from '../src/mcp/compositions.ts'
import { compositionContractDigest } from '../src/mcp/composition-contract.ts'
import { lfxDigest } from '../src/mcp/lfx-assets.ts'
import * as platformContext from '../src/plugins/context.ts'
import { temporaryDirectory } from '../../testkit/index.mts'
import { useFileMcpRegistries, writeMcpFixture } from '../../testkit/mcp.mts'

const program = fileURLToPath(new URL('../../../', import.meta.url))
const python = process.env.HEP_LFX_PYTHON
const compositionId = 'policy-change'
const toolName = 'policy_change'
const groupId = 'policy-response-acceptance'
const contractMetaKey = 'io.harness-platform/composition-contract'
const fingerprint = 'fixture-preview-v2'
const draft = { kind: 'workflow', engine: 'lfx', workflow: compositionId, toolName, title: '策略确认测试', description: '固定本地样例' }

async function openGroup(t, root, adapter, names) {
  const previous = process.env.HARNESS_ASSET_ROOT
  process.env.HARNESS_ASSET_ROOT = root
  t.after(() => { if (previous === undefined) delete process.env.HARNESS_ASSET_ROOT; else process.env.HARNESS_ASSET_ROOT = previous })

  const { managerSources } = await import('../build.mjs')
  const module = join(root, 'lib/manager.mjs')
  await symlink(join(program, 'platform/plugin/node_modules'), join(root, 'node_modules'), 'dir')
  const hash = createHash('sha256')
  for (const file of mcpImplementationFiles(program)) hash.update(file).update('\0').update(readFileSync(join(program, file)))
  await build({ entryPoints: [join(program, 'platform/plugin/src/mcp/platform-manager.ts')], outfile: module,
    bundle: true, platform: 'node', format: 'esm', packages: 'external', plugins: [managerSources],
    define: { __PLATFORM_MCP_IMPLEMENTATION_DIGEST__: JSON.stringify(hash.digest('hex')) } })
  const manager = await import(module)

  const isolatedProgram = useFileMcpRegistries(t)
  await mkdir(join(isolatedProgram, 'platform'))
  await symlink(join(program, 'platform/mcp'), join(isolatedProgram, 'platform/mcp'), 'dir')
  const token = '1'.repeat(64)
  const config = { servers: [], groups: [{ id: groupId, members: [{ serverId: 'platform-compositions', names }] }], sharedToken: token }
  writeMcpFixture(join(root, 'mcp/manager.json'), config)

  const routes = []
  const server = createServer((request, response) => {
    const path = new URL(request.url, 'http://localhost').pathname
    const route = routes.find(value => value.kind === 'exact' ? path === value.path : path.startsWith(value.path))
    if (!route) return response.writeHead(404).end()
    Promise.resolve(route.handler(request, response)).catch(() => response.destroy())
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) })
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
  return { client, context, extension, handler: context.platformMcp.compositionHandler }
}

let flowTemplates
function nativeFlow(kind = 'policy', child) {
  // 原生夹具由同一解释器生成，随各次发布分别固定。
  flowTemplates ??= JSON.parse(execFileSync(python, ['-c', `
import json
from flow_fixtures import node, custom, flow, edge
from hep_lfx import HepInput, HepChild
body = ' async def build(self)->Data:\\n  from hep_lfx import component\\n  return Data(data=await component("render",payload(self.value),self._id))\\n'
def fixture(output):
    return flow([node(HepInput,'input'),output],[edge('input','result')])
print(json.dumps({'policy': fixture(custom('result',body,output=True)),
    'parent': fixture(node(HepChild,'result',output=True,composition_id=${JSON.stringify(compositionId)},version_id='0'*64)),
    'legacy': flow([node(HepInput,'input',output=True)],[])}))
`], { cwd: join(program, 'platform/mcp/lfx'), encoding: 'utf8', timeout: 40_000 }))
  const flow = structuredClone(flowTemplates[kind])
  if (child) flow.data.nodes[1].data.node.template.version_id.value = child
  if (kind === 'legacy') return flow
  return { ...flow, metadata: { hep: { typescript: 'src/index.ts' } } }
}

async function workspace(t) {
  const root = temporaryDirectory(t, 'hep-composition-version-')
  const source = join(root, 'mcp/compositions', compositionId, 'src')
  const catalog = join(root, 'mcp/compositions.json')
  await mkdir(source, { recursive: true })
  await writeFile(join(source, '../flow.json'), JSON.stringify(nativeFlow()))
  await writeFile(catalog, JSON.stringify({ schema_version: '2.0', compositions: [] }))
  return { root, catalog, source: join(source, 'index.ts') }
}

function objectSchema(properties, required = Object.keys(properties)) {
  return { type: 'object', properties, required, additionalProperties: false }
}

function policyFixture(version, { description = '测试输入', invalidOutput = false } = {}) {
  const current = version === 2
  const label = current ? 'policyLabel' : 'oldLabel'
  const result = current ? 'policyResult' : 'oldResult'
  const str = { type: 'string', minLength: 1 }
  const input = objectSchema({ [label]: { ...str, description }, ...(current ? {
    stop: { type: 'string', enum: ['preview', 'apply'] },
    dispatchPreviewFingerprint: str, riskAck: objectSchema({ reason: str }),
  } : {}) }, [label])
  const output = objectSchema({ [result]: str, ...(current ? { stage: str, dispatchPreviewFingerprint: str } : {}) })
  return `export function create(invoke) { return {
    inputSchema: ${JSON.stringify(input)}, outputSchema: ${JSON.stringify(output)}, responseMode: 'complete',
    connections: () => [], components: { render: async (input, config, context) => {
      const policy = await invoke('fixture', 'preview', { label: input.${label} }, context.signal);
      ${!current ? 'return { oldResult: policy.label };' : `
      const reply = { ${result}: ${invalidOutput ? '123' : 'policy.label'}, dispatchPreviewFingerprint: policy.fingerprint };
      if (input.stop !== 'apply') return { ...reply, stage: 'preview' };
      if (input.dispatchPreviewFingerprint !== policy.fingerprint) return { ...reply, stage: 'preview-required' };
      if (policy.risky && !input.riskAck?.reason) return { ...reply, stage: 'reason-required' };
      await invoke('fixture', 'applyMock', { reason: input.riskAck?.reason }, context.signal);
      return { ...reply, stage: 'applied-mock' };`}
    } }
  } }`
}

function mockAdapter() {
  const calls = [], started = Promise.withResolvers(), resume = Promise.withResolvers()
  return { calls, started: started.promise, resume: resume.resolve, invoke: async (connection, operation, args) => {
    assert.equal(connection, 'fixture')
    calls.push({ operation, args })
    if (operation === 'applyMock') return { ok: true }
    assert.equal(operation, 'preview')
    if (args.label === '等待发布的旧请求') { started.resolve(); await resume.promise }
    return { label: args.label, fingerprint, risky: true }
  } }
}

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

const lfx = { skip: !python || !existsSync(python) ? '请通过统一入口准备 LFX Runtime' : false, timeout: 180_000 }

async function verifyFixedChild(root, client, { save, preview, publish }, first, mock) {
  const parent = join(root, 'mcp/compositions/fixture-parent')
  await mkdir(join(parent, 'src'), { recursive: true })
  await writeFile(join(parent, 'flow.json'), JSON.stringify(nativeFlow('parent', first._meta.harness.versionId)))
  const str = { type: 'string' }
  const parentInput = objectSchema({ oldLabel: str, policyLabel: str }, [])
  const parentOutput = objectSchema({ oldResult: str })
  await writeFile(join(parent, 'src/index.ts'), `export function create() { return {
    inputSchema: ${JSON.stringify(parentInput)}, outputSchema: ${JSON.stringify(parentOutput)}, responseMode: 'complete', connections: () => [],
  } }`)
  const name = 'fixture_parent'
  const selection = await save('fixture-parent', { ...draft, workflow: 'fixture-parent', toolName: name })
  await publish(await preview(selection, { oldLabel: '子组合原参数' }))
  const tool = await discover(client, name)
  assert.equal(successfulReply(await call(client, { oldLabel: '子组合原参数' }, tool, name), tool).oldResult, '子组合原参数')
  const before = mock.calls.length
  const rejected = await call(client, { policyLabel: '父组合允许但冻结子组合拒绝' }, tool, name)
  assert.equal(rejected.isError, true)
  assert.match(JSON.stringify(rejected.content), /输入/)
  assert.equal(mock.calls.length, before)
}

test('真实 MCP 分组同进程发布输入输出合同，固定历史及在途请求继续执行原 LFX 版本', lfx, async t => {
  const { root, catalog, source } = await workspace(t), mock = mockAdapter()
  const { client, context, extension, handler } = await openGroup(t, root, mock.invoke, [toolName, 'fixture_parent'])
  const management = actions(handler)
  const { save, preview, publish } = management
  await writeFile(source, policyFixture(1))
  await publish(await preview(await save(compositionId, draft), { oldLabel: '第一页' }))
  const first = await discover(client)
  assert.deepEqual(first.inputSchema.required, ['oldLabel'])
  assert.deepEqual(first._meta[contractMetaKey].outputSchema.required, ['oldResult'])
  const inFlight = call(client, { oldLabel: '等待发布的旧请求' }, first)
  inFlight.catch(() => {})
  try {
    await Promise.race([mock.started, inFlight.then(value => assert.fail(JSON.stringify(value)))])
    await writeFile(source, policyFixture(2))
    const selection = await save(compositionId, draft)
    const oldExample = await handler('publishComposition', { ...selection, input: { oldLabel: '旧例子' } })
    assert.equal(oldExample.ok, false)
    assert.equal(publishedVersion(catalog), first._meta.harness.versionId)
    const stale = await preview(selection, { policyLabel: '新版示例' })
    await writeFile(source, policyFixture(2, { description: '已更新的测试输入' }))
    const conflict = await handler('publishComposition', stale)
    assert.equal(conflict.error.code, 'conflict')
    assert.equal(publishedVersion(catalog), first._meta.harness.versionId)
    const request = await preview(selection, { policyLabel: '新版示例' })
    const publishing = await Promise.all([handler('publishComposition', request), handler('publishComposition', request)])
    assert.equal(publishing.filter(result => result.ok).length, 1)
    assert.equal(publishing.find(result => result.ok).value.publication.versionId, request.expectedVersionId)
    assert.match(publishing.find(result => !result.ok).error.message, /目录已变化|正在保存/)
    assert.equal(context.platformMcp.compositionExtension, extension)
    assert.equal(extension.lfxAdapter, mock.invoke)
    assert.equal(extension.sourceDigest, 'a'.repeat(64))
  } finally { mock.resume() }

  const second = await discover(client)
  assert.deepEqual(second.inputSchema.required, ['policyLabel'])
  assert.deepEqual(second.outputSchema, first.outputSchema)
  assert.ok(second.inputSchema.properties.dispatchPreviewFingerprint)
  assert.deepEqual(second.inputSchema.properties.riskAck.required, ['reason'])
  assert.ok(second._meta[contractMetaKey].outputSchema.properties.dispatchPreviewFingerprint)
  assert.notEqual(second._meta.harness.contractDigest, first._meta.harness.contractDigest)
  assert.equal(successfulReply(await inFlight, first).oldResult, '等待发布的旧请求')
  assert.equal(successfulReply(await call(client, { oldLabel: '显式旧版' }, first), first).oldResult, '显式旧版')
  const before = mock.calls.length
  assert.equal((await call(client, { oldLabel: '未固定的旧参数' })).isError, true)
  assert.equal((await call(client, { policyLabel: '新版参数调旧版' }, first)).isError, true)
  assert.equal(mock.calls.length, before)
  const result = successfulReply(await call(client, { policyLabel: '新版预览' }), second)
  assert.equal(result.dispatchPreviewFingerprint, fingerprint)
  assert.equal(result.stage, 'preview')
  const apply = { policyLabel: '新版预览', stop: 'apply' }
  const mismatched = successfulReply(await call(client, { ...apply, dispatchPreviewFingerprint: 'fixture-stale' }, second), second)
  assert.equal(mismatched.stage, 'preview-required')
  const noReason = successfulReply(await call(client, { ...apply, dispatchPreviewFingerprint: fingerprint }, second), second)
  assert.equal(noReason.stage, 'reason-required')
  assert.equal((await call(client, { ...apply, dispatchPreviewFingerprint: fingerprint, riskAck: {} }, second)).isError, true)
  assert.equal(mock.calls.filter(item => item.operation === 'applyMock').length, 0)
  await verifyFixedChild(root, client, management, first, mock)

  const state = await management.success('list')
  await management.success('rollbackComposition', { compositionId, versionId: first._meta.harness.versionId,
    revision: state.revision, input: { oldLabel: '回退预检' } })
  assert.deepEqual((await discover(client))._meta.harness, first._meta.harness)
  assert.equal(publishedVersion(catalog), first._meta.harness.versionId)

  extension.sourceDigest = 'b'.repeat(64)
  const callsBeforeDrift = mock.calls.length
  const rejected = await call(client, { oldLabel: '适配器更新前的发现' }, first)
  assert.equal(rejected.isError, true)
  assert.match(JSON.stringify(rejected.content), /固定组合实现已变化/)
  assert.equal(mock.calls.length, callsBeforeDrift)
  const refreshed = (await discover(client))._meta.harness
  assert.equal(refreshed.contractDigest, first._meta.harness.contractDigest)
  assert.notEqual(refreshed.expectedImplementationDigest, first._meta.harness.expectedImplementationDigest)
})

test('损坏的冻结版本在访问上游前拒绝，真实 LFX 输出不符时保留已发生请求', lfx, async t => {
  const { root, catalog, source } = await workspace(t), mock = mockAdapter()
  const { client, handler } = await openGroup(t, root, mock.invoke, [toolName, 'get_composition_run'])
  const { save, preview, publish } = actions(handler)
  const input = { policyLabel: '输出合同' }
  await writeFile(source, policyFixture(2, { invalidOutput: true }))
  await publish(await preview(await save(compositionId, draft), input))
  const tool = await discover(client)
  const { flowDigest } = readCompositions(catalog).catalog.compositions[0].published
  const badOutput = await call(client, input, tool)
  assert.equal(badOutput.isError, true)
  assert.equal(badOutput.structuredContent.error.code, 'composition_output_invalid')
  assert.equal(badOutput.structuredContent.result.policyResult, 123)
  const receipt = await call(client, { run_id: badOutput.structuredContent.result.run_id }, undefined, 'get_composition_run')
  assert.equal(receipt.structuredContent.result.status, 'failed')
  assert.equal(receipt.structuredContent.result.version.contractDigest, tool._meta.harness.contractDigest)
  assert.equal(receipt.structuredContent.result.version.flowDigest, flowDigest)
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
  assert.equal(publicTools.includes(toolName), false)
  assert.ok(publicTools.includes('get_composition_run'))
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
  const bundle = { engine: 'lfx==1.13.1', flow: nativeFlow('legacy'), modules: {}, children: {} }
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
  assert.equal(undiscovered.tools.some(tool => tool.name === name), false)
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
  let run
  do {
    await delay(40, undefined, { signal })
    run = (await call(client, query, undefined, 'get_composition_run')).structuredContent.result
  } while (run.status === 'accepted' || run.status === 'running')
  assert.equal(run.status, 'completed', JSON.stringify(run.error))
  assert.equal(run.version.contractDigest, version.legacyContract.contractDigest)
  const details = await call(client, { ...query, node_id: 'root' }, undefined, 'get_composition_details')
  assert.deepEqual(details.structuredContent.result.items, [input])
  assert.equal(mock.calls.length, 0)
})
