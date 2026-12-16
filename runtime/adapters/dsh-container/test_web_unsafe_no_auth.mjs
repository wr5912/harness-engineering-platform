import assert from 'node:assert/strict'
import { apply } from './web-unsafe-no-auth/index.js'
import { readFileSync } from 'node:fs'

let provider
const listeners = new Map()
const connection = {
  admit: () => ({ rejection: 403 }),
  browserPeer: { id: 'native-owner-peer' },
}
apply({ connection, 'connection.authentication': { register(value) { provider = value } },
  webServer: { publicPath: path => path.startsWith('/assistant/') ? path : '/assistant' + path },
  on: (event, listener) => listeners.set(event, listener) })
const rows = []
listeners.get('webserver/index-inject')(rows)
assert.deepEqual(rows, [{ kind: 'global', name: '__DSH_TRANSPORT__', value: { ownsHost: true } }])
assert.equal(provider.authenticate(), connection.browserPeer)
assert.deepEqual(connection.admit({ headers: { host: 'untrusted.example' } }), { rejection: 403 })

for (const url of ['http://127.0.0.1:3080/', 'http://127.0.0.1:3080/assistant/']) {
  const entries = []
  listeners.get('webserver/entry-url')(url, entries)
  assert.deepEqual(entries, [{ label: 'dsh web', url: 'http://127.0.0.1:3080/assistant/', open: true }])
}

const manifest = JSON.parse(readFileSync(new URL('./web-unsafe-no-auth/package.json', import.meta.url)))
assert.ok(manifest.name && manifest.version)
assert.equal(manifest.dsh, undefined)
assert.equal(manifest.exports['./client'], undefined)
