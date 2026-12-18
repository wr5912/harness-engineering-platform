import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import test, { type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { lfxWorkflow } from '../src/lfx-runtime.ts'
import type { CompositionConfig } from '../contracts/composition-config.ts'
import type { CompositionWorkflow } from '../contracts/composition-runtime.ts'
import { lfxHistoricalRuntimePath, lfxRuntimeDirectory, lfxRuntimeResourcePath } from '../contracts/lfx-runtime-layout.ts'
import { custom, edge, flow, node, renderNativeFlow } from './lfx/native-engine.mts'
import { lfxFixtureApiKey as apiKey, lfxFixtureRequest as request, startLfxFixture } from './lfx/native-http.mts'

const program = fileURLToPath(new URL('../../../../', import.meta.url))
const directory = lfxRuntimeDirectory(program)
const python = process.env.HEP_LFX_PYTHON ?? ''
const skip = !existsSync(python) && '请通过统一入口准备锁定的 LFX Runtime'
let legacyServer: string

if (!skip) {
  const previous = process.env.HEP_ROOT
  const selected = mkdtempSync(join(tmpdir(), 'hep-lfx-current-worker-'))
  test.after(() => {
    if (previous === undefined) delete process.env.HEP_ROOT
    else process.env.HEP_ROOT = previous
    rmSync(selected, { recursive: true, force: true })
  })
  const resources = join(selected, lfxRuntimeResourcePath)
  mkdirSync(resources, { recursive: true })
  writeFileSync(join(dirname(dirname(resources)), 'package.json'), JSON.stringify({ exports: {
    './lfx-runtime-layout': './contracts/lfx-runtime-layout.ts',
  } }))
  for (const file of ['server.py', 'hep_lfx.py']) copyFileSync(join(directory, file), join(resources, file))
  legacyServer = join(selected, lfxHistoricalRuntimePath, 'server.py')
  mkdirSync(dirname(legacyServer), { recursive: true })
  symlinkSync(relative(dirname(legacyServer), join(resources, 'server.py')), legacyServer)
  process.env.HEP_ROOT = selected
}

function startWorker(t: TestContext, protocol?: '1', entry = join(directory, 'server.py')) {
  return startLfxFixture(t, { python, entry, protocol })
}

const apiHeaders = { 'content-type': 'application/json', 'x-api-key': apiKey }
const runHeaders = { ...apiHeaders, 'x-hep-run': '1' }

test('LFX Worker 的启动标记决定组件协议，提交方不能切换协议', { skip, timeout: 45_000 }, async t => {
  const body = ` async def build(self)->Data:
  from hep_lfx import component
  return Data(data=await component("echo",payload(self.value),self._id))
`
  const graph = await renderNativeFlow(t, flow([node('HepInput', 'input'), custom('typed', body, { output: true })], [edge('input', 'typed')]))
  assert.ok(graph && typeof graph === 'object' && 'data' in graph)
  const source = 'legacy fixture'
  for (const marked of [false, true]) {
    await t.test(marked ? '当前 Worker 拒绝旧信封并接受当前绑定' : '仅经旧 server.py 链接启动也保留旧组件信封', async t => {
      const received: unknown[] = []
      const callbackServer = createServer(async (request, response) => {
        if (request.headers.authorization !== 'Bearer fixture') {
          response.writeHead(401).end()
          return
        }
        let text = ''
        for await (const chunk of request) text += chunk
        const event = JSON.parse(text)
        if (event.action === 'component') received.push(event)
        response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ value: event.input ?? null }))
      }).listen(0, '127.0.0.1')
      t.after(() => {
        callbackServer.closeAllConnections()
        return new Promise<void>(resolve => callbackServer.close(() => resolve()))
      })
      await once(callbackServer, 'listening')
      const address = callbackServer.address()
      assert.ok(address && typeof address === 'object')
      const callback = 'http://127.0.0.1:' + address.port
      const url = marked ? await startWorker(t, '1') : await startWorker(t, undefined, legacyServer)
      const input = { target: 'fixture' }
      const invoke = async (binding?: string) => {
        const flowId = randomUUID()
        const upload = await request(url + '/flows/upload/', 'POST', apiHeaders,
          JSON.stringify({ id: flowId, name: 'offline fixture', data: graph.data }))
        assert.ok(upload.status >= 200 && upload.status < 300, upload.text)
        try {
          const run = await request(url + '/api/v2/workflows', 'POST', runHeaders, JSON.stringify({
            flow_id: flowId, mode: 'stream', stream_protocol: 'langflow', expose_graph_state: true,
            hep_context: {
              bundle: { typescript: source }, input, callback, token: 'fixture', component_protocol: marked ? null : '1',
              ...(binding ? { component_bindings: { binding, children: {} } } : {}),
            },
          }))
          assert.equal(run.status, 200, run.text)
          return run.text.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)).event)
        } finally {
          const removed = await request(url + '/flows/' + flowId, 'DELETE', apiHeaders)
          assert.ok(removed.status >= 200 && removed.status < 300, removed.text)
        }
      }
      const base = { action: 'component', name: 'echo', node_id: 'root/typed', input }
      const events = await invoke()
      if (marked) {
        assert.deepEqual(received, [])
        assert.ok(events.includes('error'))
        const binding = 'a'.repeat(64)
        const success = await invoke(binding)
        assert.ok(success.includes('end'))
        assert.ok(!success.includes('error'))
        assert.deepEqual(received, [{ ...base, component_binding: binding }])
      } else {
        assert.ok(events.includes('end'))
        assert.ok(!events.includes('error'))
        assert.deepEqual(received, [{ ...base, module_digest: createHash('sha256').update(source).digest('hex') }])
      }
    })
  }
})

