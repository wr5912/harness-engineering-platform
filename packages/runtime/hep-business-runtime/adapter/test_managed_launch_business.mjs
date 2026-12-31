import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { businessFixture, yaml } from './fixtures/business-startup.mjs'
import { managedInstanceEnvironment, managedLaunchComposeEnvironment } from './managed-instance-environment.mts'
import { renderManagedBusinessLaunch } from './managed-launch-assembly.mts'
import { bindRuntimeBundle, runtimeBundleRoot } from './runtime-bundle.mts'
import { prepareManagedBusinessLaunch } from './managed-launch-business.mts'
import { businessSourceDigest, businessSourcePaths } from './business.ts'
import { writeNativeHarnessFixture } from '../../../../tests/support/business-workspace.mjs'

const program = resolve(import.meta.dirname, '../../../..')
const selection = { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'off' }
const launchModes = ['--business-identity-mode', 'development', '--business-access-mode', 'anonymous']

function fixture(t) {
  const state = businessFixture(t), { root, config, file, input: target, managed } = state
  const dataRoot = config.assetRoot, directory = join(dataRoot, '.hep/state/instances', target.name)
  const home = join(directory, 'dsh-home'), accessFile = join(dataRoot, 'config/business-access.json')
  const sourcePaths = { workspace: join(root, 'workspace'), presets: join(root, 'presets'), managed }
  mkdirSync(sourcePaths.workspace)
  mkdirSync(sourcePaths.presets)
  writeFileSync(join(sourcePaths.workspace, 'AGENTS.md'), 'synthetic entry')
  const plan = { dataRoot, directory, name: target.name, agentId: target.agentId, businessFile: file,
    sourcePaths, profileManifest: target.profileManifest }
  const configure = (instances = [], providerRegistrations = []) => writeFileSync(accessFile, JSON.stringify({
    schemaVersion: 1, enabled: true, gateway: { instances, providerRegistrations },
  }))
  const remember = values => ({ agentId: target.agentId, instanceId: target.name, ...values })
  return { ...state, accessFile, plan, home, configure, remember, sourcePaths, preview: values => prepareManagedBusinessLaunch({ ...plan, ...values }) }
}

test('原生来源可省略任务种子，声明的实体种子仍计入来源摘要', t => {
  const { root, sourcePaths } = fixture(t)
  const workspace = join(root, 'project')
  const native = { ...sourcePaths, workspace, harness_schema_version: '3.0' }
  const omitted = businessSourcePaths(native)
  assert.equal(Object.hasOwn(omitted, 'workspace'), false)
  const withoutSeed = businessSourceDigest(omitted)
  assert.throws(() => businessSourceDigest(businessSourcePaths({ ...native, harness_schema_version: '1.0' })), /业务资产缺失/)
  symlinkSync(sourcePaths.workspace, workspace)
  assert.throws(() => businessSourceDigest(businessSourcePaths(native)), /符号链接/)
  const seeded = { ...native, workspace: sourcePaths.workspace }
  assert.notEqual(businessSourceDigest(businessSourcePaths(seeded)), withoutSeed)
})

test('原生业务预览接受无插件来源，空目录与物化制品保持来源摘要一致', t => {
  const { root, sourcePaths, preview } = fixture(t)
  const managed = join(root, 'native-plugins')
  const native = { ...sourcePaths, managed, harness_schema_version: '3.0' }
  const paths = businessSourcePaths(native)
  const planned = preview({ sourcePaths: paths })
  assert.equal(planned.source_digest, businessSourceDigest(paths))
  assert.equal(existsSync(managed), false)
  assert.throws(() => businessSourceDigest(businessSourcePaths({ ...native, harness_schema_version: '1.0' })), /业务资产缺失/)

  const artifact = join(root, 'plugin-entry.mjs')
  writeFileSync(artifact, 'export const name = "fixture"\n')
  const supplied = businessSourceDigest(paths, new Map([['plugin/index.mjs', { sourcePath: artifact }]]))
  mkdirSync(managed)
  assert.equal(businessSourceDigest(paths), planned.source_digest)
  mkdirSync(join(managed, 'plugin'))
  writeFileSync(join(managed, 'plugin/index.mjs'), readFileSync(artifact))
  assert.equal(businessSourceDigest(paths), supplied)
  assert.notEqual(supplied, planned.source_digest)

  const linked = join(root, 'linked-plugins')
  symlinkSync(join(root, 'missing-target'), linked)
  assert.throws(() => businessSourceDigest(businessSourcePaths({ ...native, managed: linked })), /符号链接/)
  assert.throws(() => businessSourceDigest(businessSourcePaths({ ...native, managed: artifact })), /普通目录/)
})

