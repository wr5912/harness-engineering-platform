import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import test from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import { runtimeSource } from '@harness-engineering-platform/hep-assets/source'
import { contract, inspectLayout } from '@harness-engineering-platform/hep-context/directory-layout'
import { allocateCommandScratch, inspectTemporaryRegistration } from '@harness-engineering-platform/hep-deploy/temporary-gc'
import { sdkOperationPath, sdkOperationScratchPath } from '@harness-engineering-platform/hep-instances/sdk-operation-paths'
import { createSdkHandler } from '@harness-engineering-platform/hep-sdk/operations'
import { createBusinessAgentsHandler } from '../../../../../../apps/cli/agent-management.mts'
import { createBusinessRepository, isolateBusinessEnvironment } from '../../../../../../tests/support/business-workspace.mjs'
import { createSdkWorkspaceLayout } from '../../../../../../tests/support/sdk-workspace.mjs'

isolateBusinessEnvironment(test)

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'sdk-create-fixture-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const business = createBusinessAgentsHandler(root), sdk = createSdkHandler(root)
  return { root, rpc: (action, payload) => action.startsWith('sdk/')
    ? sdk(action.slice(4), payload, new AbortController().signal)
    : business(action, payload, new AbortController().signal) }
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
  assert.equal(existsSync(join(fx.root, '.hep/state/instance-operations/sdk')), false)
})

test('SDK 调试从 H09 启动和中止，持久回执与临时输入各归其位', { timeout: 20_000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'sdk-operation-fixture-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const { program, data } = createSdkWorkspaceLayout(root)
  process.env.HARNESS_PROGRAM_ROOT = program
  const testFiles = allocateCommandScratch(root, program)
  t.after(() => { if (existsSync(testFiles.path)) testFiles.close() })
  const business = createBusinessRepository(testFiles.path, { id: 'zz-test-sdk-v44' })
  process.env.HARNESS_ASSET_ROOT = data
  process.env.HARNESS_MANAGER_DSH_HOME = join(root, contract.repositories.managerHome)
  const harness = join(business.agent, 'harness.yaml')
  writeFileSync(harness, readFileSync(harness, 'utf8').replace('loadable_assets:', 'loadable_assets:\n  profile: sdk'))

  const release = join(testFiles.path, 'release'), cli = join(testFiles.path, 'fixture.mjs')
  writeFileSync(cli, `
import { existsSync, readFileSync } from 'node:fs'
import { setTimeout as wait } from 'node:timers/promises'
const args = process.argv, input = args[args.indexOf('--input-file') + 1]
if (JSON.parse(readFileSync(input, 'utf8')).input !== '本次调试输入') process.exit(42)
const signal = AbortSignal.timeout(8_000)
while (!existsSync(${JSON.stringify(release)})) await wait(25, undefined, { signal })
console.log(JSON.stringify({ name: args[args.indexOf('--instance') + 1], profile: 'sdk', status: 'completed', final_response: '固定测试输出' }))
`)
  const handler = createSdkHandler(data, { cli, async modelPolicy() { return { policy: { fixture: true }, environment: {} } } })
  const signal = AbortSignal.timeout(14_000)
  const call = async (action, input) => {
    const result = await handler(action, input, signal)
    assert.equal(result.ok, true, JSON.stringify(result))
    return result.value
  }
  const status = async (id, state) => {
    for (;;) {
      const result = await call('status', { operation_id: id })
      if (result.status === state) return result
      assert.ok(['starting', 'running', 'stopping'].includes(result.status), JSON.stringify(result))
      await wait(25, undefined, { signal })
    }
  }
  for (const state of ['stopped', 'completed']) {
    const id = `sdk-storage-${state}`
    const started = await call('start', { request_id: id, instance_id: id, source: business.source, input: '本次调试输入' })
    assert.equal(started.id, id)
    assert.equal(Object.hasOwn(started, 'temporary'), false)
    await status(id, 'running')
    const directory = sdkOperationPath(data, id)
    const receipt = JSON.parse(readFileSync(join(directory, 'operation.json'), 'utf8'))
    const temporary = sdkOperationScratchPath(data, receipt.temporary)
    assert.deepEqual(readdirSync(directory).sort(), ['operation.json', 'worker.log'])
    assert.equal(inspectTemporaryRegistration(root, relative(root, temporary)).state, 'active')
    assert.ok(['input.json', 'model-policy.json', 'worker.json'].every(file => existsSync(join(temporary, file))))
    assert.equal(inspectLayout(root).ok, true)
    if (state === 'stopped') await call('stop', { operation_id: id })
    else writeFileSync(release, '')
    const settled = await status(id, state)
    assert.equal(settled.final_response, state === 'completed' ? '固定测试输出' : '')
    while (existsSync(temporary)) await wait(25, undefined, { signal })
    assert.ok(existsSync(join(directory, 'operation.json')))
  }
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
