import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { custom, edge, flow, node, runLfxNative } from './native-engine.mts'

const childKey = 'check:fixed'
const rootBinding = 'a'.repeat(64)
const childBinding = 'b'.repeat(64)
const echoBody = ' async def build(self)->Data:\n  from hep_lfx import component\n' +
  '  return Data(data=await component("echo",payload(self.value),self._id))\n'

function callChild(id: string, output = false) {
  return node('HepChild', id, { output, composition_id: 'check', version_id: 'fixed' })
}

function childBundle(child: ReturnType<typeof flow>) {
  return { children: { [childKey]: { flow: child, children: {}, modules: {} } }, modules: {} }
}

function assertStepError(step: Awaited<ReturnType<typeof runLfxNative>>['steps'][number], pattern: RegExp) {
  assert.ok(step?.status === 'error', '原生步骤应返回错误')
  assert.match(step.error, pattern)
}

test('相同输入进入两个独立的固定子编排时各自完成', async t => {
  const body = flow([
    node('HepInput', 'input'),
    custom('check', ' async def build(self)->Data:\n  await callback("work")\n' +
      '  return Data(data={"index":payload(self.value)["item"],"snapshot":current_run.get()["shared"]["snapshot"]})\n', { output: true }),
  ], [edge('input', 'check')])
  const child = flow([
    node('HepInput', 'input'),
    node('HepBatch', 'batch', { output: true, concurrency: 3, body }),
  ], [edge('input', 'batch')])
  const parent = flow([
    node('HepInput', 'input'), callChild('first'), callChild('second'),
    custom('join', ' def build(self)->Data:\n  assert len(self.value)==2\n  return self.value[0]\n', { isList: true, output: true }),
  ], [edge('input', 'first'), edge('input', 'second'), edge('first', 'join'), edge('second', 'join')])
  const items = [1, 2, 3]
  let work = 0
  const result = await runLfxNative(t, {
    steps: [{ kind: 'graph', flow: parent, input: { items } }],
    context: { token: 'test', shared: { snapshot: 'frozen' }, bundle: childBundle(child) },
    onCallback(event, { headers }) {
      if (event.action === 'work') work++
      if (event.action === 'batch-plan') {
        assert.deepEqual(event, { action: 'batch-plan', total: 3, concurrency: 3 })
        assert.equal(headers.authorization, 'Bearer test')
        return { workers: 3 }
      }
      return null
    },
  })
  assert.deepEqual(result.steps, [{ status: 'ok', value: { items: items.map(index => ({ index, snapshot: 'frozen' })) } }])
  assert.equal(work, 6)
})

function fixtureIdentity(value: Record<string, unknown>) {
  return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ': ' + JSON.stringify(value[key])).join(', ') + '}'
}

for (const { label, protocol, cacheIdentity, useHostIdentity } of [
  { label: '当前协议', protocol: '1', cacheIdentity: true, useHostIdentity: true },
  { label: '旧宿主', protocol: '1', cacheIdentity: null, useHostIdentity: false },
  { label: '无标记 Worker', protocol: null, cacheIdentity: true, useHostIdentity: false },
]) {
  test(`${label}复用等价输入的固定子任务并隔离不同路径`, async t => {
    const child = flow([node('HepInput', 'input'),
      custom('work', ' async def build(self)->Data:\n  await callback("work")\n  return self.value\n', { output: true })], [edge('input', 'work')])
    const initial = { target: 'fixture', limit: 3 }
    const cases = [
      { id: 'child', input: initial },
      { id: 'child', input: { limit: 3, target: 'fixture' } },
      { id: 'child', input: { target: 'different' } },
      { id: 'other', input: initial },
    ]
    const observed: Record<string, unknown>[] = []
    const identity = (value: Record<string, unknown>) => createHash('sha256').update(fixtureIdentity(value)).digest('hex')
    const result = await runLfxNative(t, {
      steps: cases.map(({ id, input }) => ({
        kind: 'graph', flow: flow([node('HepInput', 'input'), callChild(id, true)], [edge('input', id)]), input,
      })),
      context: { bundle: childBundle(child), component_protocol: protocol,
        validate_child_contracts: true, child_cache_identity: cacheIdentity },
      onCallback(event) {
        observed.push(event)
        if (event.action === 'child-input') {
          const value = event.value as Record<string, unknown>
          return event.cache_identity === true ? { value, cache_identity: identity(value) } : value
        }
        if (event.action === 'child-output') return event.value
        return null
      },
    })
    assert.deepEqual(result.steps, cases.map(({ input }) => ({ status: 'ok', value: input })))
    const inputs = observed.filter(event => event.action === 'child-input')
    assert.equal(inputs.length, 4)
    assert.ok(inputs.every(event => (event.cache_identity ?? false) === useHostIdentity))
    assert.equal(observed.filter(event => event.action === 'work').length, 3)
    assert.equal(observed.filter(event => event.action === 'child-output').length, 3)
    const cacheKey = useHostIdentity ? identity(initial) : fixtureIdentity(initial)
    assert.ok(result.childTaskKeys.includes(`root/child:${childKey}:${cacheKey}`))
    assert.ok(result.childTaskKeys.includes(`root/other:${childKey}:${cacheKey}`))
  })
}

