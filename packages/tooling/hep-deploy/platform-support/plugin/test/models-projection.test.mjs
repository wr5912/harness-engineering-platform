import { Context } from '@deepseek-ai/cordis'
import { overrideProgramRoot } from '../../../../../../tests/support/testkit.mts'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { dump } from 'js-yaml'
import { platformPluginTypeSources } from '../../../../../host/hep-context/contracts/plugin-catalog.ts'
import { createBusinessRepository } from '../../../../../../tests/support/business-workspace.mjs'

const sources = platformPluginTypeSources(new URL('../../../../../../', import.meta.url).pathname)
const projection = '@harness-engineering-platform/hep-instances/model-projection'
const inputs = new Set([projection, '@harness-engineering-platform/hep-assets/source'])
const sourceHook = registerHooks({ resolve(specifier, context, next) {
  return inputs.has(specifier)
    ? { url: pathToFileURL(sources[specifier][0]).href, shortCircuit: true }
    : next(specifier, context)
} })
test.after(() => sourceHook.deregister())
const { modelProviderReadiness, projectModelPolicy, platformModelProjection } = await import(projection)
import { ensurePlatformEnvironment, instanceEnvPath, setEnvironment } from '../../../../../host/hep-context/contracts/environment.ts'

test('安装模型及实例 Key 覆盖只注入凭据所有者的原生引用', async t => {
  const selected = { provider: 'deepseek-official', model: 'sample-model' }
  const source = fixture({ allowed: [selected], default: selected })
  const key = join(source.root, 'model-key'), instanceKey = join(source.root, 'instance-model-key')
  try {
    writeFileSync(key, 'fixture-install-value\n', { mode: 0o600 })
    writeFileSync(instanceKey, 'fixture-instance-value\n', { mode: 0o600 })
    ensurePlatformEnvironment(source.root, { HEP_LLM_PROVIDER: selected.provider, HEP_LLM_MODEL: selected.model,
      HEP_LLM_API_KEY_FILE: key, HEP_LLM_API_KEY_PROVIDER: selected.provider })
    const services = {
      modelController: { catalog: async () => ({ default: selected, routableProviders: [selected.provider], failures: [], groups: [{ id: selected.provider, models: [{ id: selected.model }] }] }) },
      settingsController: { describe: () => ({ namespaces: [] }) },
      credentials: { resolve: async () => undefined },
      llm: { listConfigurableProviders: () => [] },
    }
    t.after(overrideProgramRoot(source.root))
    const root = new Context()
    t.after(() => root.fiber.dispose())
    let project
    await root.plugin({ name: 'model-projection-consumer', apply(ctx) { project = platformModelProjection(ctx, source.root) } })
    await assert.rejects(project('example-agent'), /模型服务尚未就绪/)
    const providers = root.plugin({ name: 'model-projection-providers', apply(ctx) {
      for (const [name, service] of Object.entries(services)) ctx.provide(name, service)
    } })
    await providers
    const inherited = await project('example-agent')
    assert.deepEqual(inherited.policy.default, selected)
    assert.deepEqual(inherited.environment, { DEEPSEEK_API_KEY: 'fixture-install-value' })
    assert.doesNotMatch(JSON.stringify(inherited.policy), /fixture-install-value/)
    setEnvironment({ root: source.root, dataRoot: source.root, instance: 'sample', entries: [
      `HEP_LLM_API_KEY_FILE=${instanceKey}`, `HEP_LLM_API_KEY_PROVIDER=${selected.provider}`,
    ] })
    const overridden = await projectModelPolicy(source.root, 'example-agent', services, undefined, undefined, source.root, 'sample')
    assert.deepEqual(overridden.environment, { DEEPSEEK_API_KEY: 'fixture-instance-value' })
    assert.ok(instanceEnvPath(source.root, 'sample').endsWith('sample/hep-instance.env'))
    await providers.dispose()
    await assert.rejects(project('example-agent'), /模型服务尚未就绪/)
    chmodSync(instanceKey, 0o644)
    await assert.rejects(projectModelPolicy(source.root, 'example-agent', services, undefined, undefined, source.root, 'sample'), /0600 普通凭据文件/)
  } finally { source.cleanup() }
})

function assertDshPolicyAccepted(policy, root) {
  const policyFile = join(root, 'model-policy-preview.json')
  writeFileSync(policyFile, JSON.stringify(policy), { mode: 0o600 })
  const reader = new URL('../../../../../runtime/hep-business-runtime/adapter/run-record-policy.mts', import.meta.url).href
  const script = `const { readModelPolicy } = await import(process.argv[1]);
    console.log(JSON.stringify(readModelPolicy(process.argv[2], 'example-agent', process.argv[3])));`
  const command = spawnSync(process.execPath, ['--input-type=module', '--eval', script, reader, root, policyFile], {
    encoding: 'utf8', timeout: 15_000,
    env: { ...process.env, HARNESS_PLATFORM_SERVICE_ROOT: root } })
  assert.equal(command.status, 0, command.stderr || command.stdout)
  assert.deepEqual(JSON.parse(command.stdout).default, policy.default)
}

