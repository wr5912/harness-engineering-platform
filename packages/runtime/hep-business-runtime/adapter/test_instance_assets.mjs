import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { createWorkspaceOperation } from '../../../host/hep-context/contracts/paths.ts'
import { nativeHarnessBundle } from '../../../host/hep-assets/contracts/harness-runtime-config.ts'
import { appliedFiles, assetStatus, digest, evaluationInstance, generationDigest, sourceAssets, verifyFiles } from './instance-assets.ts'
import { businessSourceDigest } from './business.ts'
import { managedPayloads, prepareManagedMount } from './managed-artifacts.mts'

function fixture(t) {
  const root = createWorkspaceOperation(resolve(import.meta.dirname, '../../../..'), 'test-instance-assets')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const put = (name, content = name) => {
    const file = join(root, name)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, content)
    return file
  }
  put('workspace/AGENTS.md'); put('workspace/.agents/skills/demo/SKILL.md')
  put('presets/demo/preset.yml'); put('managed/demo.patch.yml'); put('managed/plugin/src/index.ts'); put('managed/plugin/lib/index.js')
  put('profile.json', '{"dependencies":{}}'); put('model.patch.yml'); put('roles/main.md')
  const contract = { workspace: join(root, 'workspace'), presets: join(root, 'presets'), managed: join(root, 'managed'), profile_manifest: join(root, 'profile.json'),
    candidate_source_root: root, harness_runtime: { role_instructions: { main: 'roles/main.md' }, harness_sha256: 'raw-metadata' }, patch: '/opt/dsh-managed/demo.patch.yml', image: { build_fingerprint: 'locked' } }
  const manifest = { name: 'demo', source_id: 'business:demo', target_preset: 'demo', session_preset: 'demo', mode: 'verification', port: 18501,
    model_policy: { default: { provider: 'p', model: 'm' } }, mounts: { workspace: contract.workspace, presets: contract.presets, managed: contract.managed }, web_profile_manifest: contract.profile_manifest }
  const source = () => sourceAssets(contract, manifest, root)
  return { root, put, contract, manifest, source }
}

const nativePlugins = nativeHarnessBundle('web') + '/plugins'

function putHarness(put, candidate = '.') {
  put(join(candidate, 'harness.yaml'), JSON.stringify({
    schema_version: '3.0', agent: { id: 'fixture' }, loadable_assets: { home: 'dsh-home', profile: 'web', preset_id: 'fixture' },
  }))
}

function controlledAssetFixture(t) {
  const setup = fixture(t)
  const { root, put, contract, manifest } = setup
  delete contract.harness_runtime
  delete manifest.model_policy
  manifest.adapter_root = import.meta.dirname
  manifest.business_control = { launch_config_file: put('launch.json', JSON.stringify({ pluginRoot: join(root, 'plugin') })) }
  return setup
}

