import assert from 'node:assert/strict'
import { apply } from './web-unsafe-no-auth/index.js'
import { readFileSync } from 'node:fs'

const listeners = new Map()
let provider
const connection = {
  browserPeer: { id: 'native-owner-peer' },
  authentication: { register: registration => { provider = registration } },
}
apply({ connection, webServer: { publicPath: () => '/assistant/' }, on: (event, listener, options) => {
  if (event === 'webserver/authorize') assert.equal(options.prepend, true)
  listeners.set(event, listener)
} })
const rows = []
listeners.get('webserver/index-inject')(rows)
assert.deepEqual(rows, [{ kind: 'global', name: '__DSH_TRANSPORT__', value: { ownsHost: true } }])
assert.equal(provider.authenticate(), connection.browserPeer)
const authorize = listeners.get('webserver/authorize')
assert.deepEqual(authorize({}, 'required'), { kind: 'allow', peer: connection.browserPeer })
assert.deepEqual(authorize({}, 'anonymous'), { kind: 'allow' })
const entries = []
listeners.get('webserver/entry-url')('http://127.0.0.1:3080/', entries)
assert.deepEqual(entries, [{ label: 'dsh web', url: 'http://127.0.0.1:3080/assistant/', open: true }])

const manifest = JSON.parse(readFileSync(new URL('./web-unsafe-no-auth/package.json', import.meta.url)))
assert.ok(manifest.name && manifest.version)
assert.equal(manifest.dsh, undefined)
assert.equal(manifest.exports['./client'], undefined)
