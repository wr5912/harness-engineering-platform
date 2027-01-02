import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { execFileSync, spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { businessSourceDigest, prepareRuntimeConfiguration, readBusinessLaunchConfig, rebindBusinessRuntime, renderBusinessInstance, syncSourceMcp } from './business.ts'
import { McpConfigStore } from '../../../host/hep-mcp/contracts/configuration-store.ts'
import { mcpRuntimeCatalogPath } from '../../../host/hep-mcp/contracts/runtime-catalog.ts'
import { platformMcpConfigurationScope } from '@harness-engineering-platform/hep-mcp/mcp-configuration-scope'
import { bindPlatformEntry, platformEntryProjectionPath, processBirth, publishPlatformEntry } from '../../../host/hep-context/contracts/platform-entry.ts'
import { platformEnvPath } from '../../../host/hep-context/contracts/environment.ts'
import { projectedRegistration, writeGatewayProjection } from '../../../host/hep-instances/contracts/route-projection-write.ts'
import { buildNativeRuntimeFixture, businessFixture as fixture, fixedLegacyRuntime, yaml } from './fixtures/business-startup.mjs'

function legacyFixtureCredential(root) {
  return join(root, '.hep/state/credentials/mcp-manager/credentials.json')
}

test('业务启动准备私有配置和 MCP 投影，保留共享站点文件', t => {
  const f = fixture(t), root = f.config.assetRoot, sites = join(root, 'config/sites.json')
  const sitesContent = '{"platform":"/hep/","中文":"保留"}'
  writeFileSync(sites, sitesContent, { mode: 0o640 })
  writeFileSync(join(root, 'config/unrelated.json'), '{}', { mode: 0o640 })
  chmodSync(join(root, 'config'), 0o700)
  const projection = mcpRuntimeCatalogPath(root)
  chmodSync(dirname(projection), 0o700)
  const credential = legacyFixtureCredential(root)
  mkdirSync(dirname(credential), { recursive: true })
  writeFileSync(credential, '{}', { mode: 0o640 })
  const entry = platformEntryProjectionPath(root)
  publishPlatformEntry(root, 'http://platform.example/hep/')
  const entryContent = readFileSync(entry)
  const before = readFileSync(projection), uid = process.geteuid() || 1000, gid = process.geteuid() === 0 ? 1000 : process.getegid()
  const result = prepareRuntimeConfiguration(root, uid, gid)
  assert.ok(result.directories.includes(dirname(projection)) && result.files.includes(projection))
  for (const path of [...result.directories, ...result.files]) {
    assert.equal(statSync(path).uid, uid)
    assert.equal(statSync(path).gid, gid)
    assert.equal(statSync(path).mode & 0o777, result.directories.includes(path) ? 0o700 : 0o600)
  }
  assert.equal(readFileSync(sites, 'utf8'), sitesContent)
  assert.equal(statSync(sites).mode & 0o777, 0o640)
  assert.equal(statSync(dirname(entry)).mode & 0o777, 0o711)
  assert.equal(statSync(entry).mode & 0o777, 0o644)
  assert.deepEqual(readFileSync(entry), entryContent)
  assert.deepEqual(readFileSync(projection), before)
  assert.equal(statSync(credential).mode & 0o777, 0o640)
  assert.ok(!result.files.includes(credential) && !result.directories.includes(dirname(credential)))
  assert.equal(statSync(join(root, 'config/unrelated.json')).mode & 0o777, 0o640)

  rmSync(projection)
  const empty = statSync(dirname(projection))
  const withoutProjection = prepareRuntimeConfiguration(root, uid, gid)
  assert.ok(!withoutProjection.directories.includes(dirname(projection)))
  assert.ok(!withoutProjection.files.includes(projection))
  const after = statSync(dirname(projection))
  assert.deepEqual([after.uid, after.gid, after.mode], [empty.uid, empty.gid, empty.mode])
})

test('已登记的业务插件跨平台更新保持原内容，显式切换和回退使用指定摘要', t => {
  const f = fixture(t)
  const render = options => renderBusinessInstance(f.config, { ...f.input, ...options })
  const mount = result => yaml.load(result.compose).services.dsh.volumes.find(volume => volume.target === '/opt/harness-platform').source
  const first = render({})
  const original = first.registration.runtime_bundle
  assert.equal(existsSync(mount(first)), false)
  render({ materializeRuntimeBundle: true, expectedRuntimeBundle: original })
  const relative = 'business/packages/hep-business-runtime/lib/index.js'
  const old = readFileSync(join(mount(first), relative), 'utf8')
  writeFileSync(join(f.config.pluginRoot, relative), 'export const revision = 2')
  assert.equal(render({ runtimeBundle: original }).registration.runtime_bundle, original)
  assert.equal(readFileSync(join(mount(first), relative), 'utf8'), old)
  assert.throws(() => render({ runtimeBundle: 'current', expectedRuntimeBundle: original }), /与预览不一致/)
  const second = render({ runtimeBundle: 'current', materializeRuntimeBundle: true })
  assert.notEqual(second.registration.runtime_bundle, original)
  assert.equal(readFileSync(join(mount(second), relative), 'utf8'), 'export const revision = 2')
  assert.equal(mount(render({ runtimeBundle: original })), mount(first))
  writeFileSync(join(mount(first), relative), 'changed')
  assert.throws(() => render({ runtimeBundle: original }), /丢失或摘要改变/)
})

test('新业务包启用独立反馈 Node 与浏览器入口，既有实例仍按原 Runtime 摘要装载', t => {
  const f = fixture(t)
  const render = options => renderBusinessInstance(f.config, { ...f.input, ...options })
  const entries = rendered => yaml.load(rendered.patch).flatMap(row => row.insert ?? [])
    .filter(entry => entry.id.startsWith('hep-business-'))
  const legacy = fixedLegacyRuntime(f)
  const layout = join(f.config.pluginRoot, 'business/runtime-layout.json')
  writeFileSync(layout, '{"schemaVersion":99,"layout":"unknown"}')
  assert.throws(() => render({ runtimeBundle: 'current' }), /独立业务 Runtime 装配声明无效/)
  writeFileSync(layout, '{"schemaVersion":1,"layout":"independent-packages"}')
  rmSync(join(f.config.pluginRoot, 'business/packages/hep-business-runtime/package.json'))
  assert.throws(() => render({ runtimeBundle: 'current' }), /当前业务 Runtime 缺少独立包制品/)
  assert.equal(render({ runtimeBundle: legacy.digest }).registration.runtime_bundle, legacy.digest)
  buildNativeRuntimeFixture(f.config.pluginRoot)
  const kept = render({ runtimeBundle: legacy.digest })
  assert.equal(kept.registration.runtime_bundle, legacy.digest)
  assert.ok(entries(kept).every(entry => !entry.name.includes('/business/packages/')))
  const current = render({ runtimeBundle: 'current' })
  assert.deepEqual(entries(current).map(entry => entry.id), ['hep-business-control-client', 'hep-business-runtime'])
  const feedback = render({ identityMode: 'development', feedbackMode: true, materializeRuntimeBundle: true })
  assert.deepEqual(entries(feedback).map(entry => entry.id), ['hep-business-control-client', 'hep-business-runtime', 'hep-business-feedback', 'hep-business-feedback-client'])
  assert.ok(entries(feedback).every(entry => entry.name === '/opt/harness-platform/business/packages/' + entry.id + '/lib/index.js'))
  const mount = yaml.load(feedback.compose).services.dsh.volumes.find(volume => volume.target === '/opt/harness-platform')
  assert.ok(existsSync(join(mount.source, 'business/packages/hep-business-feedback-client/lib/client.js')))
  assert.equal(existsSync(join(mount.source, 'business/feedback/package.json')), false)
  rmSync(join(f.config.pluginRoot, 'business/packages/hep-business-feedback-client/lib/client.js'))
  assert.throws(() => render({ identityMode: 'development', feedbackMode: true }), /缺少已选制品.*feedback-client\/lib\/client\.js/)
  assert.equal(render({ runtimeBundle: feedback.registration.runtime_bundle, identityMode: 'development', feedbackMode: true }).registration.runtime_bundle, feedback.registration.runtime_bundle)
  rmSync(join(f.managed, 'web-profile.seed.patch.yml'))
  const normal = render({ identityMode: 'development', materializeRuntimeBundle: true })
  const normalMount = yaml.load(normal.compose).services.dsh.volumes.find(volume => volume.target === '/opt/harness-platform')
  assert.equal(readlinkSync(join(normalMount.source, 'node_modules')), '/opt/dsh-standalone/dependencies/node_modules')
  assert.equal(existsSync(join(normalMount.source, 'business/mcp-manager.js')), false)
})

test('显式同步来源 MCP 只替换服务连接，预览不写入，过期设置拒绝覆盖', t => {
  const f = fixture(t), seed = join(f.root, 'cordis-source.patch.yml'), settings = join(f.root, 'settings.yml')
  writeFileSync(seed, readFileSync(join(f.managed, 'web-profile.seed.patch.yml')))
  const contract = { asset_root: f.root, native_home: { profile_seed: seed } }
  const rows = [{ id: 'native-model', config: { model: 'retained' } }, { insert: [{ id: 'mcp-session-manager',
    name: 'file:///opt/dsh-managed/mcp-manager/index.mjs', config: { servers: [{ id: 'old', url: 'http://old.invalid' }], groups: ['retained'], timeout: 321 } }] }]
  writeFileSync(settings, yaml.dump(rows))
  const original = readFileSync(settings, 'utf8'), preview = syncSourceMcp(contract, settings)
  assert.deepEqual(preview.previous_server_ids, ['old'])
  assert.deepEqual(preview.server_ids, ['soc'])
  assert.equal(readFileSync(settings, 'utf8'), original)
  writeFileSync(settings, original + '\n')
  assert.throws(() => syncSourceMcp(contract, settings, preview), /运行设置已变化/)
  assert.equal(readFileSync(settings, 'utf8'), original + '\n')
  writeFileSync(settings, original)
  const seedBytes = readFileSync(seed, 'utf8')
  writeFileSync(seed, seedBytes.replace('53101', '53102'))
  assert.throws(() => syncSourceMcp(contract, settings, preview), /来源配置已变化/)
  assert.equal(readFileSync(settings, 'utf8'), original)
  writeFileSync(seed, seedBytes)
  const lock = join(f.root, 'package.json.lock')
  writeFileSync(lock, '已持有的 Profile 写锁')
  assert.throws(() => syncSourceMcp(contract, settings, preview), /Profile 正在写入/)
  assert.equal(readFileSync(settings, 'utf8'), original)
  rmSync(lock)
  const applied = syncSourceMcp(contract, settings, preview)
  assert.equal(applied.applied, true)
  const saved = yaml.load(readFileSync(settings, 'utf8'))
  rows[1].insert[0].config.servers = [{ id: 'soc', url: 'http://host.docker.internal:53101/mcp' }]
  assert.deepEqual(saved, rows)
  const unchanged = syncSourceMcp(contract, settings)
  assert.equal(unchanged.changed, false)
  writeFileSync(seed, yaml.dump([{ insert: [{ ...rows[1].insert[0], config: { servers: [{ id: 'soc' }, { id: 'soc' }] } }] }]))
  const beforeFailure = readFileSync(settings, 'utf8')
  assert.throws(() => syncSourceMcp(contract, settings, unchanged), /重复/)
  assert.equal(readFileSync(settings, 'utf8'), beforeFailure)
})

test('启动配置只读核验，拒绝容器不可达协调器、未构建插件及短密钥', t => {
  const f = fixture(t)
  assert.equal(readBusinessLaunchConfig(f.file).assetRoot, f.config.assetRoot)
  for (const config of [{ ...f.config, coordinatorOrigin: 'http://127.0.0.1:53190' }, { ...f.config, coordinatorOrigin: 'http://host.docker.internal:53190/path' }]) {
    writeFileSync(f.file, JSON.stringify(config)); assert.throws(() => readBusinessLaunchConfig(f.file))
  }
  writeFileSync(f.file, JSON.stringify(f.config)); writeFileSync(f.config.sharedSecretFile, 'short')
  assert.throws(() => readBusinessLaunchConfig(f.file))
})

test('存量绑定可切换签名通道，保留 Compose 和受控 Patch 的其它装配', t => {
  const { config, input } = fixture(t)
  const registrations = [{ id: 'mock-policy', kind: 'accessAuthorization', endpoint: 'http://host.docker.internal:18087/mock/policy' }]
  writeFileSync(join(config.assetRoot, 'config/business-access.json'), JSON.stringify({ schemaVersion: 1, enabled: true,
    gateway: { instances: [], providerRegistrations: registrations } }))
  const target = { ...input, accessMode: 'anonymous', identityMode: 'development' }
  const original = renderBusinessInstance(config, target)
  const rebindInput = { ...target, compose: original.compose, patch: original.patch, previousGeneration: input.runtimeGeneration, generation: 'updated', providerBindings: { accessAuthorization: 'mock-policy' } }
  const changed = rebindBusinessRuntime(config, rebindInput)
  const findRuntime = patch => yaml.load(patch).flatMap(row => row.insert ?? []).find(row => row.id === 'hep-business-runtime').config
  const configOf = findRuntime(changed.patch)
  assert.deepEqual(configOf.binding, { ...original.runtimeConfig.binding, runtimeGeneration: 'updated' })
  assert.equal(configOf.providerBindingRevision, 'updated')
  assert.deepEqual(configOf.access.providerBindings, rebindInput.providerBindings)
  assert.match(changed.providerConfigSha256, /^sha256:[a-f0-9]{64}$/)
  const compareBefore = yaml.load(original.compose), compareAfter = yaml.load(changed.compose)
  assert.equal(compareAfter.services.dsh.volumes.pop().source, config.sharedSecretFile)
  assert.deepEqual(compareBefore, compareAfter)
  const removed = rebindBusinessRuntime(config, { ...rebindInput, compose: changed.compose, patch: changed.patch, previousGeneration: 'updated', generation: 'next', providerBindings: {} })
  assert.equal(removed.previousRevision, 'updated')
  assert.equal(findRuntime(removed.patch).sharedSecretFile, undefined)
  assert.deepEqual(yaml.load(removed.compose), compareBefore)
  assert.throws(() => rebindBusinessRuntime(config, { ...rebindInput, previousGeneration: 'stale' }), /启动合同与登记不一致/)
  assert.throws(() => rebindBusinessRuntime(config, { ...rebindInput, providerBindings: { riskAssessment: 'mock-policy' } }), /提供方绑定无效/)
})

test('已配置控制提供方的共享实例使用签名通道，启动前拒绝过期预览', t => {
  const f = fixture(t)
  writeFileSync(join(f.config.assetRoot, 'config/business-access.json'), JSON.stringify({ schemaVersion: 1, enabled: true,
    gateway: { instances: [], providerRegistrations: [{ id: 'risk-fixture', kind: 'riskAssessment', endpoint: 'http://host.docker.internal:53189/risk' }] } }))
  const input = { ...f.input, accessMode: 'anonymous', identityMode: 'development', providerBindings: { riskAssessment: 'risk-fixture' } }
  const rendered = renderBusinessInstance(f.config, input)
  assert.deepEqual(rendered.runtimeConfig.access.providerBindings, input.providerBindings)
  assert.deepEqual(rendered.registration.provider_bindings, input.providerBindings)
  assert.ok(yaml.load(rendered.compose).services.dsh.volumes.some(volume => volume.source === f.config.sharedSecretFile && volume.read_only))
  assert.throws(() => readBusinessLaunchConfig(f.file, { ...input, expectedProviderConfigSha256: 'sha256:' + 'a'.repeat(64) }), /配置与预览不一致/)
})

test('网关缓存保留业务绑定和开发反馈开关，只对外投影许可字段', () => {
  const control = { origin: 'http://127.0.0.1:53421', runtime_generation: 'test-generation', source_digest: 'sha256:' + 'a'.repeat(64),
    access_mode: 'anonymous', identity_mode: 'development', provider_bindings: { riskAssessment: 'risk-fixture' }, feedback_mode: true,
    internal_data: '不要进入缓存' }
  const record = { name: 'zz-test-projection', agent_id: 'zz-test-projection-agent', business_control: control }
  const projected = projectedRegistration(record)
  assert.equal(projectedRegistration({ ...record, profile: 'sdk' }), null)
  assert.equal(projected.business_control.feedback_mode, true)
  assert.deepEqual(projected.business_control.provider_bindings, control.provider_bindings)
  assert.equal(projected.business_control.internal_data, undefined)
  assert.equal(projectedRegistration({ ...record, business_control: { ...control, identity_mode: 'published' } }).business_control.feedback_mode, undefined)
  assert.equal(projectedRegistration({ ...record, business_control: { ...control, provider_bindings: { unknown: 'invalid' } } }), null)
})

test('开发模式从数据根登记读取，不依赖启动配置副本', t => {
  const f = fixture(t)
  const accessFile = join(f.config.assetRoot, 'config/business-access.json')
  for (const [identityMode, accessMode] of [['development', 'anonymous'], ['development', 'authenticated'], ['published', 'anonymous'], ['published', 'authenticated'], ['development', undefined]]) {
    writeFileSync(accessFile, JSON.stringify({ schemaVersion: 1, enabled: true, gateway: { instances: [
      { agentId: f.input.agentId, instanceId: f.input.name, identityMode, accessMode },
    ] } }))
    const result = JSON.parse(execFileSync(process.execPath, [new URL('./business.ts', import.meta.url).pathname, f.file],
      { input: JSON.stringify({ agentId: f.input.agentId, name: f.input.name }), encoding: 'utf8' }))
    assert.equal(result.development, identityMode === 'development')
    assert.equal(result.accessMode, accessMode === 'anonymous' ? 'anonymous' : 'authenticated')
  }
})

test('首次启动失败后的创建模式快照可恢复，网关登记始终优先且不同模式不能覆盖', t => {
  const f = fixture(t), access = join(f.config.assetRoot, 'config/business-access.json')
  const read = target => JSON.parse(execFileSync(process.execPath, [new URL('./business.ts', import.meta.url).pathname, f.file], { input: JSON.stringify(target), encoding: 'utf8' }))
  for (const identity_mode of ['development', 'published']) for (const access_mode of ['anonymous', 'authenticated']) {
    const target = { agentId: f.input.agentId, name: f.input.name, startupModes: { identity_mode, access_mode } }
    const restored = read(target)
    assert.equal(restored.registered, false)
    assert.equal(restored.identityMode, identity_mode)
    assert.equal(restored.accessMode, access_mode)
    const rendered = renderBusinessInstance(readBusinessLaunchConfig(f.file, target), { ...f.input, identityMode: identity_mode, accessMode: access_mode })
    assert.equal(rendered.registration.access_mode, access_mode)
    assert.equal(rendered.registration.identity_mode, identity_mode)
    assert.throws(() => readBusinessLaunchConfig(f.file, { ...target, identityMode: identity_mode === 'development' ? 'published' : 'development' }), /身份模式无效/)
    assert.throws(() => readBusinessLaunchConfig(f.file, { ...target, accessMode: access_mode === 'anonymous' ? 'authenticated' : 'anonymous' }), /访问方式无效/)
  }
  const target = { agentId: f.input.agentId, name: f.input.name, startupModes: { identity_mode: 'development', access_mode: 'anonymous' } }
  assert.throws(() => readBusinessLaunchConfig(f.file, { ...target, startupModes: { identity_mode: 'development' } }), /创建模式快照无效/)
  writeFileSync(access, JSON.stringify({ schemaVersion: 1, enabled: true, gateway: { instances: [{ agentId: target.agentId, instanceId: target.name, identityMode: 'published', accessMode: 'authenticated' }] } }))
  const authoritative = read(target)
  assert.equal(authoritative.registered, true)
  assert.equal(authoritative.identityMode, 'published')
  assert.equal(authoritative.accessMode, 'authenticated')
  assert.equal(read({ ...target, startupModes: { identity_mode: 'development' } }).identityMode, 'published', '已有网关登记不受旧启动快照缺失字段干扰')
  assert.throws(() => readBusinessLaunchConfig(f.file, { ...target, accessMode: 'anonymous' }), /访问方式无效/)
})

for (const identityMode of ['development', 'published']) test(`原则：无需登录的 ${identityMode} 实例启动和渲染均不需要签名密钥`, t => {
  const f = fixture(t), file = join(f.config.assetRoot, 'config/business-access.json')
  rmSync(f.config.sharedSecretFile)
  delete f.config.sharedSecretFile
  writeFileSync(f.file, JSON.stringify(f.config))
  writeFileSync(file, JSON.stringify({ schemaVersion: 1, enabled: true, gateway: { instances: [
    { agentId: f.input.agentId, instanceId: f.input.name, identityMode, accessMode: 'anonymous' },
    { agentId: 'soc', instanceId: 'requires-login', identityMode: 'published', accessMode: 'authenticated' },
  ] } }))
  const config = readBusinessLaunchConfig(f.file, f.input)
  const rendered = renderBusinessInstance(config, f.input), compose = yaml.load(rendered.compose), patch = yaml.load(rendered.patch)
  const runtime = patch.flatMap(item => item.insert ?? []).find(item => item.id === 'hep-business-runtime')
  assert.equal(runtime.config.sharedSecretFile, undefined)
  assert.equal(runtime.config.access.identityMode, rendered.registration.identity_mode)
  assert.equal(runtime.config.access.accessMode, rendered.registration.access_mode)
  assert.ok(!compose.services.dsh.volumes.some(item => item.target === '/opt/harness-business/shared-secret'))
  assert.equal(rendered.registration.identity_mode, identityMode, '保持实际发布状态')
  assert.equal(rendered.registration.access_mode, 'anonymous')
  assert.throws(() => readBusinessLaunchConfig(f.file, { agentId: 'soc', name: 'requires-login' }), /sharedSecretFile/, '需要登录的发布实例仍须配置签名密钥')
  const access = JSON.parse(readFileSync(file, 'utf8'))
  access.enabled = false
  writeFileSync(file, JSON.stringify(access))
  assert.doesNotThrow(() => renderBusinessInstance(readBusinessLaunchConfig(f.file, f.input), f.input), '关闭业务控制不阻止无需登录的实例启动')
  assert.throws(() => readBusinessLaunchConfig(f.file, { agentId: 'soc', name: 'requires-login' }), /尚未启用/, '关闭接入仍阻止需要登录的实例启动')
})

test('开发实例两种访问方式均无需签名文件和挂载，混合登记仍只核对当前实例', t => {
  const f = fixture(t), file = join(f.config.assetRoot, 'config/business-access.json')
  rmSync(f.config.sharedSecretFile)
  delete f.config.sharedSecretFile
  writeFileSync(f.file, JSON.stringify(f.config))
  for (const accessMode of ['anonymous', 'authenticated']) {
    const instances = [{ agentId: f.input.agentId, instanceId: f.input.name, identityMode: 'development', accessMode },
      { agentId: 'soc', instanceId: 'published', identityMode: 'published' }]
    writeFileSync(file, JSON.stringify({ schemaVersion: 1, enabled: true, gateway: { instances } }))
    const config = readBusinessLaunchConfig(f.file, f.input)
    const rendered = renderBusinessInstance(config, f.input), compose = yaml.load(rendered.compose), patch = yaml.load(rendered.patch)
    assert.ok(!compose.services.dsh.volumes.some(item => item.target === '/opt/harness-business/shared-secret'))
    const runtime = patch.flatMap(item => item.insert ?? []).find(item => item.id === 'hep-business-runtime')
    assert.equal(runtime.config.sharedSecretFile, undefined)
    assert.throws(() => readBusinessLaunchConfig(f.file, { agentId: 'soc', name: 'published' }), /sharedSecretFile/)
    instances[0].identityMode = 'unexpected'
    writeFileSync(file, JSON.stringify({ schemaVersion: 1, enabled: true, gateway: { instances } }))
    assert.throws(() => readBusinessLaunchConfig(f.file, f.input), /身份模式无效/)
  }
})

test('尚未登记的新开发实例在预检和渲染时无需密钥，启动参数不能覆盖已有发布登记', t => {
  const f = fixture(t), access = join(f.config.assetRoot, 'config/business-access.json')
  rmSync(f.config.sharedSecretFile)
  const input = { ...f.input, identityMode: 'development' }
  const config = readBusinessLaunchConfig(f.file, input)
  const result = JSON.parse(execFileSync(process.execPath, [new URL('./business.ts', import.meta.url).pathname, f.file],
    { input: JSON.stringify({ agentId: input.agentId, name: input.name, identityMode: input.identityMode }), encoding: 'utf8' }))
  assert.equal(result.development, true)
  const rendered = renderBusinessInstance(config, input)
  assert.equal(rendered.runtimeConfig.sharedSecretFile, undefined)
  assert.ok(!yaml.load(rendered.compose).services.dsh.volumes.some(item => item.target === '/opt/harness-business/shared-secret'))
  assert.throws(() => readBusinessLaunchConfig(f.file, { ...input, identityMode: 'published' }), /sharedSecretFile/)
  writeFileSync(access, JSON.stringify({ schemaVersion: 1, enabled: true, gateway: { instances: [
    { agentId: input.agentId, instanceId: input.name, identityMode: 'published' },
  ] } }))
  assert.throws(() => readBusinessLaunchConfig(f.file, input), /身份模式无效/)
  assert.throws(() => renderBusinessInstance(config, input), /身份模式无效/)
})

test('业务访问配置中的相对密钥路径按当前数据根解析并用于容器挂载', t => {
  const f = fixture(t)
  const file = join(f.config.assetRoot, 'config/business-access.json')
  const secret = join(f.config.assetRoot, '.hep/state/business-control-mock/gateway-secret.bin')
  mkdirSync(dirname(secret), { recursive: true })
  writeFileSync(secret, 'b'.repeat(48))
  writeFileSync(file, JSON.stringify({ schemaVersion: 1, enabled: true, agents: [],
    gateway: { host: '127.0.0.1', port: 53105, publicOrigin: 'http://host.docker.internal:53105',
      sharedSecretFile: '.hep/state/business-control-mock/gateway-secret.bin', instances: [] } }))
  const config = readBusinessLaunchConfig(file)
  assert.equal(config.assetRoot, f.config.assetRoot)
  assert.equal(config.sharedSecretFile, secret)
  assert.equal(config.coordinatorOrigin, 'http://host.docker.internal:53105')
})

test('运行中同步旧 IP 后，新实例装配使用当前协调器，不改写数据配置', t => {
  const f = fixture(t), file = join(f.config.assetRoot, 'config/business-access.json')
  const saved = JSON.stringify({ schemaVersion: 1, enabled: true, agents: [], gateway: {
    port: 53106, publicOriginMode: 'auto',
    instances: [],
  } })
  writeFileSync(file, saved)
  bindPlatformEntry(f.config.assetRoot, 'http://172.16.138.228:18121/hep/')
  const config = readBusinessLaunchConfig(file, { ...f.input, identityMode: 'development', accessMode: 'anonymous' })
  assert.equal(config.coordinatorOrigin, 'http://172.16.138.228:53106')
  assert.equal(readFileSync(file, 'utf8'), saved)
})

for (const secure of [false, true]) test(`隔离程序的受管启用、登记及 ${secure ? 'HTTPS' : 'HTTP'} 入口沿用平台服务的 PostgreSQL 和投影`, t => {
  const f = fixture(t)
  const authority = join(f.root, 'service'), authorityAlias = join(f.root, 'service-alias'), data = f.config.assetRoot
  const urlFile = join(authority, 'postgres.url')
  mkdirSync(dirname(platformEnvPath(authority)), { recursive: true })
  mkdirSync(join(authority, 'packages/tooling/hep-deploy/platform-support/store'), { recursive: true })
  symlinkSync(authority, authorityAlias, 'dir')
  writeFileSync(platformEnvPath(authority),
    `HEP_INSTANCE_PG_ENABLED=true\nHEP_DATABASE_URL_FILE=${urlFile}\n`)
  const { name, agentId } = f.input
  const basePath = `/agents/${agentId}/instances/${name}/`
  const record = { name, agent_id: agentId, source_id: `business:${agentId}`, asset_root: data, web_base_path: basePath,
    business_control: { source_digest: 'sha256:' + 'a'.repeat(64), runtime_generation: 'fixture-generation',
      access_mode: 'anonymous', identity_mode: 'development', origin: 'http://127.0.0.1:53191',
      ...(secure ? { access_protocol: 'https-only' } : {}), provider_bindings: { riskAssessment: null } } }
  writeFileSync(join(authority, 'packages/tooling/hep-deploy/platform-support/store/instances.mts'), `export async function listInstances(root, url, name) {
    if (${JSON.stringify(data)} !== root || ${JSON.stringify(urlFile)} !== url || ${JSON.stringify(name)} !== name) {
      throw new Error('没有读取平台服务的登记')
    }
    return [{ payload: ${JSON.stringify(record)} }]
  }`)
  writeGatewayProjection(data, [record])
  const state = join(data, '.hep/state/platform-service/state.json')
  mkdirSync(dirname(state), { recursive: true })
  writeFileSync(state, JSON.stringify({ dataRoot: data, programRoot: authority, pid: process.pid,
    birth: processBirth(process.pid), phase: 'running', host: '172.16.138.228', publicUrl: 'http://172.16.138.228:18121/hep/' }))
  const file = join(data, 'config/business-access.json')
  const content = JSON.stringify({ schemaVersion: 1, enabled: true, gateway: { port: 53106, publicOriginMode: 'auto',
    ...(secure ? { https: { ip: '192.0.2.55', issuer: { kind: 'internal' } } } : {}),
    instances: [{ agentId, instanceId: name, accessMode: 'authenticated', identityMode: 'published' }] } })
  writeFileSync(file, content)
  const run = (args, input) => JSON.parse(execFileSync(process.execPath, [new URL('./business.ts', import.meta.url).pathname, ...args],
    { input: input === undefined ? undefined : JSON.stringify(input), encoding: 'utf8',
      env: { ...process.env, HARNESS_PROGRAM_ROOT: new URL('../../../../', import.meta.url).pathname, HARNESS_PLATFORM_SERVICE_ROOT: authorityAlias } }))
  const plugin = new URL('../../../tooling/hep-deploy/platform-support/plugin', import.meta.url).pathname
  const preview = run([file], { agentId, name })
  assert.equal(preview.registered, true)
  assert.equal(preview.identityMode, 'development')
  assert.equal(preview.accessMode, 'anonymous')
  assert.deepEqual(preview.providerBindings, record.business_control.provider_bindings)
  assert.equal(preview.pluginRoot, plugin)
  const rendered = run([file], f.input)
  assert.deepEqual(rendered.runtimeConfig.access, { accessMode: 'anonymous', identityMode: 'development',
    providerBindings: record.business_control.provider_bindings })
  const volumes = yaml.load(rendered.compose).services.dsh.volumes
  assert.ok(volumes.some(volume => volume.source === join(data, '.hep/state/artifacts/managed-runtime', rendered.registration.runtime_bundle) && volume.target === '/opt/harness-platform' && volume.read_only))
  assert.ok(volumes.some(volume => volume.source === dirname(platformEntryProjectionPath(data)) && volume.read_only))
  const entry = secure ? `https://192.0.2.55${basePath}` : `http://172.16.138.228:53106${basePath}`
  assert.equal(rendered.registration.access_protocol ?? 'http', secure ? 'https-only' : 'http')
  assert.deepEqual(run(['--register', data, name]), { url: entry })
  assert.deepEqual(run(['--entry', data, agentId, name]), { url: entry, accessMode: 'anonymous' })
  assert.equal(readFileSync(file, 'utf8'), content)
})

test('网页入口保留登记错误并隐藏配置解析细节', t => {
  const f = fixture(t), file = join(f.config.assetRoot, 'config/business-access.json')
  const state = join(f.root, 'instances'), directory = join(state, f.input.name)
  mkdirSync(directory, { recursive: true })
  const selected = { agentId: f.input.agentId, instanceId: f.input.name, sourceDigest: f.input.sourceDigest, accessMode: 'anonymous' }
  const basePath = `/agents/${selected.agentId}/instances/${selected.instanceId}/`
  writeFileSync(join(directory, 'instance.json'), JSON.stringify({ asset_root: f.config.assetRoot, agent_id: selected.agentId, source_id: `business:${selected.agentId}`,
    web_base_path: basePath, business_control: { runtime_generation: 'generation-test', source_digest: f.input.sourceDigest, origin: 'http://127.0.0.1:53191' } }))
  const run = () => spawnSync(process.execPath, [new URL('./business.ts', import.meta.url).pathname,
    '--entry', f.config.assetRoot, selected.agentId, selected.instanceId], {
    encoding: 'utf8', env: { ...process.env, HARNESS_INSTANCE_STATE_ROOT: state },
  })
  const access = { enabled: true, gateway: { publicOrigin: 'http://business.localhost:53190', instances: [selected] } }
  writeFileSync(file, JSON.stringify(access))
  const success = run()
  assert.equal(success.status, 0, success.stderr)
  assert.deepEqual(JSON.parse(success.stdout), { url: `http://business.localhost:53190${basePath}`, accessMode: 'anonymous' })
  for (const [instances, reason] of [
    [[], '实例未向业务网关开放'],
    [[{ ...selected, sourceDigest: 'sha256:other' }], '业务实例来源与网关登记不一致'],
  ]) {
    writeFileSync(file, JSON.stringify({ ...access, gateway: { ...access.gateway, instances } }))
    const failed = run()
    assert.equal(failed.status, 1)
    assert.ok(failed.stderr.includes(`BUSINESS_STARTUP_ERROR:${reason}`))
  }
  writeFileSync(file, '{"private-secret-value":')
  const malformed = run()
  assert.equal(malformed.status, 1)
  assert.ok(malformed.stderr.includes('BUSINESS_STARTUP_ERROR:业务网页入口配置或实例登记读取失败'))
  assert.ok(!malformed.stderr.includes('private-secret-value'))
})

test('受管渲染将平台与旧原生入口的同槽位声明转为相同网关配置', t => {
  const f = fixture(t), render = () => renderBusinessInstance(readBusinessLaunchConfig(f.file), f.input)
  const seed = join(f.managed, 'web-profile.seed.patch.yml')
  const rows = yaml.load(readFileSync(seed, 'utf8'))
  const config = rows[0].insert[0].config
  config.servers = [
    { id: 'weather', serverName: 'forecast', url: 'http://127.0.0.1:53190/hep/mcp/servers/weather/v2',
      headers: [{ name: 'Authorization', value: 'Bearer fixture-only' }], tools: { mode: 'selected', names: ['forecast'] } },
    { id: 'more-weather', serverName: '', url: 'http://127.0.0.1:53190/hep/mcp/servers/more-weather/v2' },
  ]
  config.groups = [{ id: 'weather-summary', members: [{ serverId: 'weather', names: ['forecast'], resourceUris: ['weather:/forecast'] }] }]
  writeFileSync(seed, yaml.dump(rows))
  const legacy = render()
  const shared = yaml.dump(rows).replace('file:///opt/dsh-managed/mcp-manager/index.mjs', 'file:///opt/harness-native-mcp/index.mjs')
  writeFileSync(seed, shared)
  const current = render()
  assert.deepEqual(current, legacy)
  const manager = yaml.load(current.patch).flatMap(row => row.insert ?? []).find(row => row.id === 'business-mcp-manager')
  assert.deepEqual(manager.config.servers, [
    { id: 'weather', serverName: 'forecast', tools: { mode: 'selected', names: ['forecast'] } },
    { id: 'more-weather', tools: { mode: 'all', names: [] } },
  ])
  assert.deepEqual(manager.config.groups, config.groups)
  writeFileSync(seed, shared.replace('mcp-session-manager', 'unrelated-slot'))
  assert.throws(render, /MCP manager 声明冲突或配置无效/)
})

test('只有个性化设置的实例 HOME 仍装配来源声明的业务 MCP manager', t => {
  const f = fixture(t), runtimeSettings = join(f.root, 'cordis.patch.yml')
  const settings = yaml.dump([{ id: 'typert-gateway', config: { websocketHeartbeatIntervalMs: 5000 } }])
  writeFileSync(runtimeSettings, settings)
  const render = () => yaml.load(renderBusinessInstance(f.config, { ...f.input, runtimeSettings }).patch)
  const manager = () => render().flatMap(row => row.insert ?? []).find(row => row.id === 'business-mcp-manager')
  assert.equal(manager().config.servers[0].id, 'soc')
  assert.equal(readFileSync(runtimeSettings, 'utf8'), settings)

  const override = { id: 'mcp-session-manager', name: 'file:///opt/harness-native-mcp/index.mjs', config: { servers: [] } }
  writeFileSync(runtimeSettings, yaml.dump([{ insert: [override] }]))
  assert.deepEqual(manager().config.servers, [])
})

test('业务渲染改独立bridge和回环映射，标准镜像及MCP配置保持，所有代码与策略只读装载', t => {
  const f = fixture(t), result = renderBusinessInstance(readBusinessLaunchConfig(f.file), f.input), compose = yaml.load(result.compose), patch = yaml.load(result.patch)
  assert.equal(compose.services.dsh.image, 'standard-image')
  assert.equal(compose.services['home-init'].network_mode, 'none')
  assert.equal(compose.services.dsh.network_mode, undefined)
  assert.deepEqual(compose.services.dsh.ports, ['127.0.0.1:53191:53191'])
  assert.deepEqual(compose.services.dsh.networks, ['business'])
  assert.deepEqual(compose.services.dsh.environment.filter(value => value.startsWith('DSH_HEP_WEB_BASE_PATH=') || value.startsWith('HARNESS_BUSINESS_')),
    ['DSH_HEP_WEB_BASE_PATH=/agents/soc/instances/business-test/'])
  assert.equal(compose.services.dsh.command[compose.services.dsh.command.indexOf('--host') + 1], '127.0.0.1')
  assert.equal(patch.find(item => item.id === 'webserver').config.host, '0.0.0.0')
  assert.equal(patch.find(item => item.id === 'web-runtime').config.publicUrl, 'http://host.docker.internal:53190/agents/soc/instances/business-test/')
  assert.ok(compose.services.dsh.volumes.every(item => item.read_only))
  assert.ok(patch.some(item => item.id === 'mcp-session-manager' && item.disabled))
  assert.ok(!patch.some(item => item.id === 'schedule' && item.disabled), '自动化任务按当前需求开放')
  assert.ok(!patch.some(item => item.id?.startsWith('tool-')), '启动器不得额外停用来源中的原生工具')
  const manager = patch.flatMap(item => item.insert ?? []).find(item => item.id === 'business-mcp-manager')
  assert.deepEqual(manager.config.servers[0], { id: 'soc', tools: { mode: 'all', names: [] } })
  assert.deepEqual(manager.inject, ['businessRuntime'])
  const runtime = patch.flatMap(item => item.insert ?? []).find(item => item.id === 'hep-business-runtime')
  assert.equal(runtime.name, '/opt/harness-platform/business/packages/hep-business-runtime/lib/index.js')
  assert.equal(manager.name, '/opt/harness-platform/business/mcp-manager.js')
  assert.equal(runtime.config.stateRoot, '/var/lib/dsh/business-control-state')
  assert.equal(runtime.config.assetRoot, '/opt/harness-business-assets')
  assert.equal(runtime.config.basePath, '/agents/soc/instances/business-test/')
  assert.equal(result.registration.runtime_generation, 'generation-test')
  assert.equal(result.registration.scheduling_supported, true)
  assert.equal(result.registration.origin, 'http://127.0.0.1:53191')
  assert.ok(!result.patch.includes('a'.repeat(32)))
  assert.ok(!compose.services.dsh.volumes.some(item => item.source === f.config.assetRoot || item.target === '/opt/harness-business-assets'))
  assert.ok(compose.services.dsh.volumes.some(item => item.source === join(f.config.assetRoot, 'config') && item.target === '/opt/harness-business-assets/config' && item.read_only))
  assert.ok(compose.services.dsh.volumes.some(item => item.source === dirname(mcpRuntimeCatalogPath(f.config.assetRoot))
    && item.target === dirname(mcpRuntimeCatalogPath('/opt/harness-business-assets')) && item.read_only))
  assert.ok(!compose.services.dsh.volumes.some(item => /\/(?:agents|evolution|credentials)$/.test(item.source)))
})

test('MCP 来源只有旧平台配置和凭据时提示先生成运行投影', t => {
  const f = fixture(t), root = f.config.assetRoot
  const projection = mcpRuntimeCatalogPath(root)
  const prepared = readFileSync(projection)
  rmSync(projection)
  const credential = legacyFixtureCredential(root)
  mkdirSync(dirname(credential), { recursive: true })
  writeFileSync(credential, JSON.stringify({ schemaVersion: 1, sharedToken: 'fixture-token', servers: {} }))
  writeFileSync(join(root, 'config/mcp-manager.json'), JSON.stringify({ schemaVersion: 1, servers: [], groups: [] }))
  assert.throws(() => renderBusinessInstance(f.config, f.input), /MCP 运行投影.*平台 prepare/)
  writeFileSync(projection, prepared)
  writeFileSync(join(root, 'config/mcp-manager.json'), 'retired config')
  const mounted = yaml.load(renderBusinessInstance(f.config, f.input).compose).services.dsh.volumes.map(item => item.source)
  assert.ok(mounted.includes(dirname(projection)))
  assert.ok(!mounted.includes(join(root, 'config')) && !mounted.includes(dirname(credential)))
})

test('单文件 MCP 配置只按目录挂载业务所需投影，Patch 保留选择和组身份', t => {
  const f = fixture(t), root = f.config.assetRoot
  writeFileSync(join(root, 'config/sites.json'), '{"platform":"/tools/hep/"}')
  const scope = platformMcpConfigurationScope(root)
  const main = scope.configFile()
  mkdirSync(dirname(main), { recursive: true })
  const projection = mcpRuntimeCatalogPath(root)
  const tools = { mode: 'selected', names: ['lookup'] }
  writeFileSync(main, JSON.stringify({ schemaVersion: 2, publicationAuth: { bearerToken: 'fixture-token' },
    servers: [{ id: 'soc', enabled: true, specUrl: 'https://upstream.invalid/spec.json',
      auth: { type: 'header', name: 'X-API-Key', value: 'fixture-key' }, tools }], groups: [] }))
  new McpConfigStore(scope, () => {}).prepareRuntimeCatalog()
  const seed = join(f.managed, 'web-profile.seed.patch.yml')
  writeFileSync(seed, yaml.dump([{ id: 'mcp-session-manager', name: '/opt/dsh-managed/mcp-manager/index.mjs', config: {
    servers: [{ id: 'soc', enabled: true, specUrl: 'https://old.invalid/spec.json', apiKey: 'old-key', tools },
      { id: 'published', url: '/mcp/groups/published/v2', tools },
      { id: 'legacy', url: 'http://old.invalid/mcp/groups/legacy/v2', tools }],
    groups: [],
  } }]))
  bindPlatformEntry(root, 'http://host.docker.internal:53190/tools/hep/')
  const rendered = renderBusinessInstance(f.config, f.input)
  const compose = yaml.load(rendered.compose)
  const patch = yaml.load(rendered.patch).flatMap(item => item.insert ?? [])
  const [source, group, legacy] = patch.find(item => item.id === 'business-mcp-manager').config.servers
  assert.deepEqual(source, { id: 'soc', enabled: true, tools })
  assert.equal(group.url, 'http://host.docker.internal:53190/tools/hep/mcp/groups/published/v2')
  assert.equal(legacy.url, 'http://host.docker.internal:53190/tools/hep/mcp/groups/legacy/v2')
  assert.ok(!rendered.patch.includes('old-key') && !rendered.patch.includes('old.invalid') && !rendered.patch.includes('fixture-token'))
  const mounted = compose.services.dsh.volumes.map(item => item.source)
  assert.ok(mounted.includes(dirname(projection)))
  assert.deepEqual(compose.services.dsh.volumes.find(item => item.source === dirname(platformEntryProjectionPath(root))),
    { type: 'bind', source: dirname(platformEntryProjectionPath(root)),
      target: '/opt/harness-business-assets/.hep/state/platform-service/public', read_only: true, bind: { create_host_path: false } })
  assert.ok(!mounted.includes(main) && !mounted.includes(dirname(main)) && !mounted.includes(dirname(legacyFixtureCredential(root))))
  assert.ok(!readFileSync(projection, 'utf8').includes('fixture-key'))
})

test('业务公开根使用网关来源和实例子路径，不暴露容器监听地址', t => {
  const f = fixture(t)
  const config = { ...f.config, coordinatorOrigin: 'http://192.0.2.20:53105' }
  const input = { ...f.input, name: 'inspection-code-only', agentId: 'zz-test-code-only-agent' }
  const patch = yaml.load(renderBusinessInstance(config, input).patch)
  const publicUrl = patch.find(item => item.id === 'web-runtime').config.publicUrl
  assert.equal(publicUrl, 'http://192.0.2.20:53105/agents/zz-test-code-only-agent/instances/inspection-code-only/')
  assert.equal(new URL('api/task-examples/artifact', publicUrl).href,
    'http://192.0.2.20:53105/agents/zz-test-code-only-agent/instances/inspection-code-only/api/task-examples/artifact')
})

test('免认证来源不会被转为业务实例', t => {
  const f = fixture(t)
  const compose = yaml.load(f.input.compose)
  compose.services.dsh.command.push('/opt/dsh-adapter/verification-home-controls/web-unsafe-no-auth.patch.yml')
  assert.throws(() => renderBusinessInstance(f.config, { ...f.input, compose: yaml.dump(compose) }))
})

test('业务bridge保留宿主别名及既有映射，不重复通用启动器的host-gateway条目', t => {
  const f = fixture(t), compose = yaml.load(f.input.compose)
  compose.services.dsh.extra_hosts = ['host.docker.internal:host-gateway', 'mock.internal:192.0.2.10']
  const result = renderBusinessInstance(f.config, { ...f.input, compose: yaml.dump(compose) })
  const service = yaml.load(result.compose).services.dsh
  assert.deepEqual(service.extra_hosts, ['host.docker.internal:host-gateway', 'mock.internal:192.0.2.10'])
  assert.equal(service.network_mode, undefined)
  assert.deepEqual(service.networks, ['business'])
})

test('开发来源无 MCP seed 或 manager 时沿用 DSH 原生来源装载', t => {
  const f = fixture(t), seed = join(f.managed, 'web-profile.seed.patch.yml')
  rmSync(seed)
  rmSync(mcpRuntimeCatalogPath(f.config.assetRoot))
  for (const source of ['absent', 'native-only']) {
    if (source === 'native-only') writeFileSync(seed, yaml.dump([{ insert: [{ id: 'native-example', name: '/opt/dsh-managed/native-example.mjs' }] }]))
    const result = renderBusinessInstance(readBusinessLaunchConfig(f.file), f.input)
    const compose = yaml.load(result.compose), patch = yaml.load(result.patch)
    assert.ok(compose.services.dsh.command.includes('managed.patch.yml'))
    assert.ok(patch.flatMap(item => item.insert ?? []).some(item => item.id === 'hep-business-runtime'))
    assert.ok(!patch.some(item => item.id === 'mcp-session-manager' || item.id === 'mcp-manager'))
    assert.ok(!patch.flatMap(item => item.insert ?? []).some(item => item.id === 'business-mcp-manager'))
    assert.ok(!compose.services.dsh.volumes.some(item => item.source === dirname(mcpRuntimeCatalogPath(f.config.assetRoot))))
  }
})

test('显式 MCP manager 来源冲突或配置无效时拒绝接管', t => {
  const f = fixture(t)
  writeFileSync(join(f.managed, 'web-profile.seed.patch.yml'), '[]')
  assert.doesNotThrow(() => renderBusinessInstance(f.config, f.input))
  for (const rows of [
    [{ insert: [{ id: 'mcp-session-manager', name: 'file:///opt/dsh-managed/mcp-manager/index.mjs' },
      { id: 'mcp-session-manager', name: 'file:///opt/dsh-managed/mcp-manager/index.mjs', config: {} }] }],
    [{ insert: [{ id: 'mcp-session-manager', name: 'unexpected.mjs', config: {} }] }],
    [{ insert: [{ id: 'mcp-session-manager', name: 'file:///opt/dsh-managed/mcp-manager/index.mjs', config: null }] }],
    [{ id: 'mcp-session-manager', name: 'unexpected.mjs', config: {} }],
  ]) {
    writeFileSync(join(f.managed, 'web-profile.seed.patch.yml'), yaml.dump(rows))
    assert.throws(() => renderBusinessInstance(f.config, f.input), /业务来源 MCP manager 声明冲突或配置无效/)
  }
})

test('受控业务入口拒绝不符合 Web 路径合同的 Agent 或实例 ID', t => {
  const f = fixture(t)
  for (const invalid of ['1soc', 'soc--other', 'soc/other']) {
    assert.throws(() => renderBusinessInstance(f.config, { ...f.input, agentId: invalid }), /业务实例登记参数无效/)
    assert.throws(() => renderBusinessInstance(f.config, { ...f.input, name: invalid }), /业务实例登记参数无效/)
  }
})

test('资产身份按内容固定，安装缓存不成为另一份可编辑资产', t => {
  const f = fixture(t), paths = { managed: f.managed }
  const first = businessSourceDigest(paths)
  mkdirSync(join(f.managed, 'node_modules')); writeFileSync(join(f.managed, 'node_modules/cache'), 'temporary')
  assert.equal(businessSourceDigest(paths), first)
  writeFileSync(join(f.managed, 'package-lock.json'), '{}')
  assert.notEqual(businessSourceDigest(paths), first)
  const seed = join(f.managed, 'web-profile.seed.patch.yml'), original = readFileSync(seed)
  renderBusinessInstance(f.config, f.input)
  assert.deepEqual(readFileSync(seed), original)
})

test('业务实例从固定 Candidate 声明装载本地工具与定时研判路由', t => {
  const f = fixture(t), matrix = join(f.managed, 'role-tool-matrix.yaml')
  writeFileSync(matrix, `schema_version: "2.0"
runtime_capabilities:
  local_tools:
    - skill
    - analyze_threat_incident
    - analyze_pending_threat_incidents
    - delegate_threat_analysis
    - delegate_fault_analysis
  local_model_routes:
    - provider: threat-analysis-automation
      model: scheduled-batch
    - provider: threat-analysis-delivery
      model: fixed-summary
    - provider: security-operation-delivery
      model: fixed-operation-result
`)
  const before = businessSourceDigest({ managed: f.managed })
  const rendered = renderBusinessInstance(f.config, { ...f.input, sourcePaths: { managed: f.managed } })
  const runtime = yaml.load(rendered.patch).flatMap(item => item.insert ?? []).find(item => item.id === 'hep-business-runtime')
  assert.deepEqual(runtime.config.localTools, ['skill', 'analyze_threat_incident', 'analyze_pending_threat_incidents', 'delegate_threat_analysis', 'delegate_fault_analysis'])
  assert.deepEqual(rendered.localModelRoutes, [{ provider: 'threat-analysis-automation', model: 'scheduled-batch' }, { provider: 'threat-analysis-delivery', model: 'fixed-summary' },
    { provider: 'security-operation-delivery', model: 'fixed-operation-result' }])
  writeFileSync(matrix, readFileSync(matrix, 'utf8') + '# revised\n')
  assert.notEqual(businessSourceDigest({ managed: f.managed }), before)
  writeFileSync(matrix, `runtime_capabilities:\n  local_tools: [skill, skill]\n  local_model_routes: []\n`)
  assert.throws(() => renderBusinessInstance(f.config, f.input), /业务本地能力声明无效/)
})

test('本地适配器声明保留绝对模型ID，provider与非法字符仍按既有边界校验', t => {
  const f = fixture(t), matrix = join(f.managed, 'role-tool-matrix.yaml')
  const route = { provider: 'transformers-serve', model: '/root/autodl-tmp/hep-medium-security/models/Qwen3.5-2B' }
  const declare = routes => writeFileSync(matrix, yaml.dump({ runtime_capabilities: { local_tools: ['read_security_ops_context'], local_model_routes: routes } }))
  declare([{ provider: 'harness-workflow', model: 'hybrid-v1' }, route])
  const originalConfig = readFileSync(f.file)
  const rendered = renderBusinessInstance(f.config, { ...f.input, sourcePaths: { managed: f.managed } })
  assert.deepEqual(rendered.localModelRoutes, [{ provider: 'harness-workflow', model: 'hybrid-v1' }, route])
  assert.deepEqual(readFileSync(f.file), originalConfig, '本地适配器装配不改平台启动配置')
  for (const invalid of [
    { ...route, provider: '/transformers-serve' },
    { ...route, provider: 'transformers serve' },
    { ...route, model: '/root/models/Qwen 3.5-2B' },
    { ...route, model: '/root/models/Qwen3.5-2B?revision=main' },
  ]) {
    declare([invalid])
    assert.throws(() => renderBusinessInstance(f.config, { ...f.input, sourcePaths: { managed: f.managed } }), /业务本地能力声明无效/)
  }
})


test('固定来源中的平台分组连接随部署入口装配，不改写资产或外部地址', t => {
  const f = fixture(t), file = join(f.managed, 'agent.patch.yml')
  bindPlatformEntry(f.config.assetRoot, 'http://current.example/hep/')
  const entries = [{ insert: [{ id: 'analysis', config: { connections: { runtimeGroup: {
    id: 'analysis-group', url: 'http://old.example/hep/mcp/groups/analysis-group/v2' } }, external: 'http://external.example/mcp' } }] }]
  writeFileSync(file, yaml.dump(entries).replace(/^(\s*)external: /m, (_, indent) => `${indent}watch: !!js process.env.DSH_HARNESS_MODE === 'authoring'\n${indent}external: `))
  const original = readFileSync(file, 'utf8')
  const result = renderBusinessInstance(f.config, { ...f.input, managedPatch: file })
  const patch = yaml.load(result.patch, { schema: yaml.DEFAULT_SCHEMA.extend(new yaml.Type('tag:yaml.org,2002:js', { kind: 'scalar', construct: value => value })) }).find(item => item.id === 'analysis')
  assert.equal(patch.config.connections.runtimeGroup.url, 'http://current.example/hep/mcp/groups/analysis-group/v2')
  assert.equal(patch.config.external, 'http://external.example/mcp')
  assert.equal(patch.config.watch, "process.env.DSH_HARNESS_MODE === 'authoring'")
  assert.match(result.patch, /!!js/)
  assert.equal(readFileSync(file, 'utf8'), original)
})

// 只装配声明引用；没有业务组硬编码，也不连接fixture以外来源。
test('旧运行设置保留其它组，来源新增的显式组引用仍传给实际provider', t => {
  const f = fixture(t), source = join(f.managed, 'web-profile.seed.patch.yml')
  const rows = yaml.load(readFileSync(source, 'utf8'))
  const dependency = { id: 'declared-group', members: [{ serverId: 'referenced-source', names: ['allowed-operation'], resourceUris: [], resourceTemplates: ['fixture://task/{taskId}'] }] }
  rows[0].insert[0].config.groups = [dependency]
  writeFileSync(source, yaml.dump(rows))
  const settings = join(f.root, 'settings.yml'), retained = { id: 'retained-group', members: [{ serverId: 'soc', names: ['old-operation'] }] }
  const old = structuredClone(rows); old[0].insert[0].config.groups = [retained]
  writeFileSync(settings, yaml.dump(old))
  const sourceBefore = readFileSync(source), settingsBefore = readFileSync(settings)
  const rendered = renderBusinessInstance(f.config, { ...f.input, runtimeSettings: settings })
  const manager = yaml.load(rendered.patch).flatMap(item => item.insert ?? []).find(item => item.id === 'business-mcp-manager')
  assert.deepEqual(manager.config.groups, [retained, dependency])
  assert.deepEqual(manager.config.servers, [{ id: 'soc', tools: { mode: 'all', names: [] } }], '成员引用不被转为所有角色的底层客户端')
  assert.deepEqual(readFileSync(source), sourceBefore)
  assert.deepEqual(readFileSync(settings), settingsBefore)
  assert.equal(JSON.stringify(manager.config).includes('fixture-token'), false)
  old[0].insert[0].config.groups.push({ ...dependency, members: [{ serverId: 'soc', names: ['retained-operation'] }] })
  writeFileSync(settings, yaml.dump(old))
  const sameId = yaml.load(renderBusinessInstance(f.config, { ...f.input, runtimeSettings: settings }).patch).flatMap(item => item.insert ?? []).find(item => item.id === 'business-mcp-manager')
  assert.deepEqual(sameId.config.groups, old[0].insert[0].config.groups, '不静默覆盖运行设置中已有同ID选择')
})

test('存量业务实例装配当前发布的来源分组，剔除已下线的旧连接', t => {
  const f = fixture(t), source = join(f.managed, 'web-profile.seed.patch.yml')
  bindPlatformEntry(f.config.assetRoot, 'http://current.example/hep/')
  const rows = yaml.load(readFileSync(source, 'utf8'))
  const selected = { mode: 'selected', names: ['prepare_threat_evidence', 'submit_threat_judgement'] }
  const currentGroup = { id: 'threat-compositions', url: '/mcp/groups/threat-compositions/v2', tools: selected }
  const direct = { id: 'soc', serverName: 'personal-soc', url: 'http://external.example/mcp' }
  rows[0].insert[0].config.servers.push(currentGroup)
  writeFileSync(source, yaml.dump(rows))
  const settings = join(f.root, 'settings.yml')
  const old = structuredClone(rows)
  const previous = { id: 'threat-analysis-runtime', url: 'http://old.example/hep/mcp/groups/threat-analysis-runtime/v2' }
  const other = { id: 'personal-group', url: '/mcp/groups/personal-group/v2' }
  old[0].insert[0].config.servers = [previous, other, direct]
  const saved = yaml.dump(old)
  writeFileSync(settings, saved)
  const projection = mcpRuntimeCatalogPath(f.config.assetRoot)
  const catalog = JSON.parse(readFileSync(projection, 'utf8'))
  catalog.groups = [currentGroup, other].map(({ id }) => ({ id, members: [] }))
  writeFileSync(projection, JSON.stringify(catalog))
  const renderServers = () => yaml.load(renderBusinessInstance(f.config, { ...f.input, runtimeSettings: settings }).patch)
    .flatMap(row => row.insert ?? []).find(row => row.id === 'business-mcp-manager').config.servers
  const servers = renderServers()
  assert.deepEqual(servers.map(({ id }) => id), ['personal-group', 'soc', 'threat-compositions'])
  assert.equal(servers[0].url, 'http://current.example/hep/mcp/groups/personal-group/v2')
  assert.equal(servers[1].serverName, direct.serverName)
  assert.deepEqual(servers[2], { ...currentGroup, url: 'http://current.example/hep/mcp/groups/threat-compositions/v2' })
  assert.equal(readFileSync(settings, 'utf8'), saved)
  old[0].insert[0].config.servers.push({ ...currentGroup, enabled: false })
  writeFileSync(settings, yaml.dump(old))
  assert.equal(renderServers().find(server => server.id === currentGroup.id).enabled, false)
})

test('受管实例只迁移已显式选择且全部操作均已登记为读取的分组', t => {
  const f = fixture(t), source = join(f.managed, 'web-profile.seed.patch.yml')
  bindPlatformEntry(f.config.assetRoot, 'http://current.example/hep/')
  const names = ['pilot-read', 'ordinary-read', 'mixed-writes', 'with-resources', 'raw-consumer']
  const rows = yaml.load(readFileSync(source, 'utf8'))
  rows[0].insert[0].config.servers = names.map(id => ({ id, url: `/mcp/groups/${id}/v2`, nativeBusiness: id !== 'ordinary-read' }))
  writeFileSync(source, yaml.dump(rows))
  writeFileSync(join(f.config.pluginRoot, 'business/packages/hep-business-runtime/package.json'), JSON.stringify({ hepNativeBusinessMcp: 1 }))
  const projection = mcpRuntimeCatalogPath(f.config.assetRoot)
  const catalog = JSON.parse(readFileSync(projection, 'utf8'))
  catalog.groups = names.map(id => ({ id, members: [{ serverId: 'soc', names: id === 'mixed-writes' ? ['list', 'update'] : ['list'],
    ...(id === 'with-resources' ? { resourceUris: ['fixture://file'] } : {}) }] }))
  writeFileSync(projection, JSON.stringify(catalog))
  writeFileSync(join(f.config.assetRoot, 'config/business-access.json'), JSON.stringify({ schemaVersion: 1, enabled: true,
    operations: [{ serverId: 'soc', operationId: 'list', target: 'fixture://notes', method: 'TOOLS/CALL', kind: 'read' },
      { serverId: 'soc', operationId: 'update', target: 'fixture://notes', method: 'TOOLS/CALL', kind: 'write' }] }))
  const managedPatch = join(f.managed, 'cordis.patch.yml')
  writeFileSync(managedPatch, yaml.dump([{ id: 'notes-reader', config: { endpoint: 'http://old.example/mcp/groups/raw-consumer/v2' } }]))
  const entries = yaml.load(renderBusinessInstance(f.config, { ...f.input, managedPatch,
    accessMode: 'authenticated', identityMode: 'published' }).patch).flatMap(row => row.insert ?? [])
  const runtime = entries.find(row => row.id === 'hep-business-runtime')
  const legacy = entries.find(row => row.id === 'business-mcp-manager')
  assert.deepEqual(runtime.config.nativeMcpGroupIds, ['pilot-read'])
  assert.deepEqual(legacy.config.servers.map(row => row.id), names.slice(1))
})

test('内部协调器与两种浏览器入口独立，登记、恢复和预览禁止切换协议', t => {
  const { config, input } = fixture(t)
  const file = join(config.assetRoot, 'config/business-access.json')
  const gateway = { publicOrigin: 'http://192.0.2.20:53105', coordinatorOrigin: 'http://host.docker.internal:53105',
    sharedSecretFile: config.sharedSecretFile, instances: [], https: { ip: '2001:db8::1', listenPort: 5443, publicPort: 443, issuer: { kind: 'internal' } } }
  const save = () => writeFileSync(file, JSON.stringify({ schemaVersion: 1, enabled: true, gateway }))
  save()
  for (const [protocol, origin] of [['http', gateway.publicOrigin], ['https-only', 'https://[2001:db8::1]']]) {
    const launch = readBusinessLaunchConfig(file, { ...input, accessProtocol: protocol })
    assert.equal(launch.coordinatorOrigin, gateway.coordinatorOrigin)
    const rendered = renderBusinessInstance({ ...launch, pluginRoot: config.pluginRoot }, { ...input, accessProtocol: protocol })
    assert.equal(rendered.runtimeConfig.coordinatorOrigin, gateway.coordinatorOrigin)
    assert.equal(rendered.registration.access_protocol, protocol)
    const web = yaml.load(rendered.patch).find(item => item.id === 'web-runtime')
    assert.equal(web.config.publicUrl, origin + '/agents/soc/instances/business-test/')
  }
  gateway.instances.push({ agentId: input.agentId, instanceId: input.name, accessProtocol: 'https-only' })
  save()
  assert.equal(renderBusinessInstance(config, input).registration.access_protocol, 'https-only')
  assert.throws(() => renderBusinessInstance(config, { ...input, accessProtocol: 'http' }), /不能切换访问协议/)
  assert.throws(() => renderBusinessInstance(config, { ...input, startupModes: { access_protocol: 'http' } }), /访问协议不一致/)
  delete gateway.instances[0].accessProtocol
  save()
  assert.equal(renderBusinessInstance(config, input).registration.access_protocol, 'http')
  assert.throws(() => renderBusinessInstance(config, { ...input, accessProtocol: 'https-only' }), /不能切换访问协议/)
})
