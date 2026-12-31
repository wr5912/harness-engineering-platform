import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import test from 'node:test'
import { initializeTestWorkspace, useInstallationFixtureIdentity } from '../../../../tests/support/resilience-program.mts'
import { writeNativeHarnessFixture } from '../../../../tests/support/business-workspace.mjs'
import { inspectTemporaryRegistration } from '../../../tooling/hep-deploy/layout/temporary-gc.mts'
import { fallbackOriginField, legacyComposeFallbackOrigin } from './instance-compose.mts'
import { prepareConfiguration } from './managed-instance-up-execution.mts'
import { managedInstanceEnvironment, managedLaunchComposeEnvironment } from './managed-instance-environment.mts'
import { assertPreparedManagedWeb, managedLaunchMounts, renderManagedLaunch } from './managed-launch-assembly.mts'
import { analysisModelPolicy, modelPolicy, modelPolicyPatch, requiredEnvNames } from './run-record-policy.mts'

const program = resolve(import.meta.dirname, '../../../..')
const name = 'zz-test-launch-assembly', workspace = 'workspace-assembly-fixture', project = 'hep-' + workspace + '-' + name
const token = 'fixture-private-environment-value'
const json = path => JSON.parse(readFileSync(path, 'utf8'))
const { load } = createRequire(new URL('../../../tooling/hep-deploy/platform-support/plugin/package.json', import.meta.url))('js-yaml')

