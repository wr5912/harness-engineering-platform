import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const manifest = JSON.parse(readFileSync(new URL('./web-suppress-plugin-update/package.json', import.meta.url)))
assert.equal(manifest.name, 'dsh-web-suppress-plugin-update')
assert.equal(manifest.main, './index.js')
assert.equal(manifest.dsh.client.platform, 'web')
assert.deepEqual(manifest.dsh.client.inject, ['slots'])
assert.match(readFileSync(new URL('./verification-home-controls/web-base-path.patch.yml', import.meta.url), 'utf8'), /name: \/opt\/dsh-adapter\/web-suppress-plugin-update\/index\.js/)

let client
vm.runInNewContext(readFileSync(new URL('./web-suppress-plugin-update/client.js', import.meta.url), 'utf8'), {
  window: { __ModuleLoader__: { load: entry => { client = entry.factory(() => ({})) } } },
})
assert.deepEqual(JSON.parse(JSON.stringify(client.inject)), ['slots'])
let registered
let disposer
client.apply({
  effect: setup => { disposer = setup() },
  slots: {
    inject: (name, register) => {
      assert.equal(name, 'shell.overlay')
      return register()
    },
    register: (options, component) => {
      registered = options
      assert.equal(component(), null)
      return () => {}
    },
  },
})
assert.equal(registered.id, 'dsh-codex-connect-update')
assert.equal(registered.priority, -100)
assert.equal(typeof disposer, 'function')
console.log(JSON.stringify({ status: 'business-plugin-update-notice-suppressed' }))
