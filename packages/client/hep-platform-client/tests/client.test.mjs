import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { apply } from '../lib/index.js'

test('原生客户端以唯一的独立包标识注册浏览器工厂', async () => {
  assert.equal(apply(), undefined)
  const registrations = []
  const source = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8')
  runInNewContext(source, { window: { __ModuleLoader__: { load: module => registrations.push(module) } } })
  assert.equal(registrations.length, 1)
  assert.equal(registrations[0].id, '@harness-engineering-platform/hep-platform-client')
  assert.equal(typeof registrations[0].factory, 'function')
})