function isolated(t) {
  const root = mkdtempSync(join(tmpdir(), 'hep-launch-assembly-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

function put(path, contents, options) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, contents, options)
}

function managedSource(repository) {
  const source = join(repository, 'source')
  const workspace = join(source, 'workspace'), presets = join(source, 'presets'), managed = join(source, 'managed')
  const profile = join(source, 'web-profile.package.json')
  put(join(workspace, 'AGENTS.md'), '独立的固定验收来源。\n')
  put(join(presets, 'neutral-fixture/agent.cordis.yml'), '[]\n')
  put(join(managed, 'neutral.patch.yml'), '[]\n')
  put(profile, '{"name":"neutral-web-profile","dsh":{"profile":{"bundles":["@deepseek-ai/dsh-web-app"]}},"dependencies":{}}\n')
  return { workspace, presets, managed, profile }
}

for (const [mutation, diagnostic] of [
  ['manifest', '无法读取'], ['entry', '缺少容器入口'], ['duplicate', '构建清单无效'],
  ['invalid-name', '构建清单无效'], ['chunk', '缺少构建产物 chunk-PREPARED.mjs'],
]) {
  test('Web 预检拦截构建产物无效：' + mutation, t => {
    const root = isolated(t), directory = join(root, 'apps/web/dsh-adapter/lib')
    const manifest = join(directory, 'build.outputs.json'), files = ['container-webserver.mjs', 'container-web-app.mjs', 'chunk-PREPARED.mjs']
    for (const name of files) put(join(directory, name), 'export {}\n')
    put(join(root, 'packages/tooling/hep-deploy/platform-support/plugin/lib/model-runtime.js'), 'export {}\n')
    const changed = { entry: files.slice(1), duplicate: [...files, files[0]], 'invalid-name': [...files, 'invalid.json'] }
    put(manifest, JSON.stringify({ schemaVersion: 1, files: changed[mutation] ?? files }))
    if (mutation === 'manifest') unlinkSync(manifest)
    if (mutation === 'chunk') unlinkSync(join(directory, files[2]))
    assert.throws(() => assertPreparedManagedWeb(root), { message: new RegExp(diagnostic + '.*packages/tooling/hep-deploy/platform-support/hep platform prepare') })
  })
}

function fixture(t) {
  const root = isolated(t), bin = join(root, 'bin'), log = join(root, 'docker.jsonl')
  const { data: repository, program: launchProgram } = initializeTestWorkspace(root, { split: true })
  const directory = join(repository, '.hep/state/instances', name), analysis = join(root, 'analysis')
  const statusFile = join(root, 'docker-status')
  put(join(repository, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: workspace, legacyRoots: [] }))
  put(join(repository, 'config/sites.json'), JSON.stringify({ assistant: '/assistant/' }))
  useInstallationFixtureIdentity(root)
  for (const path of ['apps/web/dsh-adapter/lib', 'packages/tooling/hep-deploy/platform-support/plugin/lib']) {
    const target = join(launchProgram, path)
    mkdirSync(dirname(target), { recursive: true })
    symlinkSync(join(program, path), target, 'dir')
  }
  mkdirSync(analysis)
  const imageId = 'sha256:' + 'd'.repeat(64)
  const contract = { harness_schema_version: '3.0', agent_id: 'neutral-fixture', source_id: 'business:neutral-fixture',
    source_kind: 'business', preset_id: 'neutral-fixture',
    image: { local_image_tag: 'hep:fixture', image_id: imageId }, model_policy: analysisModelPolicy('neutral-fixture'),
    evaluation_patch: '/opt/dsh-adapter/evaluation-registry.patch.yml',
    runtime_environment_values: { FIXTURE_RUNTIME: token }, runtime_environment_sources: { FIXTURE_RUNTIME: 'deployment' } }
  const input = { repository, directory, name, project, mode: 'verification', port: 31882, contract, imageId, analysis,
    basePath: '/assistant/', workspacePath: '/work/harness/analysis', requiredEnvironment: ['FIXTURE_RUNTIME'], runtimeEnvironmentNames: ['FIXTURE_RUNTIME'] }
  const env = { PATH: bin + ':' + process.env.PATH, HOME: root, DOCKER_HOST: 'unix://' + join(root, 'docker-disabled.sock'),
    HEP_TEST_INSTANCE_REGISTRY: 'file', HEP_PYTHON: join(root, 'python-unavailable'), HARNESS_PYTHON: join(root, 'python-unavailable') }
  writeFileSync(statusFile, '0')
  put(join(bin, 'docker'), `#!${process.execPath}
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
const args = process.argv.slice(2)
if (args[0] !== 'compose' || args.slice(-2).join(' ') !== 'config --quiet') process.exit(99)
const file = args[args.indexOf('-f') + 1], stage = dirname(file)
const secret = JSON.parse(readFileSync(join(stage, 'runtime-environment.secret.json'), 'utf8'))
const model = process.env.DSH_MODEL_PATCH_HOST
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args, stage, secret, compose: readFileSync(file, 'utf8'), model,
  modelBody: readFileSync(model, 'utf8'), hasEnvironmentValue: Object.hasOwn(process.env, 'FIXTURE_RUNTIME'),
  projectWorkspace: process.env.DSH_PROJECT_WORKSPACE_HOST }) + '\\n')
const statusFile = ${JSON.stringify(statusFile)}
const status = readFileSync(statusFile, 'utf8')
if (status === 'wait') {
  process.on('SIGTERM', () => { writeFileSync(statusFile + '.terminated', 'yes'); process.exit(0) })
  writeFileSync(statusFile + '.started', 'yes')
  setInterval(() => {}, 1000)
} else process.exit(Number(status))
`, { mode: 0o755 })
  const call = (action, changes = {}, environment = {}) => {
    const url = new URL('./managed-launch-assembly.mts', import.meta.url).href
    return spawnSync(process.execPath, ['--input-type=module', '--eval', `
import { existsSync, readFileSync } from 'node:fs'
import { preflightManagedInstance, materializeManagedInstance } from ${JSON.stringify(url)}
const input = JSON.parse(readFileSync(0, 'utf8'))
const controller = new AbortController()
const action = ${JSON.stringify(action)}
const started = ${JSON.stringify(statusFile + '.started')}
const poll = action === 'cancel-preflight' ? setInterval(() => {
  if (existsSync(started)) controller.abort(new Error('fixture stopped preflight'))
}, 15) : undefined
try {
  if (action === 'preflight' || action === 'cancel-preflight') await preflightManagedInstance(${JSON.stringify(launchProgram)}, input, controller.signal)
  else if (materializeManagedInstance(${JSON.stringify(launchProgram)}, input).directory !== input.directory) throw new Error('unexpected directory')
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
} finally { clearInterval(poll) }
`], { input: JSON.stringify({ ...input, ...changes }), env: { ...env, ...environment }, encoding: 'utf8', timeout: 30_000 })
  }
  const dockerCalls = () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse) : []
  const temporary = path => inspectTemporaryRegistration(root, relative(root, path))
  return { directory, input, statusFile, dockerCalls, call, temporary }
}

