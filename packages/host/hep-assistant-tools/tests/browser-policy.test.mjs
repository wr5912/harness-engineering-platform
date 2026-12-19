import assert from 'node:assert/strict'
import test from 'node:test'
import { parseBrowserInput } from '../src/browser-input.ts'
import { registerAuthenticatedUser } from '@harness-engineering-platform/hep-context/authenticated-peer'
import { platformAuthCookie } from '../src/browser.ts'
import { assistantActionContract } from '../src/tool-contracts.ts'

test('页面核验输入只允许登记目标和受限定位器', () => {
  const value = parseBrowserInput({
    target: { kind: 'platform', page: 'mcp' },
    actions: [{ action: 'click', locator: { kind: 'role', value: 'button', name: '发现工具', exact: true } }],
    screenshot: { scope: 'viewport' },
  })
  assert.equal(value.target.kind, 'platform')
  assert.throws(() => parseBrowserInput({
    target: { kind: 'platform', page: 'mcp' },
    actions: [{ action: 'click', locator: { kind: 'css', value: '.danger' } }],
  }))
  assert.throws(() => parseBrowserInput({
    target: { kind: 'url', url: 'http://127.0.0.1:18120' },
  }))
  const contract = assistantActionContract('browser', 'inspect')
  assert.equal(contract.input_schema.$defs.locator.properties.kind.enum.includes('test_id'), true)
})

test('平台页面核验只取得调用者在目标源签发的临时登录授权', t => {
  const lifetime = new AbortController()
  const peer = { signal: lifetime.signal }
  const grant = { name: 'dsh-auth-fixture', value: 'fixture-session', url: 'http://platform.test', async revoke() {} }
  const fetch = t.mock.method(globalThis, 'fetch', () => assert.fail('不得重新登录'))
  registerAuthenticatedUser(peer, () => 'fixture-owner', { issueBrowserGrant: target => target.origin === grant.url ? grant : undefined })
  const target = 'http://platform.test/hep/#/home', signal = new AbortController().signal
  assert.equal(platformAuthCookie(peer, target, signal), grant)
  assert.throws(() => platformAuthCookie(peer, 'https://other.invalid/', signal), /同源/)
  assert.throws(() => platformAuthCookie({ ...peer }, target, signal), /有效登录会话/)
  lifetime.abort()
  assert.throws(() => platformAuthCookie(peer, target, signal), /有效登录会话/)
  assert.equal(fetch.mock.callCount(), 0)
})

test('iframe 输入与公开合同仅开放精确标题和显式有界索引', () => {
  const selection = { frame_title: ' 资产纳管 ', frame_index: 99 }
  const value = parseBrowserInput({ target: { kind: 'platform', page: 'conversations' }, actions: [
    { action: 'click', locator: { kind: 'role', value: 'button', name: '确认', ...selection } },
    { action: 'fill', locator: { kind: 'label', value: '资产名称', ...selection }, value: 'fixture' },
    { action: 'press', locator: { kind: 'placeholder', value: '请输入资产名称', ...selection }, key: 'Tab' },
    { action: 'wait_for', text: '回传完成', ...selection },
  ], screenshot: { scope: 'element', locator: { kind: 'test_id', value: 'asset-table', ...selection } } })
  assert.equal(value.actions[0].locator.frame_title, '资产纳管')
  assert.equal(value.actions[3].frame_index, 99)
  assert.equal(value.screenshot.locator.frame_index, 99)
  for (const fields of [{ frame_index: 0 }, { frame_title: '' }, { frame_title: ' ' }, { frame_title: 1 },
    ...[-1, 100, 1.5, '1', null].map(frame_index => ({ frame_title: '资产纳管', frame_index })),
    { frame_title: '资产纳管', frame_selector: 'iframe' }, { evaluate: 'document.body.click()' }]) {
    assert.throws(() => parseBrowserInput({ target: { kind: 'platform', page: 'home' }, actions: [{ action: 'click', locator: { kind: 'text', value: '确认', ...fields } }] }))
    assert.throws(() => parseBrowserInput({ target: { kind: 'platform', page: 'home' }, actions: [{ action: 'wait_for', text: '完成', ...fields }] }))
    assert.throws(() => parseBrowserInput({ target: { kind: 'platform', page: 'home' }, screenshot: { scope: 'element', locator: { kind: 'text', value: '确认', ...fields } } }))
  }
  const contract = assistantActionContract('browser', 'inspect')
  const locator = contract.input_schema.$defs.locator
  const wait = contract.input_schema.properties.actions.items.oneOf.find(value => value.properties.action.const === 'wait_for')
  for (const schema of [locator, wait]) {
    assert.deepEqual(schema.dependentRequired, { frame_index: ['frame_title'] })
    assert.equal(schema.properties.frame_title.maxLength, 240)
    assert.equal(schema.properties.frame_index.minimum, 0)
    assert.equal(schema.properties.frame_index.maximum, 99)
  }
  assert.match(contract.instructions, /须显式提供/)
})