function fixture(access) {
  const root = mkdtempSync(join(tmpdir(), 'hep-model-projection-'))
  mkdirSync(join(root, 'agents', 'example-agent'), { recursive: true })
  mkdirSync(join(root, 'config'))
  const manifest = `agent_id: example-agent\nmodel_access:\n  allowed:\n    - provider: legacy-only\n      model: legacy-model\n`
  writeFileSync(join(root, 'agents', 'example-agent', 'manifest.yaml'), manifest)
  const defaultFile = join(root, 'config', 'business-model-default.json')
  writeFileSync(defaultFile, `${JSON.stringify({ schema_version: '1.2', default: access.default })}\n`)
  return { root, manifest, defaultFile, cleanup: () => rmSync(root, { recursive: true, force: true }) }
}

function fixedCandidate(root, id) {
  const commit = 'a'.repeat(40)
  const snapshot = join(root, '.hep/state/evaluation-sources', commit, id)
  mkdirSync(snapshot, { recursive: true })
  writeFileSync(join(snapshot, 'snapshot.json'), JSON.stringify({ commit, experiment_id: id }))
  return join(snapshot, 'evolution/experiments', id, 'candidate')
}

test('模型投影校验业务声明并保留标准 Runtime 的纯模型环境', async t => {
  const selected = { provider: 'deepseek-official', model: 'sample-model' }
  const source = fixture({ default: selected })
  const keys = ['HARNESS_ASSET_ROOT', 'HARNESS_BUSINESS_AGENTS_ROOT', 'HARNESS_MANAGER_DSH_HOME']
  const saved = keys.map(key => [key, process.env[key]])
  t.after(() => {
    source.cleanup()
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })

  const { agent } = createBusinessRepository(source.root, { id: 'example-agent' })
  const dependencyFile = join(agent, 'dsh/workspace/requirements.txt')
  const services = {
    modelController: { catalog: async () => ({ default: selected, routableProviders: [selected.provider], failures: [], groups: [{ id: selected.provider, models: [{ id: selected.model }] }] }) },
    settingsController: { describe: () => ({ namespaces: [] }) },
    credentials: { resolve: async () => ({ value: 'fixture-model-reference' }) },
    llm: { listConfigurableProviders: () => [] },
  }
  const project = () => projectModelPolicy(source.root, 'example-agent', services, undefined, agent, source.root)

  writeFileSync(dependencyFile, 'packaging>=24\n')
  const result = await project()
  assert.equal(result.policy.asset_dependencies, undefined)
  assert.deepEqual(result.environment, { DEEPSEEK_API_KEY: 'fixture-model-reference' })

  writeFileSync(dependencyFile, 'packaging @ file:/tmp/forbidden-test-dependency\n')
  await assert.rejects(project(), /业务依赖尚未准备：业务来源 business:example-agent 的标准 Runtime 依赖检查失败：Python 依赖含本地/)
})

test('版本主模型优先业务默认，显式运行覆盖主模型且保留来源与独立子模型', async t => {
  const global = { provider: 'deepseek-official', model: 'global' }, main = { provider: 'deepseek-official', model: 'source', reasoningEffort: 'high' }
  const override = { provider: 'deepseek-official', model: 'override', reasoningEffort: 'off' }, reviewer = { provider: 'deepseek-official', model: 'reviewer' }
  const source = fixture({ default: global }); t.after(source.cleanup)
  const candidate = fixedCandidate(source.root, 'EXP-example-agent-001-r0123456789ab')
  for (const preset of ['example-agent', 'reviewer']) {
    mkdirSync(join(candidate, 'dsh/presets', preset), { recursive: true })
    writeFileSync(join(candidate, 'dsh/presets', preset, 'agent.cordis.yml'), '[]\n')
  }
  writeFileSync(join(candidate, '../change.yaml'), 'agent_id: example-agent\nexperiment_id: EXP-example-agent-001-r0123456789ab\n')
  const harness = { loadable_assets: { preset_id: 'example-agent' }, model_bindings: { main, presets: { reviewer } } }
  writeFileSync(join(candidate, 'harness.yaml'), dump(harness))
  let defaultEffort
  const services = {
    modelController: { catalog: async () => ({ default: global, routableProviders: ['deepseek-official'], failures: [], groups: [{ id: 'deepseek-official', models: ['global', 'source', 'override', 'reviewer'].map(id => ({ id, reasoning: { efforts: [{ id: 'off' }, { id: 'high' }], ...(defaultEffort ? { defaultEffort } : {}) } })) }] }) },
    settingsController: { describe: () => ({ namespaces: [{ ns: 'llm-deepseek', value: {} }] }) },
    credentials: { resolve: async () => ({ value: 'fixture-key' }) },
    llm: { listConfigurableProviders: () => [] },
  }
  const inherited = await projectModelPolicy(source.root, 'example-agent', services, undefined, candidate)
  assert.deepEqual(inherited.policy.default, main)
  const explicit = await projectModelPolicy(source.root, 'example-agent', services, override, candidate)
  assert.deepEqual(explicit.policy.default, override)
  assert.deepEqual(explicit.policy.harness_runtime.model_bindings, { main, presets: { reviewer } })
  assertDshPolicyAccepted(explicit.policy, source.root)
  const evaluation = await projectModelPolicy(source.root, 'example-agent', services, override, candidate, source.root, undefined, 'api')
  assert.deepEqual(evaluation.policy.allowed.map(item => item.model).sort(), ['global', 'override', 'reviewer'])
  assert.deepEqual(evaluation.policy.resolved_model_bindings, explicit.policy.resolved_model_bindings)
  assertDshPolicyAccepted(evaluation.policy, source.root)
  const sameRouteReviewer = { provider: main.provider, model: main.model }
  harness.model_bindings.presets.reviewer = sameRouteReviewer
  writeFileSync(join(candidate, 'harness.yaml'), dump(harness))
  defaultEffort = 'off'
  const resolved = await projectModelPolicy(source.root, 'example-agent', services, undefined, candidate)
  assert.deepEqual(resolved.policy.resolved_model_bindings.presets.reviewer, { ...sameRouteReviewer, reasoningEffort: 'off' })
  assert.deepEqual(resolved.policy.harness_runtime.model_bindings.presets.reviewer, sameRouteReviewer)
  assertDshPolicyAccepted(resolved.policy, source.root)
  defaultEffort = 'high'
  const defaultOff = await projectModelPolicy(source.root, 'example-agent', services, undefined, candidate)
  assert.equal(defaultOff.policy.resolved_model_bindings.presets.reviewer.reasoningEffort, 'off')
  const mainDefault = await projectModelPolicy(source.root, 'example-agent', services, sameRouteReviewer, candidate)
  assert.equal(mainDefault.policy.default.reasoningEffort, 'off')
  harness.model_bindings.presets.reviewer = reviewer
  harness.model_bindings.main = { provider: 'retired-provider', model: 'retired-model' }
  writeFileSync(join(candidate, 'harness.yaml'), dump(harness))
  await assert.rejects(projectModelPolicy(source.root, 'example-agent', services, undefined, candidate), /角色绑定.*不在当前业务可用目录/)
  const replacement = await projectModelPolicy(source.root, 'example-agent', services, override, candidate)
  assertDshPolicyAccepted(replacement.policy, source.root)
  harness.model_bindings.presets.reviewer = { provider: 'deepseek-official', model: 'missing' }
  writeFileSync(join(candidate, 'harness.yaml'), dump(harness))
  await assert.rejects(projectModelPolicy(source.root, 'example-agent', services, override, candidate), /reviewer|missing/)
})