test('LFX Worker 仅接受当前请求上下文，旧登记入口保持退役', { skip, timeout: 25_000 }, async t => {
  const url = await startWorker(t, '1')
  const path = url + '/api/v2/workflows'
  assert.equal((await request(url + '/hep/runs/retired', 'POST', apiHeaders, '{}')).status, 404)
  assert.equal((await request(url + '/hep/runs/retired', 'DELETE', apiHeaders)).status, 404)
  assert.equal((await request(path, 'POST', runHeaders, '{}')).status, 403)
  assert.equal((await request(path, 'POST', { ...runHeaders, 'x-api-key': 'invalid' }, '{"hep_context":{}}')).status, 403)
  assert.equal((await request(path, 'POST', runHeaders, '{')).status, 400)
  assert.equal((await request(url + '/health')).status, 200)
})

test('LFX 官方接口将原生 Graph 节点异常经宿主摘要后写入 Run 进度', { skip, timeout: 25_000 }, async t => {
  const body = String.raw` def build(self)->Data:
  raise ValueError("合成节点失败 cookie=fixture-secret\n继续 " + "界" * 400)
`
  const graph = await renderNativeFlow(t, flow([node('HepInput', 'input'), custom('broken', body, { output: true })], [edge('input', 'broken')]))
  const prior: CompositionWorkflow = { inputSchema: {}, sourceDigest: 'fixture', connections: () => [] }
  const workflow = lfxWorkflow(directory, 'error-fixture', prior, async () => assert.fail('节点失败不能请求上游'))
  const config = { engine: 'lfx', title: 'error fixture' } as CompositionConfig
  const events: Array<{ id: string; status?: string; error?: string; failure?: unknown }> = []
  await assert.rejects(workflow.execute!({}, config, {
    runId: 'fixture', nodeId: 'root', signal: AbortSignal.timeout(15_000),
    shared: { lfxBundle: { engine: 'lfx==1.13.1', flow: graph, modules: {}, children: {} } },
    call: work => work(), map: (items, work) => Promise.all(items.map(work)),
    progress(value) { events.push({ id: this.nodeId, ...value }) },
  }), /LFX.*失败/u)
  const failed = events.find(event => event.id === 'root/broken' && event.status === 'failed')
  assert.ok(failed?.error)
  assert.match(failed.error, /^ValueError: 合成节点失败 cookie=.* 继续 /u)
  assert.doesNotMatch(failed.error, /fixture-secret|\n/u)
  assert.equal(failed.failure, undefined)
  assert.equal([...failed.error.slice('ValueError: '.length)].length, 300)
})

test('LFX 批次经宿主生成单项失败回执，保留输入身份与相邻成功项', { skip, timeout: 25_000 }, async t => {
  const code = String.raw` def build(self)->Data:
  if payload(self.value)["item"] != "ok":
   raise ValueError("合成单项失败 cookie=fixture-secret\n继续 " + "界" * 400)
  return Data(data={"id": "ok", "complete": True})
`
  const body = flow([node('HepInput', 'input'), custom('check', code, { output: true })], [edge('input', 'check')])
  const batch = node('HepBatch', 'batch', { concurrency: 2, body, output: true })
  const graph = await renderNativeFlow(t, flow([node('HepInput', 'input'), batch], [edge('input', 'batch')]))
  const prior: CompositionWorkflow = { inputSchema: {}, sourceDigest: 'fixture', connections: () => [] }
  const workflow = lfxWorkflow(directory, 'batch-item-fixture', prior, async () => assert.fail('批次回执不请求上游'))
  const config = { engine: 'lfx', title: 'batch item fixture' } as CompositionConfig
  const failed = { id: 'failed', complete: true, status: 'completed', error: 'prior' }
  const input = { tag: 'batch', items: [failed, 'ok', ['failed']] }
  const result = await workflow.execute!(input, config, {
    runId: 'fixture', nodeId: 'root', signal: AbortSignal.timeout(15_000),
    shared: { lfxBundle: { engine: 'lfx==1.13.1', flow: graph, modules: {}, children: {} } },
    call: work => work(), map: (items, work) => Promise.all(items.map(work)), progress() {},
  })
  assert.equal(result.tag, 'batch')
  const [first, middle, last] = result.items
  assert.deepEqual(middle, { id: 'ok', complete: true })
  const { error, ...receipt } = first
  assert.deepEqual(receipt, { id: 'failed', status: 'failed', complete: false })
  assert.deepEqual(last, { item: ['failed'], status: 'failed', complete: false, error })
  assert.match(error, /合成单项失败.*cookie=.*继续/u)
  assert.doesNotMatch(error, /fixture-secret|\n/u)
  assert.ok([...error].length < 400, '失败回执应使用有界摘要')
  assert.equal(failed.complete, true)
})
