import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { parseBrowserInput } from '../src/browser-input.ts'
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

test('平台页面登录使用现有账号，只返回有效的原生会话 Cookie，HTTP 失败保留状态码', async t => {
  const root = await mkdtemp(join(tmpdir(), 'browser-auth-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, '.hep/state/credentials'), { recursive: true })
  const account = { username: 'test-owner', password: 'fixture-password' }
  await writeFile(join(root, '.hep/state/credentials/admin.json'), JSON.stringify(account))
  let status = 303, cookies = ['harness_platform_session=; Max-Age=0', 'dsh-auth-fixture=fixture-session; HttpOnly; Max-Age=60']
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url.href, 'http://platform.test/hep/login')
    assert.equal(options.headers.origin, 'http://platform.test')
    assert.equal(options.redirect, 'manual')
    assert.deepEqual(Object.fromEntries(options.body), account)
    return new Response('private response body', { status, headers: cookies.map(value => ['set-cookie', value]) })
  })
  const target = 'http://platform.test/hep/#/home', signal = new AbortController().signal
  assert.deepEqual(await platformAuthCookie(root, target, signal), { name: 'dsh-auth-fixture', value: 'fixture-session', url: 'http://platform.test' })
  cookies = ['harness_platform_session=; Max-Age=0']
  await assert.rejects(platformAuthCookie(root, target, signal), /未返回有效会话 Cookie/)
  status = 401
  await assert.rejects(platformAuthCookie(root, target, signal), error => /HTTP 401/.test(error.message) && !error.message.includes(account.password) && !error.message.includes('private response'))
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