test('Candidate 声明的本地路由进入实例目录，不投影虚假外部连接且拒绝未声明模型', async t => {
  const external = { provider: 'deepseek-official', model: 'source' }
  const hybrid = { provider: 'harness-workflow', model: 'hybrid-v1' }
  const codeOnly = { provider: 'harness-code-only', model: 'workflow-v1' }
  const source = fixture({ default: external }); t.after(source.cleanup)
  const candidate = fixedCandidate(source.root, 'VAR-example-agent-001-r0123456789ab')
  mkdirSync(join(candidate, 'dsh/presets/example-agent'), { recursive: true })
  mkdirSync(join(candidate, 'dsh/presets/reviewer'), { recursive: true })
  mkdirSync(join(candidate, 'dsh/managed'), { recursive: true })
  for (const preset of ['example-agent', 'reviewer']) writeFileSync(join(candidate, 'dsh/presets', preset, 'agent.cordis.yml'), '[]\n')
  writeFileSync(join(candidate, '../change.yaml'), 'agent_id: example-agent\nexperiment_id: VAR-example-agent-001-r0123456789ab\n')
  writeFileSync(join(candidate, 'harness.yaml'), dump({ loadable_assets: { preset_id: 'example-agent' },
    model_bindings: { main: external, presets: { reviewer: hybrid } } }))
  const matrix = join(candidate, 'dsh/managed/role-tool-matrix.yaml')
  const selected = { ...hybrid, reasoningEffort: 'off' }
  const services = {
    modelController: { catalog: async () => ({ default: external, routableProviders: ['deepseek-official'], failures: [],
      groups: [{ id: 'deepseek-official', models: [{ id: external.model }] }] }) },
    settingsController: { describe: () => ({ namespaces: [{ ns: 'llm-deepseek', value: {} }] }) },
    credentials: { resolve: async ref => { assert.equal(ref, 'DEEPSEEK_API_KEY'); return { value: 'fixture-key' } } },
    llm: { listConfigurableProviders: () => [] },
  }
  await assert.rejects(projectModelPolicy(source.root, 'example-agent', services, selected, candidate), /不在当前业务可用目录/)
  const qwen = { provider: 'hep-qwen35-2b', model: 'Qwen3.5-2B' }
  const declared = { runtime_capabilities: { local_tools: [], local_model_routes: [hybrid, codeOnly, qwen] } }
  writeFileSync(matrix, dump(declared))
  for (const main of [selected, { ...codeOnly, reasoningEffort: 'off' }, { ...qwen, reasoningEffort: 'off' }]) {
    const result = await projectModelPolicy(source.root, 'example-agent', services, main, candidate)
    assert.deepEqual(result.policy.default, main)
    assert.deepEqual(result.policy.allowed, [external, hybrid, codeOnly, qwen])
    assert.deepEqual(result.policy.resolved_model_bindings.presets.reviewer, selected)
    assert.deepEqual(result.policy.patch.find(item => item.id === 'llm-pi-ai').config.providers, {})
    assert.deepEqual(result.policy.credential_refs, ['DEEPSEEK_API_KEY'])
    assertDshPolicyAccepted(result.policy, source.root)
  }
  await assert.rejects(projectModelPolicy(source.root, 'example-agent', services, { ...hybrid, reasoningEffort: 'high' }, candidate), /推理档位/)
  await assert.rejects(projectModelPolicy(source.root, 'example-agent', services, { ...external, model: 'missing' }, candidate), /不在当前业务可用目录/)
  await assert.rejects(projectModelPolicy(source.root, 'example-agent', { ...services, credentials: { resolve: async () => undefined } }, external, candidate), /API Key/)
  writeFileSync(matrix, dump({ runtime_capabilities: { local_tools: [], local_model_routes: [hybrid, hybrid] } }))
  await assert.rejects(projectModelPolicy(source.root, 'example-agent', services, selected, candidate), /本地能力声明无效/)
  const outside = join(source.root, 'outside-matrix.yaml')
  writeFileSync(outside, dump(declared)); rmSync(matrix); symlinkSync(outside, matrix)
  await assert.rejects(projectModelPolicy(source.root, 'example-agent', services, selected, candidate), /符号链接/)
})

