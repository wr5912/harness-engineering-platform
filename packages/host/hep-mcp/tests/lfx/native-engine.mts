import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { after, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { lfxRuntimeDirectory } from '../../contracts/lfx-runtime-layout.ts'
import { lfxFixtureEnvironment } from './native-http.mts'

type Builtin = 'HepInput' | 'HepBatch' | 'HepChild'
type GraphNode = { type: Builtin | 'custom'; id: string; values: Record<string, unknown>; body?: string }
type GraphEdge = { source: string; target: string; port: string }
type Graph = { nodes: GraphNode[]; edges: GraphEdge[] }

export const node = (type: Builtin, id: string, values: Record<string, unknown> = {}): GraphNode => ({ type, id, values })
export const custom = (id: string, body: string, values: { outputs?: string; isList?: boolean; output?: boolean } = {}): GraphNode =>
  ({ type: 'custom', id, body, values })
export const edge = (source: string, target: string, port = 'result'): GraphEdge => ({ source, target, port })
export const flow = (nodes: GraphNode[], edges: GraphEdge[]): Graph => ({ nodes, edges })

type Step = { kind: 'graph'; flow: Graph; input: unknown } | { kind: 'render'; flow: Graph }
  | { kind: 'component'; name: string; input: unknown; nodeId: string }
  | { kind: 'invoke'; connection: string; operation: string; arguments: Record<string, unknown> }
type Result = { status: 'ok'; value: unknown } | { status: 'error'; error: string } | { status: 'cancelled' }
type Receipt = { steps: Result[]; childTaskKeys: string[] }
type Event = { action: string; [key: string]: any }
type Callback = (event: Event, controls: {
  headers: Record<string, string>; timeout: Record<string, number | null>; signal: AbortSignal; cancel: () => void
}) => unknown | Promise<unknown>
type Options = { steps: Step[]; context?: Record<string, unknown>; onCallback?: Callback }
type Frame = { kind: 'callback'; id: number; event: Event; headers: Record<string, string>; timeout: Record<string, number | null> }
  | { kind: 'callback-cancelled'; id: number } | { kind: 'receipt'; receipt: Receipt } | { kind: 'failure'; error: string }

const program = fileURLToPath(new URL('../../../../../', import.meta.url))
const framePrefix = '@hep-lfx-fixture '

const nativeBridge = String.raw`
import asyncio
import json
import sys

sys.path.insert(0, sys.argv[1])
import httpx
from hep_lfx import HepInput, HepBatch, HepChild, CALLBACK_TIMEOUT, component, current_run, invoke, run_graph

def emit(frame):
    print('@hep-lfx-fixture ' + json.dumps(frame), flush=True)

def render_node(spec):
    values = dict(spec['values'])
    output = values.pop('output', False)
    name = spec['type']
    if name == 'custom':
        outputs = values.pop('outputs', '[Output(name="result",method="build")]')
        is_list = values.pop('isList', False)
        code = ('from hep_lfx import HepComponent, payload, current_run, callback, component\n'
                'from lfx.io import DataInput, Output\nfrom lfx.schema import Data\n'
                'import asyncio\nclass TestComponent(HepComponent):\n'
                f' inputs=[DataInput(name="value",is_list={is_list},required=True)]\n'
                f' outputs={outputs}\n' + spec['body'])
        namespace = {}
        exec(code, namespace)
        cls = namespace['TestComponent']
    else:
        cls = {'HepInput': HepInput, 'HepBatch': HepBatch, 'HepChild': HepChild}[name]
        code = f'from hep_lfx import {name} as BaseComponent\nclass {name}(BaseComponent):\n pass\n'
    if name == 'HepBatch':
        values['body'] = render_flow(values['body'])
    native = cls(_code=code).to_frontend_node()['data']['node']
    for key, value in values.items():
        native['template'][key]['value'] = value
    native['is_output'] = output
    identity = spec['id']
    return {'id': identity, 'position': {'x': 0, 'y': 0},
            'data': {'id': identity, 'type': cls.__name__, 'node': native}}

def render_edge(spec):
    source, target = spec['source'], spec['target']
    return {'source': source, 'target': target, 'data': {
        'sourceHandle': {'id': source, 'name': spec['port'], 'dataType': 'Data', 'output_types': ['Data']},
        'targetHandle': {'id': target, 'fieldName': 'value', 'inputTypes': ['Data'], 'type': 'DataInput'}}}

def render_flow(spec):
    return {'data': {'nodes': [render_node(node) for node in spec['nodes']],
                     'edges': [render_edge(edge) for edge in spec['edges']]}}

def render_bundle(bundle):
    children = {key: {**render_bundle(child), 'flow': render_flow(child['flow'])}
                for key, child in bundle.get('children', {}).items()}
    return {**bundle, 'children': children}

def messages(error):
    parts = [str(error)]
    for child in getattr(error, 'exceptions', []):
        parts.extend(messages(child))
    if error.__cause__ is not None:
        parts.extend(messages(error.__cause__))
    return parts

async def call(step):
    kind = step['kind']
    if kind == 'render':
        return render_flow(step['flow'])
    if kind == 'graph':
        return await run_graph(render_flow(step['flow']), step['input'], 'root')
    if kind == 'component':
        return await component(step['name'], step['input'], step['nodeId'])
    if kind == 'invoke':
        return await invoke(step['connection'], step['operation'], step['arguments'])
    raise ValueError('未知 LFX 原生测试入口')

async def execute(steps):
    results = []
    for step in steps:
        try:
            results.append({'status': 'ok', 'value': await call(step)})
        except asyncio.CancelledError:
            results.append({'status': 'cancelled'})
            break
        except Exception as error:
            results.append({'status': 'error', 'error': ' | '.join(dict.fromkeys(messages(error)))})
    return results

async def main():
    pending = {}
    next_id = 0

    async def exchange(request):
        nonlocal next_id
        next_id += 1
        identity = next_id
        answer = pending[identity] = asyncio.get_running_loop().create_future()
        emit({'kind': 'callback', 'id': identity, 'event': json.loads(request.content),
              'headers': dict(request.headers), 'timeout': request.extensions['timeout']})
        try:
            response = await answer
        except asyncio.CancelledError:
            emit({'kind': 'callback-cancelled', 'id': identity})
            raise
        finally:
            pending.pop(identity, None)
        if 'error' in response:
            raise RuntimeError(response['error'])
        return httpx.Response(200, json={'value': response.get('value')})

    async def run(payload):
        try:
            async with httpx.AsyncClient(timeout=CALLBACK_TIMEOUT, trust_env=False,
                                         transport=httpx.MockTransport(exchange)) as client:
                context = {'component_protocol': '1', 'shared': {'snapshot': 'frozen'}, 'token': 'test',
                           **payload.get('context', {})}
                context['bundle'] = render_bundle(context.get('bundle', {}))
                token = current_run.set({**context, 'client': client, 'callback': 'http://lfx-fixture.invalid'})
                try:
                    results = await execute(payload['steps'])
                    receipt = {'steps': results, 'childTaskKeys': list(current_run.get().get('child_tasks', {}))}
                finally:
                    current_run.reset(token)
            emit({'kind': 'receipt', 'receipt': receipt})
        except Exception as error:
            emit({'kind': 'failure', 'error': ' | '.join(dict.fromkeys(messages(error)))})

    task = None
    while line := await asyncio.to_thread(sys.stdin.readline):
        message = json.loads(line)
        if message['kind'] == 'run':
            if task is not None:
                await task
            task = asyncio.create_task(run(message))
        elif message['kind'] == 'cancel':
            if task is not None:
                task.cancel()
        else:
            answer = pending.get(message['id'])
            if answer is not None and not answer.done():
                answer.set_result(message)
    if task is not None:
        if not task.done():
            task.cancel()
        await asyncio.gather(task, return_exceptions=True)

asyncio.run(main())
`

type ActiveCase = { onCallback?: Callback; settle: (result: Receipt | Error) => void }

function createNativeProcess() {
  const python = process.env.HEP_LFX_PYTHON
  assert.ok(python, '请通过统一入口准备锁定 LFX Python')
  const child = spawn(python, ['-B', '-E', '-s', '-c', nativeBridge, lfxRuntimeDirectory(program)], {
    env: lfxFixtureEnvironment(), stdio: ['pipe', 'pipe', 'pipe'],
  })
  const lines = createInterface({ input: child.stdout })
  const pending = new Map<number, AbortController>()
  let log = ''
  let active: ActiveCase | undefined
  let closing = false
  let killTimer: ReturnType<typeof setTimeout> | undefined
  const record = (chunk: string) => { log = (log + chunk).slice(-8000) }
  child.stderr.setEncoding('utf8').on('data', record)
  child.stdin.on('error', () => {})
  const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => {
    child.once('close', (code, signal) => resolve({ code, signal }))
  })
  function close() {
    if (!closing) {
      closing = true
      child.stdin.end()
      killTimer = setTimeout(() => child.kill('SIGKILL'), 2_000).unref()
    }
    return closed
  }
  const send = (message: Record<string, unknown>) => {
    if (!closing && !child.stdin.destroyed) child.stdin.write(JSON.stringify(message) + '\n')
  }
  function finish(result: Receipt | Error) {
    const finished = active
    active = undefined
    for (const controller of pending.values()) controller.abort()
    pending.clear()
    finished?.settle(result)
  }
  function reply(message: Frame) {
    if (message.kind === 'receipt') {
      if (pending.size) {
        finish(new Error(`LFX 已返回原生回执，仍有 ${pending.size} 项回调未结束`))
        void close()
      } else {
        finish(message.receipt)
      }
    } else if (message.kind === 'failure') {
      finish(new Error(`LFX 原生测试入口失败：${message.error}`))
    } else if (message.kind === 'callback-cancelled') {
      pending.get(message.id)?.abort()
      pending.delete(message.id)
    } else {
      const controller = new AbortController()
      pending.set(message.id, controller)
      const answer = (body: Record<string, unknown>) => {
        if (pending.delete(message.id)) send({ kind: 'reply', id: message.id, ...body })
      }
      const { event, headers, timeout } = message
      const onCallback = active?.onCallback
      void Promise.resolve().then(() => onCallback?.(event, {
        headers, timeout, signal: controller.signal, cancel: () => send({ kind: 'cancel' }),
      })).then(value => answer({ value }), error => answer({ error: error instanceof Error ? error.message : String(error) }))
    }
  }
  child.once('error', error => { finish(error); void close() })
  lines.on('line', line => {
    if (!line.startsWith(framePrefix)) { record(line + '\n'); return }
    try { reply(JSON.parse(line.slice(framePrefix.length)) as Frame) }
    catch (error) { finish(error as Error); void close() }
  })
  void closed.then(({ code, signal }) => {
    closing = true
    clearTimeout(killTimer)
    lines.close()
    finish(new Error(`LFX 原生测试入口退出 ${code ?? signal ?? 'unknown'}${log ? '\n' + log : ''}`))
  })
  return {
    close, get closing() { return closing },
    run(t: TestContext, { steps, context, onCallback }: Options) {
      t.signal.throwIfAborted()
      return new Promise<Receipt>((resolve, reject) => {
        const onAbort = () => { finish(new Error('LFX 原生测试已取消')); void close() }
        active = { onCallback, settle(result) {
          t.signal.removeEventListener('abort', onAbort)
          if (result instanceof Error) reject(result)
          else resolve(result)
        } }
        t.signal.addEventListener('abort', onAbort, { once: true })
        send({ kind: 'run', steps, context })
      })
    },
  }
}

let engine: ReturnType<typeof createNativeProcess> | undefined
let caseQueue: Promise<unknown> = Promise.resolve()
after(async () => { await engine?.close() })

export function runLfxNative(t: TestContext, options: Options): Promise<Receipt> {
  const result = caseQueue.then(() => {
    if (!engine || engine.closing) engine = createNativeProcess()
    return engine.run(t, options)
  })
  caseQueue = result.catch(() => {})
  return result
}

type NativeFlow = { data: { nodes: unknown[]; edges: unknown[] } }

export async function renderNativeFlow(t: TestContext, graph: Graph): Promise<NativeFlow> {
  const { steps: [result] } = await runLfxNative(t, { steps: [{ kind: 'render', flow: graph }] })
  assert.equal(result?.status, 'ok', JSON.stringify(result))
  assert.ok(result && result.status === 'ok')
  return result.value as NativeFlow
}
