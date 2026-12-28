import assert from 'node:assert/strict'
import test from 'node:test'
import { createAssistantAuthority } from '../../../packages/host/hep-assistant-tools/src/assistant-authority.ts'

const event = (rpcId, kind = 'owner') => ({ type: 'user/message', data: { source: { kind: 'user', rpcId, principal: { kind } } } })
const input = source => ({ type: 'user/message', data: { source } })
// DSH 0.3.0-rc.1 管理助手首轮，保留影响工具委托的原生消息顺序。
const firstTurn = rpcId => [
  { type: 'turn/start' }, { type: 'step/start' }, { type: 'system/message' },
  input({ kind: 'user', rpcId }),
  input({ kind: 'agent-instructions', form: 'instructions', baseline: true, changes: [] }),
  input({ kind: 'runtime-context', form: 'snapshot', sections: [] }),
  input({ kind: 'skill-catalog', form: 'catalog', entries: [] }),
  input({ kind: 'time-context', form: 'snapshot', sections: [] }),
  { type: 'request/header' }, { type: 'request/context' }, { type: 'assistant/message' }, { type: 'tool/call' },
]
function setup(t) {
  const peer = user => {
    const expiry = new AbortController()
    return { user, peer: { id: user, principal: { kind: 'owner' }, signal: expiry.signal }, expiry }
  }
  const a = peer('a'), b = peer('b')
  const admitted = new WeakMap([[a.peer, a.user], [b.peer, b.user]])
  const authority = createAssistantAuthority(peer => admitted.get(peer))
  t.after(() => authority.dispose())
  return { authority, a, b }
}

test('工具层只转发经宿主准入的原始 Peer', t => {
  const { authority, a, b } = setup(t)
  const requestId = authority.runRequest(a.peer, () => authority.reserveTurn('a-session', 'a-context', []))
  assert.equal(authority.runTool('a-session', 'a-context', 'a', [event(requestId)], () => authority.current().peer), a.peer)
  const bId = authority.runRequest(b.peer, () => authority.reserveTurn('b-session', 'b-context', []))
  for (const [session, context, owner, rows] of [
    ['b-session', 'a-context', 'a', [event(requestId)]],
    ['a-session', 'b-context', 'a', [event(requestId)]],
    ['a-session', 'a-context', 'b', [event(requestId)]],
    ['a-session', 'a-context', 'a', [event(bId)]],
    ['a-session', 'a-context', 'a', [event(requestId, 'guest')]],
    ['a-session', 'a-context', 'a', [event(requestId), event('different-user-message')]],
  ]) {
    assert.throws(() => authority.runTool(session, context, owner, rows, () => assert.fail('越权工具调用')), { code: 'forbidden' })
  }
})

test('首轮指令、运行上下文、技能目录和时间快照不遮盖原生输入的工具委托', t => {
  const { authority, a } = setup(t)
  const rpcId = authority.runRequest(a.peer, () => authority.reserveTurn('session', 'task', []))
  const rows = firstTurn(rpcId)
  const tool = events => authority.runTool('session', 'task', 'a', events, () => authority.current().peer)
  assert.equal(tool(rows), a.peer)
  assert.equal(tool([...rows, { type: 'step/end' }, { type: 'step/start' }]), a.peer)
  for (const context of rows.slice(4, 8)) assert.equal(tool([input({ kind: 'retry', rpcId }), context]), a.peer)
})

test('上下文后混入其他输入、转发或未知来源时不回溯旧委托', t => {
  const { authority, a } = setup(t)
  const rpcId = authority.runRequest(a.peer, () => authority.reserveTurn('session', 'task', []))
  const rows = firstTurn(rpcId)
  for (const source of [
    { kind: 'user' }, { kind: 'user', rpcId: 'other' }, { kind: 'retry', rpcId: 'other' },
    { kind: 'user', rpcId, principal: { kind: 'guest' } }, { kind: 'skill-invocation', form: 'instructions' },
    { kind: 'team-message', form: 'relay' }, { kind: 'unknown', form: 'snapshot' },
    { kind: 'agent-instructions', form: 'relay' }, { kind: 'runtime-context', form: 'relay' },
    { kind: 'skill-catalog', form: 'catalog', rpcId }, { kind: 'time-context', form: 'snapshot', principal: { kind: 'guest' } },
  ]) {
    const mixed = [...rows, input(source), ...rows.slice(4, 8)]
    assert.throws(() => authority.runTool('session', 'task', 'a', mixed, () => assert.fail()), { code: 'forbidden' })
  }
})