test('平台投影从当前目录派生业务可选模型与凭据引用，忽略 Agent 旧标记', async () => {
  const source = fixture({ allowed: [{ provider: 'deepseek-official', model: 'deepseek-flash' }, { provider: 'acme', model: 'small' }], default: { provider: 'acme', model: 'small' } })
  try {
    const credentials = []
    const services = {
      modelController: { catalog: async () => ({ default: { provider: 'deepseek-official', model: 'deepseek-flash' }, routableProviders: ['deepseek-official', 'acme'], failures: [], groups: [
        { id: 'deepseek-official', name: 'DeepSeek', models: [{ id: 'deepseek-flash', name: 'Flash' }, { id: 'deepseek-v4-pro', name: 'Pro' }] },
        { id: 'acme', name: 'Acme', models: [{ id: 'small', name: 'Small' }, { id: 'large', name: 'Large' }] },
      ] }) },
      settingsController: { describe: () => ({ namespaces: [
        { ns: 'llm-deepseek', value: { apiKeyEnv: 'DEEPSEEK_API_KEY', models: [{ id: 'deepseek-flash' }, { id: 'deepseek-v4-pro' }] } },
        { ns: 'llm-pi-ai', value: { providers: { acme: { api: 'openai-completions', baseURL: 'https://example.test/v1', apiKeyEnv: 'ACME_API_KEY', models: [{ id: 'small' }, { id: 'large' }] } } } },
      ] }) },
      credentials: { resolve: async ref => { credentials.push(ref); return { value: `secret-for-${ref}` } } },
      llm: { listConfigurableProviders: () => [{ provider: 'acme', settingsNs: 'llm-pi-ai', nativeAuth: { env: ['ACME_API_KEY'], oauth: false } }] },
    }
    const result = await projectModelPolicy(source.root, 'example-agent', services)
    assert.deepEqual(result.policy.allowed, [{ provider: 'deepseek-official', model: 'deepseek-flash' }, { provider: 'deepseek-official', model: 'deepseek-v4-pro' },
      { provider: 'acme', model: 'small' }, { provider: 'acme', model: 'large' }])
    assert.equal(result.policy.manifest_sha256, createHash('sha256').update(source.manifest).digest('hex'))
    assert.deepEqual(result.policy.patch.find(item => item.id === 'llm-deepseek').config.models.map(item => item.id), ['deepseek-flash', 'deepseek-v4-pro'])
    assert.deepEqual(result.policy.patch.find(item => item.id === 'llm-pi-ai').config.providers.acme.models.map(item => item.id), ['small', 'large'])
    assert.deepEqual(credentials.sort(), ['ACME_API_KEY', 'DEEPSEEK_API_KEY'])
    assert.equal(JSON.stringify(result.policy).includes('secret-for-'), false)

    credentials.length = 0
    const run = await projectModelPolicy(source.root, 'example-agent', services, undefined, undefined, source.root, undefined, 'api')
    assert.deepEqual(run.policy.allowed, [{ provider: 'acme', model: 'small' }])
    assert.deepEqual(credentials, ['ACME_API_KEY'])
    assert.deepEqual(run.policy.credential_refs, ['ACME_API_KEY'])
    assert.deepEqual(Object.keys(run.environment), ['ACME_API_KEY'])
    assert.deepEqual(run.policy.patch.find(item => item.id === 'llm-deepseek'), { id: 'llm-deepseek', disabled: true })
    assertDshPolicyAccepted(run.policy, source.root)

    const target = { provider: 'deepseek-official', model: 'deepseek-flash' }
    const paired = await projectModelPolicy(source.root, 'example-agent', services, target, undefined, source.root, undefined, 'api')
    assert.deepEqual(paired.policy.allowed, [target, ...run.policy.allowed])
    assert.deepEqual(paired.policy.credential_refs, ['DEEPSEEK_API_KEY', 'ACME_API_KEY'])
    const browser = await projectModelPolicy(source.root, 'example-agent', services, target, undefined, source.root, undefined, 'browser')
    assert.deepEqual(browser.policy.allowed, [target])
    assert.deepEqual(browser.policy.credential_refs, ['DEEPSEEK_API_KEY'])
  } finally { source.cleanup() }
})

