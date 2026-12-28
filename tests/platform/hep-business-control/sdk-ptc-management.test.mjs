import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { registerProgramPluginSources } from '../../support/program-plugin-sources.mjs'

const sources = registerProgramPluginSources(new URL('../../../', import.meta.url))
test.after(() => sources.deregister())
const { createBusinessControlHandler } = await import('@harness-engineering-platform/hep-business-control/management')
const { configureBusinessControlStateRoot } = await import('@harness-engineering-platform/hep-business-control/runtime-control')

test('H04 管理端只保存并回读固定的 SDK PTC 根操作', async t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-sdk-ptc-management-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const agents = [{ agentId: 'fixture-agent', enabled: true, actions: ['agent:access'], subjects: ['fixture-machine'] }]
  const legacy = { serverId: 'dsh-sdk', operationId: 'session-prompt', kind: 'write', method: 'POST', target: 'dsh-sdk:session-prompt' }
  const ptc = { serverId: 'dsh-sdk', operationId: 'ptc-run-code', kind: 'write', method: 'POST', target: 'dsh-sdk:ptc-run-code' }
  const persisted = join(root, 'config/business-access.json')
  mkdirSync(join(root, 'config'))
  writeFileSync(persisted, JSON.stringify({ schemaVersion: 1, enabled: true, agents, operations: [legacy] }))
  const control = configureBusinessControlStateRoot(root, join(root, 'state'))
  const handler = createBusinessControlHandler(root, control)
  const owner = { principal: { kind: 'owner' } }
  const signal = new AbortController().signal
  const status = () => handler('status', {}, signal, owner)
  const initial = await status()
  const hidden = { ...legacy, target: '', targetHidden: true }
  assert.deepEqual(initial.value.configuration.operations, [hidden])
  const explicitAgents = agents.map(agent => ({ ...agent, actions: [...agent.actions, 'ptc:execute'] }))
  const write = (revision, operations, peer = owner) => handler('saveConfiguration', {
    revision, operations, enabled: true, agents: explicitAgents,
  }, signal, peer)
  assert.equal((await write(initial.value.revision, [hidden, ptc], { principal: { kind: 'service' } })).error.code, 'forbidden')
  const saved = await write(initial.value.revision, [hidden, ptc])
  assert.equal(saved.ok, true, JSON.stringify(saved.error))
  assert.deepEqual(saved.value.configuration.operations, [hidden, ptc])
  assert.deepEqual((await status()).value.configuration.operations, [hidden, ptc])
  assert.deepEqual(JSON.parse(readFileSync(persisted, 'utf8')).agents, explicitAgents)
  assert.deepEqual(control.config().operations, [legacy, ptc])

  const bytes = readFileSync(persisted, 'utf8'), revision = saved.value.revision
  for (const [field, value] of [
    ['serverId', 'dsh-native'], ['operationId', 'another-operation'], ['kind', 'read'], ['method', 'GET'], ['method', 'post'],
    ['target', 'dsh-sdk:another-operation'], ['target', 'https://fixture.invalid/ptc-run-code'],
    ['target', 'dsh-sdk:ptc-run-code?other=true'], ['targetHidden', true],
  ]) {
    assert.equal((await write(revision, [hidden, { ...ptc, [field]: value }])).error.code, 'invalid_request', field)
    assert.equal(readFileSync(persisted, 'utf8'), bytes)
  }
  assert.equal((await write(revision, [legacy, ptc])).error.code, 'invalid_request')
  assert.equal((await write(revision, [{ ...hidden, method: 'GET' }, ptc])).error.code, 'invalid_request')
  assert.equal((await write(revision, [hidden, { ...legacy, operationId: 'unrelated', target: 'https://fixture.invalid/other' }])).error.code, 'invalid_request')
  assert.equal(readFileSync(persisted, 'utf8'), bytes)
  assert.deepEqual((await status()).value.configuration.operations, [hidden, ptc])
})
