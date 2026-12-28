import assert from 'node:assert/strict'
import test from 'node:test'
import {
  BusinessTransportError, businessAssertionHeaders, readBusinessAssertion, requireBusinessToken,
  signBusinessAssertion, signBusinessControlAssertion, verifyBusinessAssertion, verifyBusinessControlAssertion,
} from '@harness-engineering-platform/hep-business-control/runtime-transport'

const binding = { workspaceId: 'workspace', agentId: 'documents', instanceId: 'instance', runtimeGeneration: 'generation', sourceDigest: 'source' }

test('H04 公开合同使用注入的共享 Token 读取器，读取失败和凭据不匹配保持原分类', t => {
  const token = 'synthetic-read-only-token'
  const readSharedToken = t.mock.fn(() => token)
  requireBusinessToken(`Bearer ${token}`, readSharedToken)
  assert.equal(readSharedToken.mock.callCount(), 1)

  assert.throws(() => requireBusinessToken('Bearer synthetic-invalid-tokenxx', readSharedToken),
    { constructor: BusinessTransportError, stage: 'token', message: 'business_token_invalid: 业务接入凭据无效' })
  assert.equal(readSharedToken.mock.callCount(), 2)

  assert.throws(() => requireBusinessToken(`Bearer ${token}`, () => { throw new Error('合成配置不可用') }),
    { constructor: BusinessTransportError, stage: 'token', message: 'business_token_invalid: 业务接入凭据不可用' })
})

test('H04 公开合同兼容已发行的上下文头和控制正文签名', () => {
  const secret = Buffer.alloc(32, 7)
  const assertion = { binding, issuedAt: Date.now(), nonce: 'synthetic-nonce-1234' }
  const method = 'POST'
  const path = '/api/documents/list'
  const headers = signBusinessAssertion(secret, assertion, method, path)
  const body = signBusinessControlAssertion(secret, assertion, method, path)

  assert.deepEqual(readBusinessAssertion(businessAssertionHeaders(assertion), binding), assertion)
  assert.deepEqual(verifyBusinessAssertion(secret, headers, method, path, binding, new Map()), assertion)
  assert.deepEqual(verifyBusinessControlAssertion(secret, body, method, path, binding, new Map()), assertion)
  assert.deepEqual(verifyBusinessControlAssertion(secret, headers, method, path, binding, new Map()), assertion)
  assert.throws(() => readBusinessAssertion({}, binding), { constructor: BusinessTransportError, stage: 'binding' })
})
