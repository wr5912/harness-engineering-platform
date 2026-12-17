import { execFileSync } from 'node:child_process'
import test from 'node:test'
import { coldMcpPackage } from './cold-source-fixture.mjs'

test('H03 组合配置是冷合同，维持已发布配置的归一化字节和拒绝顺序', t => {
  const root = coldMcpPackage(t, ['composition-config', 'connections'])
  execFileSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict'
    import * as contract from '@harness-engineering-platform/hep-mcp/composition-config'
    assert.equal(contract, await import('./contracts/composition-config.ts'))
    const { compositionConfig, compositionProviderReference } = contract
    const digest = '0'.repeat(64)
    const provider = { sourceDigest: digest, id: 'workflow', namespace: 'demo', version: 'v1', unused: true }
    const reference = { namespace: 'demo', id: 'workflow', version: 'v1', sourceDigest: digest }
    assert.deepEqual(compositionProviderReference(provider), reference)
    const workflow = {
      provider, kind: 'workflow', flowDigest: digest, engine: 'lfx', workflow: 'demo', implementation: digest,
      readonly: false, title: ' 演示 ', description: '', toolName: 'demo', options: { message: '示例' }, connections: { source: 'service-a' },
    }
    const expected = { toolName: 'demo', title: '演示', description: '', connectionId: 'platform-compositions',
      readonly: false, implementation: digest, workflow: 'demo', connections: { source: 'service-a' }, options: { message: '示例' },
      provider: reference, kind: 'workflow', engine: 'lfx', flowDigest: digest,
    }
    assert.equal(JSON.stringify(compositionConfig(workflow)), JSON.stringify(expected))
    assert.throws(() => compositionConfig({ ...workflow, connections: [], implementation: 'invalid' }), /工作流连接绑定无效/)
    assert.throws(() => compositionConfig({ ...workflow, readonly: 'off', provider: {} }), /工作流只读声明无效/)
    assert.throws(() => compositionConfig({ ...workflow, provider: { ...provider, id: 'not.valid' } }), /组合提供方标识无效/)
  `], { cwd: root })
})
