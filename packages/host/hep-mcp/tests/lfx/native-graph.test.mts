import assert from 'node:assert/strict'
import { once } from 'node:events'
import test, { type TestContext } from 'node:test'
import { custom, edge, flow, node, runLfxNative } from './native-engine.mts'

type Callback = NonNullable<Parameters<typeof runLfxNative>[1]['onCallback']>
type CallbackEvent = Parameters<Callback>[0]
type NativeFlow = ReturnType<typeof flow>

function completedNodes(events: CallbackEvent[]) {
  return events.flatMap(event => typeof event.node_id === 'string' && event.status === 'completed' ? [event.node_id] : [])
}

function selectNodes(events: CallbackEvent[], candidates: string[]) {
  return new Set(completedNodes(events).map(path => path.split('/').at(-1)!).filter(id => candidates.includes(id)))
}

function batchPlans(events: CallbackEvent[]) {
  return events.filter(event => event.action === 'batch-plan')
}

async function runGraph(t: TestContext, graph: NativeFlow, input: Record<string, unknown>,
  options: { context?: Record<string, unknown>; work?: Callback; progress?: Callback } = {}) {
  const events: CallbackEvent[] = []
  const { steps } = await runLfxNative(t, {
    steps: [{ kind: 'graph', flow: graph, input }],
    context: options.context,
    async onCallback(event, controls) {
      events.push(event)
      if (event.action === 'batch-plan') {
        assert.deepEqual(Object.keys(event).sort(), ['action', 'concurrency', 'total'])
        assert.equal(controls.headers.authorization, 'Bearer test')
        const { total, concurrency } = event
        assert.ok(typeof total === 'number' && typeof concurrency === 'number')
        return { workers: Math.min(total, concurrency) }
      }
      if (event.action === 'batch-item-failure') {
        return { item: event.item, status: 'failed', complete: false, error: '宿主失败回执' }
      }
      if (event.action === 'failure-summary') {
        const { exceptions } = event.failure as { exceptions: Array<{ name: string; message: string }> }
        return `${exceptions[0].name}: ${exceptions[0].message}`
      }
      if (event.action === 'progress') return options.progress?.(event, controls)
      return options.work?.(event, controls)
    },
  })
  assert.equal(steps.length, 1)
  return { step: steps[0], events }
}

function batch(body: NativeFlow, concurrency = 3) {
  return flow([node('HepInput', 'input'), node('HepBatch', 'batch', { output: true, concurrency, body })],
    [edge('input', 'batch')])
}

function batchBody(body: string) {
  return flow([node('HepInput', 'input'), custom('check', body, { output: true })], [edge('input', 'check')])
}

const sharedBatch = () => batch(batchBody(
  ` async def build(self)->Data:
  await callback("work")
  return Data(data={"index":payload(self.value)["item"],"snapshot":current_run.get()["shared"]["snapshot"]})
`))

function router(id: string, field: string, branches: string[], asynchronous = false) {
  const names = JSON.stringify(branches)
  const methods = branches.map(branch => ` ${asynchronous ? 'async ' : ''}def route_${branch}(self)->Data:
  selected=payload(self.value)[${JSON.stringify(field)}]
  for name in ${names}:
   if name!=selected:self.stop(name)
  self.graph.exclude_branches_conditionally(self._id,[name for name in ${names} if name!=selected])
  return self.value
`).join('')
  const outputs = '[' + branches.map(branch => `Output(name="${branch}",method="route_${branch}",group_outputs=True)`).join(',') + ']'
  return custom(id, methods, { outputs })
}

const passValue = ' def build(self)->Data:\n  return self.value\n'

async function waitForAbort(signal: AbortSignal) {
  if (!signal.aborted) await once(signal, 'abort')
}

test('所有分支只构建选中的路径并联接到唯一输出', async t => {
  const branches = ['a', 'b', 'c']
  const graph = flow([node('HepInput', 'input'), router('route', 'selected', branches, true),
    ...branches.map(branch => custom(branch, ` def build(self)->Data:
  return Data(data={"selected":"${branch}"})
`)),
    custom('merge', ' def build(self)->Data:\n  assert len(self.value)==1\n  return self.value[0]\n', { isList: true, output: true })],
  [edge('input', 'route'), ...branches.flatMap(branch => [edge('route', branch, branch), edge(branch, 'merge')])])
  for (const selected of branches) {
    const { step, events } = await runGraph(t, graph, { selected })
    assert.deepEqual(step, { status: 'ok', value: { selected } })
    assert.deepEqual(selectNodes(events, branches), new Set([selected]))
  }
})