function publicFixture(t, requestedPreset) {
  const f = fixture(t), { dataRoot, directory, name, agentId } = f.plan, bin = join(f.root, 'bin')
  const source = join(f.root, 'business-agents'), agent = join(source, 'agents', agentId)
  const preset = requestedPreset ?? agentId
  const workspace = 'workspace-business-launch-test', record = join(directory, 'instance.json')
  const log = join(f.root, 'unexpected-docker')
  const put = (path, contents, options) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, contents, options) }
  const json = (path, data) => put(path, JSON.stringify(data))
  json(join(dataRoot, 'workspace.json'), { schemaVersion: 1, id: workspace, legacyRoots: [] })
  json(join(dataRoot, 'config/repositories.json'), { schemaVersion: 1, repositories: [{ id: 'business-agents', path: '../business-agents' }] })
  json(join(dataRoot, 'config/sites.json'), { assistant: '/assistant/' })
  json(join(dataRoot, 'config/business-model-default.json'), { schema_version: '1.2', default: selection })
  json(join(source, 'manifest.yaml'), { schema_version: 1, agents: [{ agent_id: agentId, path: `agents/${agentId}`, status: 'active' }] })
  writeNativeHarnessFixture(source, agent, agentId)
  const contract = join(agent, 'harness.yaml'), harness = yaml.load(readFileSync(contract, 'utf8'))
  harness.credential_environment_keys = ['INSPECTION_MCP_TOKEN']
  harness.loadable_assets.preset_id = preset
  json(contract, harness)
  if (preset !== agentId) {
    const bundle = join(agent, 'dsh-home/profiles/web/harness-bundle')
    renameSync(join(bundle, 'presets', agentId), join(bundle, 'presets', preset))
    json(join(bundle, 'cordis.patch.yml'), [{ name: 'cordis:include', config: { path: `./presets/${preset}/agent.cordis.yml` } }])
    json(join(bundle, 'presets', preset, 'agent.cordis.yml'), [{ name: '@deepseek-ai/dsh-agent-preset', config: { id: preset, plugins: [] } }])
  }
  put(join(agent, 'evaluation.md'), '# 固定验收\n')
  put(join(bin, 'docker'), `#!${process.execPath}
import { writeFileSync } from 'node:fs'
writeFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)))
process.exitCode = 99
`, { mode: 0o700 })
  const env = { PATH: bin + ':' + process.env.PATH, HOME: f.root, XDG_CONFIG_HOME: join(f.root, 'xdg'), HEP_NODE: process.execPath,
    HEP_PYTHON: join(bin, 'missing-python'), HARNESS_PYTHON: join(bin, 'missing-python'), HEP_TEST_INSTANCE_REGISTRY: 'file',
    HARNESS_ASSET_ROOT: dataRoot, HARNESS_PLATFORM_SERVICE_ROOT: f.root, HARNESS_BUSINESS_AGENTS_ROOT: source,
    DOCKER_HOST: 'unix://' + join(f.root, 'no-docker.sock'),
    GIT_CONFIG_NOSYSTEM: '1' }
  const run = (command, args) => spawnSync(command, args, { cwd: f.root, env, encoding: 'utf8', timeout: 20_000 })
  for (const args of [['init', '-q'], ['add', '.'], ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@local.invalid',
    '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', 'commit', '-qm', '固定合成业务来源']]) {
    const result = run('git', ['-C', source, ...args])
    assert.equal(result.status, 0, result.stderr)
  }
  const call = (args, requestedSource = 'business:' + agentId, mode = 'verification') => run(join(program, 'packages/tooling/hep-deploy/platform-support/hep'),
    ['instance', '--repo', dataRoot, 'up', '--source', requestedSource, '--mode', mode, '--name', name, '--port', String(f.input.port), '--dry-run', ...args])
  const save = business => json(record, { name, asset_root: dataRoot, workspace_id: workspace, source_id: 'business:' + agentId, agent_id: agentId,
    mode: 'verification', port: f.input.port, model_policy: { source: 'business-config', default: selection },
    ...(business ? { business_control: business } : {}) })
  const deployment = values => json(join(dataRoot, 'config/deployment.yaml'), { runtimeEnvironment: values })
  return { ...f, directory, record, log, call, save, deployment }
}

