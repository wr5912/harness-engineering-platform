import assert from 'node:assert/strict'
import test from 'node:test'
import { createNativeMcpSessions } from '../src/native-mcp.ts'

test('原生业务 MCP 只向当前 Session 暴露已装载且未过期的工具', async () => {
  const definition = { name: 'mcp__mock__lookup' }
  let now = 1, installs = 0
  const scope = {
    effect(register) { return register() },
    isolate() { return this },
    provide() {},
    plugin(plugin) {
      return { ctx: this, await: async () => plugin.apply(this), async dispose() {} }
    },
  }
  const native = {
    McpClientHost: class {
      validate(value) { return value }
      mount() {
        installs++
        return { ready: Promise.resolve({
          current: () => ({ state: 'connected', toolCount: 1 }),
          registers: value => value === definition,
        }), async dispose() {} }
      }
    },
  }
  const agent = { ctx: scope }, other = { ctx: scope }
  const client = createNativeMcpSessions(async () => native, () => now)
  const signal = new AbortController().signal
  const binding = { serverName: 'mock', url: 'http://localhost/mcp/business/groups/mock/v2', credential: 'mock', expiresAt: 10 }
  assert.deepEqual(await client.mount(agent, [binding], signal), [])
  assert.equal(client.owns(other, definition.name, definition), false)
  assert.equal(client.owns(agent, definition.name, definition), true)
  assert.equal(installs, 1)
  now = 10
  assert.equal(client.owns(agent, definition.name, definition), false)
  assert.deepEqual(await client.refresh(agent, async () => [{ ...binding, url: 'http://localhost/mcp/groups/mock/v2', expiresAt: 20 }], signal), ['mock'])
  assert.equal(installs, 1)
  assert.equal(client.owns(agent, definition.name, definition), false)
  await client.dispose()
})
