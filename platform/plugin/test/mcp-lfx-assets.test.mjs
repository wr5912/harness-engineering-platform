import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { chmodSync, cpSync, mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { freezeLfxBundle, lfxCanvas, lfxDependencies, lfxDigest, loadLfxBundle, validateLfxFlow, verifyFrozenLfxSources } from '../src/mcp/lfx-assets.ts'
import { assertPublishedDependencies, compositionConfig, compositionReferences, publishCompositionVersion, readCompositions, writeCompositions } from '../src/mcp/compositions.ts'
import { compositionInputSchema, compositionWorkflow } from '../src/mcp/definition.ts'
import { resolveComposition } from '../src/mcp/composition-version.ts'
import { executableCatalog } from '../src/mcp/extension.ts'
import { graphLayout } from '../src/mcp/graph-layout.ts'
import { lfxWorkflow } from '../src/mcp/lfx-runtime.ts'
import { existsSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { ASSET_ALERTS_IMPORT, businessModule, COMPOSITION_TEMPLATES_IMPORT, DIAGNOSTIC_EVIDENCE_IMPORT, DIAGNOSTIC_PROPOSAL_PROMPT_IMPORT,
  INSPECTION_OPERATIONS_IMPORT, INSPECTION_REPORT_IMPORT, REPORT_ADVICE_IMPORT, REPORT_DOCUMENT_IMPORT, THREAT_REPLAY_IMPORT, THREAT_SOURCE_IMPORT, THREAT_STAGE_PROGRAM_IMPORT, THREAT_TOOL_RECEIPT_IMPORT } from '../../extensions/business-module.mts'
import { exportFrozenCompositionSource } from '../../deploy/frozen-compositions.mts'

const program = fileURLToPath(new URL('../../../', import.meta.url))
const python = process.env.HEP_LFX_PYTHON

const node = (id, output = false) => ({ id, position: { x: 30, y: 100 }, data: { id, type: 'TestComponent', node: { display_name: id, is_output: output, outputs: [{ name: 'result', display_name: '结果' }], template: { code: { value: 'raise RuntimeError("静态读取禁止执行")' }, value: {} } } } })
const flow = () => ({ data: { nodes: [node('input'), node('result', true)], edges: [{ source: 'input', target: 'result', data: { sourceHandle: { id: 'input', name: 'result' }, targetHandle: { id: 'result', fieldName: 'value' } } }] } })
function workspace(t) {
  const root = mkdtempSync(join(tmpdir(), 'hep-lfx-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}
function framework(t) {
  const root = workspace(t), previous = process.env.HARNESS_PROGRAM_ROOT, previousHep = process.env.HEP_ROOT
  process.env.HARNESS_PROGRAM_ROOT = root
  process.env.HEP_ROOT = root
  t.after(() => {
    if (previous === undefined) delete process.env.HARNESS_PROGRAM_ROOT
    else process.env.HARNESS_PROGRAM_ROOT = previous
    if (previousHep === undefined) delete process.env.HEP_ROOT
    else process.env.HEP_ROOT = previousHep
  })
  const extension = join(root, 'platform/extensions/fixture')
  const source = join(extension, 'src')
  const registry = join(root, 'platform/extensions/entries.json')
  const manifest = join(extension, 'workflow-imports.json')
  mkdirSync(source, { recursive: true }); mkdirSync(join(root, 'platform/plugin/src/mcp'), { recursive: true })
  writeFileSync(registry, JSON.stringify({ fixture: 'platform/extensions/fixture/build.mjs' }))
  writeFileSync(join(extension, 'build.mjs'), '')
  writeFileSync(manifest, JSON.stringify({ schemaVersion: 1, source: 'src', aliases: { '@fixture/shared': '.', '@fixture/leaf': 'leaf.ts' } }))
  writeFileSync(join(source, 'leaf.ts'), 'export const leaf = 3')
  return { source, registry, manifest }
}
function save(root, id, native) {
  const dir = join(root, 'mcp/compositions', id)
  mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, 'flow.json'), JSON.stringify(native))
}
const config = id => compositionConfig({ kind: 'workflow', workflow: id, engine: 'lfx', toolName: id, title: id, description: '', connections: { master: 'master' } })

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
  const root = workspace(t), native = flow(), module = join(root, 'mcp/compositions/leaf/src/own.py')
  save(root, 'leaf', native); mkdirSync(join(module, '..'), { recursive: true }); writeFileSync(module, 'value = 1')
  native.metadata = { hep: { modules: { own: 'compositions/leaf/src/own.py' } } }; save(root, 'leaf', native)
  const first = freezeLfxBundle(root, 'leaf', config('leaf')), published = { ...config('leaf'), flowDigest: first }
  writeFileSync(module, 'value = 2'); native.data.nodes[0].position.x = 900; save(root, 'leaf', native)
  assert.equal(loadLfxBundle(root, 'leaf', published).modules.own, 'value = 1')
  const second = freezeLfxBundle(root, 'leaf', published)
  assert.notEqual(second, first)
  assert.equal(loadLfxBundle(root, 'leaf', { ...published, flowDigest: second }).modules.own, 'value = 2')
  const file = join(root, 'mcp/compositions/leaf/versions', first, 'bundle.json')
  writeFileSync(file, readFileSync(file, 'utf8').replace('value = 1', 'value = 3'))
  assert.throws(() => loadLfxBundle(root, 'leaf', published), /摘要/)
})

test('冻结源锁由正式 LFX 装载、同摘要冻结和恢复核对共同验证', async t => {
  const root = workspace(t), id = 'leaf', native = flow()
  const file = join(root, 'mcp/compositions', id, 'src/local.py')
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, '# 固定本地数据' + ' '.repeat(1024 * 1024))
  native.metadata = { hep: { modules: { local: `compositions/${id}/src/local.py` } } }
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
  const previous = entry.published
  writeFileSync(file, '# 新发布固定输入')
  const revised = workflow.native.freeze(draft)
  publishCompositionVersion(entry, { ...draft, flowDigest: revised })
  saveCatalog()
  assert.notEqual(revised, digest)
  assert.equal(workflow.native.digest(previous), digest)
  assert.equal(workflow.native.digest(entry.published), revised)
})