test('实例显式模型覆盖统一默认，未标记模型与缺省选择均被拒绝', async () => {
  const flash = { provider: 'deepseek-official', model: 'deepseek-flash' }
  const pro = { provider: 'deepseek-official', model: 'deepseek-pro' }
  const source = fixture({ allowed: [flash, pro], default: flash })
  const services = {
    modelController: { catalog: async () => ({ default: flash, routableProviders: ['deepseek-official'], failures: [], groups: [
      { id: 'deepseek-official', name: 'DeepSeek', models: [{ id: 'deepseek-flash' }, { id: 'deepseek-pro' }] },
    ] }) },
    settingsController: { describe: () => ({ namespaces: [{ ns: 'llm-deepseek', value: {} }] }) },
    credentials: { resolve: async () => ({ value: 'test-key' }) },
    llm: { listConfigurableProviders: () => [] },
  }
  try {
    assert.deepEqual((await projectModelPolicy(source.root, 'example-agent', services)).policy.default, flash)
    assert.deepEqual((await projectModelPolicy(source.root, 'example-agent', services, pro)).policy.default, pro)
    await assert.rejects(projectModelPolicy(source.root, 'example-agent', services, { provider: 'deepseek-official', model: 'other' }), /不在当前业务可用目录/)
    rmSync(source.defaultFile)
    await assert.rejects(projectModelPolicy(source.root, 'example-agent', services), /选择业务智能体统一默认模型/)
    await assert.rejects(projectModelPolicy(source.root, 'example-agent', services, pro), /选择业务智能体统一默认模型/)
  } finally { source.cleanup() }
})

test('统一默认修订变化进入实例投影，即使实例显式模型未变也使旧预览失效', async () => {
  const flash = { provider: 'deepseek-official', model: 'deepseek-flash' }
  const pro = { provider: 'deepseek-official', model: 'deepseek-pro' }
  const source = fixture({ allowed: [flash, pro], default: flash })
  const services = {
    modelController: { catalog: async () => ({ default: flash, routableProviders: ['deepseek-official'], failures: [], groups: [
      { id: 'deepseek-official', models: [{ id: flash.model }, { id: pro.model }] },
    ] }) },
    settingsController: { describe: () => ({ namespaces: [{ ns: 'llm-deepseek', value: {} }] }) },
    credentials: { resolve: async () => ({ value: 'test-key' }) },
    llm: { listConfigurableProviders: () => [] },
  }
  try {
    const original = (await projectModelPolicy(source.root, 'example-agent', services, pro)).policy
    writeFileSync(source.defaultFile, `${JSON.stringify({ schema_version: '1.2', default: pro })}\n`)
    const changed = (await projectModelPolicy(source.root, 'example-agent', services, pro)).policy
    assert.deepEqual(original.default, changed.default)
    assert.notEqual(original.business_model_revision, changed.business_model_revision)
    assertDshPolicyAccepted(changed, source.root)
  } finally { source.cleanup() }
})

test('旧 1.0 默认不会为新实例生效，即使显式指定模型也须先确认新默认', async () => {
  const selected = { provider: 'deepseek-official', model: 'deepseek-flash' }
  const source = fixture({ allowed: [selected], default: selected })
  try {
    writeFileSync(source.defaultFile, `${JSON.stringify({ schema_version: '1.0', default: selected })}\n`)
    const services = {
      modelController: { catalog: async () => ({ default: selected, routableProviders: ['deepseek-official'], failures: [], groups: [
        { id: 'deepseek-official', models: [{ id: selected.model }] },
      ] }) },
      settingsController: { describe: () => ({ namespaces: [{ ns: 'llm-deepseek', value: {} }] }) },
      credentials: { resolve: async () => ({ value: 'key' }) },
      llm: { listConfigurableProviders: () => [] },
    }
    await assert.rejects(projectModelPolicy(source.root, 'example-agent', services, selected), /旧配置不会自动生效/)
  } finally { source.cleanup() }
})

test('未选提供方缺密钥或动态端点不阻断已就绪默认模型，选中时仍拒绝', async () => {
  const ready = { provider: 'deepseek-official', model: 'deepseek-flash' }
  const other = { provider: 'acme', model: 'small' }
  const source = fixture({ allowed: [ready, other], default: ready })
  const base = {
    modelController: { catalog: async () => ({ default: ready, routableProviders: ['deepseek-official', 'acme'], failures: [], groups: [
      { id: 'deepseek-official', name: 'DeepSeek', models: [{ id: 'deepseek-flash' }] },
      { id: 'acme', name: 'Acme', models: [{ id: 'small' }] },
    ] }) },
    settingsController: { describe: () => ({ namespaces: [
      { ns: 'llm-deepseek', value: { apiKeyEnv: 'DEEPSEEK_API_KEY' } },
      { ns: 'llm-pi-ai', value: { providers: { acme: { apiKeyEnv: 'ACME_API_KEY', api: 'openai-completions' } } } },
    ] }) },
    credentials: { resolve: async ref => ref === 'DEEPSEEK_API_KEY' ? { value: 'ready-key' } : undefined },
    llm: { listConfigurableProviders: () => [{ provider: 'acme', settingsNs: 'llm-pi-ai', nativeAuth: { env: ['ACME_API_KEY'], oauth: false } }] },
  }
  try {
    const projected = await projectModelPolicy(source.root, 'example-agent', base)
    assert.deepEqual(projected.policy.allowed, [ready, other])
    assert.deepEqual(projected.policy.default, ready)
    assert.deepEqual(projected.policy.credential_refs, ['DEEPSEEK_API_KEY'])
    assert.deepEqual(Object.keys(projected.environment), ['DEEPSEEK_API_KEY'])
    assert.deepEqual(projected.policy.patch.find(item => item.id === 'llm-pi-ai').config.providers.acme.models, [{ id: 'small' }])
    assert.equal(projected.policy.patch.find(item => item.id === 'llm-pi-ai').config.providers.acme.apiKeyEnv, undefined)
    assertDshPolicyAccepted(projected.policy, source.root)
    await assert.rejects(projectModelPolicy(source.root, 'example-agent', base, other), /尚无业务实例可解析的 API Key/)

    const dynamic = { ...base,
      credentials: { resolve: async ref => ref === 'ACME_API_KEY' ? { value: 'other-key' }
        : ref === 'DEEPSEEK_API_KEY' ? { value: 'ready-key' } : undefined },
      llm: { listConfigurableProviders: () => [{ provider: 'acme', settingsNs: 'llm-pi-ai', nativeAuth: { env: ['ACME_API_KEY'], oauth: false }, baseURLEnv: ['ACME_BASE_URL'] }] },
    }
    const withMissingEndpoint = await projectModelPolicy(source.root, 'example-agent', dynamic)
    assert.deepEqual(withMissingEndpoint.policy.credential_refs, ['DEEPSEEK_API_KEY'])
    assert.deepEqual(Object.keys(withMissingEndpoint.environment), ['DEEPSEEK_API_KEY'])
    assert.equal(withMissingEndpoint.policy.patch.find(item => item.id === 'llm-pi-ai').config.providers.acme.apiKeyEnv, undefined)
    assertDshPolicyAccepted(withMissingEndpoint.policy, source.root)
    await assert.rejects(projectModelPolicy(source.root, 'example-agent', dynamic, other), /动态端点未配置/)
  } finally { source.cleanup() }
})

