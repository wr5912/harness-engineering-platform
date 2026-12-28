import assert from 'node:assert/strict'
import test from 'node:test'
import {
  businessRequestId, businessSessionAction, logBusinessProxyFailure, logBusinessSessionFailure,
} from '@harness-engineering-platform/hep-business-control/runtime-diagnostics'
import { BusinessControlError } from '@harness-engineering-platform/hep-business-control/runtime-error'
import { BusinessTransportError } from '@harness-engineering-platform/hep-business-control/runtime-transport'

test('H04 请求诊断保留固定分类和当前包的错误构造器', t => {
  const warn = t.mock.method(console, 'warn', () => {})
  const id = 'ab012345-abcd-4000-8abc-0123456789ab'
  assert.equal(businessRequestId(id), id)
  assert.equal(businessRequestId('fixture'), undefined)
  assert.equal(businessSessionAction('/api/session/rename'), 'rename')
  assert.equal(businessSessionAction('/api/session/list'), undefined)

  const trace = { id, action: 'rename' }
  logBusinessSessionFailure(trace, 'gateway-admission', 403, new BusinessControlError('session_invalid', '不应写入诊断的详细信息'))
  logBusinessSessionFailure(trace, 'runtime-admission', 403, new BusinessTransportError('binding', '不应写入诊断的详细信息'))
  const unavailable = Object.assign(new Error('不应写入诊断的详细信息'), { code: 'ETIMEDOUT' })
  assert.equal(logBusinessProxyFailure(trace, unavailable), 504)
  assert.deepEqual(warn.mock.calls.map(call => call.arguments.slice(1)), [
    [id, 'rename', 'gateway-admission', 403, 'session_invalid'],
    [id, 'rename', 'runtime-admission', 403, 'binding'],
    [id, 'rename', 'gateway-proxy', 504, 'ETIMEDOUT'],
  ])
})
