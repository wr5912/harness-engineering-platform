import assert from 'node:assert/strict'
import test from 'node:test'
import { apply, name } from '@harness-engineering-platform/hep-business-control-client'
import { digest, managedBinding, readBinding } from '@harness-engineering-platform/hep-business-control-client/binding'
import * as compiled from '@harness-engineering-platform/hep-business-control-client/contracts'

const identity = {
  workspaceId: 'workspace', instanceId: 'instance', agentId: 'agent',
  runtimeGeneration: 'generation', sourceDigest: 'sha256:' + 'a'.repeat(64),
}

test('冷绑定与既有编译出口生成相同身份摘要，拒绝修改后的配置', () => {
  const services = { authentication: 'fixture-authentication', riskAssessment: null }
  const binding = managedBinding(identity, 'r1', services, true)
  assert.deepEqual(compiled.managedBinding(identity, 'r1', services, true), binding)
  assert.equal(compiled.digest(services), digest(services))
  assert.deepEqual(compiled.readBinding(binding), binding)
  const modified = { ...binding, providerBindingRevision: 'r2' }
  assert.throws(() => readBinding(modified), /control_binding_mismatch/)
  assert.throws(() => compiled.readBinding(modified), /control_binding_mismatch/)
})

test('控制插件仅接受当前实例的操作，卸载时撤回已授权句柄', async () => {
  const binding = managedBinding(identity, 'r1', {}, true)
  let client, dispose
  const scope = {
    effect(register) { dispose = register() },
    provide(key, value) { assert.equal(key, 'businessControlClient'); client = value },
  }
  apply(scope, binding)
  assert.equal(name, 'hep-business-control-client')
  const action = { bindingDigest: binding.bindingDigest, subject: 'fixture', scope: 'read', tool: 'inventory',
    inputDigest: digest({ limit: 1 }), expiresAt: Date.now() + 10_000 }
  const signal = new AbortController().signal
  let inspected = 0
  const inspect = async () => { inspected++ }
  await assert.rejects(client.checkAction({ ...action, bindingDigest: digest('unrelated') }, signal, inspect), /control_binding_unavailable/)
  assert.equal(inspected, 0)
  const own = await client.checkAction(action, signal, inspect)
  assert.equal(inspected, 1)
  assert.equal(client.verifyCurrent(own, action), true)
  dispose()
  assert.equal(client.verifyCurrent(own, action), false)
  assert.equal(client.readStatus().state, 'stopped')
})