test('真实 Node 预检只展开隔离 Compose，结束租约并保留构建产物', t => {
  const f = fixture(t), manifest = join(program, 'apps/web/dsh-adapter/lib/build.outputs.json')
  const captureBuild = () => [readFileSync(manifest), ...json(manifest).files.map(file => readFileSync(join(dirname(manifest), file)))]
  const prior = captureBuild()
  const first = f.call('preflight')
  assert.equal(first.status, 0, first.stderr || String(first.error))
  writeFileSync(f.statusFile, '28')
  const failure = f.call('preflight')
  assert.equal(failure.status, 1, failure.stderr || String(failure.error))
  assert.match(failure.stderr, /config.*quiet|退出码 28/)
  assert.equal(existsSync(f.directory), false)
  assert.deepEqual(captureBuild(), prior)
  const calls = f.dockerCalls()
  assert.equal(calls.length, 2)
  for (const call of calls) {
    assert.equal(f.temporary(call.stage)?.state, 'terminal')
    assert.equal(dirname(call.model), call.stage)
    assert.deepEqual(call.secret, {})
    assert.equal(call.hasEnvironmentValue, false)
    assert.doesNotMatch(call.compose + call.modelBody, new RegExp(token))
  }
})

test('原生可写工作区按正式路径预检，实例目录留待实际发布创建', t => {
  const f = fixture(t), { workspace, presets, managed } = managedSource(f.input.repository)
  const contract = { ...f.input.contract, harness_schema_version: '3.0', workspace, presets, managed,
    patch: '/opt/dsh-managed/neutral.patch.yml',
    model_policy: modelPolicy({ agent_id: 'neutral-fixture', allowed: [], default: null }, 'neutral-fixture', 'business-config', null) }
  const result = f.call('preflight', { analysis: undefined, contract, workspacePath: '/work/project' })
  assert.equal(result.status, 0, result.stderr || String(result.error))
  const [call, extra] = f.dockerCalls()
  assert.equal(extra, undefined)
  assert.equal(call.projectWorkspace, join(f.directory, 'project-workspace'))
  assert.equal(f.temporary(call.stage)?.state, 'terminal')
  assert.equal(existsSync(f.directory), false)
})

test('取消实际 Compose 预检会中断本批子进程并结束暂存租约', async t => {
  const f = fixture(t)
  writeFileSync(f.statusFile, 'wait')
  const result = f.call('cancel-preflight')
  assert.equal(result.status, 1, result.stderr || String(result.error))
  assert.match(result.stderr, /fixture stopped preflight/)
  const terminated = f.statusFile + '.terminated'
  for (let attempt = 0; attempt < 40 && !existsSync(terminated); attempt++) await new Promise(resolve => setTimeout(resolve, 25))
  assert.equal(readFileSync(terminated, 'utf8'), 'yes')
  const [call, extra] = f.dockerCalls()
  assert.equal(extra, undefined)
  assert.equal(f.temporary(call.stage)?.state, 'terminal')
  assert.equal(existsSync(f.directory), false)
})

test('原生装配直接发布 2.8，失败时保留同名 HOME 的原数据', t => {
  const f = fixture(t)
  const first = f.call('materialize')
  assert.equal(first.status, 0, first.stderr || String(first.error))
  const record = join(f.directory, 'instance.json'), original = json(record), home = original.home_directory
  const secret = join(f.directory, 'runtime-environment.secret.json')
  assert.equal(original.schema_version, '2.8')
  assert.equal(original.project, project)
  assert.equal(original.target_preset, 'neutral-fixture')
  assert.equal(original.session_preset, 'scenario-analysis')
  assert.equal(original.home_directory, join(f.directory, 'dsh-home'))
  assert.equal(original.image_id, f.input.imageId)
  assert.equal(statSync(secret).mode & 0o777, 0o600)
  assert.deepEqual(json(secret), { FIXTURE_RUNTIME: token })
  assert.doesNotMatch(readFileSync(record, 'utf8') + readFileSync(join(f.directory, 'compose.yaml'), 'utf8'), new RegExp(token))
  const userFile = join(home, 'profiles/web/user-setting')
  put(userFile, 'preserved')
  const stale = f.call('materialize', { current: { ...original, instance_id: 'different-instance' } })
  assert.equal(stale.status, 1, stale.stderr || String(stale.error))
  assert.match(stale.stderr, /实例登记已变化/)
  assert.deepEqual(json(record), original)
  const retry = f.call('materialize', { current: original })
  assert.equal(retry.status, 0, retry.stderr || String(retry.error))
  assert.equal(json(record).instance_id, original.instance_id)
  assert.equal(readFileSync(userFile, 'utf8'), 'preserved')
  assert.ok(!readdirSync(f.directory).some(name => name.startsWith('.managed-launch-')))
  assert.deepEqual(f.dockerCalls(), [])
})