test('托管锁定制品沿用原生路径、网关来源摘要和装载回执，缓存异常拒绝复用', t => {
  const { root, put, contract, manifest } = fixture(t)
  const candidate = join(root, 'source/agents/fixture'), dataRoot = join(root, 'data')
  const assets = nativePlugins + '/voice/assets', paths = ['fixture.data', 'fixture.wasm']
  putHarness(put, 'source/agents/fixture')
  const assetsRoot = process.env.HEP_TEST_MANAGED_ARTIFACTS
  const files = paths.map((name, index) => {
    const filename = assetsRoot ? `sherpa-onnx-wasm-kws-main.${index === 0 ? 'data' : 'wasm'}` : name
    const bytes = assetsRoot ? readFileSync(join(assetsRoot, filename)) : Buffer.from(filename)
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    if (assetsRoot) assert.ok(readFileSync(join(assetsRoot, 'SHA256SUMS'), 'utf8').includes(`${sha256}  ${filename}`))
    put(`source/agents/fixture/${assets}/${filename}`, bytes)
    put(`data/.hep/state/artifacts/business-assets/${sha256}`, bytes)
    return { filename, bytes, sha256 }
  })
  const checksums = assets + '/SHA256SUMS'
  put('source/agents/fixture/' + checksums, files.map(x => `${x.sha256}  ${x.filename}\n`).join(''))
  put(join('source/agents/fixture', nativePlugins, 'artifacts.json'),
    JSON.stringify({ schemaVersion: 1, groups: [{ checksums, files: files.map(x => x.filename) }] }))
  put(join('source/agents/fixture', nativePlugins, 'demo.patch.yml'))
  const raw = join(candidate, nativePlugins)
  Object.assign(contract, { candidate_source_root: candidate, managed: raw, asset_root: dataRoot, source_id: 'business:fixture@release' })
  delete contract.harness_runtime
  Object.assign(manifest, { source_id: contract.source_id, source_ref: 'git:' + 'a'.repeat(40) })
  manifest.mounts.managed = raw
  const hostAssets = (op, inputContract = contract, inputManifest = manifest) => {
    const result = spawnSync(process.execPath, [new URL('./instance-assets.mts', import.meta.url).pathname, op], {
      encoding: 'utf8', input: JSON.stringify({ contract: inputContract, manifest: inputManifest, directory: root }),
    })
    assert.equal(result.status, 0, result.stderr)
    return JSON.parse(result.stdout)
  }
  const sourcePaths = { managed: raw, workspace: contract.workspace, presets: contract.presets }
  const originalGateway = businessSourceDigest(sourcePaths), original = hostAssets('source')
  assert.equal(prepareManagedMount(candidate, dataRoot).managed, raw)
  for (const file of files) rmSync(join(candidate, assets, file.filename))
  assert.equal(prepareManagedMount(candidate, dataRoot, true).managed, raw)
  assert.equal(existsSync(join(dataRoot, '.hep/state/artifacts/business-sources/managed-projections')), false)
  assert.equal(businessSourceDigest(sourcePaths, managedPayloads(candidate, dataRoot)), originalGateway)
  assert.deepEqual(hostAssets('source'), original)
  const temporaryRoot = join(dataRoot, '.tmp')
  symlinkSync(candidate, temporaryRoot, 'dir')
  assert.throws(() => prepareManagedMount(candidate, dataRoot), /须为实体目录/)
  assert.equal(existsSync(join(candidate, 'work')), false)
  rmSync(temporaryRoot)
  const { managed } = prepareManagedMount(candidate, dataRoot)
  assert.equal(existsSync(join(temporaryRoot, 'work')), true)
  assert.notEqual(managed, raw)
  assert.equal(prepareManagedMount(candidate, dataRoot).managed, managed)
  assert.equal(businessSourceDigest({ ...sourcePaths, managed }), originalGateway)
  assert.deepEqual(hostAssets('source', { ...contract, managed }), original)
  const applied = hostAssets('applied', contract, { ...manifest, mounts: { ...manifest.mounts, managed } })
  for (const file of files) {
    assert.equal(existsSync(join(candidate, assets, file.filename)), false)
    assert.deepEqual(readFileSync(join(managed, 'voice/assets', file.filename)), file.bytes)
    assert.ok(applied.some(item => item.path === '/opt/dsh-managed/voice/assets/' + file.filename && item.sha256 === file.sha256))
  }
  const object = join(dataRoot, '.hep/state/artifacts/business-assets', files[0].sha256)
  rmSync(object)
  assert.throws(() => prepareManagedMount(candidate, dataRoot), /业务制品缺失/)
  writeFileSync(object, '损坏内容库')
  assert.throws(() => prepareManagedMount(candidate, dataRoot), /业务制品摘要不符/)
  writeFileSync(object, files[0].bytes)
  writeFileSync(join(managed, 'voice/assets', files[0].filename), '损坏投影')
  assert.throws(() => prepareManagedMount(candidate, dataRoot), /托管业务制品投影校验失败/)
})

test('托管制品投影中的新建子目录可由容器读取并修复同摘要缓存', t => {
  const { root, put } = fixture(t)
  const candidate = join(root, 'source/agents/fixture'), dataRoot = join(root, 'data')
  const bytes = 'export const value = 1\n', sha256 = createHash('sha256').update(bytes).digest('hex')
  const checksums = nativePlugins + '/voice/SHA256SUMS', directory = nativePlugins + '/voice/lib'
  putHarness(put, 'source/agents/fixture')
  put(`source/agents/fixture/${checksums}`, `${sha256}  client.js\n`)
  put(join('source/agents/fixture', nativePlugins, 'artifacts.json'), JSON.stringify({ schemaVersion: 1,
    groups: [{ checksums, directory, files: ['client.js'] }] }))
  const artifact = put(`data/.hep/state/artifacts/business-assets/${sha256}`, bytes)
  chmodSync(artifact, 0o600)
  const umask = process.umask(0o077)
  t.after(() => process.umask(umask))
  const { managed } = prepareManagedMount(candidate, dataRoot)
  const lib = join(managed, 'voice/lib'), client = join(lib, 'client.js')
  assert.equal(statSync(lib).mode & 0o777, 0o755)
  assert.equal(statSync(client).mode & 0o777, 0o644)
  assert.equal(readFileSync(client, 'utf8'), bytes)
  chmodSync(lib, 0o700)
  assert.equal(prepareManagedMount(candidate, dataRoot).managed, managed)
  assert.equal(statSync(lib).mode & 0o777, 0o755)
  assert.equal(statSync(artifact).mode & 0o777, 0o600)
  assert.equal(existsSync(join(candidate, directory)), false)
})