test('公开 eval 选择源 Preset，计划交付实际工作区、LAN 监听与可选环境名称', t => {
  const f = publicFixture(t, 'different-source-preset'), source = 'business:' + f.plan.agentId
  const absent = f.call([], source, 'eval')
  assert.equal(absent.status, 0, absent.stderr)
  const initial = JSON.parse(absent.stdout)
  assert.equal(initial.mode, 'verification')
  assert.equal(initial.target_preset, 'different-source-preset')
  assert.equal(initial.session_preset, initial.target_preset)
  assert.equal(initial.profile, 'web')
  assert.equal(initial.container_name, `hep-workspace-business-launch-test-${f.plan.name}-dsh`)
  assert.equal(initial.workspace_to_register, '/work/project')
  assert.match(initial.web_cold_start, /编辑路径.*\/work\/project/)
  assert.deepEqual(initial.context_assets, [])
  assert.equal(initial.grading_material_mounted, false)
  assert.ok(!initial.optional_env_names.includes('INSPECTION_MCP_TOKEN'))
  f.deployment({ INSPECTION_MCP_TOKEN: 'fixture-private-token' })
  const result = f.call(['--lan-access'], source, 'verification')
  assert.equal(result.status, 0, result.stderr)
  const plan = JSON.parse(result.stdout)
  assert.equal(plan.profile, 'web')
  assert.equal(plan.lan_access, true)
  assert.equal(plan.listen_host, '0.0.0.0')
  assert.ok(plan.optional_env_names.includes('INSPECTION_MCP_TOKEN'))
  assert.doesNotMatch(result.stdout + result.stderr, /fixture-private-token|token=/i)
  assert.equal(existsSync(f.directory), false)
  assert.equal(existsSync(f.log), false)
})

test('公开 eval 拒绝无来源和旧开发模式，宿主插件目录在写 Compose 前拒绝', t => {
  const f = publicFixture(t), source = 'business:' + f.plan.agentId
  const missing = f.call([], '', 'eval')
  assert.equal(missing.status, 2, missing.stderr)
  assert.match(missing.stderr, /business:<agent-id>/)
  assert.doesNotMatch(missing.stderr, /experiment:/)
  for (const mode of ['dev', 'authoring', 'development']) {
    const result = f.call([], source, mode)
    assert.equal(result.status, 2, result.stderr)
    assert.match(result.stderr, /mode 只能是 eval/)
  }
  const rejected = f.call(['--plugin-node-modules', join(f.root, 'node_modules')], source, 'eval')
  assert.equal(rejected.status, 1, rejected.stderr)
  assert.match(rejected.stderr, /标准 Runtime 镜像内的依赖/)
  assert.equal(existsSync(join(f.directory, 'compose.yaml')), false)
  assert.equal(existsSync(f.log), false)
})