test('普通受管来源直接装配，发布同一 Profile 与只读来源入口', t => {
  const f = fixture(t), { workspace, presets, managed, profile } = managedSource(f.input.repository)
  const contract = { ...f.input.contract, model_policy: undefined, patch: '/opt/dsh-managed/neutral.patch.yml',
    workspace, presets, managed, profile_manifest: profile, optional_env_names: ['POLICY_CONFIGURATION_MCP_URL', 'EMERGENCY_ACTION_MCP_URL'],
    runtime_environment_values: { FIXTURE_RUNTIME: token, POLICY_CONFIGURATION_MCP_URL: 'http://fixed-policy.example.invalid' } }
  const result = f.call('materialize', { analysis: undefined, contract, workspacePath: '/work/harness/workspace',
    runtimeEnvironmentNames: ['FIXTURE_RUNTIME', 'POLICY_CONFIGURATION_MCP_URL'] })
  assert.equal(result.status, 0, result.stderr || String(result.error))
  const record = json(join(f.directory, 'instance.json'))
  assert.equal(record.web_profile_manifest, profile)
  assert.equal(record.target_preset, 'neutral-fixture')
  assert.equal(record.session_preset, record.target_preset)
  assert.equal(record.container_name, project + '-dsh')
  assert.equal(record.web_base_path, '/assistant/')
  assert.equal(record.web_adapter_root, join(program, 'apps/web/dsh-adapter'))
  assert.deepEqual(record.mounts, { workspace, presets, managed })
  assert.deepEqual(record.mount_modes, { workspace: 'ro', presets: 'ro', managed: 'ro', project_workspace: 'rw' })
  assert.equal(record.project_workspace_host, join(f.directory, 'project-workspace'))
  assert.deepEqual(record.required_env_names, ['FIXTURE_RUNTIME'])
  assert.deepEqual(record.optional_env_names, ['POLICY_CONFIGURATION_MCP_URL'])
  for (const key of ['dev_target_file', 'patch_overlay', 'cordis_trust_accepted']) assert.equal(record[key], undefined)
  const file = join(f.directory, 'compose.yaml'), rendered = readFileSync(file, 'utf8'), compose = load(rendered)
  assert.equal(compose.name, project)
  const labels = { 'io.hep.workspace': record.workspace_id, 'io.hep.instance': name }
  for (const section of ['services', 'volumes', 'networks']) {
    for (const entry of Object.values(compose[section] ?? {}).filter(item => !item?.external)) assert.deepEqual(entry.labels, labels)
  }
  assert.deepEqual(json(record.web_profile_runtime_manifest).dsh.profile.bundles,
    ['@deepseek-ai/dsh-web-app', '@hep/business-web-defaults'])
  assert.doesNotMatch(JSON.stringify(record) + rendered, /fixed-policy\.example|EMERGENCY_ACTION_MCP_URL/)
  assert.deepEqual(json(join(f.directory, 'runtime-environment.secret.json')), contract.runtime_environment_values)
  const env = managedInstanceEnvironment(program, { directory: f.directory, file, project, manifest: record })
  assert.equal(env.DSH_WEB_ADAPTER_HOST, record.web_adapter_root)
  assert.equal(env.DSH_WEB_PROFILE_MANIFEST_HOST, profile)
  assert.equal(env.DSH_WEB_PROFILE_RUNTIME_MANIFEST_HOST, record.web_profile_runtime_manifest)
  for (const key of ['DSH_DEV_TARGET_HOST', 'DSH_MANAGED_PATCH_OVERLAY', 'DSH_REFERENCE_HOST']) assert.equal(env[key], undefined)
  assert.deepEqual(f.dockerCalls(), [])
})

