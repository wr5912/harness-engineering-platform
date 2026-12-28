import assert from 'node:assert/strict'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { createCompositionReader } from '../../../packages/host/hep-mcp/contracts/composition-catalog.ts'
import { createHash } from 'node:crypto'
import { chmodSync, cpSync, mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import test from 'node:test'
import { validateLfxFlow } from '@harness-engineering-platform/hep-mcp/lfx-bundle'
import { freezeLfxBundle, loadDraftLfxBundle } from '../../../packages/host/hep-mcp/src/lfx-authoring.ts'
import { lfxCanvas, lfxDependencies, loadLfxBundle, persistLfxBundle } from '../../../packages/host/hep-mcp/src/lfx-assets.ts'
import { verifyFrozenLfxSources } from '@harness-engineering-platform/hep-mcp/lfx-frozen-assets'
import { lfxDigest } from '@harness-engineering-platform/hep-mcp/lfx-bundle-digest'
import { api, prepare } from '@harness-engineering-platform/hep-mcp/workflow-action'
import { workflowImports } from '@harness-engineering-platform/hep-mcp/workflow-imports'
import { assertPublishedDependencies, compositionReferences, compositionVersionId, publishCompositionVersion, readCompositions, writeCompositions } from '../../../packages/host/hep-mcp/contracts/composition-catalog.ts'
import { compositionConfig } from '../../../packages/host/hep-mcp/contracts/composition-config.ts'
import { compositionInputSchema, compositionWorkflow } from '../../../packages/host/hep-mcp/contracts/composition-definition.ts'
import { prepareCompositionCandidate, resolveComposition } from '../../../packages/host/hep-mcp/src/composition-version.ts'
import { callBoundDraftComposition } from '../../../packages/host/hep-mcp/src/composition-drafts.ts'
import { saveDraftBinding, withDraftInstance } from '@harness-engineering-platform/hep-mcp/draft-bindings'
import { executableCatalog } from '../../../packages/host/hep-mcp/src/composition-availability.ts'
import { graphLayout } from '../../../packages/client/hep-platform-client/src/mcp/graph-layout.ts'
import { lfxWorkflow } from '../../../packages/host/hep-mcp/src/lfx-runtime.ts'
import { existsSync } from 'node:fs'
import { execFileSync, spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { ASSET_ALERTS_IMPORT, businessModule, DIAGNOSTIC_PROPOSAL_PROMPT_IMPORT, REPORT_ADVICE_IMPORT, REPORT_DOCUMENT_IMPORT } from '@harness-engineering-platform/hep-assets/business-module'
import { exportFrozenCompositionSource } from '../../../packages/tooling/hep-deploy/frozen-compositions.mts'
import { custom, edge, flow as nativeFlow, node as nativeNode, renderNativeFlow } from '../../../packages/host/hep-mcp/tests/lfx/native-engine.mts'

const program = fileURLToPath(new URL('../../../', import.meta.url))
const python = process.env.HEP_LFX_PYTHON
const contract = { schemaVersion: 1, inputSchema: { type: 'object' }, outputSchema: { type: 'object' }, responseMode: 'accepted' }

const node = (id, output = false) => ({ id, position: { x: 30, y: 100 }, data: { id, type: 'TestComponent', node: { display_name: id, is_output: output, outputs: [{ name: 'result', display_name: '结果' }], template: { code: { value: 'raise RuntimeError("静态读取禁止执行")' }, value: {} } } } })
const flow = () => ({ metadata: { hep: { contract } }, data: { nodes: [node('input'), node('result', true)], edges: [{ source: 'input', target: 'result', data: { sourceHandle: { id: 'input', name: 'result' }, targetHandle: { id: 'result', fieldName: 'value' } } }] } })
function workspace(t) {
  const root = mkdtempSync(join(tmpdir(), 'hep-lfx-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}
function save(root, id, native) {
  const dir = join(root, 'mcp/compositions', id)
  mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, 'flow.json'), JSON.stringify(native))
}
const config = id => compositionConfig({ kind: 'workflow', workflow: id, engine: 'lfx', toolName: id, title: id, description: '', connections: { master: 'master' } })

test('数据扩展仅登记所属目录中的具名 TypeScript 文件', t => {
  const root = workspace(t), own = join(root, 'mcp/compositions/leaf')
  const entry = 'mcp/extensions/fixture/build.mjs', name = '@harness-platform/mcp/fixture-adapter'
  const extension = join(root, dirname(entry)), source = join(extension, 'src')
  const declaration = join(extension, 'workflow-imports.json'), workspaceFile = join(root, 'workspace.json')
  const declare = aliases => writeFileSync(declaration, JSON.stringify({ schemaVersion: 1, source: 'src', aliases }))
  const register = extensions => writeFileSync(workspaceFile, JSON.stringify({ extensions }))
  mkdirSync(source, { recursive: true })
  writeFileSync(join(root, entry), '')
  writeFileSync(join(source, 'adapter.ts'), 'export const fixture = true')
  writeFileSync(join(source, 'private.ts'), 'export const privateFixture = true')
  declare({ [name]: 'adapter.ts' })
  register([])
  assert.equal(workflowImports(program, root).aliases[name], undefined)
  register([{ path: 'mcp', entry }])
  const current = workflowImports(program, root)
  assert.equal(current.aliases[name], join(source, 'adapter.ts'))
  assert.ok(current.permits(join(source, 'adapter.ts'), own, true))
  assert.equal(current.permits(join(source, 'adapter.ts'), own), false)
  assert.equal(current.permits(join(source, 'private.ts'), own, true), false)

  declare({ '@harness-platform/mcp/action-api': 'adapter.ts' })
  assert.throws(() => workflowImports(program, root), /别名无效或重复/)
  declare({ [name]: '../build.mjs' })
  assert.throws(() => workflowImports(program, root), /规范的相对路径/)
  symlinkSync(join(source, 'private.ts'), join(source, 'redirect.ts'))
  declare({ [name]: 'redirect.ts' })
  assert.throws(() => workflowImports(program, root), /所属目录中的 TypeScript 文件/)
  register([{ path: 'extensions/other', entry }])
  assert.throws(() => workflowImports(program, root), /登记源码所属目录/)
})

test('工作流调用按冻结连接派发，仅重试瞬时读取故障', async () => {
  const signal = new AbortController().signal, calls = []
  const soc = Object.assign(async (...args) => {
    calls.push(args)
    if (calls.length < 3) throw new Error('上游 503')
    return { items: ['fixture'] }
  }, { fingerprint: id => `fixture-${id}` })
  const config = { connections: { inventory: 'fixture' } }
  const context = { signal, shared: prepare(soc, {}, config), call: run => run() }
  const call = api(soc, config, context)
  await assert.rejects(call('inventory', 'save_fixture', {}), /上游 503/)
  assert.equal(calls.length, 1)
  assert.deepEqual(await call('inventory', 'list_fixture', { page: 1 }, true), { items: ['fixture'] })
  assert.deepEqual(calls.slice(1), Array.from({ length: 2 }, () => ['fixture', 'list_fixture', { page: 1 }, signal, 'fixture-fixture']))
})

test('TS 草稿在预检和冻结时均被拒绝，现行冻结制品可读回', t => {
  const root = workspace(t), id = 'workflow-action', native = flow()
  native.metadata.hep.typescript = 'src/index.ts'
  save(root, id, native)
  const bundle = { engine: 'lfx==1.13.1', flow: native, modules: {}, children: {},
    typescript: 'export const create = () => ({ inputSchema: { type: "object" } })' }
  const digest = persistLfxBundle(root, id, bundle)
  assert.throws(() => loadDraftLfxBundle(root, id, config(id)), /必须使用 Python/)
  assert.throws(() => freezeLfxBundle(root, id, config(id)), /必须使用 Python/)
  assert.deepEqual(loadLfxBundle(root, id, { ...config(id), flowDigest: digest }), bundle)
})

test('静态读取保留原生节点、端口和位置，画布仅按连接关系布局，不执行组件代码', t => {
  const root = workspace(t), native = flow(); native.data.nodes[0].data.type = 'HepInput'; save(root, 'leaf', native)
  const bundle = loadLfxBundle(root, 'leaf', config('leaf')), canvas = lfxCanvas(bundle.flow)
  assert.deepEqual(canvas.native, native)
  assert.deepEqual(canvas.nodes[1].position, native.data.nodes[1].position)
  assert.equal(canvas.nodes[0].role, 'input'); assert.equal(canvas.nodes[1].role, 'output')
  const layout = graphLayout(canvas)
  assert(layout.positions.get('result').y > layout.positions.get('input').y)
  assert.deepEqual(canvas.edges[0].data, native.data.edges[0].data)
  const bad = structuredClone(native); bad.data.edges[0].data.sourceHandle.name = 'missing'
  assert.throws(() => validateLfxFlow(bad), /端口/)
  bad.data.edges = []; bad.data.nodes[1].data.node.is_output = false
  assert.throws(() => validateLfxFlow(bad), /至少一个结果节点/)
  native.data.nodes.push(node('branch-result', true))
  assert.doesNotThrow(() => validateLfxFlow(native))
})

test('条件重复或缺失的 go/stop 标签采用继续/返回，保留明确标签与原生端口', () => {
  const native = flow(), source = native.data.nodes[0].data.node
  source.metadata = { kind: 'condition' }
  source.outputs = [{ name: 'go', display_name: '是否继续？' }, { name: 'stop', display_name: '是否继续？' }]
  native.data.edges = ['go', 'stop'].map(name => ({ ...native.data.edges[0], data: { sourceHandle: { id: 'input', name }, targetHandle: { id: 'result', fieldName: 'value' } } }))
  const before = structuredClone(native), canvas = lfxCanvas(native)
  assert.deepEqual(canvas.edges.map(edge => edge.label), ['继续', '返回'])
  assert.deepEqual(canvas.edges.map(edge => edge.data), native.data.edges.map(edge => edge.data))
  assert.deepEqual(native, before)
  source.outputs[0].display_name = '已批准'; source.outputs[1].display_name = '等待审批'
  assert.deepEqual(lfxCanvas(native).edges.map(edge => edge.label), ['已批准', '等待审批'])
  source.outputs.forEach(output => { delete output.display_name })
  assert.deepEqual(lfxCanvas(native).edges.map(edge => edge.label), ['继续', '返回'])
})

test('静态校验拒绝根及嵌套批次被官方参数装载器忽略的常量', () => {
  const batch = id => {
    const value = node(id, true)
    value.data.type = 'HepBatch'
    Object.assign(value.data.node.template, { body: { show: true, value: flow() }, items_key: { show: true, value: 'items' }, concurrency: { show: true, value: 4 } })
    return value
  }
  const native = { data: { nodes: [batch('outer')], edges: [] } }
  native.data.nodes[0].data.node.template.body.value.data.nodes.push(batch('inner'))
  assert.doesNotThrow(() => validateLfxFlow(native))
  const defaults = structuredClone(native)
  delete defaults.data.nodes[0].data.node.template.items_key
  delete defaults.data.nodes[0].data.node.template.concurrency
  assert.doesNotThrow(() => validateLfxFlow(defaults))
  for (const id of ['outer', 'inner']) for (const name of ['body', 'items_key', 'concurrency']) for (const invalid of ['hidden', 'missing']) {
    const bad = structuredClone(native)
    const outer = bad.data.nodes[0], target = id === 'outer' ? outer : outer.data.node.template.body.value.data.nodes.at(-1)
    if (invalid === 'hidden') delete target.data.node.template[name].show
    else delete target.data.node.template[name].value
    assert.throws(() => validateLfxFlow(bad), new RegExp(`${id}.*${name}.*show:true`))
  }
})

test('发布快照冻结源码；修改草稿不会改变旧版本，重新冻结采用当前草稿', t => {
  const root = workspace(t), native = flow(), source = join(root, 'mcp/compositions/leaf/src/revision.py')
  mkdirSync(dirname(source), { recursive: true })
  writeFileSync(source, 'revision = "version-one"')
  native.metadata.hep.modules = { revision: 'src/revision.py' }; save(root, 'leaf', native)
  const first = freezeLfxBundle(root, 'leaf', config('leaf')), published = { ...config('leaf'), flowDigest: first }
  writeFileSync(source, 'revision = "version-two"'); native.data.nodes[0].position.x = 900; save(root, 'leaf', native)
  assert.match(loadLfxBundle(root, 'leaf', published).modules.revision, /version-one/)
  const draft = loadDraftLfxBundle(root, 'leaf', published)
  assert.match(draft.modules.revision, /version-two/)
  assert.ok(!existsSync(join(root, 'mcp/compositions/leaf/versions', lfxDigest(draft))))
  const second = freezeLfxBundle(root, 'leaf', published)
  assert.notEqual(second, first); assert.equal(second, lfxDigest(draft))
  assert.match(loadLfxBundle(root, 'leaf', { ...published, flowDigest: second }).modules.revision, /version-two/)
  const file = join(root, 'mcp/compositions/leaf/versions', first, 'bundle.json')
  writeFileSync(file, readFileSync(file, 'utf8').replace('version-one', 'version-tampered'))
  assert.throws(() => loadLfxBundle(root, 'leaf', published), /摘要/)
})

test('冻结源锁由正式 LFX 装载、同摘要冻结和恢复核对共同验证', async t => {
  const root = workspace(t), id = 'leaf', native = flow()
  const file = join(root, 'mcp/compositions', id, 'src/payload.py')
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, 'fixture = ' + JSON.stringify('x'.repeat(1024 * 1024)))
  native.metadata.hep.modules = { payload: 'src/payload.py' }
  save(root, id, native)
  const draft = config(id), digest = freezeLfxBundle(root, id, draft), entry = { id }
  publishCompositionVersion(entry, { ...draft, flowDigest: digest })
  const catalogFile = join(root, 'mcp/compositions.json')
  const saveCatalog = () => writeFileSync(catalogFile, JSON.stringify({ schema_version: '1.0', compositions: [entry] }))
  saveCatalog()
  const publication = exportFrozenCompositionSource(root, id)
  const original = join(root, 'mcp/compositions', id, 'versions', digest, 'bundle.json')
  const bytes = readFileSync(original)
  rmSync(original)
  const workflow = lfxWorkflow(root, id, { sourceDigest: 'fixed', inputSchema: {}, connections: () => [] },
    () => { throw new Error('隔离夹具不调用上游') })
  assert.equal(workflow.native.digest(entry.published), digest)
  assert.deepEqual((await workflow.structure(entry.published)).native, native)
  assert.deepEqual((await workflow.prepare({}, entry.published, new AbortController().signal)).lfxBundle.flow, native)
  assert.equal(workflow.native.freeze(draft), digest)
  assert.equal(existsSync(original), false)
  assert.equal(verifyFrozenLfxSources(root), 1)

  chmodSync(publication.object, 0o600)
  writeFileSync(publication.object, Buffer.concat([bytes, Buffer.from('\n')]))
  assert.throws(() => workflow.native.digest(entry.published), /源制品缺失或字节摘要不符/)
  assert.throws(() => workflow.native.freeze(draft), /源制品缺失或字节摘要不符/)
  rmSync(publication.object)
  writeFileSync(original, bytes)
  assert.throws(() => workflow.native.digest(entry.published), /源制品缺失或字节摘要不符/)
  rmSync(original)
  writeFileSync(publication.object, bytes, { mode: 0o400 })
  const lock = JSON.parse(readFileSync(publication.lock, 'utf8'))
  const incompatible = JSON.parse(bytes.toString('utf8'))
  incompatible.flow.data.nodes[0].position.x++
  const incompatibleBytes = Buffer.from(JSON.stringify(incompatible))
  const incompatibleDigest = createHash('sha256').update(incompatibleBytes).digest('hex')
  const incompatibleObject = join(publication.object, '..', incompatibleDigest + '.json')
  writeFileSync(incompatibleObject, incompatibleBytes, { mode: 0o400 })
  writeFileSync(publication.lock, JSON.stringify({ ...lock,
    asset: { ...lock.asset, sha256: incompatibleDigest, bytes: incompatibleBytes.length } }))
  assert.throws(() => workflow.native.digest(entry.published), /LFX 流程内容与发布摘要不一致/)
  lock.asset.publishedVersionId = '0'.repeat(64)
  writeFileSync(publication.lock, JSON.stringify(lock))
  assert.throws(() => workflow.native.digest(entry.published), /锁与数据版本不符/)
  lock.asset.publishedVersionId = entry.publishedVersionId
  writeFileSync(publication.lock, JSON.stringify(lock))
  writeFileSync(file, 'fixture = "新的固定输入"')
  const revised = workflow.native.freeze(draft)
  publishCompositionVersion(entry, { ...draft, flowDigest: revised })
  saveCatalog()
  assert.notEqual(revised, digest)
  assert.equal(workflow.native.digest(entry.published), revised)
})

test('原生固定子编排参与发布、下架和删除依赖检查，父绑定可包含子绑定的超集', t => {
  const root = workspace(t), child = { id: 'leaf' }, childFlow = flow()
  childFlow.metadata.hep.modules = { own: 'src/own.py' }
  const childBundle = { schemaVersion: 2, contract, engine: 'lfx==1.13.1', flow: childFlow, modules: { own: 'value = 1' }, children: {} }
  const childDigest = lfxDigest(childBundle), bytes = JSON.stringify(childBundle) + '\n'
  const fixed = join(root, 'mcp/compositions/leaf/versions', childDigest, 'bundle.json')
  mkdirSync(dirname(fixed), { recursive: true }); writeFileSync(fixed, bytes)
  publishCompositionVersion(child, { ...config('leaf'), flowDigest: childDigest })
  const native = flow(); native.data.nodes[1].data.type = 'HepChild'
  Object.assign(native.data.nodes[1].data.node.template, { composition_id: { value: 'leaf' }, version_id: { value: child.publishedVersionId } })
  save(root, 'parent', native)
  const parent = { ...config('parent'), connections: { master: 'master', admin: 'admin' } }, catalog = { schema_version: '1.0', compositions: [child, { id: 'parent', draft: parent }] }
  writeFileSync(join(root, 'mcp/compositions.json'), JSON.stringify(catalog))
  assert.deepEqual(loadLfxBundle(root, 'leaf', child.published), childBundle)
  const frozen = freezeLfxBundle(root, 'parent', parent)
  assert.deepEqual(Object.values(loadLfxBundle(root, 'parent', { ...parent, flowDigest: frozen }).children), [childBundle])
  assert.equal(readFileSync(fixed, 'utf8'), bytes)
  const dependencies = value => lfxDependencies(root, value)
  assertPublishedDependencies(catalog, parent, new Set(), dependencies)
  assert.deepEqual(compositionReferences(catalog, 'leaf', false, dependencies), [{ id: 'parent', title: 'parent' }])
  assert.throws(() => loadLfxBundle(root, 'parent', { ...parent, connections: { master: 'wrong' } }, catalog), /连接绑定/)
  delete child.published
  assert.throws(() => assertPublishedDependencies(catalog, parent, new Set(), dependencies), /下架/)
  assert.throws(() => loadLfxBundle(root, 'parent', parent, catalog), /未发布所选版本/)
})

test('LFX 草稿拒绝失效的 Python 模块路径和批次内的模块声明', t => {
  const root = workspace(t), native = flow()
  const source = join(root, 'mcp/compositions/leaf/src')
  mkdirSync(source, { recursive: true })
  writeFileSync(join(source, 'own.py'), 'value = 1')
  const draft = config('leaf')
  for (const modules of [{ code: 'compositions/leaf/src/own.py' }, { code: 'missing.py' }, [], '', false, 0, null]) {
    native.metadata = { hep: { modules } }
    save(root, 'leaf', native)
    assert.throws(() => loadDraftLfxBundle(root, 'leaf', draft), /Python 模块|ENOENT/)
    assert.throws(() => freezeLfxBundle(root, 'leaf', draft), /Python 模块|ENOENT/)
  }
  const body = flow(), batch = node('batch', true)
  body.metadata = { hep: { modules: { code: 'missing.py' } } }
  batch.data.type = 'HepBatch'
  batch.data.node.template.body = { show: true, value: body }
  save(root, 'leaf', { metadata: { hep: { contract } }, data: { nodes: [batch], edges: [] } })
  assert.throws(() => freezeLfxBundle(root, 'leaf', draft), /共用 Python 模块/)
  assert.equal(existsSync(join(root, 'mcp/compositions/leaf/versions')), false)
  native.metadata = { hep: { contract, modules: {} } }
  save(root, 'leaf', native)
  assert.deepEqual(loadDraftLfxBundle(root, 'leaf', draft).modules, {})
})

test('Python 草稿冻结登记源码及合同，并拒绝未登记的模块引用', { skip: !python }, t => {
  const root = workspace(t), native = flow(), draft = config('leaf')
  const own = join(root, 'mcp/compositions/leaf/src'), shared = join(root, 'mcp/shared')
  mkdirSync(own, { recursive: true })
  mkdirSync(shared)
  const schema = { type: 'object', properties: {} }
  const contract = { schemaVersion: 1, inputSchema: schema, outputSchema: schema, responseMode: 'accepted' }
  native.metadata = { hep: { contract, modules: { own: 'src/own.py', common: '@mcp/shared/common.py' } } }
  save(root, 'leaf', native)
  const source = 'from hep_lfx import business\nvalue = business("common").value\n'
  writeFileSync(join(own, 'own.py'), source)
  writeFileSync(join(shared, 'common.py'), 'value = 1\nraise RuntimeError("静态检查禁止执行")\n')
  const digest = freezeLfxBundle(root, 'leaf', draft)
  const frozen = loadLfxBundle(root, 'leaf', { ...draft, flowDigest: digest })
  assert.equal(frozen.schemaVersion, 2)
  assert.deepEqual(frozen.contract, contract)
  assert.equal(frozen.modules.own, source)
  assert.match(frozen.modules.common, /value = 1/)
  assert.equal(frozen.typescript, undefined)
  writeFileSync(join(own, 'own.py'), source.replace('"common"', '"missing"'))
  assert.throws(() => freezeLfxBundle(root, 'leaf', draft), /未登记的 Python 业务模块 missing/)
  assert.deepEqual(loadLfxBundle(root, 'leaf', { ...draft, flowDigest: digest }), frozen)
  writeFileSync(join(own, 'own.py'), 'from hep_lfx import component as dispatch\n')
  assert.throws(() => freezeLfxBundle(root, 'leaf', draft), /不能调用 TypeScript 组件/)
  symlinkSync(join(shared, 'common.py'), join(own, 'redirect.py'))
  native.metadata.hep.modules.own = 'src/redirect.py'
  save(root, 'leaf', native)
  assert.throws(() => freezeLfxBundle(root, 'leaf', draft), /符号链接/)
})

test('候选从当前 Python 源码读取合同，现行指针仍读取当前冻结合同', async t => {
  const root = workspace(t), native = flow(), id = 'candidate'
  const change = key => {
    native.metadata.hep.contract = { ...contract, inputSchema: { type: 'object', required: [key] } }
    save(root, id, native)
  }
  change('previous')
  const fixed = { ...config(id), flowDigest: freezeLfxBundle(root, id, config(id)) }
  const entry = { id }
  publishCompositionVersion(entry, fixed)
  const catalog = { schema_version: '1.0', compositions: [entry] }
  const adapter = { lfxAdapter: async () => assert.fail('冻结合同不访问上游') }
  change('current')
  const candidate = await resolveComposition(root, fixed, catalog, adapter, { candidate: true })
  const current = await resolveComposition(root, fixed, catalog, adapter, { published: true })
  assert.notEqual(candidate.config.flowDigest, fixed.flowDigest)
  assert.deepEqual(candidate.contract.inputSchema.required, ['current'])
  assert.deepEqual(current.contract.inputSchema.required, ['previous'])
})

test('联调草稿只留摘要，Python 源码变化时原绑定无法调用旧包', async t => {
  const root = workspace(t), id = 'draft-fixture', native = flow(), draft = config(id)
  const source = join(root, 'mcp/compositions', id, 'src/value.py')
  mkdirSync(dirname(source), { recursive: true })
  writeFileSync(source, 'value = 1\n')
  native.metadata.hep.modules = { choice: 'src/value.py' }
  save(root, id, native)
  const catalog = { schema_version: '1.0', compositions: [{ id, draft }] }
  const compositionsFile = join(root, 'mcp/compositions.json')
  writeFileSync(compositionsFile, JSON.stringify(catalog))
  const extension = { lfxAdapter: async () => assert.fail('已失效的联调绑定不调用上游') }
  const bound = await resolveComposition(root, draft, catalog, extension, { candidate: true })
  const instance = { instanceId: 'test-draft', sourceDigest: 'test-source' }
  const reference = { id, definitionId: compositionVersionId(draft), versionId: compositionVersionId(bound.config), implementationDigest: 'a'.repeat(64) }
  saveDraftBinding(root, { ...instance, compositions: [reference] })
  writeFileSync(source, 'value = 2\n')
  const registry = { openapi: new Map(), mcp: new Map(), extension }
  const result = await withDraftInstance(instance, () => callBoundDraftComposition({ assetRoot: root, registry, compositionsFile },
    { toolName: draft.toolName }, new AbortController().signal))
  assert.equal(result.error.code, 'conflict')
  assert.match(result.error.message, /草稿源码已变化/)
  assert.equal(existsSync(join(root, 'mcp/compositions', id, 'versions')), false)
})

test('候选目录写入失败时回收新冻结包，旧发布继续可读', async t => {
  const root = workspace(t), id = 'publish-fixture', native = flow(), draft = config(id)
  save(root, id, native)
  const oldDigest = freezeLfxBundle(root, id, draft)
  const entry = { id }; publishCompositionVersion(entry, { ...draft, flowDigest: oldDigest })
  const file = join(root, 'mcp/compositions.json')
  const entryPath = `compositions/${id}/composition.json`
  writeFileSync(join(root, 'mcp', entryPath), JSON.stringify(entry))
  writeFileSync(file, JSON.stringify({ schema_version: '2.0', compositions: [{ id, path: entryPath }] }))
  const { catalog, revision } = readCompositions(file)
  native.data.nodes[0].position.x += 50
  save(root, id, native)
  const resolved = await resolveComposition(root, draft, catalog, { lfxAdapter: async () => assert.fail('发布准备只读取当前定义') }, { candidate: true })
  const candidate = structuredClone(catalog)
  publishCompositionVersion(candidate.compositions[0], resolved.config)
  candidate.compositions.push({ id: 'blocked', draft: config('blocked') })
  mkdirSync(join(root, 'mcp/compositions/blocked/composition.json'), { recursive: true })
  const prepare = () => prepareCompositionCandidate(root, resolved, catalog)
  assert.throws(() => writeCompositions(file, candidate, revision, undefined, { prepare }), { code: 'EISDIR' })
  assert.equal(existsSync(join(root, 'mcp/compositions', id, 'versions', resolved.config.flowDigest)), false)
  assert.equal(readCompositions(file).catalog.compositions[0].published.flowDigest, oldDigest)
  assert.equal(verifyFrozenLfxSources(root), 1)
})

function pythonFixture(root, id, native, content) {
  const directory = join(root, 'mcp/compositions', id, 'src')
  mkdirSync(directory, { recursive: true })
  writeFileSync(join(directory, 'workflow.py'), content)
  native.metadata = { hep: { contract, modules: { workflow: 'src/workflow.py' } } }
  for (const node of native.data.nodes) {
    const template = node.data.node.template.code
    template.value = template.value.replace(', callback, component', ', business')
  }
  save(root, id, native)
  return directory
}

test('官方 HTTP 按冻结 Python 执行固定子编排，父子可使用同名模块且回环不走代理', { skip: !python || !existsSync(python) }, async t => {
  const root = workspace(t)
  const body = ` async def build(self)->Data:
  assert current_run.get()["child_cache_identity"] is True
  assert any(key.startswith("root/batch[0]/child:typed:") and len(key.rsplit(":",1)[1]) == 64 for key in current_run.get()["child_tasks"])
  return Data(data=await business("workflow").read(payload(self.value)))
`
  const native = await renderNativeFlow(t, nativeFlow([nativeNode('HepInput', 'input'), custom('first', body), custom('second', body, { output: true })],
    [edge('input', 'first'), edge('first', 'second')]))
  const source = pythonFixture(root, 'typed', native, `from hep_lfx import invoke
async def read(value):
    state = await invoke("master", "status", {"id": 1})
    return {"values": [*value.get("values", []), state["value"]], "frozen": "child", "parent": value.get("parent")}
`)
  const fixed = { ...config('typed'), flowDigest: freezeLfxBundle(root, 'typed', config('typed')) }
  const child = { id: 'typed' }; publishCompositionVersion(child, fixed)
  writeFileSync(join(root, 'mcp/compositions.json'), JSON.stringify({ schema_version: '1.0', compositions: [child] }))
  const rootComponent = ` async def build(self)->Data:
  return Data(data=business("workflow").read(payload(self.value)))
`
  const childNode = nativeNode('HepChild', 'child', { output: true, composition_id: 'typed', version_id: child.publishedVersionId })
  const nested = nativeFlow([nativeNode('HepInput', 'batch_input'), childNode], [edge('batch_input', 'child')])
  const batch = nativeNode('HepBatch', 'batch', { output: true, concurrency: 3, body: nested })
  const parent = await renderNativeFlow(t, nativeFlow([nativeNode('HepInput', 'input'), custom('root_read', rootComponent), batch],
    [edge('input', 'root_read'), edge('root_read', 'batch')]))
  const parentSource = pythonFixture(root, 'parent', parent, `fixture = "${'x'.repeat(1024 * 1024)}"
def read(value):
    return {**value, "parent": "root"}
`)
  const parentFixed = { ...config('parent'), flowDigest: freezeLfxBundle(root, 'parent', config('parent')) }
  const lockedParent = { id: 'parent' }; publishCompositionVersion(lockedParent, parentFixed)
  writeFileSync(join(root, 'mcp/compositions.json'), JSON.stringify({ schema_version: '1.0', compositions: [child, lockedParent] }))
  const storedParent = exportFrozenCompositionSource(root, lockedParent.id)
  const originalParent = join(root, 'mcp/compositions/parent/versions', parentFixed.flowDigest, 'bundle.json')
  const originalChild = join(root, 'mcp/compositions/typed/versions', fixed.flowDigest, 'bundle.json')
  const frozenBytes = new Map([storedParent.lock, storedParent.object, originalChild].map(file => [file, readFileSync(file)]))
  rmSync(originalParent)
  for (const directory of [source, parentSource]) writeFileSync(join(directory, 'workflow.py'), 'raise RuntimeError("不得加载已修改的草稿")')
  const script = `
import assert from 'node:assert/strict';
import { readCompositions } from '@harness-engineering-platform/hep-mcp/composition-catalog';
import { resolveComposition } from ${JSON.stringify(new URL('../../../packages/host/hep-mcp/src/composition-version.ts', import.meta.url).href)};
const nodes = [];
try {
  const root = ${JSON.stringify(root)}; let calls = 0;
  const { catalog } = readCompositions(root + '/mcp/compositions.json');
  const published = catalog.compositions.find(entry => entry.id === 'parent').published;
  const { config, workflow } = await resolveComposition(root, published, catalog, { lfxAdapter: async () => ({ value: ++calls }) }, { published: true });
  const input = {items:[{tag:'fixture'}]}, signal = AbortSignal.timeout(30000), shared = await workflow.prepare(input, config, signal);
  const result = await workflow.execute(input, config, {runId:'test',nodeId:'root',signal,shared,call:fn=>fn(),progress(value){nodes.push({id:this.nodeId,...value})}});
  assert.deepEqual(result,{parent:'root',items:[{values:[1,2],frozen:'child',parent:'root'}]}); assert.equal(calls,2);
  assert.ok(nodes.some(node=>node.id==='root/root_read' && node.status==='completed'));
  assert.ok(nodes.some(node=>node.id==='root/batch[0]/child/second' && node.status==='completed'));
  process.exit(0);
} catch(error) { console.error(error, JSON.stringify(nodes)); process.exit(1); }
`
  const fixtureLoader = fileURLToPath(new URL('../../support/composition-fixtures.mjs', import.meta.url))
  execFileSync(process.execPath, ['--import', fixtureLoader, '--input-type=module', '-'], {
    input: script, timeout: 40_000, env: { ...process.env, HARNESS_PROGRAM_ROOT: program,
      ALL_PROXY: 'http://127.0.0.1:1', HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1',
      all_proxy: 'http://127.0.0.1:1', http_proxy: 'http://127.0.0.1:1', https_proxy: 'http://127.0.0.1:1', NO_PROXY: '', no_proxy: '' },
  })
  assert.equal(existsSync(originalParent), false)
  for (const [file, before] of frozenBytes) assert.deepEqual(readFileSync(file), before)
})


function reportModuleWorkspace(t) {
  const parent = workspace(t), data = join(parent, 'data'), business = join(parent, 'business')
  const packagePath = join(business, 'agents/sample-agent/dsh/managed/report-package')
  const file = join(packagePath, 'advice.mjs'), registry = join(data, 'workspace.json')
  const recorded = 'export function codeLabel() { return "固定报告摘要" }\n'
  const sha256 = createHash('sha256').update(recorded).digest('hex')
  const packageJson = join(packagePath, 'package.json')
  const binding = { source: 'business:sample-agent', package: 'dsh/managed/report-package', export: './advice', sha256 }
  const register = (value, additional = {}) => writeFileSync(registry, JSON.stringify({ extensions: [
    { id: 'report-advice-test', path: 'mcp', imports: { [REPORT_ADVICE_IMPORT]: value, ...additional } },
  ] }))
  const expose = path => writeFileSync(packageJson, JSON.stringify({ exports: { './advice': path } }))
  mkdirSync(data)
  mkdirSync(packagePath, { recursive: true })
  writeFileSync(file, recorded)
  expose('./advice.mjs')
  register(binding)
  const previous = process.env.HARNESS_BUSINESS_AGENTS_ROOT
  process.env.HARNESS_BUSINESS_AGENTS_ROOT = business
  t.after(() => {
    if (previous === undefined) delete process.env.HARNESS_BUSINESS_AGENTS_ROOT
    else process.env.HARNESS_BUSINESS_AGENTS_ROOT = previous
  })
  return { data, business, file, packagePath, recorded, binding, expose, register }
}

test('报告模块可固定使用调用方选定的业务工作树', t => {
  const f = reportModuleWorkspace(t)
  const other = join(dirname(f.business), 'other-business')
  const alternate = join(other, relative(f.business, f.file))
  mkdirSync(dirname(alternate), { recursive: true })
  writeFileSync(join(dirname(alternate), 'package.json'), JSON.stringify({ exports: { './advice': './advice.mjs' } }))
  writeFileSync(alternate, f.recorded)
  assert.equal(businessModule(f.data, REPORT_ADVICE_IMPORT).file, f.file)
  assert.equal(businessModule(f.data, REPORT_ADVICE_IMPORT, other).file, alternate)
  writeFileSync(alternate, 'export const label = "不同摘要"')
  assert.throws(() => businessModule(f.data, REPORT_ADVICE_IMPORT, other), /内容摘要不一致/)
})

test('报告模块拒绝越界导出和未登记的内容摘要', t => {
  const f = reportModuleWorkspace(t)
  f.expose('../outside.mjs')
  assert.throws(() => businessModule(f.data, REPORT_ADVICE_IMPORT), /包、公开导出或文件不可用/)
  f.expose('./advice.mjs')
  writeFileSync(f.file, 'export const label = "未登记版本"')
  assert.throws(() => businessModule(f.data, REPORT_ADVICE_IMPORT), /内容摘要不一致/)
})

test('生产扩展校验固定报告与资产模块并保留已发布的工作流', async t => {
  const f = reportModuleWorkspace(t)
  const sourceExtension = join(process.env.HARNESS_ASSET_ROOT, 'mcp/extensions/security-operations')
  const extensionRoot = join(f.data, 'mcp/extensions/security-operations')
  cpSync(sourceExtension, extensionRoot, { recursive: true })
  const draft = flow()
  pythonFixture(f.data, 'build-report', draft, 'summary = "仅组合读取"')
  const catalogFile = join(f.data, 'mcp/compositions.json')
  writeFileSync(catalogFile, JSON.stringify({ schema_version: '1.0', compositions: [{ id: 'build-report', draft: config('build-report') }] }))
  const builder = join(extensionRoot, 'build.mjs')
  const build = () => execFileSync(process.execPath, [builder], {
    encoding: 'utf8', env: { ...process.env, HARNESS_ASSET_ROOT: f.data, HARNESS_PROGRAM_ROOT: program },
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
  const document = `
    export function publicErrorText(value) { return String(value) }
    export function dependencyError(_stage, details) { return new Error(String(details.detail)) }
  `
  const documentPath = join(f.packagePath, 'report-document.mjs')
  const documentBinding = { ...f.binding, export: './report-document-v1',
    sha256: createHash('sha256').update(document).digest('hex') }
  writeFileSync(documentPath, document)
  const promptPath = join(f.packagePath, 'prompt.mjs')
  const prompt = 'export const diagnosticProposalPrompt = "固定样例提示词"'
  const promptBinding = { ...f.binding, export: './prompt-v1', sha256: createHash('sha256').update(prompt).digest('hex') }
  writeFileSync(promptPath, prompt)
  const register = (advice, source) => {
    const assetFile = join(f.packagePath, 'asset-alerts.mjs')
    writeFileSync(assetFile, source)
    f.register(advice, {
      [REPORT_DOCUMENT_IMPORT]: documentBinding,
      [DIAGNOSTIC_PROPOSAL_PROMPT_IMPORT]: promptBinding,
      [ASSET_ALERTS_IMPORT]: { ...f.binding, export: './asset-alerts-v1', sha256: createHash('sha256').update(source).digest('hex') },
    })
  }
  writeFileSync(join(f.packagePath, 'package.json'), JSON.stringify({
    exports: { './advice': './advice.mjs', './asset-alerts-v1': './asset-alerts.mjs',
      './report-document-v1': './report-document.mjs', './prompt-v1': './prompt.mjs' },
  }))
  const asset = 'export const assetAlertsFlow = { steps: () => ["固定资产查询"] }'
  assert.throws(build, /资产告警|唯一的工作区导入登记/)
  register(f.binding, asset)
  rmSync(documentPath)
  assert.throws(build, /report-document.*包、公开导出或文件不可用/)
  writeFileSync(documentPath, document)
  writeFileSync(promptPath, prompt + ' ')
  assert.throws(build, /diagnostic-proposal-prompt.*内容摘要不一致/)
  writeFileSync(promptPath, prompt)
  const archive = { id: 'frozen-only' }
  const native = flow()
  native.metadata.hep.contract = { ...contract, inputSchema: { type: 'object', required: ['current'] } }
  const flowDigest = persistLfxBundle(f.data, archive.id, { schemaVersion: 2, contract: native.metadata.hep.contract,
    engine: 'lfx==1.13.1', flow: native, modules: {}, children: {} })
  publishCompositionVersion(archive, { ...config(archive.id), flowDigest })
  const { catalog: currentCatalog, revision } = readCompositions(catalogFile)
  currentCatalog.compositions.push(archive)
  writeCompositions(catalogFile, currentCatalog, revision)
  assert.equal(existsSync(join(f.data, 'mcp/compositions', archive.id, 'src')), false)
  const output = build()
  const draftSource = join(f.data, 'mcp/compositions/build-report/src/workflow.py')
  writeFileSync(draftSource, readFileSync(draftSource, 'utf8') + '\n# 草稿源码只在编排发布时进入冻结包。\n')
  assert.equal(build(), output)
  const updated = 'export function codeLabel() { return "更新的固定报告摘要" }'
  writeFileSync(f.file, updated)
  const updatedBinding = { ...f.binding, sha256: createHash('sha256').update(updated).digest('hex') }
  register(updatedBinding, asset)
  const updatedReportBuild = build()
  assert.notEqual(updatedReportBuild, output)
  register(updatedBinding, asset.replace('固定资产查询', '更新资产查询'))
  assert.notEqual(build(), updatedReportBuild)
  register(updatedBinding, 'import { codeLabel } from "./advice.mjs"; export const assetAlertsFlow = { steps: () => [codeLabel()] }')
  assert.throws(build, /资产告警业务模块必须为无依赖的固定导出/)
  writeFileSync(join(f.packagePath, 'asset-alerts.mjs'), asset)
  assert.throws(build, /内容摘要不一致/)
  rmSync(f.file)
  const plugin = await import(pathToFileURL(join(output, 'plugin.js')).href)
  const extension = {}
  const previousData = process.env.HARNESS_ASSET_ROOT
  process.env.HARNESS_ASSET_ROOT = f.data
  try {
    let stop
    await plugin.apply({ platformMcp: { compositionExtension: extension, servers: { get: () => [] } },
      effect: apply => { stop = apply() } })
    try {
      assert.equal(typeof extension.lfxAdapter, 'function')
      assert.equal(extension.workflows['build-report'], undefined)
      const current = await resolveComposition(f.data, archive.published, currentCatalog, extension, { published: true })
      assert.deepEqual(current.contract.inputSchema.required, ['current'])
      assert.deepEqual((await current.workflow.structure(current.config)).native, native)
      assert.deepEqual(executableCatalog(currentCatalog, extension).compositions.map(entry => entry.id), [archive.id])
      const unknown = { ...archive.published, flowDigest: 'a'.repeat(64) }
      assert.throws(() => compositionInputSchema(unknown, extension), /未装载/)
      assert.equal(compositionWorkflow(unknown, extension), undefined)
      assert.deepEqual(extension.flow.steps(), ['固定资产查询'])
    }
    finally { stop?.() }
  } finally {
    if (previousData === undefined) delete process.env.HARNESS_ASSET_ROOT
    else process.env.HARNESS_ASSET_ROOT = previousData
  }
})

function withdrawalFixture(t) {
  const root = workspace(t), id = 'kill-fixture', native = flow(), draft = config(id)
  save(root, id, native)
  const flowDigest = freezeLfxBundle(root, id, draft)
  const entry = { id }
  publishCompositionVersion(entry, { ...draft, flowDigest })
  const file = join(root, 'mcp/compositions.json'), path = 'compositions/' + id + '/composition.json'
  const entryFile = join(root, 'mcp', path)
  const bundle = join(root, 'mcp/compositions', id, 'versions', flowDigest, 'bundle.json')
  writeFileSync(entryFile, JSON.stringify(entry))
  writeFileSync(file, JSON.stringify({ schema_version: '2.0', compositions: [{ id, path }] }))
  const module = new URL('../../../packages/host/hep-mcp/contracts/composition-catalog.ts', import.meta.url).href
  const worker = `
    import fs from 'node:fs'
    import { syncBuiltinESMExports } from 'node:module'
    import assert from 'node:assert/strict'
    const [file, boundary, bundle, module, draft] = process.argv.slice(1)
    const { readCompositions, writeCompositions } = await import(module)
    const { catalog, revision } = readCompositions(file)
    const { workflow: id, flowDigest } = catalog.compositions[0].published
    catalog.compositions = [{ id, draft: JSON.parse(draft) }]
    function stop(stage) {
      if (stage === boundary) process.kill(process.pid, 'SIGKILL')
    }
    const { renameSync, unlinkSync } = fs
    fs.renameSync = (from, to) => {
      renameSync(from, to)
      if (to.endsWith('/composition.json')) stop('entry')
      if (to === file) stop('index')
      if (to === file + '.lock' && JSON.parse(JSON.parse(fs.readFileSync(to)).body).committed) stop('commit')
    }
    fs.unlinkSync = path => {
      unlinkSync(path)
      if (path === bundle) stop('retire')
    }
    syncBuiltinESMExports()
    writeCompositions(file, catalog, revision, undefined, { retire: { id, flowDigest }, prepare() {
      assert.throws(() => readCompositions(file), /正在保存/)
      stop('prepare')
    } })
  `
  const write = phase => spawnSync(process.execPath, ['--input-type=module', '-e', worker, file, phase, bundle,
    module, JSON.stringify(draft)], { encoding: 'utf8' })
  return { root, id, file, entryFile, bundle, module, write }
}

for (const boundary of ['prepare', 'entry', 'index', 'commit', 'retire', 'reader', 'recovery']) {
  test('编排下架被强制中止后从持久化记录恢复 ' + boundary, t => {
    const { root, id, file, bundle, module, write } = withdrawalFixture(t)
    const read = createCompositionReader(file)
    const original = read().revision
    if (boundary === 'reader') {
      const readFile = fs.readFileSync
      let competing
      try {
        fs.readFileSync = (name, ...args) => {
          const text = readFile(name, ...args)
          if (name === file && !competing) competing = write('entry')
          return text
        }
        syncBuiltinESMExports()
        const value = readCompositions(file)
        assert.equal(value.revision, original)
        assert.equal(value.catalog.compositions[0].draft, undefined)
        assert.match(competing.stderr, /正在保存/)
      } finally { fs.readFileSync = readFile; syncBuiltinESMExports() }
      assert.equal(read().revision, original)
      return
    }
    const child = write(boundary === 'recovery' ? 'entry' : boundary)
    assert.equal(child.signal, 'SIGKILL', child.stderr)
    assert.equal(existsSync(file + '.lock'), true)
    if (boundary === 'recovery') {
      const interrupted = spawnSync(process.execPath, ['--input-type=module', '-e', `
        import fs from 'node:fs'
        import { syncBuiltinESMExports } from 'node:module'
        const { readCompositions } = await import(process.argv[1])
        const rename = fs.renameSync
        fs.renameSync = (from, to) => {
          rename(from, to)
          if (to.endsWith('/composition.json')) process.kill(process.pid, 'SIGKILL')
        }
        syncBuiltinESMExports()
        readCompositions(process.argv[2])
      `, module, file], { encoding: 'utf8' })
      assert.equal(interrupted.signal, 'SIGKILL', interrupted.stderr)
      assert.equal(existsSync(file + '.lock'), true)
    }
    const after = readCompositions(file).catalog.compositions[0], committed = ['commit', 'retire'].includes(boundary)
    assert.equal(Boolean(after.draft), committed)
    assert.equal(Boolean(read().byId.get(id).draft), committed)
    assert.equal(Boolean(createCompositionReader(file)().byId.get(id).draft), committed)
    if (!committed) assert.equal(read().revision, original)
    assert.equal(existsSync(bundle), !committed)
    assert.equal(verifyFrozenLfxSources(root), committed ? 0 : 1)
    assert.equal(existsSync(file + '.lock'), false)
  })
}

test('损坏的编排事务日志拒绝冷读和预热读取并保留原件', t => {
  const { root, id, file, entryFile, bundle, write } = withdrawalFixture(t)
  const read = createCompositionReader(file)
  const original = read()
  assert.ok(original.byId.get(id).published)
  const dataFiles = [file, entryFile, bundle]
  const before = dataFiles.map(path => readFileSync(path))

  const child = write('entry')
  assert.equal(child.signal, 'SIGKILL', child.stderr)
  const journal = file + '.lock'
  const intact = readFileSync(journal)
  const afterInterruption = dataFiles.map(path => readFileSync(path))
  assert.deepEqual(afterInterruption[0], before[0], '中断须发生在索引落盘前')
  assert.notDeepEqual(afterInterruption[1], before[1], '中断须发生在子项落盘后')
  assert.deepEqual(afterInterruption[2], before[2])

  const record = JSON.parse(intact)
  const damaged = Buffer.from(JSON.stringify({ ...record, body: record.body + ' ' }))
  writeFileSync(journal, damaged)
  for (const attempt of [() => readCompositions(file), read, createCompositionReader(file), read]) {
    assert.throws(attempt, /编排事务摘要不符/u)
    assert.deepEqual(readFileSync(journal), damaged)
    assert.deepEqual(dataFiles.map(path => readFileSync(path)), afterInterruption)
  }

  writeFileSync(journal, intact)
  const restored = read()
  assert.equal(restored.revision, original.revision)
  assert.equal(restored.byId.get(id).draft, undefined)
  assert.deepEqual(dataFiles.map(path => readFileSync(path)), before)
  assert.equal(existsSync(journal), false)
  assert.equal(verifyFrozenLfxSources(root), 1)
})
