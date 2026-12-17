import assert from 'node:assert/strict'
import test from 'node:test'
import manifest from '../package.json' with { type: 'json' }
import { apply } from '../src/index.ts'

test('反馈客户端 Node 入口可按 C02 注册，无需浏览器服务', () => {
  assert.equal(manifest.exports['.'], './lib/index.js')
  assert.doesNotThrow(() => apply({}))
})
