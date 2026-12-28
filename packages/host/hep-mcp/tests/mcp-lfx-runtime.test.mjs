import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import { lfxCallbacks, lfxWorkflow } from '../src/lfx-runtime.ts'
import { lfxDigest } from '@harness-engineering-platform/hep-mcp/lfx-bundle-digest'
import { compositionVersionId, publishedCompositionService, publishCompositionVersion } from '../contracts/composition-catalog.ts'
import { compositionConfig } from '../contracts/composition-config.ts'
import { compositionReadonly } from '../contracts/composition-definition.ts'
import { background } from '@harness-engineering-platform/hep-context/background'
import { workflowRuns } from '@harness-engineering-platform/hep-mcp/workflow-runs'

const context = () => ({ signal: new AbortController().signal, runId: 'test', nodeId: 'root', shared: { connection_fingerprints: { soc: 'fixed' } }, call: call => call(), progress() {} })

test('LFX 宿主格式化节点与批次异常，原始异常树不进入进度', async () => {
  const events = []
  const callback = lfxCallbacks({}, { ...context(), progress(value) { events.push({ id: this.nodeId, ...value }) } },
    async () => assert.fail('失败摘要不能请求上游'))
  const failure = { name: 'ExceptionGroup', exceptions: [
    { name: 'ValueError', message: '合成失败\n password fixture-one' },
    { name: 'RuntimeError', message: 'cookie=fixture-two\n' + '界'.repeat(400) },
    { name: 'TypeError', message: '' },
    { name: 'ValueError', message: '第四项不展开' },
  ] }
  await callback({ action: 'progress', node_id: 'root/batch[0]/check', status: 'failed', failure })
  const [event] = events
  assert.deepEqual(Object.keys(event).sort(), ['error', 'id', 'status'])
  assert.equal(event.id, 'root/batch[0]/check')
  assert.equal(event.status, 'failed')
  assert.match(event.error, /^ExceptionGroup: ValueError: 合成失败 .+ \| RuntimeError: .+ \| TypeError$/u)
  assert.doesNotMatch(event.error, /fixture-one|fixture-two|第四项|\n/u)
  assert.equal([...event.error.split('RuntimeError: ')[1].split(' | ')[0]].length, 300)
  assert.equal(await callback({ action: 'failure-summary', failure }), event.error)
  const nested = value => ({ name: 'ExceptionGroup', exceptions: [value] })
  assert.equal(await callback({ action: 'failure-summary', failure: nested(nested(nested(nested(failure)))) }),
    'ExceptionGroup: ExceptionGroup: ExceptionGroup: ExceptionGroup: ……')
})

test('批次计划只接受安全计数和有界并发，取消后停止计算', async () => {
  const abort = new AbortController()
  const callback = lfxCallbacks({}, { ...context(), signal: abort.signal }, async () => assert.fail('批次计划不能请求上游'))
  const plan = (total, concurrency) => callback({ action: 'batch-plan', total, concurrency })
  assert.deepEqual(await plan(0, 8), { workers: 0 })
  assert.deepEqual(await plan(2, 8), { workers: 2 })
  assert.deepEqual(await plan(9, 3), { workers: 3 })
  assert.deepEqual(await plan(Number.MAX_SAFE_INTEGER, 8), { workers: 8 })
  const invalid = { error: '批次要求列表输入及 1–8 的并发数' }
  for (const [total, concurrency] of [[null, 4], [-1, 4], [Number.MAX_SAFE_INTEGER + 1, 8], [4, 0], [4, 9], [4, 1.5], [4, '8']]) {
    assert.deepEqual(await plan(total, concurrency), invalid)
  }
  const stopped = Error('fixture canceled')
  abort.abort(stopped)
  await assert.rejects(plan(2, 2), stopped)
})

