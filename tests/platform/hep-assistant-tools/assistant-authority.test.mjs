import assert from 'node:assert/strict'
import test from 'node:test'
import { createAssistantAuthority } from '../../../packages/host/hep-assistant-tools/src/assistant-authority.ts'

const event = (rpcId, kind = 'owner') => ({ type: 'user/message', data: { source: { kind: 'user', rpcId, principal: { kind } } } })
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