test('原生固定子编排参与发布、下架和删除依赖检查，父绑定可包含子绑定的超集', t => {
  const root = workspace(t), child = { id: 'leaf' }; save(root, 'leaf', flow())
  publishCompositionVersion(child, { ...config('leaf'), flowDigest: freezeLfxBundle(root, 'leaf', config('leaf')) })
  const native = flow(); native.data.nodes[1].data.type = 'HepChild'
  Object.assign(native.data.nodes[1].data.node.template, { composition_id: { value: 'leaf' }, version_id: { value: child.publishedVersionId } })
  save(root, 'parent', native)
  const parent = { ...config('parent'), connections: { master: 'master', admin: 'admin' } }, catalog = { schema_version: '1.0', compositions: [child, { id: 'parent', draft: parent }] }
  writeFileSync(join(root, 'mcp/compositions.json'), JSON.stringify(catalog))
  assert.equal(Object.keys(loadLfxBundle(root, 'parent', parent).children).length, 1)
  const dependencies = value => lfxDependencies(root, value)
  assertPublishedDependencies(catalog, parent, new Set(), dependencies)
  assert.deepEqual(compositionReferences(catalog, 'leaf', false, dependencies), [{ id: 'parent', title: 'parent' }])
  delete child.published
  assert.throws(() => assertPublishedDependencies(catalog, parent, new Set(), dependencies), /下架/)
  assert.throws(() => loadLfxBundle(root, 'parent', { ...parent, connections: { master: 'wrong' } }, catalog), /连接绑定/)
})

test('Python 模块仅允许本编排和 MCP 共用源码，禁止跨包及符号链接逃逸', t => {
  const root = workspace(t), native = flow(), { source: sharedRoot } = framework(t)
  save(root, 'leaf', native)
  for (const name of ['compositions/leaf/src', 'compositions/sibling/src', 'src']) mkdirSync(join(root, 'mcp', name), { recursive: true })
  const own = join(root, 'mcp/compositions/leaf/src/own.py'), shared = join(sharedRoot, 'shared.py'), other = join(root, 'mcp/compositions/sibling/src/private.py')
  for (const file of [own, shared, other]) writeFileSync(file, 'value = 1')
  const check = path => { native.metadata = { hep: { modules: { code: path } } }; save(root, 'leaf', native); return loadLfxBundle(root, 'leaf', config('leaf')) }
  assert.equal(check('compositions/leaf/src/own.py').modules.code, 'value = 1')
  assert.equal(check('@fixture/shared/shared.py').modules.code, 'value = 1')
  assert.throws(() => check('compositions/sibling/src/private.py'), /本编排或平台 MCP 框架/)
  symlinkSync(other, join(root, 'mcp/compositions/leaf/src/link.py'))
  assert.throws(() => check('compositions/leaf/src/link.py'), /本编排或平台 MCP 框架/)
  symlinkSync(other, join(sharedRoot, 'link.py'))
  assert.throws(() => check('@fixture/shared/link.py'), /超出登记的源码目录/)
})