test('公开预览在来源解析之前拒绝重复提供方绑定，且不改状态或使用 Docker', t => {
  const f = publicFixture(t)
  const result = f.call(['--business-control', join(f.root, 'missing-config.json'),
    '--business-provider-bindings', '{"authentication":"first","authentication":"second"}'], 'business:missing-fixture')
  assert.equal(result.status, 1, result.stderr)
  assert.match(result.stderr, /业务实例提供方绑定无效/)
  assert.equal(result.stdout, '')
  assert.equal(existsSync(f.directory), false)
  assert.equal(existsSync(f.log), false)
})

test('公开业务预览关闭直连开关，原生调度和回环网络实际进入预览', t => {
  const f = publicFixture(t), business = ['--business-control', f.file]
  const result = f.call(business)
  assert.equal(result.status, 0, result.stderr)
  const plan = JSON.parse(result.stdout)
  assert.equal(plan.network, 'private bridge (host port 127.0.0.1 only)')
  assert.equal(plan.lan_access, false)
  assert.equal(plan.unsafe_no_auth, false)
  assert.equal(plan.business_control.access_mode, 'anonymous')
  assert.equal(plan.skip_testing_notice, true)
  assert.equal(plan.business_control.scheduling_supported, true)
  const authenticated = f.call([...business, '--business-identity-mode', 'published', '--business-access-mode', 'authenticated'])
  assert.equal(authenticated.status, 0, authenticated.stderr)
  assert.equal(JSON.parse(authenticated.stdout).business_control.access_mode, 'authenticated')
  for (const option of ['--unsafe-no-auth', '--lan-access', '--migrate-home']) {
    const refused = f.call([...business, option])
    assert.equal(refused.status, 1, refused.stderr)
    assert.match(refused.stderr, /业务控制模式不能与归因、HOME 迁移、LAN 直连或免认证开关并用/)
  }
  assert.equal(existsSync(f.directory), false)
  assert.equal(existsSync(f.log), false)
})

test('未登记实例只剩空目录时，公开业务预览仍默认无需登录', t => {
  const f = publicFixture(t)
  const emptyProfile = join(f.home, 'profiles/web')
  mkdirSync(emptyProfile, { recursive: true })
  const result = f.call(['--business-control', f.file])
  assert.equal(result.status, 0, result.stderr)
  assert.equal(JSON.parse(result.stdout).business_control.access_mode, 'anonymous')
  assert.deepEqual(readdirSync(emptyProfile), [])
  assert.equal(existsSync(f.record), false)
  assert.equal(existsSync(f.log), false)
})

test('空 HOME 不改变保留任务文件的未登记实例的恢复条件', t => {
  const f = publicFixture(t)
  mkdirSync(join(f.home, 'profiles/web'), { recursive: true })
  const workspace = join(f.directory, 'project-workspace')
  mkdirSync(workspace)
  const task = join(workspace, 'draft.md')
  writeFileSync(task, 'retained-task')
  const result = f.call(['--business-control', f.file])
  assert.equal(result.status, 1, result.stderr)
  assert.match(result.stderr, /只有无需认证的实例可以复用保留的 HOME/)
  assert.equal(readFileSync(task, 'utf8'), 'retained-task')
  assert.equal(existsSync(f.log), false)
})

test('既有实例双向拒绝改业务控制边界，有 HOME 时须显式提交成对创建模式', t => {
  const f = publicFixture(t), business = ['--business-control', f.file]
  mkdirSync(f.home, { recursive: true })
  const session = join(f.home, 'session.jsonl')
  writeFileSync(session, 'preserve-session')
  const unpaired = [[...business, '--business-access-mode', 'anonymous'], [...business, '--business-identity-mode', 'development'], launchModes]
  for (const args of unpaired) {
    const refused = f.call(args)
    assert.equal(refused.status, 1, refused.stderr)
    assert.match(refused.stderr, /创建访问方式与身份阶段必须同时提供/)
  }
  for (const [old, args] of [[undefined, [...business, ...launchModes]], [{ runtime_generation: 'legacy-generation' }, []]]) {
    f.save(old)
    const before = readFileSync(f.record)
    const refused = f.call(args)
    assert.equal(refused.status, 1, refused.stderr)
    assert.match(refused.stderr, /不能在既有实例上切换业务控制边界/)
    assert.deepEqual(readFileSync(f.record), before)
  }
  assert.equal(readFileSync(session, 'utf8'), 'preserve-session')
  assert.equal(existsSync(f.log), false)
})