test('实例固定镜像独立于当前默认镜像，实际切换镜像才改变装载配置', t => {
  const { manifest, contract, source } = fixture(t)
  manifest.image_build_fingerprint = 'recorded-runtime'
  manifest.image_id = 'sha256:' + '1'.repeat(64)
  const before = source()
  contract.image.build_fingerprint = 'new-default-runtime'
  assert.equal(source().digest, before.digest)
  assert.equal(source().configuration_digest, before.configuration_digest)
  manifest.image_build_fingerprint = 'selected-new-runtime'
  assert.notEqual(source().configuration_digest, before.configuration_digest)
})

test('受控与反馈插件按实例实际装载的包固定清单和摘要，普通实例不受包变更影响', t => {
  const { put, root, contract, manifest, source } = controlledAssetFixture(t)
  for (const file of ['hep-business-runtime/package.json', 'hep-business-runtime/lib/index.js',
    'hep-business-control-client/package.json', 'hep-business-control-client/lib/core.js', 'hep-business-control-client/lib/index.js',
    'hep-business-feedback/lib/index.js', 'hep-business-feedback-client/package.json',
    'hep-business-feedback-client/lib/index.js', 'hep-business-feedback-client/lib/client.js']) {
    put('plugin/business/packages/' + file, file.endsWith('/package.json') ? '{}' : undefined)
  }
  const evidence = 'plugin/business/packages/hep-business-feedback/contracts/evidence.ts'
  put('plugin/business/packages/hep-business-feedback/package.json', JSON.stringify({
    files: ['lib', 'contracts'], exports: { './evidence': './contracts/evidence.ts' },
  }))
  put(evidence, 'export const fixture = 1')
  const ordinary = source().digest
  const patch = (packages) => packages.map(name => '    name: /opt/harness-platform/business/packages/' + name + '/lib/index.js').join('\n')
  put('business.patch.yml', patch(['hep-business-runtime', 'hep-business-feedback', 'hep-business-feedback-client', 'hep-business-control-client']))
  const files = () => appliedFiles(contract, manifest, root).filter(file => file.path.includes('/opt/harness-platform/business/'))
  const installed = files()
  assert.ok(installed.some(file => file.path.endsWith('/hep-business-feedback-client/lib/client.js')))
  assert.ok(installed.some(file => file.path.endsWith('/hep-business-control-client/lib/core.js')))
  assert.ok(installed.some(file => file.path.endsWith('/hep-business-feedback/contracts/evidence.ts')))
  const fingerprint = source().digest
  put(evidence, 'export const fixture = 2')
  assert.notEqual(source().digest, fingerprint)
  const updatedEvidence = files()
  put('plugin/business/packages/hep-business-feedback-client/lib/client.js', '反馈客户端第二版')
  assert.notDeepEqual(files(), updatedEvidence)
  rmSync(join(root, evidence))
  assert.throws(files, /缺少证据合同 contracts\/evidence\.ts/)
  rmSync(join(root, 'business.patch.yml'))
  assert.equal(source().digest, ordinary)
})

test('未固定 Runtime 摘要的当前实例不观察旧布局', t => {
  const { put, root, contract, manifest } = controlledAssetFixture(t)
  put('plugin/business/host/package.json', '{}')
  put('plugin/business/host/dist/runtime.js', 'export {}')
  put('business.patch.yml', '- name: /opt/harness-platform/business/host/dist/runtime.js\n')
  assert.throws(() => appliedFiles(contract, manifest, root), /当前业务 Runtime 装载需要独立包入口/)
})