test('TypeScript 静态打包不执行；固定发布后组件及其共用依赖保持原字节', async t => {
  const root = workspace(t), native = flow(), own = join(root, 'mcp/compositions/typed/src')
  const { source: sharedRoot, manifest, registry } = framework(t)
  native.metadata = { hep: { typescript: 'src/index.ts' } }; save(root, 'typed', native)
  mkdirSync(own, { recursive: true }); mkdirSync(join(root, 'mcp/src'), { recursive: true })
  const shared = join(sharedRoot, 'value.ts')
  writeFileSync(shared, 'export const value = 1')
  const entry = join(own, 'index.ts')
  const component = 'import { value } from "@fixture/shared/value.ts"; import { leaf } from "@fixture/leaf"; export function create() { return { prepare: async () => ({ value, leaf }), components: { echo: () => ({ value }) } } }'
  writeFileSync(entry, component)
  const first = freezeLfxBundle(root, 'typed', config('typed')), fixed = { ...config('typed'), flowDigest: first }
  writeFileSync(shared, 'export const value = 2')
  assert.notEqual(freezeLfxBundle(root, 'typed', config('typed')), first)
  const workflow = lfxWorkflow(root, 'typed', { inputSchema: {}, sourceDigest: 'current', connections: () => [] }, async () => undefined)
  const frozen = await workflow.prepare({}, fixed, new AbortController().signal)
  const current = await workflow.prepare({}, config('typed'), new AbortController().signal)
  assert.deepEqual([frozen.value, frozen.leaf, current.value, current.leaf], [1, 3, 2, 3])
  writeFileSync(entry, 'throw new Error("静态阶段禁止导入"); export function create() {}')
  assert.doesNotThrow(() => freezeLfxBundle(root, 'typed', config('typed')))
  save(root, 'sibling', flow()); mkdirSync(join(root, 'mcp/compositions/sibling/src'), { recursive: true })
  writeFileSync(join(root, 'mcp/compositions/sibling/src/private.ts'), 'export const value = 3')
  writeFileSync(entry, 'import { value } from "../../sibling/src/private.ts"; export { value }')
  assert.throws(() => freezeLfxBundle(root, 'typed', config('typed')), /本编排或平台 MCP 框架/)
  symlinkSync(join(root, 'mcp/compositions/typed'), join(root, 'mcp/compositions/link'))
  assert.throws(() => freezeLfxBundle(root, 'link', config('link')), /源码目录不能由符号链接替换/)
  writeFileSync(entry, component)
  rmSync(manifest)
  assert.throws(() => freezeLfxBundle(root, 'typed', config('typed')), /Could not resolve "@fixture\/shared\/value.ts"/)
  writeFileSync(registry, '')
  rmSync(own, { recursive: true })
  assert.equal(lfxDigest(loadLfxBundle(root, 'typed', fixed)), first)
})

test('从旧发布登记恢复的草稿按当前源码生成候选，归档仍使用原合同', async t => {
  const root = workspace(t), native = flow(), id = 'candidate'
  framework(t)
  native.metadata = { hep: { typescript: 'src/index.ts' } }
  save(root, id, native)
  const source = join(root, 'mcp/compositions', id, 'src/index.ts')
  mkdirSync(join(source, '..'), { recursive: true })
  const change = key => writeFileSync(source, `export const create = () => ({
    inputSchema: { type: 'object', required: ['${key}'] }, outputSchema: { type: 'object' }, connections: () => [],
  })`)
  change('previous')
  const fixed = { ...config(id), flowDigest: freezeLfxBundle(root, id, config(id)) }
  const entry = { id }
  publishCompositionVersion(entry, fixed)
  const catalog = { schema_version: '1.0', compositions: [entry] }
  const adapter = { lfxAdapter: async () => assert.fail('冻结合同不访问上游') }
  change('current')
  const candidate = await resolveComposition(root, fixed, catalog, adapter, { candidate: true })
  const archived = await resolveComposition(root, fixed, catalog, adapter, { published: true })
  assert.notEqual(candidate.config.flowDigest, fixed.flowDigest)
  assert.deepEqual(candidate.contract.inputSchema.required, ['current'])
  assert.deepEqual(archived.contract.inputSchema.required, ['previous'])
})