test('开发和发布的旧 HOME 均仅允许无需认证访问，预览保护会话并拒绝链接 HOME', t => {
  const f = fixture(t), session = join(f.home, 'session.jsonl')
  mkdirSync(f.home, { recursive: true })
  writeFileSync(session, 'existing-session')
  for (const identityMode of ['development', 'published']) {
    const permitted = f.preview({ identityMode, accessMode: 'anonymous' })
    assert.equal(permitted.identity_mode, identityMode)
    assert.equal(permitted.access_mode, 'anonymous')
    assert.match(permitted.runtime_generation, /^[a-f0-9]{32}$/)
    assert.throws(() => f.preview({ identityMode, accessMode: 'authenticated' }), /只有无需认证的实例可以复用/)
  }
  assert.throws(() => f.preview(), /只有无需认证的实例可以复用/)
  assert.deepEqual(readdirSync(f.plan.directory), ['dsh-home'])
  const retained = join(f.root, 'retained-home')
  renameSync(f.home, retained)
  symlinkSync(retained, f.home)
  assert.throws(() => f.preview({ identityMode: 'development', accessMode: 'anonymous' }), /只有无需认证的实例可以复用/)
  assert.equal(readFileSync(join(retained, 'session.jsonl'), 'utf8'), 'existing-session')
})

test('开发实例刷新实际资产摘要并复用登记代次，认证发布实例拒绝同一变化', t => {
  const f = fixture(t), before = f.preview().source_digest
  writeFileSync(join(f.sourcePaths.workspace, 'AGENTS.md'), 'updated source bytes')
  const recorded = { runtime_generation: 'fixed-generation', source_digest: before, access_mode: 'authenticated' }
  const develop = { identity_mode: 'development', ...recorded }
  f.configure([f.remember({ identityMode: 'development', accessMode: 'authenticated' })])
  const plan = f.preview({ recorded: develop })
  assert.notEqual(plan.source_digest, before)
  assert.match(plan.source_digest, /^sha256:[a-f0-9]{64}$/)
  assert.equal(plan.runtime_generation, 'fixed-generation')
  f.configure([f.remember({ identityMode: 'published', accessMode: 'authenticated' })])
  assert.throws(() => f.preview({ recorded: { identity_mode: 'published', ...recorded } }), /业务来源资产与实例固定摘要不一致/)
  assert.equal(existsSync(f.home), false)
})