test('重载来源核对沿用当前受管组件，生成配置重写不掩盖组件字节变化', t => {
  const { put, root, contract, manifest, source } = fixture(t)
  delete contract.harness_runtime
  delete manifest.model_policy
  const bundle = 'a'.repeat(64)
  Object.assign(manifest, { adapter_root: import.meta.dirname, asset_root: root, business_control: { runtime_bundle: bundle } })
  const host = `.hep/state/artifacts/managed-runtime/${bundle}/business/host`
  put(host + '/package.json', '{}')
  put(host + '/dist/runtime.js', 'export const version = 1')
  const patch = '- name: /opt/harness-platform/business/host/dist/runtime.js\n'
  put('business.patch.yml', patch)
  const before = source()
  const reloadSource = () => sourceAssets(contract, manifest, root, undefined, false)
  const fixed = reloadSource()
  assert.ok(fixed.files.some(file => file.path === '/opt/harness-platform/business/host/dist/runtime.js'))
  assert.ok(fixed.files.every(file => !file.path.endsWith('/business.patch.yml')))
  put('business.patch.yml', patch + '  config: { runtimeGeneration: changed }\n')
  put('model.patch.yml', '# 新的运行配置\n')
  assert.notEqual(source().digest, before.digest)
  assert.deepEqual(reloadSource(), fixed)
  put(host + '/dist/runtime.js', 'export const version = 2')
  assert.notEqual(reloadSource().digest, fixed.digest)
})

test('独立业务浏览器插件只在反馈 Profile 装载时进入制品闭包', t => {
  const { put, root, contract, manifest } = controlledAssetFixture(t)
  const host = 'business/packages/hep-business-runtime'
  const browser = 'business/packages/hep-business-feedback-client'
  for (const pkg of [host, browser]) {
    put('plugin/' + pkg + '/package.json', '{}')
    put('plugin/' + pkg + '/lib/index.js', 'export {}')
  }
  put('plugin/' + browser + '/lib/client.js', '反馈浏览器第一版')
  const patchEntry = pkg => '- name: /opt/harness-platform/' + pkg + '/lib/index.js\n'
  put('business.patch.yml', patchEntry(host))
  const files = () => appliedFiles(contract, manifest, root).filter(file => file.path.includes('/opt/harness-platform/business/'))
  const ordinary = files()
  assert.ok(ordinary.some(file => file.path.includes('/' + host + '/')))
  assert.ok(ordinary.every(file => !file.path.includes('/' + browser + '/')))
  put('business.patch.yml', patchEntry(host) + patchEntry(browser))
  const selected = files()
  assert.ok(selected.some(file => file.path.endsWith('/' + browser + '/lib/client.js')))
  put('plugin/' + browser + '/lib/client.js', '反馈浏览器第二版')
  assert.notDeepEqual(files(), selected)
  put('business.patch.yml', patchEntry(host))
  assert.deepEqual(files(), ordinary)
})

test('R02 冷绑定只随已加载的 Runtime 包计入实例指纹，固定旧清单沿用原文件', t => {
  const { put, root, contract, manifest, source } = controlledAssetFixture(t)
  const host = 'business/packages/hep-business-runtime'
  const control = 'business/packages/hep-business-control-client'
  const binding = `${control}/contracts/binding.ts`
  const controlManifest = readFileSync(new URL('../../hep-business-control-client/package.json', import.meta.url), 'utf8')
  assert.equal(JSON.parse(controlManifest).exports['./binding'], './contracts/binding.ts')
  put(`plugin/${host}/package.json`, '{}')
  put(`plugin/${host}/lib/index.js`, 'export {}')
  put(`plugin/${control}/package.json`, controlManifest)
  put(`plugin/${control}/lib/index.js`, 'export {}')
  const patchEntry = pkg => `- name: /opt/harness-platform/${pkg}/lib/index.js\n`
  const ordinary = patchEntry(host)
  const controlled = ordinary + patchEntry(control)
  put('business.patch.yml', ordinary)
  const ordinaryDigest = source().digest
  put(`plugin/${binding}`, 'export const binding = 1\n')
  assert.equal(source().digest, ordinaryDigest)
  assert.ok(appliedFiles(contract, manifest, root).every(file => !file.path.includes(`/${control}/`)))
  put('business.patch.yml', controlled)
  const first = source()
  assert.ok(first.files.some(file => file.path === `/opt/harness-platform/${binding}`
    && file.sha256 === createHash('sha256').update('export const binding = 1\n').digest('hex')))
  put(`plugin/${binding}`, 'export const binding = 2\n')
  assert.notEqual(source().digest, first.digest)
  rmSync(join(root, 'plugin', binding))
  assert.throws(() => appliedFiles(contract, manifest, root), /缺少.*contracts\/binding\.ts/)
  put('business.patch.yml', ordinary)
  assert.equal(source().digest, ordinaryDigest)

  const prior = 'b'.repeat(64)
  const prefix = `.hep/state/artifacts/managed-runtime/${prior}`
  put(`${prefix}/${host}/package.json`, '{}')
  put(`${prefix}/${host}/lib/index.js`, 'export {}')
  put(`${prefix}/${control}/package.json`, JSON.stringify({ files: ['lib'], exports: { './contracts': './lib/contracts.js' } }))
  put(`${prefix}/${control}/lib/index.js`, 'export {}')
  put(`${prefix}/${control}/lib/contracts.js`, 'export const original = true\n')
  Object.assign(manifest, { asset_root: root, business_control: { runtime_bundle: prior } })
  put('business.patch.yml', controlled)
  const historical = source()
  assert.ok(historical.files.some(file => file.path === `/opt/harness-platform/${control}/lib/contracts.js`))
  assert.ok(historical.files.every(file => file.path !== `/opt/harness-platform/${binding}`))
  put(`plugin/${binding}`, 'export const binding = 3\n')
  assert.deepEqual(source(), historical)
})

