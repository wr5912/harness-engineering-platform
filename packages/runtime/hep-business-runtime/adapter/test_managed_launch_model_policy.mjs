import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { createBusinessRepository, isolateBusinessEnvironment } from '../../../../tests/support/business-workspace.mjs'
import { readLocalCapabilities } from './business.ts'
import { InstanceRegistry } from './evaluation-workspace.mts'
import { runManagedInstanceUp } from './managed-instance-up.mts'
import { declaredLaunchEnvironment } from './managed-launch-environment.mts'
import { prepareManagedInstanceLaunch } from './managed-launch-prepare.mts'
import { analysisModelPolicy, assertDirectModelAvailable, assertModelPolicyCurrent, modelPolicy, modelPolicyPatch,
  modelPolicySummary, readModelPolicy, requiredEnvNames } from './run-record-policy.mts'

isolateBusinessEnvironment(test)

const agent = 'example-agent', program = resolve(import.meta.dirname, '../../../..')
const deepseek = { provider: 'deepseek-official', model: 'deepseek-flash' }
const local = { provider: 'local-qwen', model: 'Qwen3.8-27B' }
const xiaomi = { provider: 'xiaomi-token-plan-cn', model: 'mimo-v2.6-flash' }
const modelRef = 'XIAOMI_TOKEN_PLAN_CN_API_KEY'
const hash = value => createHash('sha256').update(value).digest('hex')
const write = (path, body) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, body) }
const json = (path, value) => write(path, JSON.stringify(value))