test('官方 HTTP 嵌套流程执行冻结 TS 组件，状态轮询不复用旧回执', { skip: !python || !existsSync(python) ? '请通过统一入口准备 LFX Runtime' : false }, t => {
  const root = workspace(t)
  const native = JSON.parse(execFileSync(python, ['-c', `
import json
from flow_fixtures import node, custom, flow, edge
from hep_lfx import HepInput
body=' async def build(self)->Data:\\n  from hep_lfx import component\\n  return Data(data=await component("read",payload(self.value),self._id))\\n'
print(json.dumps(flow([node(HepInput,'input'),custom('first',body),custom('second',body,output=True)],[edge('input','first'),edge('first','second')])))
`], { cwd: join(program, 'platform/mcp/lfx'), encoding: 'utf8' }))
  native.metadata = { hep: { typescript: 'src/index.ts' } }; save(root, 'typed', native)
  const source = join(root, 'mcp/compositions/typed/src')
  mkdirSync(source)
  writeFileSync(join(source, 'index.ts'), `export function create(invoke) { return { components: { read: async (input, config, context) => {
    const state = await context.call(() => invoke('master', 'status', {id:1}, context.signal));
    return { values: [...(input.values ?? []), state.value], frozen: 1 };
  } } } }`)
  const fixed = { ...config('typed'), flowDigest: freezeLfxBundle(root, 'typed', config('typed')) }
  const child = { id: 'typed' }; publishCompositionVersion(child, fixed)
  writeFileSync(join(root, 'mcp/compositions.json'), JSON.stringify({ schema_version: '1.0', compositions: [child] }))
  const parent = JSON.parse(execFileSync(python, ['-c', `
import json
from flow_fixtures import node, flow, edge
from hep_lfx import HepInput, HepChild
print(json.dumps(flow([node(HepInput,'input'),node(HepChild,'child',output=True,composition_id='typed',version_id=${JSON.stringify(child.publishedVersionId)})],[edge('input','child')])))
`], { cwd: join(program, 'platform/mcp/lfx'), encoding: 'utf8' }))
  save(root, 'parent', parent)
  const padding = join(root, 'mcp/compositions/parent/src/padding.py')
  mkdirSync(join(padding, '..'), { recursive: true })
  writeFileSync(padding, '# 固定本地输入' + ' '.repeat(1024 * 1024))
  parent.metadata = { hep: { modules: { local: 'compositions/parent/src/padding.py' } } }
  save(root, 'parent', parent)
  const parentFixed = { ...config('parent'), flowDigest: freezeLfxBundle(root, 'parent', config('parent')) }
  const lockedParent = { id: 'parent' }; publishCompositionVersion(lockedParent, parentFixed)
  writeFileSync(join(root, 'mcp/compositions.json'), JSON.stringify({ schema_version: '1.0', compositions: [child, lockedParent] }))
  exportFrozenCompositionSource(root, lockedParent.id)
  rmSync(join(root, 'mcp/compositions/parent/versions', parentFixed.flowDigest, 'bundle.json'))
  writeFileSync(join(source, 'index.ts'), 'throw new Error("不得加载已修改的草稿")')
  const script = `
import assert from 'node:assert/strict';
import { lfxWorkflow } from ${JSON.stringify(new URL('../src/mcp/lfx-runtime.ts', import.meta.url).href)};
try {
  const config = ${JSON.stringify(parentFixed)}, nodes = []; let calls = 0;
  const workflow = lfxWorkflow(${JSON.stringify(root)},'parent', {inputSchema:{},sourceDigest:'test',connections:()=>[]},async()=>({value:++calls}));
  const signal = AbortSignal.timeout(30000), shared = await workflow.prepare({}, config, signal);
  const result = await workflow.execute({}, config, {runId:'test',nodeId:'root',signal,shared,call:fn=>fn(),progress(value){nodes.push({id:this.nodeId,...value})}});
  assert.deepEqual(result,{values:[1,2],frozen:1}); assert.equal(calls,2);
  assert.ok(nodes.some(node=>node.id==='root/child/second' && node.status==='completed'));
  process.exit(0);
} catch(error) { console.error(error); process.exit(1); }
`
  execFileSync(process.execPath, ['--input-type=module', '-'], { input: script, timeout: 40_000, env: { ...process.env, HARNESS_PROGRAM_ROOT: program } })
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
  return { data, file, packagePath, recorded, binding, expose, register }
}

function fixedReportFlow(data, id, contents) {
  const definition = { ...flow(), metadata: { hep: { typescript: 'src/index.ts' } } }
  save(data, id, definition)
  const source = join(data, 'mcp/compositions', id, 'src')
  mkdirSync(source, { recursive: true })
  writeFileSync(join(source, 'index.ts'), contents)
  const model = config(id)
  writeFileSync(join(data, 'mcp/compositions.json'), JSON.stringify({
    schema_version: '1.0', compositions: [{ id, draft: model }],
  }))
  return model
}

test('报告发布冻结同一绑定的业务导出，缺失来源时继续读取原制品', async t => {
  const f = reportModuleWorkspace(t), id = 'sample-report'
  const model = fixedReportFlow(f.data, id, `import { codeLabel } from '${REPORT_ADVICE_IMPORT}'; export const label = () => codeLabel();`)
  const digest = freezeLfxBundle(f.data, id, model)
  const path = join(f.data, 'mcp/compositions', id, 'versions', digest, 'bundle.json')
  const bytes = readFileSync(path)
  const body = loadLfxBundle(f.data, id, { ...model, flowDigest: digest }).typescript
  const render = await import('data:text/javascript;base64,' + Buffer.from(body).toString('base64'))
  assert.equal(render.label(), '固定报告摘要')

  rmSync(f.file)
  assert.equal(loadLfxBundle(f.data, id, { ...model, flowDigest: digest }).typescript, body)
  assert.deepEqual(readFileSync(path), bytes)
  assert.throws(() => loadLfxBundle(f.data, id, model), /业务模块.*包、公开导出或文件不可用/)
  const independent = fixedReportFlow(f.data, 'plain-report', 'export const label = () => "独立报告"')
  assert.ok(loadLfxBundle(f.data, 'plain-report', independent).typescript)
})

test('报告模块拒绝越界导出、摘要不符以及未登记的业务文件依赖', t => {
  const f = reportModuleWorkspace(t)
  f.expose('../outside.mjs')
  assert.throws(() => businessModule(f.data, REPORT_ADVICE_IMPORT), /包、公开导出或文件不可用/)
  f.expose('./advice.mjs')
  writeFileSync(f.file, 'export const label = "未登记版本"')
  assert.throws(() => businessModule(f.data, REPORT_ADVICE_IMPORT), /内容摘要不一致/)

  const linked = 'export { codeLabel } from "./other.mjs"'
  writeFileSync(f.file, linked)
  writeFileSync(join(f.packagePath, 'other.mjs'), f.recorded)
  f.register({ ...f.binding, sha256: createHash('sha256').update(linked).digest('hex') })
  const id = 'scope-report'
  const model = fixedReportFlow(f.data, id, `export { codeLabel } from '${REPORT_ADVICE_IMPORT}'`)
  assert.throws(() => loadLfxBundle(f.data, id, model), /依赖超出.*已登记业务导出/)
})

for (const [name, specifier] of [['巡检 HTML', INSPECTION_REPORT_IMPORT], ['巡检操作', INSPECTION_OPERATIONS_IMPORT], ['故障证据', DIAGNOSTIC_EVIDENCE_IMPORT], ['报告文档', REPORT_DOCUMENT_IMPORT]]) {
  test(`${name} 业务叶及其相对依赖分别固定摘要`, async t => {
    const f = reportModuleWorkspace(t)
    const leaf = "export { codeLabel as inspect } from './advice.mjs'\n"
    writeFileSync(join(f.packagePath, 'inspection-report.mjs'), leaf)
    writeFileSync(join(f.packagePath, 'package.json'), JSON.stringify({ exports: {
      './advice': './advice.mjs', './inspection-report-v1': './inspection-report.mjs',
    } }))
    const binding = { ...f.binding, export: './inspection-report-v1', sha256: createHash('sha256').update(leaf).digest('hex') }
    const id = 'inspection-report-fixture'
    const model = fixedReportFlow(f.data, id, `export { inspect } from '${specifier}'`)
    assert.throws(() => loadLfxBundle(f.data, id, model), /唯一的工作区导入登记/)
    f.register(f.binding, { [specifier]: binding })
    const { typescript } = loadLfxBundle(f.data, id, model)
    const module = await import('data:text/javascript;base64,' + Buffer.from(typescript).toString('base64'))
    assert.equal(module.inspect(), '固定报告摘要')
    f.register(f.binding, { [specifier]: { ...binding, sha256: '0'.repeat(64) } })
    assert.throws(() => loadLfxBundle(f.data, id, model), /内容摘要不一致/)
    f.register({ ...f.binding, sha256: '0'.repeat(64) }, { [specifier]: binding })
    assert.throws(() => loadLfxBundle(f.data, id, model), /依赖超出.*已登记业务导出/)
  })
}

test('生产扩展把固定报告和草稿模板编进独立插件', async t => {
  const f = reportModuleWorkspace(t)
  const sourceExtension = join(process.env.HARNESS_ASSET_ROOT, 'mcp/extensions/security-operations')
  const extensionRoot = join(f.data, 'mcp/extensions/security-operations')
  cpSync(sourceExtension, extensionRoot, { recursive: true })
  fixedReportFlow(f.data, 'build-report', `
    import { codeLabel } from '${REPORT_ADVICE_IMPORT}'
    export const create = () => ({ inputSchema: { description: codeLabel() }, connections: () => [] })
  `)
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
  const replay = 'export function requiredThreatReplayArtifacts() { return ["result.json"] }'
  const replayPath = join(f.packagePath, 'replay-artifacts.mjs')
  const stageProgram = `export const threatPython = "# fixed phase"
export const threatStageAdmission = () => "run"
export const initialThreatRun = () => ({})
export const threatStageTimeout = () => 1000
export const threatStageFailureStatus = () => undefined
export const threatRunBindings = value => value
export const assertNewThreatIncident = () => undefined
export const assertThreatRunBinding = () => undefined
export const assertThreatModelBinding = () => undefined`
  const stagePath = join(f.packagePath, 'composition-stage.mjs')
  const toolReceipt = 'export const threatToolEnvelope = value => value; export const isThreatToolCatalogFile = () => false; export const threatCatalogToolNames = () => []'
  const receiptPath = join(f.packagePath, 'tool-receipt.mjs')
  const receiptBinding = { ...f.binding, export: './tool-receipt-v1', sha256: createHash('sha256').update(toolReceipt).digest('hex') }
  writeFileSync(receiptPath, toolReceipt)
  const stageBinding = { ...f.binding, export: './composition-stage-v1', sha256: createHash('sha256').update(stageProgram).digest('hex') }
  const template = 'export function seedThreatCompositions(connectionId, catalog) { catalog.compositions.push({id:"fixed-draft", draft:{connectionId}}) }; export const compositionSequencePolicy = { conditions: {} }; export const compositionStageContract = { input: () => ({ key: "fixture", description: "固定输入", pattern: "^.+$" }), output: { properties: {}, required: [] } }'
  const templatePath = join(f.packagePath, 'composition-templates.mjs')
  const promptPath = join(f.packagePath, 'prompt.mjs')
  const prompt = 'export const diagnosticProposalPrompt = "固定样例提示词"'
  const promptBinding = { ...f.binding, export: './prompt-v1', sha256: createHash('sha256').update(prompt).digest('hex') }
  writeFileSync(promptPath, prompt)
  const fixedDirectory = join(f.packagePath, 'composition-v1')
  const fixedFile = join(fixedDirectory, 'source.json')
  mkdirSync(fixedDirectory, { recursive: true })
  const fixedRoot = 'fixture-source', fixedCatalog = fixedRoot + '/catalog', fixedName = fixedRoot + '.mjs'
  const fixedFiles = { [fixedCatalog + '/catalog.json']: '{}', [fixedName]: 'export const fixed = "固定算法样例"' }
  const tree = createHash('sha256')
  const files = {}
  for (const [name, value] of Object.entries(fixedFiles)) {
    const contents = Buffer.from(value)
    tree.update(name).update('\0').update(contents)
    files[name] = { sha256: createHash('sha256').update(contents).digest('hex'),
      bytes: contents.length, content: contents.toString('base64') }
  }
  const locked = { schemaVersion: 1, commit: 'a'.repeat(40), digest: tree.digest('hex'),
    origin: { programCommit: 'b'.repeat(40), path: 'fixture-algorithm' },
    entrypoints: { root: fixedRoot, catalog: fixedCatalog, bridge: fixedName }, files }
  const fixed = JSON.stringify(locked)
  const register = (advice, source, templateSource = template, replaySource = replay, algorithm = fixed, declaredBytes) => {
    const fixedBytes = Buffer.from(algorithm)
    writeFileSync(fixedFile, fixedBytes)
    const fixedBinding = { ...f.binding, export: './composition-source-v1',
      bytes: declaredBytes ?? fixedBytes.length, sha256: createHash('sha256').update(fixedBytes).digest('hex') }
    const assetFile = join(f.packagePath, 'asset-alerts.mjs')
    writeFileSync(assetFile, source)
    writeFileSync(templatePath, templateSource)
    writeFileSync(replayPath, replaySource)
    writeFileSync(stagePath, stageProgram)
    f.register(advice, {
      [REPORT_DOCUMENT_IMPORT]: documentBinding,
      [THREAT_SOURCE_IMPORT]: fixedBinding,
      [THREAT_STAGE_PROGRAM_IMPORT]: stageBinding,
      [THREAT_TOOL_RECEIPT_IMPORT]: receiptBinding,
      [DIAGNOSTIC_PROPOSAL_PROMPT_IMPORT]: promptBinding,
      [THREAT_REPLAY_IMPORT]: { ...f.binding, export: './replay-artifacts-v1', sha256: createHash('sha256').update(replaySource).digest('hex') },
      [ASSET_ALERTS_IMPORT]: { ...f.binding, export: './asset-alerts-v1', sha256: createHash('sha256').update(source).digest('hex') },
      [COMPOSITION_TEMPLATES_IMPORT]: { ...f.binding, export: './composition-templates-v1', sha256: createHash('sha256').update(templateSource).digest('hex') },
    })
  }
  writeFileSync(join(f.packagePath, 'package.json'), JSON.stringify({
    exports: { './advice': './advice.mjs', './asset-alerts-v1': './asset-alerts.mjs', './report-document-v1': './report-document.mjs', './prompt-v1': './prompt.mjs',
      './composition-templates-v1': './composition-templates.mjs', './replay-artifacts-v1': './replay-artifacts.mjs', './composition-source-v1': './composition-v1/source.json', './composition-stage-v1': './composition-stage.mjs', './tool-receipt-v1': './tool-receipt.mjs' },
  }))
  const asset = 'export const assetAlertsFlow = { steps: () => ["固定资产查询"] }'
  assert.throws(build, /资产告警|唯一的工作区导入登记/)
  register(f.binding, asset)
  rmSync(templatePath)
  assert.throws(build, /composition-templates.*包、公开导出或文件不可用/)
  writeFileSync(templatePath, template)
  rmSync(documentPath)
  assert.throws(build, /report-document.*包、公开导出或文件不可用/)
  writeFileSync(documentPath, document)
  rmSync(replayPath)
  assert.throws(build, /threat-replay.*包、公开导出或文件不可用/)
  writeFileSync(replayPath, 'export function requiredThreatReplayArtifacts() { return [] }')
  assert.throws(build, /threat-replay.*内容摘要不一致/)
  writeFileSync(replayPath, replay)
  writeFileSync(fixedFile, fixed + ' ')
  assert.throws(build, /冻结组合源制品缺失或字节摘要不符/)
  register(f.binding, asset, template, replay, fixed, 1)
  assert.throws(build, /冻结组合源制品缺失或字节摘要不符/)
  register(f.binding, asset, template, replay, fixed, 0)
  assert.throws(build, /固定源码制品字节数或摘要无效/)
  register(f.binding, asset, template, replay, fixed, 1024 * 1024 + 1)
  assert.throws(build, /固定源码制品字节数或摘要无效/)
  const altered = structuredClone(locked)
  altered.files[fixedName].sha256 = '0'.repeat(64)
  register(f.binding, asset, template, replay, JSON.stringify(altered))
  assert.throws(build, /固定源码文件摘要不匹配.*fixture-source/)
  delete altered.files[fixedName]
  register(f.binding, asset, template, replay, JSON.stringify(altered))
  assert.throws(build, /固定源码文件集合或整树摘要不匹配/)
  register(f.binding, asset, template, replay, JSON.stringify({ ...locked, files: { ...files, 'extra.txt': files[fixedName] } }))
  assert.throws(build, /固定源码文件集合或整树摘要不匹配/)
  register(f.binding, asset, template, replay, JSON.stringify({ ...locked, files: { ...files, '../outside.txt': files[fixedName] } }))
  assert.throws(build, /固定源码文件清单结构无效/)
  rmSync(fixedFile)
  symlinkSync(replayPath, fixedFile)
  assert.throws(build, /threat-source.*包、公开导出或文件不可用/)
  rmSync(fixedFile)
  register(f.binding, asset)
  rmSync(stagePath)
  assert.throws(build, /threat-stage-program.*包、公开导出或文件不可用/)
  writeFileSync(stagePath, stageProgram + ' ')
  assert.throws(build, /threat-stage-program.*内容摘要不一致/)
  writeFileSync(stagePath, stageProgram)
  writeFileSync(promptPath, prompt + ' ')
  assert.throws(build, /diagnostic-proposal-prompt.*内容摘要不一致/)
  writeFileSync(promptPath, prompt)
  writeFileSync(receiptPath, toolReceipt + ' ')
  assert.throws(build, /threat-tool-receipt.*内容摘要不一致/)
  writeFileSync(receiptPath, toolReceipt)
  const archive = { id: 'frozen-only' }
  for (const field of ['previous', 'current']) {
    const bundle = { engine: 'lfx==1.13.1', flow: flow(), modules: {}, children: {}, typescript: `
      export const create = () => ({ inputSchema: { type: 'object', required: [${JSON.stringify(field)}] }, connections: () => [] });
    ` }
    const flowDigest = lfxDigest(bundle)
    const folder = join(f.data, 'mcp/compositions', archive.id, 'versions', flowDigest)
    mkdirSync(folder, { recursive: true })
    writeFileSync(join(folder, 'bundle.json'), JSON.stringify(bundle))
    publishCompositionVersion(archive, { ...config(archive.id), flowDigest })
  }
  const catalogFile = join(f.data, 'mcp/compositions.json')
  const { catalog: currentCatalog, revision } = readCompositions(catalogFile)
  currentCatalog.compositions.push(archive)
  writeCompositions(catalogFile, currentCatalog, revision)
  assert.equal(existsSync(join(f.data, 'mcp/compositions', archive.id, 'src')), false)
  const output = build()
  const draftSource = join(f.data, 'mcp/compositions/build-report/src/index.ts')
  writeFileSync(draftSource, readFileSync(draftSource, 'utf8') + '\n// 草稿源码修改只影响编排发布。\n')
  assert.equal(build(), output)
  assert.equal(readFileSync(join(output, 'fixed-source/source.json'), 'utf8'), fixed)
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
  register(updatedBinding, asset, 'import { codeLabel } from "./advice.mjs"; export const seedThreatCompositions = () => codeLabel(); export const compositionSequencePolicy = { conditions: {} }; export const compositionStageContract = { input: () => ({ key: "fixture", description: "固定输入", pattern: "^.+$" }), output: { properties: {}, required: [] } }')
  assert.throws(build, /编排模板业务模块必须为无依赖的固定导出/)
  writeFileSync(templatePath, template)
  assert.throws(build, /composition-templates.*内容摘要不一致/)
  register(updatedBinding, asset, template, 'import { codeLabel } from "./advice.mjs"; export const requiredThreatReplayArtifacts = () => [codeLabel()]')
  assert.throws(build, /研判复播制品业务模块必须为无依赖的固定导出/)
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
      const previous = await resolveComposition(f.data, archive.versions[0].config, currentCatalog, extension, { published: true })
      assert.notEqual(current.contractDigest, previous.contractDigest)
      assert.deepEqual(current.contract.inputSchema.required, ['current'])
      assert.deepEqual(previous.contract.inputSchema.required, ['previous'])
      assert.deepEqual((await previous.workflow.structure(previous.config)).native, flow())
      assert.deepEqual(executableCatalog(currentCatalog, extension).compositions.map(entry => entry.id), [archive.id])
      const unknown = { ...archive.published, flowDigest: 'a'.repeat(64) }
      assert.throws(() => compositionInputSchema(unknown, extension), /未装载/)
      assert.equal(compositionWorkflow(unknown, extension), undefined)
      assert.deepEqual(extension.flow.steps(), ['固定资产查询'])
      const catalog = { compositions: [] }
      extension.seed(catalog, {})
      assert.deepEqual(catalog.compositions, [{ id: 'fixed-draft', draft: { connectionId: 'platform-compositions' } }])
    }
    finally { stop?.() }
  } finally {
    if (previousData === undefined) delete process.env.HARNESS_ASSET_ROOT
    else process.env.HARNESS_ASSET_ROOT = previousData
  }
})