test('复用评测实例要求来源、角色、模型和真实装载一致', t => {
  const { root, put, contract, manifest, source } = fixture(t)
  Object.assign(contract, { source_id: manifest.source_id, agent_id: 'demo', preset_id: 'demo' })
  Object.assign(manifest, { agent_id: 'demo', profile: 'web', evaluation_patch: '/evaluation.patch.yml', business_control: {} })
  const generation = { id: 'current', started_at: '2026-11-04T00:00:00Z', running: true }
  const initial = source()
  manifest.asset_load = { verification: 'runtime-observer', ok: true, source_id: manifest.source_id, preset_id: 'demo',
    digest: initial.digest, files_digest: digest([]), loaded_at: generation.started_at, pid: 10, container_id: generation.id, started_at: generation.started_at }
  const check = () => evaluationInstance(contract, manifest, generation, root, { model: 'm', provider: 'p' })
  assert.equal(check().instance_owned, false)
  assert.equal(check().asset_status.status, 'current')
  manifest.source_id = 'business:other'
  assert.throws(check, /来源或角色/)
  manifest.source_id = contract.source_id
  manifest.model_policy.default.model = 'different'
  assert.throws(check, /模型/)
  manifest.model_policy.default.model = 'm'
  assert.throws(() => evaluationInstance(contract, manifest, { ...generation, id: 'replaced' }, root), /实际装载/)
  assert.throws(() => evaluationInstance(contract, manifest, { ...generation, running: false }, root), /实际装载/)
  put('managed/plugin/src/index.ts', 'pending reload')
  assert.throws(check, /实际装载/)
})

test('装载闭包覆盖提示词、Skill、插件源码、制品、依赖和运行配置', t => {
  const { root, put, contract, manifest, source } = fixture(t)
  put('dependency/index.js'); contract.asset_dependencies = { mounts: [{ source: join(root, 'dependency'), target: '/opt/dependency' }] }
  for (const file of ['workspace/AGENTS.md', 'workspace/.agents/skills/demo/SKILL.md', 'presets/demo/preset.yml', 'managed/demo.patch.yml',
    'managed/plugin/src/index.ts', 'managed/plugin/lib/index.js', 'dependency/index.js', 'roles/main.md', 'profile.json', 'model.patch.yml']) {
    const before = source().digest; put(file, `changed ${file}`); assert.notEqual(source().digest, before, file)
  }
  const before = source().digest; manifest.model_policy.default.model = 'other'; assert.notEqual(source().digest, before)
})

test('评测、备注、Session、缓存及未装载工作副本不进入摘要', t => {
  const { put, contract, source } = fixture(t)
  const before = source().digest
  for (const file of ['evaluation.md', 'workspace/evaluation.md', 'workspace/project.ts', 'managed/evaluation.md', 'managed/notes.md', 'managed/备注.md',
    'managed/plugin/cache/item', 'managed/plugin/sessions/session.json', 'workspace/.agents/skills/demo/notes.md', 'session.json']) put(file, 'changed')
  contract.harness_runtime.harness_sha256 = 'metadata-only'
  assert.equal(source().digest, before)
})

test('平台站点变化保持托管业务装载摘要，普通助手仍核对实际站点配置', t => {
  const { root, put, contract, manifest, source } = fixture(t)
  const sitePath = '/opt/harness-config/sites.json'
  manifest.sites_config_file = put('sites.json', '{"platform":"/hep/","assistant":"/assistant/"}')
  assert.ok(source().files.some(file => file.path === sitePath))
  assert.ok(appliedFiles(contract, manifest, root).some(file => file.path === sitePath))
  const plain = source().digest
  put('sites.json', '{"platform":"/hep/","assistant":"/other/"}')
  assert.notEqual(source().digest, plain)

  manifest.business_control = {}
  const managed = source()
  assert.ok(!managed.files.some(file => file.path === sitePath))
  assert.ok(!appliedFiles(contract, manifest, root).some(file => file.path === sitePath))
  put('sites.json', '{"platform":"/tools/hep/","assistant":"/other/"}')
  assert.equal(source().digest, managed.digest)
})