test('OpenAI 兼容思考模型必须声明协议格式，且投影保留该声明', async () => {
  const selected = { provider: 'qwen-local', model: 'Qwen3.8-27B' }
  const source = fixture({ allowed: [selected], default: selected })
  try {
    const base = {
      modelController: { catalog: async () => ({ default: selected, routableProviders: ['qwen-local'], failures: [], groups: [
        { id: 'qwen-local', models: [{ id: selected.model, reasoning: { efforts: [{ id: 'high' }], defaultEffort: 'high' } }] },
      ] }) },
      settingsController: { describe: () => ({ namespaces: [{ ns: 'llm-pi-ai', value: { providers: {
        'qwen-local': { apiKeyEnv: 'QWEN_LOCAL_API_KEY', api: 'openai-completions', baseURL: 'http://qwen.local/v1', models: [{ id: selected.model, reasoning: true }] },
      } } }] }) },
      credentials: { resolve: async ref => ref === 'QWEN_LOCAL_API_KEY' ? { value: 'fixture-key' } : undefined },
      llm: { listConfigurableProviders: () => [{ provider: 'qwen-local', settingsNs: 'llm-pi-ai', nativeAuth: { env: ['QWEN_LOCAL_API_KEY'], oauth: false } }] },
    }
    await assert.rejects(projectModelPolicy(source.root, 'example-agent', base), /缺少 compat\.thinkingFormat/)
    const healthy = { provider: selected.provider, model: 'healthy' }
    const originalCatalog = base.modelController.catalog
    base.modelController.catalog = async () => ({ default: healthy, routableProviders: [selected.provider], failures: [], groups: [
      { id: selected.provider, models: [{ id: selected.model }, { id: healthy.model }] },
    ] })
    const usable = await projectModelPolicy(source.root, 'example-agent', base, healthy)
    assert.deepEqual(usable.policy.allowed, [healthy])
    assert.deepEqual(usable.policy.patch.find(row => row.id === 'llm-pi-ai').config.providers[selected.provider].models, [{ id: healthy.model }])
    await assert.rejects(projectModelPolicy(source.root, 'example-agent', base, selected), /缺少 compat\.thinkingFormat/)
    base.modelController.catalog = originalCatalog

    const configured = { ...base,
      settingsController: { describe: () => ({ namespaces: [{ ns: 'llm-pi-ai', value: { providers: {
        'qwen-local': { apiKeyEnv: 'QWEN_LOCAL_API_KEY', api: 'openai-completions', baseURL: 'http://qwen.local/v1', compat: { thinkingFormat: 'qwen-chat-template' }, models: [{ id: selected.model, reasoning: true }] },
      } } }] }) },
    }
    const result = await projectModelPolicy(source.root, 'example-agent', configured)
    const provider = result.policy.patch.find(item => item.id === 'llm-pi-ai').config.providers['qwen-local']
    assert.deepEqual(provider.models, [{ id: selected.model, reasoning: true }])
    assert.deepEqual(provider.compat, { thinkingFormat: 'qwen-chat-template' })
    assertDshPolicyAccepted(result.policy, source.root)
  } finally { source.cleanup() }
})

test('模型从平台目录移除时拒绝生成业务启动投影', async () => {
  const source = fixture({ allowed: [{ provider: 'acme', model: 'small' }], default: { provider: 'acme', model: 'small' } })
  try {
    await assert.rejects(projectModelPolicy(source.root, 'example-agent', {
      modelController: { catalog: async () => ({ default: { provider: 'other', model: 'one' }, groups: [], routableProviders: [], failures: [] }) },
      settingsController: { describe: () => ({ namespaces: [] }) },
      credentials: { resolve: async () => undefined },
      llm: { listConfigurableProviders: () => [] },
    }), /不在当前业务可用目录/)
  } finally { source.cleanup() }
})