test('业务预检和实际渲染沿同一身份组合，历史 Compose 沿已登记的业务 Patch', t => {
  const f = fixture(t), { directory, dataRoot: repository, name, agentId } = f.plan
  const { HARNESS_PLATFORM_SERVICE_ROOT: _service, ...env } = process.env
  t.mock.property(process, 'env', { ...env, HOME: f.root, HEP_TEST_INSTANCE_REGISTRY: 'file' })
  writeFileSync(join(repository, 'workspace.json'), '{"schemaVersion":1,"id":"workspace-business-render","legacyRoots":[]}\n')
  writeFileSync(join(f.managed, 'fixture.patch.yml'), '[]\n')
  const selected = f.preview({ identityMode: 'development', accessMode: 'anonymous', providerBindings: {} })
  const project = 'hep-workspace-business-render-' + name
  const contract = { ...f.sourcePaths, agent_id: agentId, preset_id: agentId, profile_manifest: f.input.profileManifest,
    patch: '/opt/dsh-managed/fixture.patch.yml', image: { local_image_tag: 'standard-image' }, business_control: selected }
  const request = { directory, repository, name, port: f.input.port, basePath: f.input.basePath, workspacePath: '/work/project', contract }
  const rendered = renderManagedBusinessLaunch(request, f.input.compose)
  assert.equal(rendered.registration.identity_mode, selected.identity_mode)
  assert.equal(rendered.registration.access_mode, selected.access_mode)
  assert.equal(rendered.registration.runtime_generation, selected.runtime_generation)
  assert.equal(rendered.registration.source_digest, selected.source_digest)
  assert.deepEqual(rendered.registration.provider_bindings, {})
  assert.deepEqual(yaml.load(rendered.compose).services.dsh.ports, [`127.0.0.1:${f.input.port}:${f.input.port}`])
  const launch = { program, repository, directory, project, mode: 'verification', contract, resolvedEnvironment: true }
  const historical = { file: join(directory, 'compose.yaml'), directory, project, manifest: { business_control: rendered.registration } }
  const expected = join(directory, 'business.patch.yml')
  assert.equal(managedLaunchComposeEnvironment(launch).DSH_BUSINESS_PATCH_HOST, expected)
  assert.equal(managedInstanceEnvironment(program, historical).DSH_BUSINESS_PATCH_HOST, expected)
  const preflight = join(f.root, 'preflight')
  assert.equal(managedLaunchComposeEnvironment({ ...launch, patchDirectory: preflight }).DSH_BUSINESS_PATCH_HOST, join(preflight, 'business.patch.yml'))
  assert.equal(existsSync(directory), false)

  const invalid = { id: 'mcp-session-manager', name: 'opaque-private-fixture', config: {} }
  const settings = join(f.home, 'profiles/web/cordis.patch.yml')
  mkdirSync(dirname(settings), { recursive: true })
  writeFileSync(settings, yaml.dump([{ insert: [invalid] }]))
  assert.throws(() => renderManagedBusinessLaunch(request, f.input.compose), {
    message: '业务来源 MCP manager 声明冲突或配置无效',
  })
})

test('业务预览恢复停止记录的模式、空绑定及原有 Session，不创建 Runtime 目录', t => {
  const f = fixture(t), dataRoot = f.plan.dataRoot, session = join(f.home, 'session.jsonl')
  mkdirSync(f.home, { recursive: true })
  writeFileSync(session, 'existing-session\n')
  const recorded = { identity_mode: 'development', access_mode: 'anonymous', runtime_generation: 'old-generation', provider_bindings: {} }
  const prior = readFileSync(f.accessFile)
  const result = f.preview({ recorded })
  assert.equal(result.runtime_generation, 'old-generation')
  assert.equal(result.identity_mode, 'development')
  assert.equal(result.access_mode, 'anonymous')
  assert.deepEqual(result.provider_bindings, {})
  assert.match(result.source_digest, /^sha256:[a-f0-9]{64}$/)
  assert.match(result.expected_runtime_bundle, /^[a-f0-9]{64}$/)
  assert.equal(existsSync(runtimeBundleRoot(dataRoot, result.expected_runtime_bundle)), false)
  assert.equal(readFileSync(session, 'utf8'), 'existing-session\n')
  assert.deepEqual(readFileSync(f.accessFile), prior)
})

test('已有来源与 HOME 只按同一身份和发布模式复用，固定 Runtime 摘要不随插件变化', t => {
  const f = fixture(t), { dataRoot } = f.plan
  const initial = f.preview({ accessMode: 'authenticated' })
  const pinned = bindRuntimeBundle(dataRoot, f.config.pluginRoot, { control: true, feedback: false, mcp: true },
    undefined, true, initial.expected_runtime_bundle)
  const recorded = { identity_mode: 'published', access_mode: 'authenticated', source_digest: initial.source_digest,
    runtime_generation: 'old-generation', runtime_bundle: pinned.sha256 }
  mkdirSync(f.home, { recursive: true })
  const session = join(f.home, 'session.jsonl')
  writeFileSync(session, 'unchanged')
  assert.throws(() => f.preview(), /只有无需认证的实例可以复用/)
  const code = join(f.config.pluginRoot, 'business/packages/hep-business-runtime/lib/index.js')
  writeFileSync(code, 'export const revision = 2\n')
  assert.equal(f.preview({ recorded }).expected_runtime_bundle, pinned.sha256)
  assert.notEqual(f.preview({ recorded, runtimeBundle: 'current' }).expected_runtime_bundle, pinned.sha256)
  writeFileSync(join(f.sourcePaths.workspace, 'AGENTS.md'), 'new synthetic bytes')
  assert.throws(() => f.preview({ recorded }), /与实例固定摘要不一致.*保留旧实例及 Session/)
  assert.equal(readFileSync(session, 'utf8'), 'unchanged')
})