test('纯上下文不能跨过回合中断、取消、换任务或主体过期恢复授权', t => {
  const { authority, a } = setup(t)
  const reserve = task => firstTurn(authority.runRequest(a.peer, () => authority.reserveTurn('session', task, [])))
  const tool = (task, rows) => authority.runTool('session', task, 'a', rows, () => authority.current().signal)
  const rows = reserve('first')
  const signal = tool('first', rows)
  for (const kind of ['completed', 'interrupted']) {
    const closed = [...rows, { type: 'turn/end', data: { reason: { kind } } }, ...rows.slice(4, 8)]
    assert.throws(() => tool('first', closed), { code: 'forbidden' })
  }
  authority.revokeTurn('session', rows)
  assert.equal(signal.aborted, true)
  assert.throws(() => tool('first', rows), { code: 'forbidden' })
  const previous = reserve('second'), expired = tool('second', previous)
  const current = reserve('third')
  assert.equal(expired.aborted, true)
  assert.throws(() => tool('second', previous), { code: 'forbidden' })
  const active = tool('third', current)
  a.expiry.abort()
  assert.equal(active.aborted, true)
  assert.throws(() => tool('third', current), { code: 'forbidden' })
})

test('缺失、伪造、撤销的主体与之前任务不再获得授权', t => {
  const { authority, a } = setup(t)
  assert.throws(() => authority.runRequest(undefined, () => assert.fail()), { code: 'forbidden' })
  assert.throws(() => authority.runRequest({ ...a.peer }, () => assert.fail()), { code: 'forbidden' })
  const older = authority.runRequest(a.peer, () => authority.reserveTurn('session', 'older', []))
  const current = authority.runRequest(a.peer, () => authority.reserveTurn('session', 'current', []))
  assert.throws(() => authority.runTool('session', 'older', 'a', [event(older)], () => assert.fail()), { code: 'forbidden' })
  a.expiry.abort()
  assert.throws(() => authority.runTool('session', 'current', 'a', [event(current)], () => assert.fail()), { code: 'forbidden' })
})

test('原生续作保留发起人，重复请求及已完成输入无法重新委托工具', t => {
  const { authority, a } = setup(t)
  const old = [event('previously-accepted'), { type: 'turn/end' }]
  const reserve = (rows, id) => authority.runRequest(a.peer, () => authority.reserveTurn('session', 'context', rows, id))
  const tool = rows => authority.runTool('session', 'context', 'a', rows, () => authority.current().peer)
  reserve(old, 'previously-accepted')
  assert.throws(() => tool(old.slice(0, 1)), { code: 'forbidden' })
  reserve(old, 'continue')
  const retry = { type: 'user/message', data: { source: { kind: 'retry', rpcId: 'continue' } } }
  const context = { type: 'user/message', data: { source: { kind: 'runtime-context' } } }
  const running = [...old, retry, context]
  assert.equal(tool(running), a.peer)
  const lifetime = authority.runTool('session', 'context', 'a', running, () => authority.current().signal)
  authority.finishTurn('session', [...running, { type: 'turn/end' }])
  assert.equal(lifetime.aborted, true)
  assert.throws(() => tool(running), { code: 'forbidden' })
  reserve([{ type: 'agent/inbox/spliced', data: { inserted: [event('queued').data] } }], 'queued')
  assert.throws(() => tool([event('queued')]), { code: 'forbidden' })
})

test('取消当前输入会中止已委托操作，并保留排队输入和同账号的其他会话', async t => {
  const { authority, a } = setup(t)
  const reserve = (session, id, rows = []) => authority.runRequest(a.peer, () => authority.reserveTurn(session, 'context', rows, id))
  const active = event(reserve('session', 'active'))
  const queued = event(reserve('session', 'queued', [active]))
  const different = event(reserve('different', 'different'))
  const entered = Promise.withResolvers(), proceed = Promise.withResolvers()
  const pending = authority.runTool('session', 'context', 'a', [active], async () => {
    entered.resolve(authority.current().signal)
    await proceed.promise
    return authority.current()
  })
  const signal = await entered.promise
  const sibling = authority.runTool('different', 'context', 'a', [different], () => authority.current().signal)
  authority.revokeTurn('session', [active, { type: 'agent/inbox/spliced', data: { inserted: [queued.data] } }])
  assert.equal(signal.aborted, true)
  assert.equal(sibling.aborted, false)
  proceed.resolve()
  await assert.rejects(pending, { code: 'forbidden' })
  assert.equal(authority.runTool('session', 'context', 'a', [active, { type: 'turn/end' }, queued],
    () => authority.current().peer), a.peer)
})