test('DSH 内置提供方的空配置仍能投影所选模型，并按原生凭据名称传入', async () => {
  const source = fixture({ allowed: [{ provider: 'xiaomi-token-plan-cn', model: 'mimo-v2-flash' }], default: { provider: 'xiaomi-token-plan-cn', model: 'mimo-v2-flash' } })
  try {
    const services = {
      modelController: { catalog: async () => ({ default: { provider: 'xiaomi-token-plan-cn', model: 'mimo-v2-flash' }, routableProviders: ['xiaomi-token-plan-cn'], failures: [], groups: [
        { id: 'xiaomi-token-plan-cn', name: 'MiMo', models: [{ id: 'mimo-v2-flash', name: 'MiMo Flash' }] },
      ] }) },
      settingsController: { describe: () => ({ namespaces: [{ ns: 'llm-pi-ai', value: { providers: { 'xiaomi-token-plan-cn': {} } } }] }) },
      credentials: { resolve: async ref => ref === 'XIAOMI_TOKEN_PLAN_CN_API_KEY' ? { value: 'credential-value' } : undefined },
      llm: { listConfigurableProviders: () => [{ provider: 'xiaomi-token-plan-cn', settingsNs: 'llm-pi-ai', nativeAuth: { env: ['XIAOMI_TOKEN_PLAN_CN_API_KEY'], oauth: true } }] },
    }
    const result = await projectModelPolicy(source.root, 'example-agent', services)
    assert.deepEqual(result.policy.credential_refs, ['XIAOMI_TOKEN_PLAN_CN_API_KEY'])
    assert.deepEqual(result.policy.patch.find(item => item.id === 'llm-pi-ai').config.providers['xiaomi-token-plan-cn'].models, [{ id: 'mimo-v2-flash' }])
    assert.equal(result.environment.XIAOMI_TOKEN_PLAN_CN_API_KEY, 'credential-value')
    assert.equal(JSON.stringify(result.policy).includes('credential-value'), false)
    await assert.rejects(projectModelPolicy(source.root, 'example-agent', { ...services, credentials: { resolve: async () => undefined } }), /尚无业务实例可解析的 API Key/)
  } finally { source.cleanup() }
})

test('动态端点变量随模型环境投影，连接状态保留实际调用待核对', async () => {
  const source = fixture({ allowed: [{ provider: 'azure', model: 'gpt-4o' }], default: { provider: 'azure', model: 'gpt-4o' } })
  try {
    const services = {
      modelController: { catalog: async () => ({ default: { provider: 'azure', model: 'gpt-4o' }, routableProviders: ['azure'], failures: [], groups: [
        { id: 'azure', name: 'Azure', models: [{ id: 'gpt-4o', name: 'GPT-4o' }] },
      ] }) },
      settingsController: { describe: () => ({ namespaces: [{ ns: 'llm-pi-ai', value: { providers: { azure: {} } } }] }) },
      credentials: { resolve: async ref => ['AZURE_OPENAI_API_KEY', 'AZURE_OPENAI_BASE_URL'].includes(ref) ? { value: `value-for-${ref}` } : undefined },
      llm: { listConfigurableProviders: () => [{ provider: 'azure', settingsNs: 'llm-pi-ai',
        nativeAuth: { env: ['AZURE_OPENAI_API_KEY'], oauth: false }, baseURLEnv: ['AZURE_OPENAI_BASE_URL', 'AZURE_OPENAI_RESOURCE_NAME'] }] },
    }
    const readiness = await modelProviderReadiness(['azure'], services)
    assert.equal(readiness.azure.state, 'runtime_check')
    const projected = await projectModelPolicy(source.root, 'example-agent', services)
    assert.deepEqual(projected.policy.credential_refs, ['AZURE_OPENAI_API_KEY', 'AZURE_OPENAI_BASE_URL'])
    assert.equal(projected.environment.AZURE_OPENAI_BASE_URL, 'value-for-AZURE_OPENAI_BASE_URL')
    assert.equal(JSON.stringify(projected.policy).includes('value-for-'), false)
    const missingEndpoint = { ...services, credentials: { resolve: async ref => ref === 'AZURE_OPENAI_API_KEY' ? { value: 'api-key' } : undefined } }
    assert.equal((await modelProviderReadiness(['azure'], missingEndpoint)).azure.state, 'unknown')
    await assert.rejects(projectModelPolicy(source.root, 'example-agent', missingEndpoint), /动态端点未配置/)
  } finally { source.cleanup() }
})

test('原生授权变量与端点变量分开判断，不把 Cloudflare 账号 ID 当成 API Key', async () => {
  const services = {
    settingsController: { describe: () => ({ namespaces: [{ ns: 'llm-pi-ai', value: { providers: { 'cloudflare-ai-gateway': {} } } }] }) },
    credentials: { resolve: async ref => ref === 'CLOUDFLARE_ACCOUNT_ID' ? { value: 'account-id' } : undefined },
    llm: { listConfigurableProviders: () => [{ provider: 'cloudflare-ai-gateway', settingsNs: 'llm-pi-ai',
      nativeAuth: { env: ['CLOUDFLARE_API_KEY', 'CLOUDFLARE_ACCOUNT_ID', 'CLOUDFLARE_GATEWAY_ID'], oauth: false },
      baseURLEnv: ['CLOUDFLARE_ACCOUNT_ID', 'CLOUDFLARE_GATEWAY_ID'] }] },
  }
  assert.equal((await modelProviderReadiness(['cloudflare-ai-gateway'], services))['cloudflare-ai-gateway'].state, 'missing_api_key')
})