test('LFX 固定子编排对校验后的同一 JSON 输入返回等价缓存身份，旧回调只接收业务值', async () => {
  const key = 'child:fixed'
  const inputSchema = { type: 'object', required: ['target'], properties: {
    target: { type: 'string' }, limit: { type: 'integer', default: 3 },
  } }
  const contracts = new Map([[key, { schemaVersion: 1, responseMode: 'complete', inputSchema, outputSchema: { type: 'object' } }]])
  const callback = lfxCallbacks({}, context(), async () => assert.fail('固定子编排输入校验不能请求上游'), new Map(), contracts)
  const request = { action: 'child-input', key }
  const identified = value => callback({ ...request, cache_identity: true, value })
  const first = JSON.parse('{"target":"fixed","nested":{"z":1.0,"a":-0},"number":9007199254740992}')
  const reordered = JSON.parse('{"number":9007199254740993,"nested":{"a":0,"z":1},"limit":3,"target":"fixed"}')
  const left = await identified(first), right = await identified(reordered)
  assert.equal(first.limit, undefined)
  assert.deepEqual(left.value, right.value)
  assert.equal(left.value.limit, 3)
  assert.match(left.cache_identity, /^[0-9a-f]{64}$/)
  assert.equal(left.cache_identity, right.cache_identity)
  assert.notEqual(left.cache_identity, (await identified({ ...reordered, limit: 4 })).cache_identity)
  const wireNull = await identified(JSON.parse('{"target":"fixed","nested":[1e999,2]}'))
  assert.deepEqual(wireNull, await identified({ target: 'fixed', nested: [null, 2] }))
  assert.notEqual(wireNull.cache_identity, (await identified({ target: 'fixed', nested: [2, null] })).cache_identity)
  const business = { target: 'fixed', value: 'business', cache_identity: 'business' }
  assert.deepEqual(await callback({ ...request, value: business }), { ...business, limit: 3 })
  assert.deepEqual(await callback({ action: 'child-output', key, cache_identity: true, value: business }), business)
  await assert.rejects(identified({ target: 42 }), /组合输入无效/)
})