function fixture(t, { configure = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'zz-test-model-policy-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const repo = join(root, 'data'), service = join(root, 'coordinator'), projection = join(root, 'policy.json')
  const manifest = join(repo, 'agents', agent, 'manifest.yaml'), defaults = join(repo, 'config/business-model-default.json')
  mkdirSync(service)
  process.env.HARNESS_PLATFORM_SERVICE_ROOT = service
  process.env.HEP_TEST_INSTANCE_REGISTRY = 'file'
  write(manifest, `agent_id: ${agent}\n`)
  const select = (route, schema_version = '1.2') => json(defaults, { schema_version, default: route })
  if (configure) select(deepseek)
  const project = (route = deepseek, manifestFile = manifest, extra = {}) => {
    const { provider, model } = route
    const credential = provider === xiaomi.provider ? modelRef : 'DEEPSEEK_API_KEY'
    const providers = { [provider]: { apiKeyEnv: credential, models: [{ id: model }] } }
    const raw = { agent_id: agent, allowed: [{ provider, model }], default: route, credential_refs: [credential],
      patch: [{ id: 'agent-default-model', config: route }, { id: 'llm-pi-ai', config: { providers } }],
      manifest_sha256: hash(readFileSync(manifestFile)), business_model_revision: hash(readFileSync(defaults)), ...extra }
    json(projection, raw)
    return raw
  }
  return { root, repo, service, manifest, defaults, projection, select, project }
}

test('执行器从协调器读取已确认模型与唯一实例登记，保留调用进程的根', t => {
  const f = fixture(t, { configure: false }), executor = join(f.root, 'executor'), trace = join(f.root, 'registry-call.json')
  process.env.HEP_ROOT = process.env.HARNESS_PROGRAM_ROOT = executor
  delete process.env.HEP_TEST_INSTANCE_REGISTRY
  write(join(f.service, '.hep/state/config/hep-platform.env'), 'HEP_LLM_PROVIDER=deepseek-official\nHEP_LLM_MODEL=deepseek-flash\nHEP_LLM_REASONING_EFFORT=off\n')
  write(join(f.service, 'packages/tooling/hep-deploy/platform-support/store/instance-io-cli.mts'), `
    import { writeFileSync } from 'node:fs'
    writeFileSync(${JSON.stringify(trace)}, JSON.stringify({ args: process.argv.slice(2),
      roots: [process.env.HEP_ROOT, process.env.HARNESS_PROGRAM_ROOT] }))
    console.log('{"enabled":true}')
  `)
  assert.deepEqual(readModelPolicy(f.repo, agent).default, { ...deepseek, reasoningEffort: 'off' })
  const registry = new InstanceRegistry(executor, f.repo)
  assert.equal(registry.program, f.service)
  assert.equal(registry.postgres, true)
  assert.deepEqual(JSON.parse(readFileSync(trace, 'utf8')), { args: ['authority', f.service, f.repo], roots: [f.service, f.service] })
  assert.deepEqual([process.env.HEP_ROOT, process.env.HARNESS_PROGRAM_ROOT], [executor, executor])
})

test('平台策略过滤旧模型名并保留工具凭据，直连与独立分析各读所属名称', t => {
  const f = fixture(t)
  const base = { required_env_names: ['DEEPSEEK_API_KEY', 'LOCAL_LLM_BASE_URL', 'FIXTURE_TOOL_URL', 'FIXTURE_TOOL_TOKEN'],
    optional_env_names: ['LOCAL_LLM_API_KEY', 'OPTIONAL_TOOL_TOKEN'] }
  const projected = { ...base, model_policy: { source: 'platform', credential_refs: [modelRef] } }
  const source = { DEEPSEEK_API_KEY: 'unused', LOCAL_LLM_API_KEY: 'unused', LOCAL_LLM_BASE_URL: 'unused',
    FIXTURE_TOOL_URL: 'http://fixture.invalid', FIXTURE_TOOL_TOKEN: 'fixture-tool', [modelRef]: 'fixture-model',
    OPTIONAL_TOOL_TOKEN: 'fixture-optional-tool' }
  const tools = ['FIXTURE_TOOL_URL', 'FIXTURE_TOOL_TOKEN']
  assert.deepEqual(requiredEnvNames(projected), [...tools, modelRef])
  assert.deepEqual(Object.keys(declaredLaunchEnvironment({ repository: f.repo, contract: projected }, source)), [...tools, modelRef, 'OPTIONAL_TOOL_TOKEN'])
  assert.deepEqual(requiredEnvNames({ ...base, model_policy: { source: 'platform', credential_refs: ['DEEPSEEK_API_KEY'] } }), [...tools, 'DEEPSEEK_API_KEY'])
  assert.deepEqual(requiredEnvNames(base), base.required_env_names)
  const independent = { ...base, model_policy: analysisModelPolicy(agent) }
  assert.deepEqual(requiredEnvNames(independent, '/fixture/run'), ['DEEPSEEK_API_KEY'])
  assert.deepEqual(declaredLaunchEnvironment({ repository: f.repo, contract: independent, analysis: '/fixture/run' }, source), { DEEPSEEK_API_KEY: 'unused' })
})

for (const key of ['DEEPSEEK_API_KEY', 'LOCAL_LLM_API_KEY', modelRef]) {
  test(`直连仅排除已标记的平台注入值 ${key}，保留显式和声明来源`, t => {
    const { repo } = fixture(t), marker = 'HEP_PLATFORM_INJECTED_LLM_API_KEY_REF', unrelated = 'UNRELATED_FIXTURE_REF'
    const contract = { optional_env_names: [key, marker] }
    const environment = (changes = {}, source) => declaredLaunchEnvironment({ repository: repo, contract: { ...contract, ...changes } }, source)
    Object.assign(process.env, { [key]: 'fixture-platform', [marker]: key, HEP_LLM_API_KEY_PROVIDER: 'different-provider' })
    assert.deepEqual(environment(), {})
    assert.equal(process.env[key], 'fixture-platform')
    assert.equal(process.env[marker], key)
    assert.deepEqual(environment({}, { [key]: 'fixture-instance' }), { [key]: 'fixture-instance' })
    assert.deepEqual(environment({ environment_defaults: { [key]: 'fixture-default' } }), { [key]: 'fixture-default' })
    assert.deepEqual(environment({ asset_dependencies: { environment: { [key]: 'fixture-asset' } } }), { [key]: 'fixture-asset' })
    delete process.env[marker]
    assert.deepEqual(environment(), { [key]: 'fixture-platform' })
    Object.assign(process.env, { [marker]: unrelated, [unrelated]: 'fixture-unrelated' })
    assert.deepEqual(environment({ optional_env_names: [key, marker, unrelated] }), { [key]: 'fixture-platform', [unrelated]: 'fixture-unrelated' })
    process.env[marker] = key
    json(join(repo, 'config/deployment.yaml'), { runtimeEnvironment: { [key]: 'fixture-deployment' } })
    assert.deepEqual(environment(), { [key]: 'fixture-deployment' })
  })
}

test('直连模型只认适配器内置连接或来源明确声明的唯一连接', t => {
  const { root } = fixture(t), managed = join(root, 'managed'), path = join(managed, 'fixture.patch.yml')
  const contract = { managed, patch: '/opt/dsh-managed/fixture.patch.yml' }
  const route = value => ({ default: value, source: 'business-config' })
  const declaration = value => `- id: agent-default-model\n  config:\n    provider: ${value.provider}\n    model: ${value.model}\n`
  const connection = value => `- id: llm-pi-ai\n  config:\n    providers:\n      ${value.provider}:\n        models:\n          - id: ${value.model}\n`
  write(path, declaration(local) + connection(local))
  assertDirectModelAvailable(contract, route(local))
  assertDirectModelAvailable(contract, route(deepseek))
  assert.throws(() => assertDirectModelAvailable(contract, route(xiaomi)), /--model-policy/)
  write(path, declaration(xiaomi))
  assert.throws(() => assertDirectModelAvailable(contract, route(xiaomi)), /--model-policy/)
  write(path, declaration(xiaomi) + connection(xiaomi))
  assertDirectModelAvailable(contract, route(xiaomi))
  write(path, declaration(xiaomi) + declaration(xiaomi) + connection(xiaomi))
  assert.throws(() => assertDirectModelAvailable(contract, route(xiaomi)), /--model-policy/)
})

test('直连 SDK 策略保留固定 Harness 的工作区种子声明', t => {
  const { repo } = fixture(t)
  const harnessRuntime = {
    harness_sha256: hash('fixture-harness'), main_preset: agent,
    preset_files: { [agent]: `dsh-home/profiles/sdk/harness-bundle/presets/${agent}/agent.cordis.yml` },
    role_instructions: {}, project_workspace: { path: 'project' },
  }
  const policy = readModelPolicy(repo, agent, undefined, { contract: { harness_runtime: harnessRuntime } })
  assert.deepEqual(policy.harness_runtime, harnessRuntime)
  assert.deepEqual(policy.default, deepseek)
})

test('平台策略绑定来源、已确认默认值与修订，拒绝越权插件和含原值的配置', t => {
  const f = fixture(t), raw = f.project(), policy = readModelPolicy(f.repo, agent, f.projection)
  assert.deepEqual([policy.source, policy.credential_refs, policy.manifest_sha256], ['platform', ['DEEPSEEK_API_KEY'], raw.manifest_sha256])
  assertModelPolicyCurrent(policy, f.repo)
  const projected = modelPolicySummary(policy)
  assert.equal(projected.sha256, policy.sha256)
  assert.equal(Object.hasOwn(projected, 'patch'), false)
  const bad = [
    [{ default: xiaomi }, /不在当前可用模型目录/],
    [{ patch: [{ insert: [{ id: 'other', name: 'file:///fixture/not-loaded.mjs' }] }] }, /未授权/],
    [{ patch: [{ id: 'llm-pi-ai', config: { headers: { Authorization: 'Bearer fixture-only' } } }] }, /不得包含凭据/],
  ]
  for (const [change, message] of bad) assert.throws(() => modelPolicy({ ...raw, ...change }, agent, 'platform', raw.manifest_sha256), message)
  const original = readFileSync(f.projection)
  f.select(null)
  assert.throws(() => readModelPolicy(f.repo, agent, f.projection), /尚未确认/)
  f.select(local)
  assert.throws(() => readModelPolicy(f.repo, agent, f.projection), /配置修订不一致/)
  assert.throws(() => assertModelPolicyCurrent(policy, f.repo), /默认模型配置已在启动过程中变化/)
  f.select(deepseek)
  assert.deepEqual(readFileSync(f.projection), original)
  assert.throws(() => readModelPolicy(f.repo, 'other-agent', f.projection), /来源身份声明/)
  const alias = join(f.root, 'alias.json')
  symlinkSync(f.projection, alias)
  for (const file of [alias, 'relative.json']) assert.throws(() => readModelPolicy(f.repo, agent, file), /规范化绝对普通文件/)
  json(f.projection, { ...raw, manifest_sha256: '0'.repeat(64) })
  assert.throws(() => readModelPolicy(f.repo, agent, f.projection), /来源身份声明已变化/)
})

test('直连只使用确认后的统一默认，拒绝旧声明与并行模型选择', t => {
  const f = fixture(t, { configure: false })
  write(f.manifest, `agent_id: ${agent}\nmodel_access:\n  default: {provider: ${local.provider}, model: ${local.model}}\n`)
  const read = () => readModelPolicy(f.repo, agent)
  assert.throws(read, /尚未确认/)
  f.select(local, '1.0')
  assert.throws(read, /尚未确认/)
  json(f.defaults, { schema_version: '1.1', default: local, allowed: [local, deepseek] })
  assert.throws(read, /尚未确认/)
  const selected = { ...local, reasoningEffort: 'off' }
  f.select(selected)
  const policy = read()
  assert.equal(policy.source, 'business-config')
  assert.deepEqual(policy.default, selected)
  assert.deepEqual(policy.allowed, [local])
  assert.deepEqual(policy.patch, [{ id: 'agent-default-model', config: selected }])
  assert.equal(modelPolicySummary(policy).platform_sync, false)
  assert.throws(() => readModelPolicy(f.repo, agent, null, { selected: deepseek }), /直连启动只能使用业务统一默认模型/)
})

test('带 Git 标签的真实启动预览绑定冻结身份，工作树漂移不影响当前计划', async t => {
  const f = fixture(t), business = createBusinessRepository(f.repo, { id: agent, tag: '0.1.0' })
  const manifest = join(business.agent, 'harness.yaml'), raw = f.project(deepseek, manifest)
  write(manifest, readFileSync(manifest, 'utf8') + '# 工作树变化\n')
  const { contract, current } = await prepareManagedInstanceLaunch(program, f.repo, {
    source: business.source, mode: 'verification', name: 'zz-test-tagged', port: 3082, model_policy: f.projection, dry_run: true,
  })
  assert.equal(current, null)
  assert.equal(contract.source_tag, '0.1.0')
  assert.equal(contract.model_policy.manifest_sha256, raw.manifest_sha256)
  rmSync(manifest)
  assertModelPolicyCurrent(contract.model_policy, f.repo, contract)
  const fixed = join(contract.candidate_source_root, 'harness.yaml')
  write(fixed, readFileSync(fixed, 'utf8') + '# 冻结内容被修改\n')
  assert.throws(() => assertModelPolicyCurrent(contract.model_policy, f.repo, contract), /来源身份声明已在启动过程中变化/)
})

test('原生 up 预览报告未提供的授权凭据，已过滤的旧模型名称不计入缺项', async t => {
  const f = fixture(t), business = createBusinessRepository(f.repo, { id: agent })
  const manifest = join(business.agent, 'harness.yaml')
  write(manifest, readFileSync(manifest, 'utf8').replace('credential_environment_keys: []',
    'credential_environment_keys: [DEEPSEEK_API_KEY, LOCAL_LLM_API_KEY, FIXTURE_TOOL_TOKEN]'))
  json(join(f.repo, 'config/sites.json'), { assistant: '/assistant/' })
  f.select(xiaomi)
  f.project(xiaomi, manifest)
  const options = { source: business.source, mode: 'verification', name: 'zz-test-credential-view', port: 3082,
    model_policy: f.projection, dry_run: true }
  const view = () => runManagedInstanceUp(program, f.repo, options, new AbortController().signal)
  const missing = await view()
  assert.deepEqual(missing.missing_env_names, [modelRef])
  process.env[modelRef] = 'fixture-model-value'
  process.env.FIXTURE_TOOL_TOKEN = 'fixture-tool-value'
  const ready = await view()
  assert.deepEqual(ready.missing_env_names, [])
  assert.deepEqual(ready.required_env_names, [modelRef])
  assert.deepEqual(ready.optional_env_names, ['FIXTURE_TOOL_TOKEN'])
  assert.doesNotMatch(JSON.stringify(ready), /fixture-model-value|fixture-tool-value|DEEPSEEK_API_KEY|LOCAL_LLM_API_KEY/)
  assert.equal(existsSync(ready.state_dir), false)
})

test('分析启动保留模型连通投影与纯计量，禁止业务授权和工具凭据跨入', async t => {
  const f = fixture(t), business = createBusinessRepository(f.repo, { id: agent })
  const analysis = join(f.repo, 'evolution/runs/run-00000000-0000-4000-8000-000000000000')
  mkdirSync(analysis, { recursive: true })
  const selected = { ...xiaomi, reasoningEffort: 'off' }
  f.select(selected)
  const raw = f.project(selected, join(business.agent, 'harness.yaml'), {
    harness_runtime: { role_instructions: { main: 'dsh/workspace/AGENTS.md' } }, asset_dependencies: { status: 'ready' },
  })
  const { contract } = await prepareManagedInstanceLaunch(program, f.repo, {
    source: business.source, mode: 'verification', name: 'zz-test-analysis', port: 3082,
    model_policy: f.projection, analysis_workspace: analysis, dry_run: true,
  })
  const policy = contract.model_policy
  assert.equal(policy.source, 'analysis-runtime')
  assert.deepEqual(policy.default, selected)
  assert.equal(Object.hasOwn(policy, 'harness_runtime') || Object.hasOwn(policy, 'asset_dependencies'), false)
  const observer = { id: 'harness-model-runtime', name: 'file:///opt/harness-model-runtime/model-runtime.mjs',
    config: { agentId: agent, allowed: [], observationOnly: true } }
  assert.deepEqual(JSON.parse(modelPolicyPatch(policy)), [...raw.patch, { insert: [observer] }])
  assert.deepEqual(JSON.parse(modelPolicyPatch(analysisModelPolicy(agent))), [{ insert: [observer] }])
  assert.throws(() => modelPolicyPatch(policy, null, { business: true }), /不能与业务模型授权合并/)
  assert.equal(modelPolicySummary(policy).enforced, false)
  assertModelPolicyCurrent(policy, f.repo)
  assert.deepEqual(requiredEnvNames({ ...contract, required_env_names: ['DEEPSEEK_API_KEY', 'FIXTURE_TOOL_URL'] }, analysis), [modelRef])
  assert.equal(existsSync(join(f.repo, '.hep/state/instances/zz-test-analysis')), false)
})

test('来源本地路由独立于外部授权目录，只在业务 Patch 指明资产根', t => {
  const f = fixture(t), managed = join(f.root, 'managed'), expected = [{ provider: 'fixture-local', model: 'fixed-summary' }]
  write(join(managed, 'role-tool-matrix.yaml'), 'runtime_capabilities:\n  local_tools: [skill]\n  local_model_routes:\n    - provider: fixture-local\n      model: fixed-summary\n')
  const { localModelRoutes } = readLocalCapabilities(managed)
  assert.deepEqual(localModelRoutes, expected)
  const policy = readModelPolicy(f.repo, agent)
  const entry = business => JSON.parse(modelPolicyPatch(policy, localModelRoutes, { business })).at(-1).insert[0]
  assert.equal(entry(false).name, 'file:///opt/harness-model-runtime/model-runtime.mjs')
  assert.deepEqual(entry(false).config, { agentId: agent, allowed: [deepseek], localRoutes: expected })
  assert.deepEqual(entry(true).config, { ...entry(false).config, assetRoot: '/opt/harness-business-assets' })
})
