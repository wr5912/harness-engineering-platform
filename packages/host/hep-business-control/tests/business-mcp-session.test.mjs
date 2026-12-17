import assert from 'node:assert/strict'
import test from 'node:test'
import { BusinessMcpSessions } from '../src/mcp-sessions.ts'

test('业务 MCP 凭据只适用于签发时的主体、Session、运行代次和组目标', () => {
  const service = new BusinessMcpSessions()
  const deadline = Date.now() + 60000
  const context = (subjectId, sessionId) => ({
    requestId: sessionId, subject: { kind: 'human', id: subjectId, identitySource: 'test-issuer' },
    scope: { workspaceId: 'test', agentId: 'asset-demo', subjectId, instanceId: 'test-1', runtimeGeneration: 'v1', sessionId },
    sourceDigest: 'test-harness', identity: { expiresAt: new Date(deadline).toISOString(), evidence: { expiresAt: new Date(deadline).toISOString() } },
  })
  const first = context('alice', 'session-a'), second = context('bob', 'session-b')
  const sessions = new Map([[first.scope.sessionId, first], [second.scope.sessionId, second]])
  let targetDigest = 'target-1', endpointDigest = 'endpoint-1'
  service.usePublication(id => id === 'inventory' ? { targetDigest, endpointDigest } : undefined)
  const resolve = id => sessions.get(id)
  const [alice] = service.issue(first, ['inventory', 'not-published'], resolve)
  const [bob] = service.issue(second, ['inventory'], resolve)
  const header = binding => `Bearer ${binding.credential}`
  const original = { targetDigest: 'target-1', endpointDigest: 'endpoint-1' }
  const accept = binding => service.context(header(binding), 'inventory', original, resolve)
  assert.deepEqual(accept(alice).scope, first.scope)
  assert.deepEqual(accept(bob).scope, second.scope)
  assert.equal(service.context(header(alice), 'other', original, resolve), undefined)
  assert.equal(service.context(header(alice), 'inventory', { ...original, targetDigest: 'target-2' }, resolve), undefined)
  assert.equal(service.context(header(alice), 'inventory', { ...original, endpointDigest: 'endpoint-2' }, resolve), undefined)
  assert.deepEqual(accept(alice).scope, first.scope, '错误的请求端点不得影响同一凭据下正确的发布')
  assert.deepEqual(service.issue({ ...first, subject: second.subject }, ['inventory'], resolve), [])
  sessions.set(first.scope.sessionId, { ...first, scope: { ...first.scope, runtimeGeneration: 'v2' } })
  assert.equal(accept(alice), undefined)
  assert.equal(accept(bob).subject.id, 'bob')
  endpointDigest = 'endpoint-2'
  assert.equal(accept(bob), undefined)
  const [currentBob] = service.issue(second, ['inventory'], resolve)
  assert.ok(service.context(header(currentBob), 'inventory', { targetDigest, endpointDigest }, resolve))
  assert.equal(accept(currentBob), undefined)
  targetDigest = 'target-2'
  assert.equal(service.context(header(currentBob), 'inventory', { targetDigest, endpointDigest }, resolve), undefined)
  targetDigest = 'target-1'
  assert.equal(service.context(header(currentBob), 'inventory', { targetDigest, endpointDigest }, resolve), undefined,
    '观察到新发布目标后，回滚不得复活已拒绝的旧凭据')
})

test('Session 注销、续接重新签发和发布服务卸载都会撤销旧 MCP 凭据', () => {
  const service = new BusinessMcpSessions()
  const deadline = new Date(Date.now() + 60000).toISOString()
  let session = { requestId: 'req', subject: { id: 'alice', identitySource: 'test' },
    sourceDigest: 'test', scope: { sessionId: 'session' }, identity: { expiresAt: deadline, evidence: { expiresAt: deadline } } }
  const resolve = () => session
  const unpublish = service.usePublication(() => ({ targetDigest: 'target', endpointDigest: 'endpoint' }))
  const [old] = service.issue(session, ['assets'], resolve)
  const [fresh] = service.issue(session, ['assets'], resolve)
  const accept = binding => service.context(`Bearer ${binding.credential}`, 'assets', { targetDigest: 'target', endpointDigest: 'endpoint' }, resolve)
  assert.equal(accept(old), undefined)
  assert.ok(accept(fresh))
  session = undefined
  assert.equal(accept(fresh), undefined)
  session = { requestId: 'new', subject: { id: 'a', identitySource: 'test' }, sourceDigest: 'test',
    scope: { sessionId: 'another' }, identity: { expiresAt: deadline, evidence: { expiresAt: deadline } } }
  const [last] = service.issue(session, ['assets'], resolve)
  unpublish()
  assert.equal(accept(last), undefined)
})

test('有只读证明的业务组合只向平台登记显式选中的实例签发', () => {
  const service = new BusinessMcpSessions()
  const expiresAt = new Date(Date.now() + 60_000).toISOString()
  const session = { sourceDigest: 'source', subject: { id: 'reader' }, scope: { sessionId: 'session' },
    identity: { expiresAt, evidence: { expiresAt } } }
  const resolve = () => session
  service.usePublication(id => ({ targetDigest: id, endpointDigest: id, requiresSelectedGroup: id !== 'ordinary' }))
  const issue = selection => service.issue(session, ['approved', 'other', 'ordinary'], resolve, selection)
  assert.deepEqual(issue(undefined).map(binding => binding.groupId), ['ordinary'])
  assert.deepEqual(issue(['approved']).map(binding => binding.groupId), ['approved', 'ordinary'])
  assert.deepEqual(issue([]).map(binding => binding.groupId), ['ordinary'])
})