test('TypeScript 组件随当前根节点或固定子节点绑定', async t => {
  const child = flow([node('HepInput', 'input'), custom('typed', echoBody, { output: true })], [edge('input', 'typed')])
  const parent = flow([
    node('HepInput', 'input'), custom('before', echoBody), callChild('child'), custom('after', echoBody, { output: true }),
  ], [edge('input', 'before'), edge('before', 'child'), edge('child', 'after')])
  const input = { target: 'test' }
  const observed: Record<string, unknown>[] = []
  const result = await runLfxNative(t, {
    steps: [{ kind: 'graph', flow: parent, input }],
    context: { bundle: childBundle(child), component_protocol: '1',
      component_bindings: { binding: rootBinding, children: { [childKey]: { binding: childBinding, children: {} } } } },
    onCallback(event) {
      if (event.action !== 'component') return null
      observed.push(event)
      return event.input
    },
  })
  assert.deepEqual(result.steps, [{ status: 'ok', value: input }])
  assert.deepEqual(observed.map(event => [event.node_id, event.component_binding]), [
    ['root/before', rootBinding], ['root/child/typed', childBinding], ['root/after', rootBinding],
  ])
  assert.ok(observed.every(event => !Object.hasOwn(event, 'module_digest')))
})

test('TypeScript 回调沿用 Run 截止时间，普通调用保留读取超时', async t => {
  const timeoutByAction = new Map<string, unknown>()
  const result = await runLfxNative(t, {
    steps: [
      { kind: 'component', name: 'observe', input: {}, nodeId: 'observe' },
      { kind: 'invoke', connection: 'fixture', operation: 'get_status', arguments: {} },
    ],
    context: { component_protocol: '1', component_bindings: { binding: rootBinding, children: {} } },
    onCallback(event, { timeout }) {
      const action = String(event.action)
      timeoutByAction.set(action, timeout)
      if (action === 'component') assert.equal(event.component_binding, rootBinding)
      return action
    },
  })
  assert.deepEqual(result.steps, [{ status: 'ok', value: 'component' }, { status: 'ok', value: 'invoke' }])
  assert.deepEqual([...timeoutByAction], [
    ['component', { connect: 65, read: null, write: 65, pool: 65 }],
    ['invoke', { connect: 65, read: 65, write: 65, pool: 65 }],
  ])
})

for (const { label, context } of [
  { label: '缺少运行绑定', context: { bundle: { typescript: 'old source alone' } } },
  { label: '绑定为数字', context: { component_bindings: { binding: 31, children: {} } } },
  { label: '短绑定', context: { component_bindings: { binding: 'a'.repeat(63), children: {} } } },
  { label: '大写绑定', context: { component_bindings: { binding: 'A'.repeat(64), children: {} } } },
  { label: '绑定末尾换行', context: { component_bindings: { binding: 'a'.repeat(64) + '\n', children: {} } } },
]) {
  test(`${label}时 TypeScript 组件在派发前拒绝`, async t => {
    const requests: unknown[] = []
    const result = await runLfxNative(t, {
      steps: [{ kind: 'component', name: 'echo', input: { target: 'fixture' }, nodeId: 'typed' }],
      context: { ...context, component_protocol: '1' },
      onCallback(event) { requests.push(event); return null },
    })
    assert.equal(result.steps.length, 1)
    assertStepError(result.steps[0], /TypeScript 组件绑定/)
    assert.deepEqual(requests, [])
  })
}

test('固定子节点不能借用根绑定或其他子编排的绑定', async t => {
  const child = flow([node('HepInput', 'input'), custom('typed', echoBody, { output: true })], [edge('input', 'typed')])
  const parent = flow([node('HepInput', 'input'), callChild('child', true)], [edge('input', 'child')])
  const requests: unknown[] = []
  const result = await runLfxNative(t, {
    steps: [{ kind: 'graph', flow: parent, input: { target: 'fixture' } }],
    context: { bundle: childBundle(child), component_protocol: '1',
      component_bindings: { binding: rootBinding, children: { 'other:fixed': { binding: childBinding, children: {} } } } },
    onCallback(event) {
      if (event.action === 'component') requests.push(event)
      return null
    },
  })
  assert.equal(result.steps.length, 1)
  assertStepError(result.steps[0], /TypeScript 组件绑定/)
  assert.deepEqual(requests, [])
})
