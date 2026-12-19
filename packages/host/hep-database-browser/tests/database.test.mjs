import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { registerAuthenticatedUser } from '@harness-engineering-platform/hep-context/authenticated-peer'
import test from 'node:test'
import { apply, Config, name } from '../lib/index.js'

test('原生数据库服务默认关闭，并先核对已登录浏览器身份', async t => {
  const context = new Context()
  t.after(() => context.fiber.dispose())
  const browserPeer = { signal: new AbortController().signal, principal: { kind: 'owner' } }
  registerAuthenticatedUser(browserPeer, () => 'platform-account:database-test')
  let handler
  const connection = {}
  context.provide('connection', connection)
  context.provide('platformContext', { describe() { assert.fail('身份或开关拒绝前不应解析程序根') } })
  context.provide('platformWeb', { register(_child, domain, callback) {
    assert.equal(domain, 'database')
    handler = callback
  } })
  const scope = context.plugin({ apply, Config, name })
  await scope.await()
  assert.equal(context.get('platformDatabaseBrowserEnabled')(), false)
  const signal = new AbortController().signal
  assert.equal((await handler('catalog', {}, signal, undefined)).error.code, 'forbidden')
  connection.browserPeer = { signal, principal: { kind: 'owner' } }
  assert.equal((await handler('catalog', {}, signal, connection.browserPeer)).error.code, 'forbidden')
  assert.equal((await handler('catalog', {}, signal, {})).error.code, 'forbidden')
  assert.equal((await handler('catalog', {}, signal, browserPeer)).error.code, 'database_disabled')
  await scope.dispose()
  assert.equal(context.get('platformDatabaseBrowserEnabled'), undefined)
})

test('数据库浏览按程序根装载，关闭和卸载取消请求并保留已知写入错误', { timeout: 5000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-database-browser-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const file = join(root, 'packages/host/hep-database-browser/src/store/database-browser.mts')
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, `
let entered
export class DatabaseBrowserError extends Error {
  constructor(code, message) { super(message); this.code = code }
}
export function expectRequest() { entered = Promise.withResolvers(); return entered.promise }
export function runDatabaseBrowser(root, endpoint, payload, signal) {
  const result = Promise.withResolvers()
  entered.resolve({ root, endpoint, payload, signal, result })
  return result.promise
}
`)
  const entry = pathToFileURL(file).href
  const store = await import(entry)
  const hook = registerHooks({ resolve(specifier, context, next) {
    if (specifier.endsWith('/database-browser.mts')) assert.equal(specifier, entry)
    return next(specifier, context)
  } })
  t.after(() => hook.deregister())

  const context = new Context()
  t.after(() => context.fiber.dispose())
  const browserLifetime = new AbortController(), peerSignal = new AbortController().signal
  const browserPeer = { signal: browserLifetime.signal, principal: { kind: 'owner' } }
  registerAuthenticatedUser(browserPeer, () => 'platform-account:database-test')
  let enabled = true, handler, resolutions = 0
  context.provide('connection', { browserPeer })
  context.provide('platformContext', { describe() { resolutions++; return { programRoot: root } } })
  context.provide('platformWeb', { register(_child, _domain, callback) { handler = callback } })
  const scope = context.plugin({ name, apply(child) {
    apply(child, { databaseBrowserEnabled: { get: () => enabled } })
  } })
  await scope.await()
  assert.equal((await handler('unknown', {}, peerSignal, browserPeer)).error.code, 'not_found')
  assert.equal(resolutions, 0)

  async function start(endpoint, peer = browserPeer) {
    const entered = store.expectRequest(), payload = { fixture: true }
    const response = handler(endpoint, payload, peerSignal, peer)
    const pending = await Promise.race([entered, response.then(value => {
      throw new Error('请求提前结束 ' + JSON.stringify(value))
    })])
    assert.equal(pending.root, root)
    assert.equal(pending.endpoint, endpoint)
    assert.equal(pending.payload, payload)
    return { pending, response }
  }

  const read = await start('catalog')
  enabled = false
  context.emit('settings/document-updated', name)
  assert.equal(read.pending.signal.aborted, true)
  read.pending.result.resolve({ tables: [] })
  assert.equal((await read.response).error.code, 'database_disabled')

  enabled = true
  const write = await start('execute')
  enabled = false
  context.emit('settings/document-updated', name)
  assert.equal(write.pending.signal.aborted, true)
  write.pending.result.reject(new store.DatabaseBrowserError('database_execute_unknown', '提交状态未知'))
  assert.equal((await write.response).error.code, 'database_execute_unknown')

  enabled = true
  const signedOut = await start('catalog')
  browserLifetime.abort()
  assert.equal(signedOut.pending.signal.aborted, true)
  signedOut.pending.result.resolve({ tables: [] })
  assert.equal((await signedOut.response).error.code, 'aborted')
  assert.equal((await handler('catalog', {}, peerSignal, browserPeer)).error.code, 'forbidden')

  const replacementPeer = { signal: new AbortController().signal, principal: { kind: 'owner' } }
  registerAuthenticatedUser(replacementPeer, () => 'platform-account:database-test')
  const inflight = await start('catalog', replacementPeer)
  await scope.dispose()
  assert.equal(inflight.pending.signal.aborted, true)
  inflight.pending.result.resolve({ tables: [] })
  assert.equal((await inflight.response).error.code, 'aborted')
  assert.equal(resolutions, 4)
})
