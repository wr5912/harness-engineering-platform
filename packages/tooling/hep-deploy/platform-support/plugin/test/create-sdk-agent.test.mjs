import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createBusinessRepository, isolateBusinessEnvironment } from '../../../../../../tests/support/business-workspace.mjs'

isolateBusinessEnvironment(test)
const buildRoot = mkdtempSync(join(tmpdir(), 'sdk-create-build-'))
test.after(() => rmSync(buildRoot, { recursive: true, force: true }))
const entry = join(buildRoot, 'build', 'create.mjs')
mkdirSync(join(buildRoot, 'plugin'))
symlinkSync(new URL('../node_modules', import.meta.url), join(buildRoot, 'plugin', 'node_modules'), 'dir')
symlinkSync(new URL('../../../../../../node_modules', import.meta.url), join(buildRoot, 'node_modules'), 'dir')
await build({ stdin: { contents: "export { createTestAgentsHandler } from './test/fixtures/agent-handlers.ts';export { runtimeSource } from '@harness-engineering-platform/hep-assets/source';", resolveDir: new URL('../', import.meta.url).pathname, loader: 'ts' }, bundle: true, outfile: entry, platform: 'node', format: 'esm', external: ['@deepseek-ai/dsh-client-connection', '@harness-engineering-platform/hep-sdk/operations'] })
const { createTestAgentsHandler, runtimeSource } = await import(entry)

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'sdk-create-fixture-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const handler = createTestAgentsHandler(root)
  return { root, rpc: (action, payload) => handler(action, payload, new AbortController().signal) }
}

test('SDK资产由业务Git来源读取，旧新建入口明确停用且不启动实例', async t => {
  const fx = fixture(t)
  const result = await fx.rpc('create', { agent_id: 'sdk-create-test', name: 'SDK 创建测试', description: '通过官方 TypeScript SDK 调用', role: '核对输入和真实工具结果。', profile: 'sdk' })
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'retired')
  assert.equal(existsSync(join(fx.root, 'agents')), false)
  assert.equal(existsSync(join(fx.root, 'evolution')), false)
  const business = createBusinessRepository(fx.root, { id: 'sdk-create-test' })
  const harness = join(business.agent, 'harness.yaml')
  writeFileSync(harness, readFileSync(harness, 'utf8').replace('loadable_assets:', 'loadable_assets:\n  profile: sdk'))
  mkdirSync(join(business.agent, 'sdk'), { recursive: true })
  writeFileSync(join(business.agent, 'sdk/README.md'), '# 官方 SDK\n核对输入和真实工具结果。\n')
  writeFileSync(join(business.agent, 'sdk/example.ts'), "import { DeepSeekHarness } from '@deepseek-ai/dsh-sdk-client'\n")
  const contract = runtimeSource(fx.root, business.source)
  assert.equal(contract.profile, 'sdk')
  const guide = await fx.rpc('sdk/guide', { source: business.source })
  assert.equal(guide.ok, true, JSON.stringify(guide))
  assert.equal(guide.value.source, business.source)
  assert.match(guide.value.markdown, /核对输入和真实工具结果/)
  assert.equal(existsSync(join(fx.root, '.hep/state/instances')), false)
  assert.equal(existsSync(join(fx.root, '.hep/state/sdk-operations')), false)
})

test('退休新建入口对无效模式也不创建空资产目录', async t => {
  const fx = fixture(t)
  for (const action of ['new', 'create']) {
    const invalid = await fx.rpc(action, { agent_id: 'other-sdk', name: '错误模式', description: '错误模式', role: '保持角色。', profile: 'invalid' })
    assert.equal(invalid.ok, false)
    assert.equal(invalid.error.code, 'retired')
    assert.equal(existsSync(join(fx.root, 'agents')), false)
    assert.equal(existsSync(join(fx.root, 'evolution')), false)
  }
})