test('旧 Schedule Profile 和委托 Patch 投影到运行目录，启动与历史登记保留原种子', t => {
  const f = fixture(t), managed = join(f.input.repository, 'managed'), profile = join(managed, 'web-profile.package.json')
  const patch = join(managed, 'source.patch.yml'), seed = join(managed, 'web-profile.seed.patch.yml')
  const source = new Map([
    [profile, JSON.stringify({ dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', '@deepseek-ai/dsh-experimental-schedule-bundle'] } } })],
    [patch, "- insert:\n    - id: legacy-delegate\n      name: '@deepseek-ai/dsh-tool-subagent'\n      config:\n        persona: fixed-role\n"],
    [seed, '- id: mcp-session-manager\n  config:\n    servers:\n    - id: legacy-fixture\n      url: https://history.example.invalid/old/mcp/groups/legacy-fixture/v2\n'],
  ])
  for (const [file, value] of source) put(file, value)
  const contract = { ...f.input.contract, workspace: join(f.input.repository, 'workspace'), presets: join(f.input.repository, 'presets'),
    model_policy: undefined, profile_manifest: profile, managed, patch: '/opt/dsh-managed/source.patch.yml' }
  const input = { ...f.input, analysis: undefined, contract, workspacePath: '/work/harness/workspace' }
  const result = f.call('materialize', input)
  assert.equal(result.status, 0, result.stderr)
  const file = join(f.directory, 'compose.yaml'), record = json(join(f.directory, 'instance.json'))
  for (const [path, value] of source) assert.equal(readFileSync(path, 'utf8'), value)
  assert.equal(existsSync(join(f.directory, 'profile-seed')), false)
  assert.notEqual(record.web_profile_manifest, profile)
  const registered = managedInstanceEnvironment(program, { directory: f.directory, file, project, manifest: record })
  const fresh = managedLaunchComposeEnvironment({ ...input, program, resolvedEnvironment: true, contract: { ...contract,
    runtime_profile_manifest: record.web_profile_manifest, business_web_profile_manifest: record.web_profile_runtime_manifest,
    runtime_profile_seed_directory: record.web_profile_seed_directory, runtime_managed_patch: record.runtime_managed_patch_host } })
  for (const env of [fresh, registered]) {
    assert.equal(env.DSH_WEB_PROFILE_MANIFEST_HOST, record.web_profile_manifest)
    assert.equal(env.DSH_WEB_PROFILE_SEED_DIR_HOST, managed)
    assert.equal(env.DSH_MANAGED_PATCH, '/opt/dsh-profile-compat/managed.patch.yml')
    assert.equal(env.DSH_RUNTIME_MANAGED_PATCH_HOST, record.runtime_managed_patch_host)
  }
  assert.ok(load(readFileSync(file, 'utf8')).services.dsh.volumes.some(mount => mount.target === '/opt/dsh-profile-compat/managed.patch.yml'))
})

test('原生实例装配分别保存业务授权与分析计量，Compose 从私有运行环境获取凭据', t => {
  const f = fixture(t), { repository } = f.input, source = join(repository, 'source')
  const workspace = join(source, 'workspace'), presets = join(source, 'presets'), managed = join(source, 'managed')
  const agentId = f.input.contract.agent_id, defaults = join(repository, 'config/business-model-default.json')
  const principal = { provider: 'fixture-provider', model: 'selected-model' }, ref = 'FIXTURE_MODEL_KEY'
  const declared = 'agent_id: ' + agentId + '\n', manifest = join(repository, 'agents', agentId, 'manifest.yaml')
  const configured = JSON.stringify({ schema_version: '1.2', default: principal })
  const digest = text => createHash('sha256').update(text).digest('hex')
  put(manifest, declared)
  put(defaults, configured)
  put(join(workspace, 'AGENTS.md'), '# Fixture\n')
  put(join(presets, agentId, 'agent.cordis.yml'), '[]\n')
  put(join(managed, 'source.patch.yml'), '[]\n')
  const profile = join(source, 'web-profile.package.json')
  put(profile, '{"name":"model-web-profile","dependencies":{}}\n')
  const raw = { agent_id: agentId, allowed: [principal], default: principal, credential_refs: [ref],
    patch: [{ id: 'agent-default-model', config: principal }], manifest_sha256: digest(declared), business_model_revision: digest(configured) }
  const selected = modelPolicy(raw, agentId, 'platform', raw.manifest_sha256)
  for (const [kind, analysis] of [['business', undefined], ['analysis', f.input.analysis]]) {
    const instance = `${name}-${kind}`, directory = join(repository, '.hep/state/instances', instance)
    const policy = analysis ? analysisModelPolicy(agentId, raw) : selected
    const contract = { ...f.input.contract, model_policy: policy, required_env_names: ['DEEPSEEK_API_KEY', 'FIXTURE_TOOL_TOKEN'],
      runtime_environment_values: { [ref]: token, ...(!analysis ? { FIXTURE_TOOL_TOKEN: 'fixture-tool-value' } : {}) },
      runtime_environment_sources: { [ref]: 'process' }, workspace, presets, managed, profile_manifest: profile,
      patch: '/opt/dsh-managed/source.patch.yml' }
    const required = requiredEnvNames(contract, analysis)
    const result = f.call('materialize', { name: instance, directory, project: `${project}-${kind}`, contract, analysis,
      requiredEnvironment: required, runtimeEnvironmentNames: required }, { HARNESS_PLATFORM_SERVICE_ROOT: join(repository, 'isolated-service') })
    assert.equal(result.status, 0, result.stderr || String(result.error))
    const record = json(join(directory, 'instance.json')), patch = join(directory, 'model.patch.yml')
    assert.deepEqual(record.required_env_names, analysis ? [ref] : ['FIXTURE_TOOL_TOKEN', ref])
    assert.equal(record.model_policy.sha256, policy.sha256)
    assert.equal(Object.hasOwn(record.model_policy, 'patch'), false)
    assert.deepEqual(json(patch), JSON.parse(modelPolicyPatch(policy)))
    const file = join(directory, 'compose.yaml'), compose = readFileSync(file, 'utf8')
    assert.deepEqual(load(compose).services.dsh.secrets, ['hep_runtime_environment'])
    assert.doesNotMatch(compose + JSON.stringify(record), /fixture-private-environment-value|fixture-tool-value/)
    assert.deepEqual(Object.keys(json(join(directory, 'runtime-environment.secret.json'))).sort(), [...required].sort())
    assert.equal(managedInstanceEnvironment(program, { directory, file, project: record.project, manifest: record }).DSH_MODEL_PATCH_HOST, patch)
  }
  assert.deepEqual(f.dockerCalls(), [])
})

test('上一代 Compose 回退卷仅受信标记或三个原生挂载同属项目时可继承', () => {
  const previous = 'sha256:' + 'f'.repeat(64), volume = project + '-fallback'
  const section = (target, readOnly) => ({ type: 'volume', source: volume, target, read_only: readOnly })
  const inPlace = { name: project, volumes: { [volume]: {} }, services: {
    'home-init': { volumes: [section('/var/lib/dsh/profiles/node_modules', false)] },
    dsh: { volumes: [section('/opt/node_modules', true), section('/var/lib/dsh/profiles/node_modules', true)] },
  } }
  assert.deepEqual(legacyComposeFallbackOrigin(inPlace, project, previous), { image_id: previous, volume })
  assert.equal(legacyComposeFallbackOrigin({ ...inPlace, volumes: { [volume]: { external: true } } }, project, previous), undefined)
  assert.equal(legacyComposeFallbackOrigin({ ...inPlace, name: 'different-project' }, project, previous), undefined)
  const trusted = { name: project, [fallbackOriginField]: { image_id: previous, volume } }
  assert.deepEqual(legacyComposeFallbackOrigin(trusted, project), { image_id: previous, volume })
  assert.equal(legacyComposeFallbackOrigin({ name: project, [fallbackOriginField]: { volume } }, project), undefined)
})

function composeInput(repository, contract, analysis) {
  return { repository, directory: join(repository, 'state'), name, project: 'dsh-dev-' + name,
    mode: 'verification', port: 31882, contract, analysis, basePath: '/assistant/',
    runtimeEnvNames: [], profile: { scheduleCompatible: false } }
}

test('实际 Compose 仅屏蔽存在的来源 .env，始终保留原生 HOME .env', t => {
  const repository = isolated(t), workspace = join(repository, 'source'), file = join(workspace, '.env')
  mkdirSync(workspace)
  for (const exists of [false, true]) {
    if (exists) put(file, 'TOKEN=must-not-enter-container\n')
    for (const analysis of [undefined, join(repository, 'analysis')]) {
      const rendered = renderManagedLaunch(composeInput(repository, { workspace }, analysis))
      const dsh = load(rendered).services.dsh
      const targets = dsh.volumes.map(mount => mount.target)
      assert.equal(targets.includes('/work/harness/workspace/.env'), exists && !analysis)
      assert.ok(targets.includes('/var/lib/dsh/.env'))
      assert.ok(dsh.environment.includes('HOME=/var/lib/dsh'))
      assert.doesNotMatch(rendered, /must-not-enter-container/)
    }
  }
})

test('标准 Runtime 拒绝宿主依赖覆盖，只有已选工作副本挂载可写', t => {
  const repository = isolated(t), workspace = join(repository, 'source'), projectWorkspace = join(repository, 'copy')
  const mount = { source: '/prepared/modules', target: '/work/harness/workspace/project/node_modules', read_only: true }
  for (const asset_dependencies of [
    { mounts: [mount] },
    { mounts: [{ ...mount, target: '/opt/node_modules' }] },
    { environment: { NODE_PATH: '/prepared/modules' } },
    { environment: { PYTHONPATH: '/prepared/site-packages' } },
  ]) {
    const contract = { workspace, asset_dependencies }, saved = structuredClone(contract)
    assert.throws(() => renderManagedLaunch(composeInput(repository, contract)), /业务依赖必须由标准 Runtime 镜像提供/)
    assert.deepEqual(contract, saved)
  }
  const contract = { workspace, project_workspace_host: projectWorkspace, harness_runtime: {},
    asset_dependencies: { mounts: [], environment: {} } }
  assert.deepEqual(managedLaunchMounts({ repository, contract }), [])
  const rendered = renderManagedLaunch(composeInput(repository, contract))
  const dsh = load(rendered).services.dsh
  const mounts = new Map(dsh.volumes.map(entry => [entry.target, entry]))
  assert.equal(dsh.working_dir, '/work/project')
  assert.ok(dsh.environment.includes('DSH_PERMISSION_MODE=workspace-write'))
  assert.ok(dsh.environment.includes('DSH_WORKSPACE_PATH=${DSH_WORKSPACE_PATH:?容器工作区路径由所选来源注入}'))
  assert.equal(mounts.get('/opt/harness-candidate').read_only, true)
  assert.equal(Boolean(mounts.get('/work/project').read_only), false)
  assert.doesNotMatch(rendered, /\/prepared\/modules|\/work\/project\/node_modules/)
  const readOnly = load(renderManagedLaunch(composeInput(repository, { workspace }))).services.dsh
  assert.equal(readOnly.working_dir, '/work/harness/workspace')
  assert.ok(readOnly.environment.includes('DSH_PERMISSION_MODE=read-only'))
  assert.ok(!readOnly.volumes.some(entry => entry.target === '/work/project'))
})

test('私有文件通过真实 Node 挂载解析保持只读，不复制或输出内容', t => {
  const repository = isolated(t), id = 'VAR-sample-001-r0123456789ab'
  const workspace = join(repository, 'source'), parent = join(repository, '.hep/state/verification-private-files')
  const directory = join(parent, id), file = join(directory, 'api-key.secret')
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  chmodSync(parent, 0o700)
  put(file, 'private-test-value', { mode: 0o600 })
  const contract = { workspace, experiment_id: id }
  const read = (selected = contract, options) => managedLaunchMounts({ repository, contract: selected, ...options })
  const mounts = [{ source: directory, target: '/var/lib/dsh/private', read_only: true }]
  assert.deepEqual(read(), mounts)
  const rendered = renderManagedLaunch(composeInput(repository, contract))
  const dsh = load(rendered).services.dsh
  assert.equal(dsh.volumes.find(mount => mount.target === '/var/lib/dsh/private').read_only, true)
  assert.doesNotMatch(rendered, /private-test-value/)
  assert.equal(existsSync(join(repository, 'state/dsh-home/private')), false)
  assert.deepEqual(read(contract, { analysis: join(repository, 'analysis') }), [])
  const managed = { ...contract, business_control: { configured: true } }
  assert.deepEqual(read(managed), mounts)
  assert.deepEqual(read(managed, { privateDirectory: directory }), [])
  assert.deepEqual(read({ ...contract, experiment_id: 'EXP-sample-002-r0123456789ab' }), [])
  chmodSync(file, 0o644)
  assert.throws(() => read(), /私有|0600/)
  unlinkSync(file)
  symlinkSync(join(repository, 'outside'), file)
  assert.throws(() => read(), /私有|符号链接/)
  assert.equal(existsSync(join(repository, 'outside')), false)
})

test('有效 Node 直接探测标准来源依赖，无需打包和类型转换', t => {
  const repository = isolated(t), business = join(repository, 'business'), name = 'zz-test-dependencies'
  const source = join(business, 'agents', name)
  const sourceId = `business:${name}`
  const env = { PATH: process.env.PATH, HOME: repository, HARNESS_BUSINESS_AGENTS_ROOT: business,
    HEP_PYTHON: join(repository, 'no-python') }
  writeNativeHarnessFixture(business, source, name)
  const plugins = join(source, 'dsh-home/profiles/web/harness-bundle/plugins')
  const entry = join(import.meta.dirname, 'harness-runtime.mts')
  const output = spawnSync(process.execPath, [entry, '--dependencies', repository, sourceId], {
    env, encoding: 'utf8', timeout: 15_000,
  })
  assert.equal(output.status, 0, output.stderr || String(output.error))
  const ready = { status: 'ready', reasons: [], mounts: [], environment: {} }
  assert.deepEqual(JSON.parse(output.stdout), ready)
  assert.doesNotMatch(output.stderr, /ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX/)
  const select = path => spawnSync(process.execPath, [entry, '--dependencies', repository, sourceId, '', path], {
    env, encoding: 'utf8', timeout: 15_000,
  })
  const selected = select(source)
  assert.equal(selected.status, 0, selected.stderr)
  assert.deepEqual(JSON.parse(selected.stdout), ready)
  const wrong = select(join(repository, 'foreign'))
  assert.equal(wrong.status, 1, wrong.stderr)
  assert.equal(JSON.parse(wrong.stdout).status, 'pending')
  assert.match(JSON.parse(wrong.stdout).reasons.join('；'), /Candidate|来源/)

  const run = contract => spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { readFileSync } from 'node:fs'
    import { launchAssetDependencies } from ${JSON.stringify(new URL('./managed-launch-dependencies.mts', import.meta.url).href)}
    const { repository, contract } = JSON.parse(readFileSync(0, 'utf8'))
    try { console.log(JSON.stringify(launchAssetDependencies(repository, contract))) }
    catch (error) { console.error(error.message); process.exitCode = 1 }
  `], { input: JSON.stringify({ repository, contract }), env, encoding: 'utf8', timeout: 15_000 })
  const contract = { source_id: sourceId, candidate_source_root: source, harness_runtime: true }
  const obsolete = [{ mounts: [{ source: '/old', target: '/opt/node_modules' }] }, { environment: { PYTHONPATH: '/old/site-packages' } }]
  for (const dependency of obsolete) {
    const refreshed = run({ ...contract, asset_dependencies: dependency })
    assert.equal(refreshed.status, 0, refreshed.stderr)
    assert.deepEqual(JSON.parse(refreshed.stdout), ready)
    const mismatch = run({ ...contract, model_policy: { source: 'platform', asset_dependencies: { ...ready, ...dependency } } })
    assert.equal(mismatch.status, 1, mismatch.stderr)
    assert.match(mismatch.stderr, /业务依赖准备回执已变化/u)
    assert.equal(mismatch.stdout, '')
  }
  const packageJson = join(plugins, 'fixture/package.json')
  put(packageJson, '{')
  const invalid = run(contract)
  assert.equal(invalid.status, 1, invalid.stderr)
  assert.ok(invalid.stderr.includes(sourceId))
  assert.ok(invalid.stderr.includes(packageJson))
  assert.match(invalid.stderr, /无法读取依赖声明/u)
  assert.equal(invalid.stdout, '')
})

test('普通实例启动保留共享站点文件的内容、属主与权限', t => {
  const repository = isolated(t), home = join(repository, 'original-home')
  const sites = join(repository, 'config/sites.json')
  const content = '{"assistant":"/different/assistant/"}\n'
  put(sites, content, { mode: 0o640 })
  mkdirSync(home, { mode: 0o700 })
  const before = statSync(sites)
  assert.equal(prepareConfiguration(repository, { current: { manifest: { home_directory: home } }, contract: {} }), undefined)
  const after = statSync(sites)
  assert.equal(readFileSync(sites, 'utf8'), content)
  assert.deepEqual([after.ino, after.uid, after.gid, after.mode], [before.ino, before.uid, before.gid, before.mode])
})