test('适配层实际装载的固定模型配置、引导配置和 Profile 核验进入摘要', t => {
  const { root, put, contract, manifest, source } = fixture(t)
  delete contract.harness_runtime; delete manifest.model_policy
  manifest.adapter_root = join(root, 'adapter')
  const files = ['runtime-compat/index.js', 'runtime-model.patch.yml', 'instance-load-observer.ts', 'profile-bundles.mts', 'profile-bundle-load.mts', 'instance-assets.ts', 'instance-load.patch.yml',
    'verification-home-controls/web-base-path.patch.yml', 'verification-home-controls/locked-user.patch.yml',
    'verification-home-controls/locked-global.AGENTS.md', 'verification-home-controls/locked-bootstrap.env', 'verification-home-controls/module-deny/package.json']
  for (const file of files) put(`adapter/${file}`)
  const verifier = '/opt/dsh-adapter/profile-bundle-load.mts'
  assert.ok(appliedFiles(contract, manifest, root).some(file => file.path === verifier))
  for (const file of ['runtime-model.patch.yml', 'profile-bundle-load.mts', 'verification-home-controls/locked-bootstrap.env', 'verification-home-controls/module-deny/package.json']) {
    const before = source().digest; put(`adapter/${file}`, 'changed'); assert.notEqual(source().digest, before, file)
  }
})

test('旧实例与不同运行代次必须未知，只有当前代次真实回执可判当前或待重载', t => {
  const { root, put, contract, manifest, source } = fixture(t)
  const generation = { id: 'container-a', started_at: '2026-11-04T00:00:00Z', running: true }
  const state = () => assetStatus(contract, manifest, generation, 'running', root)
  assert.equal(state().status, 'unknown')
  manifest.asset_load = { verification: 'runtime-observer', container_id: generation.id, started_at: generation.started_at, digest: source().digest }
  assert.equal(state().status, 'unknown', '不完整旧回执不充当实际加载证据')
  Object.assign(manifest.asset_load, { ok: true, source_id: manifest.source_id, preset_id: manifest.session_preset, files_digest: digest([]), loaded_at: generation.started_at, pid: 10 })
  assert.equal(state().status, 'current')
  put('managed/plugin/src/index.ts', 'new code'); assert.equal(state().status, 'pending_reload')
  generation.id = 'container-b'; assert.equal(state().status, 'unknown')
  assert.equal(assetStatus(contract, manifest, { ...generation, running: false }, 'stopped', root).status, 'unknown')
})

test('代次摘要覆盖实例参数与代次，不因加载回执或尝试记录变动而冲突', t => {
  const { manifest } = fixture(t), generation = { id: 'a', started_at: 'time', running: true }
  const before = generationDigest(manifest, generation)
  manifest.asset_load = { anything: 'receipt' }; manifest.asset_reload_attempt = { status: 'unknown' }
  assert.equal(generationDigest(manifest, generation), before)
  assert.notEqual(generationDigest(manifest, { ...generation, started_at: 'new' }), before)
  manifest.port++; assert.notEqual(generationDigest(manifest, generation), before)
})

test('实际装载清单使用投影而非编辑源，容器字节不符就拒绝核验', t => {
  const { root, put, contract, manifest } = fixture(t)
  put('projection/demo/preset.yml', 'projected'); manifest.mounts.presets = join(root, 'projection')
  assert.notDeepEqual(appliedFiles(contract, manifest, root), sourceAssets(contract, manifest, root).files)
  const profilePath = '/var/lib/dsh/profiles/web/package.json'
  const sourceProfile = sourceAssets(contract, manifest, root).files.find(file => file.path === profilePath)
  const projectedProfile = '{"dsh":{"profile":{"bundles":["@hep/business-web-defaults"]}}}'
  manifest.web_profile_runtime_manifest = put('projection/web-profile.json', projectedProfile)
  const appliedProfile = appliedFiles(contract, manifest, root).find(file => file.path === profilePath)
  assert.equal(appliedProfile.sha256, createHash('sha256').update(projectedProfile).digest('hex'))
  assert.notEqual(appliedProfile.sha256, sourceProfile.sha256)
  const file = put('actual.js', 'const actual = true')
  const sha256 = sourceAssets({ ...contract, presets: join(root, 'projection') }, manifest, root).files[0].sha256
  assert.throws(() => verifyFiles([{ path: file, sha256 }]), /挂载内容/)
})