test('旧失败启动只接受显式模式和无文件的 HOME，拒绝符号链接目录', t => {
  const f = fixture(t), recorded = { runtime_generation: 'reserved-generation' }, explicit = { recorded, identityMode: 'development', accessMode: 'anonymous' }
  mkdirSync(join(f.home, 'profiles/web'), { recursive: true })
  assert.throws(() => f.preview({ recorded }), /未登记实例缺少原创建模式/)
  assert.equal(f.preview(explicit).runtime_generation, 'reserved-generation')
  symlinkSync(f.root, join(f.home, 'unexpected-link'))
  assert.throws(() => f.preview(explicit), /保留 HOME/)
})

test('业务提供方预览只返回绑定和摘要，修订变化后拒绝过期预览', t => {
  const f = fixture(t), provider = { id: 'fixture-risk', kind: 'riskAssessment', endpoint: 'http://fixture.invalid/risk' }
  f.configure([], [provider])
  const providerBindings = { riskAssessment: provider.id }
  const requested = { identityMode: 'development', accessMode: 'anonymous', providerBindings }
  const plan = f.preview(requested)
  assert.match(plan.provider_config_sha256, /^sha256:[a-f0-9]{64}$/)
  assert.equal(f.preview({ ...requested, providerDigest: plan.provider_config_sha256 }).expected_provider_config_sha256, plan.provider_config_sha256)
  f.configure([], [{ ...provider, timeoutMs: 950 }])
  assert.throws(() => f.preview({ ...requested, providerDigest: plan.provider_config_sha256 }), /配置与预览不一致/)
  assert.equal(existsSync(f.home), false)
})

test('私有预览进程只输出安全类别和登记字段，不回显启动配置中的凭据', t => {
  const f = fixture(t)
  const script = new URL('./managed-launch-business.mts', import.meta.url).pathname
  const run = (request, args = [script]) => spawnSync(process.execPath, args, { cwd: f.root, input: JSON.stringify(request), encoding: 'utf8', timeout: 15_000,
    env: { HOME: f.root, HEP_ROOT: f.root, XDG_CONFIG_HOME: join(f.root, 'xdg'), HEP_TEST_INSTANCE_REGISTRY: 'file' } })
  const result = run(f.plan)
  assert.equal(result.status, 0, result.stderr)
  const receipt = JSON.parse(result.stdout)
  assert.match(receipt.source_digest, /^sha256:/)
  assert.equal(receipt.access_mode, 'anonymous')
  assert.ok(!JSON.stringify(receipt).includes(f.config.sharedSecretFile))
  const established = run({ ...f.plan, accessMode: 'anonymous', previewRuntimeBundle: true, runtimeSettings: join(f.home, 'profiles/web/cordis.patch.yml') },
    [new URL('./business.ts', import.meta.url).pathname, f.file])
  assert.equal(established.status, 0, established.stderr)
  const legacyReceipt = JSON.parse(established.stdout)
  assert.equal(receipt.source_digest, legacyReceipt.sourceDigest)
  assert.equal(receipt.expected_runtime_bundle, legacyReceipt.runtimeBundleSha256)
  const token = 'opaque-fixture-credential'
  writeFileSync(f.file, JSON.stringify({ ...f.config, coordinatorOrigin: 'http://' + token + ':secret@fixture.invalid' }))
  const rejected = run(f.plan)
  assert.equal(rejected.status, 1)
  assert.equal(rejected.stdout, '')
  assert.match(rejected.stderr, /协调器必须使用不含路径和凭据/)
  assert.ok(!rejected.stderr.includes(token))
})