test('提前结束和两级嵌套路径分别产出各自结果', async t => {
  const endings = ['early_end', 'inner_end', 'deep_end']
  const directions = ['early', 'deep']
  const graph = flow([node('HepInput', 'input'), router('outer', 'outer', directions), router('inner', 'inner', directions),
    ...endings.map(id => custom(id, passValue, { output: true }))],
  [edge('input', 'outer'), edge('outer', 'early_end', 'early'), edge('outer', 'inner', 'deep'),
    edge('inner', 'inner_end', 'early'), edge('inner', 'deep_end', 'deep')])
  for (const [outer, inner, expected] of [['early', 'deep', 'early_end'], ['deep', 'early', 'inner_end'], ['deep', 'deep', 'deep_end']]) {
    const value = { outer, inner }
    const { step, events } = await runGraph(t, graph, value)
    assert.deepEqual(step, { status: 'ok', value })
    assert.deepEqual(selectNodes(events, endings), new Set([expected]))
    if (outer === 'early') assert.equal(selectNodes(events, ['inner']).size, 0)
  }
})

test('固定版本子流程共享快照，批次有界并发且按输入顺序产出结果', { timeout: 15_000 }, async t => {
  const graph = flow([node('HepInput', 'input'),
    node('HepChild', 'child', { output: true, composition_id: 'check', version_id: 'fixed' })], [edge('input', 'child')])
  const items = Array.from({ length: 9 }, (_, index) => index)
  const firstWave = Promise.withResolvers<void>()
  let active = 0
  let peak = 0
  const { step, events } = await runGraph(t, graph, { items }, {
    context: { bundle: { children: { 'check:fixed': { flow: sharedBatch(), children: {}, modules: {} } }, modules: {} } },
    async work(event, { signal }) {
      assert.equal(event.action, 'work')
      active++
      peak = Math.max(peak, active)
      if (active === 3) firstWave.resolve()
      try { await Promise.race([firstWave.promise, waitForAbort(signal)]) } finally { active-- }
    },
  })
  assert.deepEqual(step, { status: 'ok', value: { items: items.map(index => ({ index, snapshot: 'frozen' })) } })
  assert.equal(peak, 3)
  assert.equal(active, 0)
  assert.deepEqual(batchPlans(events), [{ action: 'batch-plan', total: 9, concurrency: 3 }])
  assert.ok(events.some(event => typeof event.node_id === 'string' && event.node_id.startsWith('root/child/batch[')))
})

test('空批次保留输入且不启动任何工作项', async t => {
  const input = { items: [], tag: 'fixture' }
  const { step, events } = await runGraph(t, sharedBatch(), input)
  assert.deepEqual(step, { status: 'ok', value: input })
  assert.deepEqual(batchPlans(events), [{ action: 'batch-plan', total: 0, concurrency: 3 }])
  assert.equal(events.some(event => event.action === 'work'), false)
})

test('取消批次等待三个已经启动的工作项结束', { timeout: 15_000 }, async t => {
  let active = 0
  let stopped = 0
  const items = Array.from({ length: 20 }, (_, index) => index)
  const { step, events } = await runGraph(t, sharedBatch(), { items }, {
    async work(event, controls) {
      assert.equal(event.action, 'work')
      active++
      if (active === 3) controls.cancel()
      await waitForAbort(controls.signal)
      stopped++
      active--
    },
  })
  assert.equal(step.status, 'cancelled')
  assert.equal(active, 0)
  assert.equal(stopped, 3)
  assert.equal(events.filter(event => event.action === 'work').length, 3)
})

for (const hostReceipts of [false, true]) {
  test(`${hostReceipts ? '当前宿主' : '旧宿主'}隔离单项失败并保留原输入身份`, async t => {
    const graph = batch(batchBody(
      ` async def build(self)->Data:
  item=payload(self.value)["item"]
  if item==1: raise ValueError("asset failed")
  return Data(data={"index":item})
`))
    const { step, events } = await runGraph(t, graph, { items: [0, 1, 2] }, {
      context: { failure_details: true, ...(hostReceipts ? { batch_item_failure: true } : {}) },
    })
    assert.ok(step.status === 'ok', JSON.stringify(step))
    const value = step.value as { items: Array<{ error?: string }> }
    assert.deepEqual(value.items[0], { index: 0 })
    const item = value.items[1]
    assert.deepEqual({ ...item, error: '' }, { item: 1, status: 'failed', complete: false, error: '' })
    const receipts = events.filter(event => event.action === 'batch-item-failure')
    if (hostReceipts) {
      assert.deepEqual(receipts.map(event => event.item), [1])
      assert.match(JSON.stringify(receipts[0].failure), /asset failed/)
      assert.equal(item.error, '宿主失败回执')
    } else {
      assert.deepEqual(receipts, [])
      assert.match(item.error ?? '', /asset failed/)
    }
    assert.deepEqual(value.items[2], { index: 2 })
    assert.equal(events.some(event => event.action === 'work'), false)
  })
}