test('原生 HOME 的 Preset 模型投影只改变实际装载清单', t => {
  const { root, put, contract, manifest } = fixture(t)
  const bundle = '/var/lib/dsh/profiles/web/harness-bundle'
  const preset = 'presets/demo/agent.cordis.yml'
  put(`native/${preset}`, 'source')
  const nativeHome = {
    profile_seed: put('native-profile.patch.yml'),
    mounts: [{ source: join(root, 'native'), target: bundle }],
  }
  const before = sourceAssets({ ...contract, native_home: nativeHome }, manifest, root)
  const projection = join(root, 'projection')
  put('projection/demo/agent.cordis.yml', 'projected')
  const projectedHome = {
    ...nativeHome,
    mounts: [...nativeHome.mounts, { source: projection, target: `${bundle}/presets` }],
  }
  const projected = { ...contract, runtime_presets_host: projection, native_home: projectedHome }
  assert.deepEqual(sourceAssets(projected, manifest, root), before)
  const loaded = appliedFiles(projected, { ...manifest, native_home: projectedHome }, root)
  assert.deepEqual(loaded.filter(file => file.path === `${bundle}/${preset}`).map(file => file.sha256), [
    createHash('sha256').update('projected').digest('hex'),
  ])
  put(`native/${preset}`, 'new source')
  assert.notEqual(sourceAssets(projected, manifest, root).digest, before.digest)
})

test('依赖循环链接可以按有限闭包核验，缺失资产不能冒充相同版本', t => {
  const { root, contract, source } = fixture(t)
  symlinkSync(root, join(root, 'managed/ancestor'), 'dir')
  assert.ok(source().files.length > 0)
  contract.presets = join(root, 'missing'); assert.throws(source)
})


test('状态摘要复用 stat 缓存，仍检测同尺寸改写、增删和链接目标变化，verifyFiles 直接读字节', t => {
  const { root, put, contract, manifest } = fixture(t), cache = Object.create(null)
  const source = () => sourceAssets(contract, manifest, root, cache)
  const initial = source(), file = realpathSync(join(root, 'managed/plugin/lib/index.js'))
  const cached = cache[file]
  assert.equal(cached.sha256, initial.files.find(item => item.path.endsWith('/lib/index.js')).sha256)
  cached.sha256 = 'a'.repeat(64)
  assert.equal(source().files.find(item => item.path.endsWith('/lib/index.js')).sha256, cached.sha256, 'stat 不变时复用摘要，避免重新读取依赖')
  cache[file] = { ...cached, sha256: initial.files.find(item => item.path.endsWith('/lib/index.js')).sha256 }
  const bytes = 'x'.repeat('managed/plugin/lib/index.js'.length)
  put('managed/plugin/lib/index.js', bytes)
  utimesSync(file, new Date(0), new Date(0))
  const rewritten = source()
  assert.notEqual(rewritten.digest, initial.digest)
  assert.throws(() => verifyFiles([{ path: file, sha256: initial.files.find(item => item.path.endsWith('/lib/index.js')).sha256 }]), /挂载内容/)
  put('managed/plugin/new.js', 'added')
  assert.notEqual(source().digest, rewritten.digest)
  rmSync(join(root, 'managed/plugin/new.js'))
  assert.equal(source().digest, rewritten.digest)
  put('dependency-a/item.js', 'a'); put('dependency-b/item.js', 'b')
  symlinkSync(join(root, 'dependency-a'), join(root, 'dependency'))
  contract.asset_dependencies = { mounts: [{ source: join(root, 'dependency'), target: '/opt/dependency' }] }
  const beforeLink = source().digest
  rmSync(join(root, 'dependency')); symlinkSync(join(root, 'dependency-b'), join(root, 'dependency'))
  assert.notEqual(source().digest, beforeLink)
})