test('LFX 排故产物与当前 Run 的冻结版本绑定，渲染完成后才保存终态', async t => {
  const root = mkdtempSync(join(tmpdir(), 'lfx-run-artifacts-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const id = 'test', store = workflowRuns(root, background)
  const legacy = { responseMode: 'complete', artifacts: () => [{ id: 'legacy' }] }
  const invoke = async () => assert.fail('产物生成不应请求上游')
  const workflow = lfxWorkflow(root, id, legacy, invoke, { artifactsFromFrozenBundle: true })
  const flow = { data: { nodes: [{ id: 'output', position: { x: 0, y: 0 }, data: { id: 'output', node: { is_output: true, template: { code: { value: '' } } } } }], edges: [] } }
  const install = typescript => {
    const bundle = { engine: 'lfx==1.13.1', flow, modules: {}, children: {}, typescript }
    const flowDigest = lfxDigest(bundle)
    const path = join(root, 'mcp/compositions', id, 'versions', flowDigest)
    mkdirSync(path, { recursive: true })
    writeFileSync(join(path, 'bundle.json'), JSON.stringify(bundle))
    return { bundle, path, config: { engine: 'lfx', workflow: id, flowDigest } }
  }
  const current = install(`export const create = () => ({ async artifacts(result, { shared, runId }) {
    await shared.finishRendering
    return ['report', 'chat'].map(id => ({ id, filename: id + '.txt', contentType: 'text/plain', body: result.fact + ':' + runId }))
  } })`)
  const prior = install(`export const create = () => ({ artifacts: () => [{ id: 'report', filename: 'report.txt', contentType: 'text/plain', body: 'prior' }] })`)
  const missingRenderer = install('export const create = () => ({})')
  const request = { compositionId: id, input: {}, catalog: {}, version: {} }
  const result = { fact: 'frozen' }
  const finishRendering = Promise.withResolvers(), rendering = Promise.withResolvers()
  const start = (version, prepare = context => workflow.prepare({}, version.config, AbortSignal.timeout(5000), context)) => store.start({
    ...request, config: version.config, executionId: version.config.flowDigest,
  }, workflow, async () => ({ result }), prepare)
  const inFlight = start(current, async context => {
    const snapshot = await workflow.prepare({}, current.config, AbortSignal.timeout(5000), context)
    Object.defineProperty(snapshot, 'finishRendering', { get() { rendering.resolve(); return finishRendering.promise } })
    return snapshot
  })
  try {
    await Promise.race([rendering.promise, inFlight.then(() => assert.fail('Run 没有等待冻结包渲染'))])
    const [runId] = store.active(), run = store.inspect(runId)
    assert.equal(run.status, 'running')
    assert.deepEqual(run.artifacts, [])
    rmSync(current.path, { recursive: true })
    const old = await start(prior)
    assert.deepEqual(old.artifacts.map(item => item.id), ['report'])
    assert.equal(store.artifact(old.run_id, 'report').body, 'prior')
  } finally { finishRendering.resolve() }
  const completed = await inFlight
  assert.equal(completed.status, 'completed')
  assert.deepEqual(completed.artifacts.map(item => item.id), ['report', 'chat'])
  assert.equal(store.artifact(completed.run_id, 'chat').body, `${result.fact}:${completed.run_id}`)
  const failed = await start(missingRenderer)
  assert.equal(failed.status, 'failed')
  assert.deepEqual(failed.result, result)
  assert.deepEqual(failed.artifacts, [])
  assert.match(failed.error, new RegExp(`${failed.run_id}.*${missingRenderer.config.flowDigest}.*缺少产物函数`))
  assert.throws(() => workflow.artifacts(result, { runId: 'missing', config: current.config, shared: {} }), /缺少 Run 冻结包/)
  assert.throws(() => workflow.artifacts(result, { runId: 'mismatch', config: current.config, shared: { lfxBundle: prior.bundle } }), /冻结包与发布摘要不一致/)
  assert.deepEqual(workflow.artifacts(result), legacy.artifacts())
  assert.deepEqual(workflow.artifacts(result, { runId: 'legacy', config: {}, shared: {} }), legacy.artifacts())
  assert.deepEqual(lfxWorkflow(root, id, legacy, invoke).artifacts(result, { runId: 'other', config: current.config, shared: {} }), legacy.artifacts())
})

test('LFX服务禁用用户site，同名用户包不能覆盖运行资源且不改通用Python环境', async t => {
  const root = mkdtempSync(join(tmpdir(), 'lfx-user-site-'))
  const keys = ['HEP_LFX_PYTHON', 'PYTHONUSERBASE', 'PYTHONNOUSERSITE']
  const original = Object.fromEntries(keys.map(key => [key, process.env[key]]))
  t.after(() => {
    for (const [key, value] of Object.entries(original)) { if (value === undefined) delete process.env[key]; else process.env[key] = value }
    rmSync(root, { recursive: true, force: true })
  })
  const clean = { ...process.env, PYTHONHOME: undefined, PYTHONPATH: undefined }
  const info = spawnSync(process.env.HEP_PYTHON || 'python3', ['-c', 'import json,os,sys; print(json.dumps({"python":os.path.realpath(sys._base_executable),"version":"%d.%d"%sys.version_info[:2]}))'], { encoding: 'utf8', env: clean })
  assert.equal(info.status, 0, info.stderr)
  const base = JSON.parse(info.stdout), user = join(root, 'user'), bundled = join(root, 'resources/site')
  const userSite = join(user, 'lib', `python${base.version}`, 'site-packages')
  for (const directory of [userSite, bundled]) mkdirSync(directory, { recursive: true })
  writeFileSync(join(userSite, 'hep_lfx_site_probe.py'), 'VALUE = "user"\n')
  writeFileSync(join(bundled, 'hep_lfx_site_probe.py'), 'VALUE = "bundled"\n')
  const report = join(root, 'probe.json'), probe = join(root, 'probe.py')
  writeFileSync(probe, `import json,site,sys\nsys.path.append(${JSON.stringify(bundled)})\nimport hep_lfx_site_probe\nvalue={"value":hep_lfx_site_probe.VALUE,"user_site":site.ENABLE_USER_SITE}\nwith open(${JSON.stringify(report)},"w") as output: json.dump(value,output)\nprint(json.dumps(value))\n`)
  const baseline = spawnSync(base.python, [probe], { encoding: 'utf8', env: { ...clean, PYTHONUSERBASE: user, PYTHONNOUSERSITE: '0' } })
  assert.equal(baseline.status, 0, baseline.stderr)
  assert.deepEqual(JSON.parse(baseline.stdout), { value: 'user', user_site: true })
  const wrapper = join(root, 'python-probe')
  writeFileSync(wrapper, `#!${process.execPath}\nconst result=require('node:child_process').spawnSync(${JSON.stringify(base.python)},[${JSON.stringify(probe)}],{stdio:'inherit',env:process.env});process.exit(result.status??1)\n`, { mode: 0o755 })
  process.env.HEP_LFX_PYTHON = wrapper
  process.env.PYTHONUSERBASE = user
  process.env.PYTHONNOUSERSITE = '0'
  const workflow = lfxWorkflow(root, 'probe', {}, async () => undefined)
  const lfxBundle = { engine: 'lfx==1.13.1', flow: { data: { nodes: [], edges: [] } }, modules: {}, children: {} }
  await assert.rejects(workflow.execute({}, { engine: 'lfx' }, { ...context(), shared: { lfxBundle } }), /LFX 进程已退出/)
  assert.deepEqual(JSON.parse(readFileSync(report, 'utf8')), { value: 'bundled', user_site: false })
  assert.equal(process.env.PYTHONNOUSERSITE, '0')
  const after = spawnSync(base.python, [probe], { encoding: 'utf8', env: { ...clean, PYTHONUSERBASE: user, PYTHONNOUSERSITE: '0' } })
  assert.equal(after.status, 0, after.stderr)
  assert.deepEqual(JSON.parse(after.stdout), { value: 'user', user_site: true })
})

test('写入工作流的只读声明保存在固定版本及公开目录，原有巡检保持只读', () => {
  const read = compositionConfig({ kind: 'workflow', workflow: 'check', toolName: 'check', title: '检查', description: '' })
  const write = compositionConfig({ ...read, readonly: false })
  assert.equal(compositionReadonly(read), true)
  assert.equal(compositionReadonly(write), false)
  assert.notEqual(compositionVersionId(read), compositionVersionId(write))
  const entry = { id: 'check' }; publishCompositionVersion(entry, write)
  const service = publishedCompositionService({ compositions: [entry] })
  assert.equal(compositionReadonly(service.publishedTools[0]), false)
  assert.ok(service.builtinTools.every(compositionReadonly))
  assert.throws(() => compositionConfig({ ...write, readonly: 'false' }), /只读声明/)
})

test('写入失去回执不重试，相同参数的独立调用不合并，轮询读取新状态', async () => {
  let writes = 0, reads = 0
  const callback = lfxCallbacks({ connections: { soc: 'soc' } }, context(), async (connection, operation, args, signal, fingerprint) => {
    assert.equal(connection, 'soc'); assert.equal(fingerprint, 'fixed'); assert.equal(signal.aborted, false)
    if (operation === 'submit') { writes++; throw new Error('ECONNRESET') }
    return { state: ++reads }
  })
  const invoke = operation => callback({ action: 'invoke', connection: 'soc', operation, arguments: { id: 1 } })
  await assert.rejects(invoke('submit'), /ECONNRESET/)
  assert.equal(writes, 1)
  await assert.rejects(invoke('submit'), /ECONNRESET/)
  assert.equal(writes, 2)
  assert.deepEqual(await invoke('status'), { state: 1 })
  assert.deepEqual(await invoke('status'), { state: 2 })
  await assert.rejects(callback({ action: 'invoke', connection: 'other' }), /未绑定/)
  assert.equal(writes, 2)
})

test('TypeScript 组件按宿主冻结绑定和节点派发，拒绝旧标识及跨分支请求', async () => {
  const ctx = context(), events = []
  const binding = 'a'.repeat(64)
  ctx.progress = function (value) { events.push({ node: this.nodeId, value }) }
  const callback = lfxCallbacks({ connections: {} }, ctx, async () => assert.fail('不应调用上游'), new Map([[binding, {
    components: { echo: async (input, config, current) => { current.progress.call(current, { result: input }); return { ...input, node: current.nodeId } } },
    paths: [/^root\/child\/step$/],
  }]]))
  const invoke = { action: 'component', component_binding: binding, name: 'echo', node_id: 'root/child/step', input: { ok: true } }
  assert.deepEqual(await callback(invoke), { ok: true, node: 'root/child/step' })
  await assert.rejects(callback({ ...invoke, component_binding: 'b'.repeat(64) }), /冻结包/)
  await assert.rejects(callback({ ...invoke, component_binding: undefined, module_digest: binding }), /冻结包/)
  await assert.rejects(callback({ ...invoke, node_id: 'root/other/step' }), /冻结包/)
  await assert.rejects(callback({ ...invoke, name: 'missing' }), /冻结包/)
  await assert.rejects(callback({ ...invoke, name: 'toString' }), /冻结包/)
  assert.deepEqual(events, [{ node: 'root/child/step', value: { result: { ok: true } } }])
})