test('目录连接状态由原生设置和凭据解析得出，响应不包含凭据或引用', async () => {
  const services = {
    settingsController: { describe: () => ({ namespaces: [
      { ns: 'llm-deepseek', value: { apiKeyEnv: 'DEEPSEEK_API_KEY' } },
      { ns: 'llm-pi-ai', value: { providers: { 'xiaomi-token-plan-cn': {}, acme: { headers: { Authorization: 'Bearer hidden' } } } } },
    ] }) },
    credentials: { resolve: async ref => ref === 'DEEPSEEK_API_KEY' ? { value: 'credential-value' } : undefined },
    llm: { listConfigurableProviders: () => [
      { provider: 'xiaomi-token-plan-cn', settingsNs: 'llm-pi-ai', nativeAuth: { env: ['XIAOMI_TOKEN_PLAN_CN_API_KEY'], oauth: true } },
      { provider: 'acme', settingsNs: 'llm-pi-ai', nativeAuth: { env: [], oauth: false } },
    ] },
  }
  const ids = ['deepseek-official', 'xiaomi-token-plan-cn', 'deepseek-account', 'acme', 'missing']
  const status = await modelProviderReadiness(ids, services)
  assert.deepEqual(ids.map(id => status[id].state), ['ready', 'missing_api_key', 'platform_only', 'platform_only', 'unknown'])
  assert.match(status['xiaomi-token-plan-cn'].message, /设置 → 模型/)
  assert.equal(JSON.stringify(status).includes('credential-value'), false)
  assert.equal(JSON.stringify(status).includes('Bearer hidden'), false)
  assert.equal(JSON.stringify(status).includes('DEEPSEEK_API_KEY'), false)
  const resolved = await modelProviderReadiness(['xiaomi-token-plan-cn'], {
    ...services, credentials: { resolve: async () => ({ value: 'credential-value' }) },
  })
  assert.equal(resolved['xiaomi-token-plan-cn'].state, 'ready')
})

test('平台启动注入的原生引用不能绕过业务实例凭据归属', async t => {
  const installed = { HEP_LLM_API_KEY_PROVIDER: 'local-qwen', HEP_PLATFORM_INJECTED_LLM_API_KEY_REF: 'LOCAL_LLM_API_KEY' }
  const previous = Object.fromEntries(Object.keys(installed).map(key => [key, process.env[key]]))
  Object.assign(process.env, installed)
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
  const ref = 'LOCAL_LLM_API_KEY', ids = ['local-qwen', 'second-provider']
  const services = {
    settingsController: { describe: () => ({ namespaces: [{ ns: 'llm-pi-ai', value: {
      providers: Object.fromEntries(ids.map(id => [id, { apiKeyEnv: ref }])),
    } }] }) },
    credentials: { resolve: async () => ({ value: 'fixture-platform-value', source: 'env' }) },
    llm: { listConfigurableProviders: () => ids.map(provider => ({ provider, settingsNs: 'llm-pi-ai' })) },
  }
  const state = await modelProviderReadiness(ids, services, { provider: 'local-qwen', read: () => 'fixture-instance-value' })
  assert.deepEqual(ids.map(id => state[id].state), ['ready', 'missing_api_key'])

  const saved = await modelProviderReadiness(['second-provider'], {
    ...services, credentials: { resolve: async () => ({ value: 'fixture-native-value', source: 'file' }) },
  })
  assert.equal(saved['second-provider'].state, 'ready')

  delete process.env.HEP_PLATFORM_INJECTED_LLM_API_KEY_REF
  const explicit = await modelProviderReadiness(['second-provider'], services)
  assert.equal(explicit['second-provider'].state, 'ready')
})

test('凭据解析失败返回未知状态，缺密钥时业务启动投影拒绝生成', async () => {
  const source = fixture({ allowed: [{ provider: 'deepseek-official', model: 'deepseek-flash' }], default: { provider: 'deepseek-official', model: 'deepseek-flash' } })
  try {
    const services = {
      modelController: { catalog: async () => ({ default: { provider: 'deepseek-official', model: 'deepseek-flash' }, groups: [
        { id: 'deepseek-official', name: 'DeepSeek', models: [{ id: 'deepseek-flash', name: 'Flash' }] },
      ], failures: [], routableProviders: ['deepseek-official'] }) },
      settingsController: { describe: () => ({ namespaces: [{ ns: 'llm-deepseek', value: {} }] }) },
      credentials: { resolve: async () => undefined },
      llm: { listConfigurableProviders: () => [] },
    }
    const status = await modelProviderReadiness(['deepseek-official'], services)
    assert.equal(status['deepseek-official'].state, 'missing_api_key')
    await assert.rejects(projectModelPolicy(source.root, 'example-agent', services), /尚无业务实例可解析的 API Key/)
    const failed = await modelProviderReadiness(['deepseek-official'], { ...services, credentials: { resolve: async () => { throw new Error('Bearer secret') } } })
    assert.equal(failed['deepseek-official'].state, 'unknown')
    assert.equal(JSON.stringify(failed).includes('Bearer secret'), false)
  } finally { source.cleanup() }
})