test('状态列出相对加载回执的增删、修改、配置变化和检查时间，旧回执说明清单缺失', t => {
  const { root, put, contract, manifest, source } = fixture(t)
  const initial = source(), generation = { id: 'current', started_at: '2026-11-04T00:00:00Z', running: true }
  manifest.asset_load = { verification: 'runtime-observer', ok: true, source_id: manifest.source_id, preset_id: manifest.session_preset,
    digest: initial.digest, files_digest: digest([]), source_files: initial.files, configuration_digest: initial.configuration_digest,
    loaded_at: generation.started_at, pid: 10, container_id: generation.id, started_at: generation.started_at }
  put('managed/plugin/src/index.ts', 'modified'); put('managed/plugin/new.js', 'added')
  rmSync(join(root, 'managed/plugin/lib/index.js')); manifest.port++
  const status = assetStatus(contract, manifest, generation, 'running', root)
  assert.equal(status.status, 'pending_reload')
  assert.equal(status.loaded.source_files, undefined)
  assert.deepEqual(manifest.asset_load.source_files, initial.files, '状态摘要不能修改持久回执或差异依据')
  assert.ok(Number.isFinite(Date.parse(status.checked_at)))
  assert.deepEqual(status.changed_files, [
    { path: '/opt/dsh-managed/plugin/new.js', change: 'added' },
    { path: '/opt/dsh-managed/plugin/src/index.ts', change: 'modified' },
    { path: '/opt/dsh-managed/plugin/lib/index.js', change: 'removed' },
    { path: '运行配置', change: 'modified' },
  ])
  delete manifest.asset_load.source_files
  assert.match(assetStatus(contract, manifest, generation, 'running', root).reason, /旧回执未记录逐项清单/)
})

test('大型依赖清单只参与差异核对，不放大实例状态响应', t => {
  const { root, manifest, contract, source } = fixture(t), initial = source()
  const files = Array(20000).fill(initial.files[0])
  manifest.asset_load = { source_files: files, digest: initial.digest }
  assert.ok(JSON.stringify(manifest.asset_load).length > 1024 * 1024)
  const status = assetStatus(contract, manifest, null, 'running', root)
  assert.ok(JSON.stringify(status).length < 20000)
  assert.equal(status.loaded.digest, initial.digest)
  assert.equal(manifest.asset_load.source_files, files)
})

test('跨进程状态检查复用派生缓存，CAS 与 source 绕过缓存，缓存损坏可重建', t => {
  const { root, put, contract, manifest, source } = fixture(t)
  contract.asset_root = root
  putHarness(put)
  const inspect = (operation = 'status', extra = {}) => {
    const result = spawnSync(process.execPath, [new URL('./instance-assets.mts', import.meta.url).pathname, operation], {
      input: JSON.stringify({ contract, manifest, directory: root, state: 'running', ...extra }), encoding: 'utf8',
    })
    assert.equal(result.status, 0, result.stderr)
    return JSON.parse(result.stdout)
  }
  const initial = source().digest, cachePath = join(root, 'asset-file-cache.json')
  assert.equal(inspect().current_digest, initial)
  const cache = JSON.parse(readFileSync(cachePath, 'utf8'))
  cache[realpathSync(join(root, 'managed/plugin/lib/index.js'))].sha256 = 'a'.repeat(64)
  writeFileSync(cachePath, JSON.stringify(cache))
  assert.notEqual(inspect().current_digest, initial, '另一进程使用相同 stat 的缓存')
  assert.equal(inspect('status', { cache: false }).current_digest, initial)
  assert.equal(inspect('source').digest, initial)
  cache[realpathSync(join(root, 'managed/plugin/lib/index.js'))].sha256 = 'invalid'
  writeFileSync(cachePath, JSON.stringify(cache))
  assert.equal(inspect().current_digest, initial)
  writeFileSync(cachePath, 'broken')
  assert.equal(inspect().current_digest, initial)
  put('managed/plugin/added.js')
  const added = inspect().current_digest
  assert.notEqual(added, initial)
  rmSync(join(root, 'managed/plugin/added.js'))
  assert.equal(inspect().current_digest, initial)
})


test('身份迁移只改变期望来源，不改写实际加载回执', t => {
  const { root, contract, manifest, source } = fixture(t)
  const generation = { id: 'same-container', started_at: 'same-start', running: true }
  contract.source_id = manifest.source_id
  manifest.asset_load = { verification: 'runtime-observer', ok: true, source_id: manifest.source_id, preset_id: manifest.session_preset,
    digest: source().digest, files_digest: digest([]), loaded_at: generation.started_at, pid: 10, container_id: generation.id, started_at: generation.started_at }
  const loaded = JSON.stringify(manifest.asset_load)
  assert.equal(assetStatus(contract, manifest, generation, 'running', root).status, 'current')
  contract.source_id = 'business:other'
  assert.equal(assetStatus(contract, manifest, generation, 'running', root).status, 'pending_reload')
  assert.equal(JSON.stringify(manifest.asset_load), loaded)
})