const progressError = 'batch post-item progress failed'

for (const failureDetails of [false, true]) {
  test(`${failureDetails ? '当前宿主' : '旧宿主'}收到批次进度失败后取消并等待在途工作项`, { timeout: 15_000 }, async t => {
    const graph = batch(batchBody(
      ` async def build(self)->Data:
  item=payload(self.value)["item"]
  if item == 0: await callback("ready-for-progress")
  else: await callback("work")
  return Data(data={"item":item})
`))
    const workersStarted = Promise.withResolvers<void>()
    let started = 0
    let stopped = 0
    let fired = false
    const { step, events } = await runGraph(t, graph, { items: [0, 1, 2] }, {
      context: { failure_details: failureDetails },
      async work(event, { signal }) {
        if (event.action === 'ready-for-progress') {
          await Promise.race([workersStarted.promise, waitForAbort(signal)])
          return
        }
        assert.equal(event.action, 'work')
        if (++started === 2) workersStarted.resolve()
        await waitForAbort(signal)
        stopped++
      },
      progress(event) {
        if (event.node_id === 'root/batch' && event.status === 'failed') assert.equal(stopped, 2)
        if (!fired && event.node_id === 'root/batch' && typeof event.completed === 'number' && event.completed >= 1) {
          fired = true
          throw new Error(progressError)
        }
      },
    })
    assert.ok(step.status === 'error', JSON.stringify(step))
    assert.match(JSON.stringify(step.error), new RegExp(progressError))
    assert.equal(fired, true)
    assert.equal(started, 2)
    assert.equal(stopped, 2)
    const summaries = events.filter(event => event.action === 'failure-summary')
    const failed = events.filter(event => event.node_id === 'root/batch' && event.status === 'failed')
    assert.equal(failed.length, 1)
    if (failureDetails) {
      assert.deepEqual(summaries.map(event => event.failure), [{ exceptions: [{ name: 'RuntimeError', message: progressError }] }])
      assert.deepEqual(failed[0].failure, { name: 'RuntimeError', message: `批次执行失败：RuntimeError: ${progressError}` })
    } else {
      assert.deepEqual(summaries, [])
      assert.equal(failed[0].error, `RuntimeError: 批次执行失败：ExceptionGroup: RuntimeError: ${progressError}`)
    }
  })
}

test('快分支的后继先于无关慢分支完成', { timeout: 15_000 }, async t => {
  const lanes = ['fast', 'slow']
  const body = flow([node('HepInput', 'input'), router('route', 'item', lanes),
    ...lanes.map(lane => custom(lane, ` async def build(self)->Data:
  await callback("work",lane="${lane}")
  return self.value
`)),
    ...lanes.map(lane => custom(lane + '_next', passValue, { output: true }))],
  [edge('input', 'route'), ...lanes.flatMap(lane => [edge('route', lane, lane), edge(lane, lane + '_next')])])
  const slowStarted = Promise.withResolvers<void>()
  const fastCompleted = Promise.withResolvers<void>()
  let active = 0
  let peak = 0
  const { step, events } = await runGraph(t, batch(body, 2), { items: lanes }, {
    async work(event, { signal }) {
      assert.equal(event.action, 'work')
      active++
      peak = Math.max(peak, active)
      try {
        if (event.lane === 'fast') await Promise.race([slowStarted.promise, waitForAbort(signal)])
        else {
          assert.equal(event.lane, 'slow')
          slowStarted.resolve()
          await Promise.race([fastCompleted.promise, waitForAbort(signal)])
        }
      } finally { active-- }
    },
    progress(event) {
      if (event.node_id === 'root/batch[0]/fast_next' && event.status === 'completed') fastCompleted.resolve()
    },
  })
  assert.ok(step.status === 'ok', JSON.stringify(step))
  assert.deepEqual((step.value as { items: Array<{ item: string }> }).items.map(item => item.item), lanes)
  const completed = completedNodes(events)
  const fast = completed.indexOf('root/batch[0]/fast_next')
  const slow = completed.indexOf('root/batch[1]/slow')
  assert.ok(fast >= 0 && slow >= 0 && fast < slow, completed.join('、'))
  assert.equal(peak, 2)
})
