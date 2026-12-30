import assert from 'node:assert/strict'
import test from 'node:test'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, readFileSync, readlinkSync, writeFileSync, rmSync, existsSync, realpathSync, renameSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dump, load, FAILSAFE_SCHEMA, Type } from 'js-yaml'
import { standaloneBootstrap } from './fixtures/standalone-bootstrap.mjs'
import { readStandaloneConfig, validateStandaloneConfig, writeStandaloneConfig } from '../../../../../runtime/hep-business-runtime/adapter/standalone/config.mts'
process.env.HARNESS_DSH_ENTRY ??= '/opt/dsh/npm/lib/node_modules/@deepseek-ai/dsh/package.json'
const { initializeStandalone, configureStandalone, configureMcpConnection, projectManagedPatch, prepareStandaloneSdk } = standaloneBootstrap

test('独立 Profile 排除平台与托管插件的正式入口和历史别名，保留业务插件', () => {
  const retained = [
    { id: 'native-mcp-client', name: '@deepseek-ai/dsh-mcp-client', config: { enabled: true } },
    { id: 'custom-runtime', name: '@business-team/hep-business-runtime' },
    { id: 'custom-feedback', name: '@business-team/business-feedback/runtime' },
    { id: 'custom-local', name: '/opt/dsh-managed/hep-policy-http-compat.mjs' },
  ]
  const omitted = [
    { id: 'hep-web', disabled: false },
    { id: 'renamed-host-mcp', name: '@harness-engineering-platform/hep-mcp' },
    { id: 'renamed-business-control', name: '@harness-engineering-platform/hep-business-control-client/dsh-adapter' },
    { id: 'renamed-business-feedback', name: '@harness-engineering-platform/business-feedback/runtime' },
    { id: 'old-business-host-package', name: '@harness-engineering-platform/business-host/runtime' },
    { id: 'old-business-control-package', name: '@harness-engineering-platform/business-control/dsh-adapter' },
    { id: 'old-business-host-file', name: 'business/host/dist/runtime.js' },
    { id: 'old-business-control-file', name: '/opt/archive/business/control/dist/dsh-adapter.js' },
    { id: 'old-business-feedback-file', name: 'file:///opt/Program%20Bundle/business/feedback/dist/runtime.js' },
    { id: 'renamed-feedback-client', name: 'file:///opt/Program%20Bundle/packages/client/hep-business-feedback-client/lib/index.js' },
    { id: 'renamed-managed-runtime', name: 'business/packages/hep-business-runtime/lib/index.js' },
    { id: 'hep-assessment-local', disabled: false },
    { id: 'legacy-provider', name: '@harness-engineering-platform/hep-policy-http' },
    { id: 'renamed-debug-mcp', name: 'file:///opt/harness-native-mcp/index.mjs' },
  ]
  assert.deepEqual(projectManagedPatch(dump([{ insert: [...omitted, ...retained] }])), [{ insert: retained }])
  assert.deepEqual(projectManagedPatch(dump([{ insert: omitted }])), [])
})

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'standalone-runtime-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const root = join(directory, 'bundle'), home = join(directory, 'home'), installation = join(directory, 'image-cli')
  mkdirSync(join(root, 'config-seed'), { recursive: true })
  mkdirSync(join(root, 'assets/managed'), { recursive: true })
  mkdirSync(join(root, 'runtime'), { recursive: true })
  writeFileSync(join(root, 'runtime/package.json'), JSON.stringify({ type: 'module' }))
  writeFileSync(join(root, 'runtime/standalone-plugin.js'), `export { validateConfiguration } from ${JSON.stringify(new URL('../lib/mcp-manager.js', import.meta.url).href)};`)
  mkdirSync(installation, { recursive: true })
  writeFileSync(join(installation, 'package.json'), JSON.stringify({ name: '@fixture/cli', dependencies: { '@deepseek-ai/dsh-client-connection': '*' } }))
  const connection = join(installation, 'node_modules/@deepseek-ai/dsh-client-connection')
  mkdirSync(connection, { recursive: true })
  writeFileSync(join(connection, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-client-connection', exports: { './package.json': './package.json', './client': { default: './client.browser.js' } }, dsh: { client: { inject: [], platform: 'web', immediately: true } } }))
  writeFileSync(join(connection, 'client.browser.js'), '// 同镜像原生浏览器连接\n')
  writeFileSync(join(root, 'assets/managed/agent.patch.yml'), '- id: agent-default-model\n  config: {provider: old, model: old}\n- insert:\n    - id: business-tools\n      name: /opt/dsh-managed/tools.mjs\n    - id: mcp-session-manager\n      name: /opt/dsh-managed/mcp-manager.mjs\n      config:\n        servers:\n          - id: group-one\n            url: http://platform.test/mcp/groups/group-one/v2\n')
  const seed = { agentId: 'demo', experimentId: 'EXP-demo-001', presetId: 'demo', profilePatch: 'agent.patch.yml', modelPatch: [{ id: 'agent-default-model', config: { provider: 'api', model: 'model-a' } }], mcp: { servers: [], groups: [{ id: 'group-one', members: [] }], sharedToken: 'a'.repeat(64) } }
  writeFileSync(join(root, 'config-seed/standalone.json'), JSON.stringify(seed))
  writeFileSync(join(root, 'config-seed/environment.llm-api-key'), JSON.stringify({ DEMO_LLM_API_KEY: 'fixture-value' }))
  return { root, home, seed, installAnchor: join(installation, 'package.json') }
}

test('新 HOME 原生初始化一次，冻结业务配置保留，模型与 MCP 当前配置不会被重启种子覆盖', t => {
  const f = fixture(t)
  assert.equal(initializeStandalone(f).initialized, true)
  const first = readStandaloneConfig(f.home)
  assert.equal(first.mcp.mountServerIds, undefined)
  const runtime = readFileSync(join(f.home, 'standalone/runtime.patch.yml'), 'utf8')
  assert.match(runtime, /business-tools/)
  assert.doesNotMatch(runtime, /mcp-manager\.mjs|provider: old|business-runtime/)
  assert.match(runtime, /standalone-plugin\.js/)
  assert.match(runtime, /standalone\/connection\/index\.mjs/)
  const connection = JSON.parse(readFileSync(join(f.home, 'standalone/connection/package.json')))
  assert.deepEqual(connection.dsh.client, { inject: [], platform: 'web', immediately: true })
  assert.equal(connection.name, '@deepseek-ai/dsh-client-connection')
  assert.equal(realpathSync(join(f.home, 'standalone/connection/client.browser.js')), join(dirname(f.installAnchor), 'node_modules/@deepseek-ai/dsh-client-connection/client.browser.js'))
  const schema = FAILSAFE_SCHEMA.extend([new Type('tag:yaml.org,2002:js', { kind: 'scalar', construct: expression => expression })])
  const runtimeRows = load(runtime, { schema })
  assert.equal(runtimeRows.findLast(row => row.id === 'hmr').disabled, 'true')
  const web = runtimeRows.flatMap(row => row.insert ?? []).find(row => row.id === 'web-runtime')
  assert.deepEqual(web.inject, ['webStartup'])
  assert.equal(web.config.publicUrl, 'ctx.webStartup.publicUrl')
  const changed = { ...first, mcp: { ...first.mcp, sharedToken: 'b'.repeat(64) } }
  writeFileSync(join(f.home, 'standalone/config.json'), JSON.stringify(changed))
  writeFileSync(join(f.home, 'profiles/web/cordis.patch.yml'), '# 原生UI保存的新模型\n[]\n')
  writeFileSync(join(f.root, 'assets/managed/agent.patch.yml'), '- insert:\n    - id: changed-business-ui\n      name: /opt/dsh-managed/changed-ui.mjs\n')
  assert.equal(initializeStandalone(f).initialized, false)
  const restarted = readFileSync(join(f.home, 'standalone/runtime.patch.yml'), 'utf8')
  assert.equal(load(restarted, { schema }).findLast(row => row.id === 'hmr').disabled, 'true')
  assert.match(restarted, /changed-business-ui/)
  assert.doesNotMatch(restarted, /business-tools/)
  assert.equal(readStandaloneConfig(f.home).mcp.sharedToken, 'b'.repeat(64))
  assert.match(readFileSync(join(f.home, 'profiles/web/cordis.patch.yml'), 'utf8'), /原生UI保存/)
  assert.equal(existsSync(join(f.home, 'profiles/node_modules/@fixture/cli')), true)
})

test('原生 Bundle 在独立 HOME 按发行清单装载，重启使用现有模型和 MCP 设置', t => {
  const f = fixture(t), root = join(f.root, 'harness'), name = '@hep-business/demo'
  const profile = join(root, 'dsh/profiles/web'), bundle = join(profile, 'harness-bundle')
  mkdirSync(join(bundle, 'presets/demo'), { recursive: true })
  writeFileSync(join(root, 'harness.yaml'), "schema_version: '2.0'\nloadable_assets: {home: dsh, profile: web, preset_id: demo}\nrole_instructions: {demo: dsh/AGENTS.md}\n")
  writeFileSync(join(root, 'dsh/AGENTS.md'), '# 样例助手\n')
  writeFileSync(join(bundle, 'presets/demo/agent.cordis.yml'), '[]\n')
  writeFileSync(join(bundle, 'package.json'), JSON.stringify({ name, dsh: { bundle: { patch: './cordis.patch.yml' } } }))
  const bundles = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', '@deepseek-ai/dsh-experimental-schedule-bundle', name]
  writeFileSync(join(profile, 'package.json'), JSON.stringify({ dependencies: { [name]: 'link:./harness-bundle' }, dsh: { profile: { bundles } } }))
  const original = '- id: agent-default-model\n  config: {provider: fixture, model: initial}\n- id: demo-ui\n  name: ./demo.mjs\n'
  writeFileSync(join(bundle, 'cordis.patch.yml'), original)
  writeFileSync(join(profile, 'cordis.patch.yml'), '- id: mcp-session-manager\n  name: file:///opt/harness-native-mcp/index.mjs\n  config:\n    servers: [{id: demo, url: http://127.0.0.1:18087/test/mcp}]\n')
  writeFileSync(join(f.root, 'config-seed/standalone.json'), JSON.stringify({ ...f.seed, profile: 'web', profilePatch: 'cordis.patch.yml' }))

  assert.equal(initializeStandalone(f).initialized, true)
  const profileHome = join(f.home, 'profiles/web')
  assert.deepEqual(JSON.parse(readFileSync(join(profileHome, 'package.json'))).dsh.profile.bundles,
    ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', name])
  assert.equal(readlinkSync(join(profileHome, 'node_modules', name)), join(profileHome, 'harness-bundle'))
  const installedBundle = join(f.home, 'standalone/native-bundle/cordis.patch.yml')
  const installedManifest = join(f.home, 'standalone/native-bundle/package.json')
  assert.equal(realpathSync(installedManifest), installedManifest)
  const installedPreset = join(f.home, 'standalone/native-bundle/presets/demo/agent.cordis.yml')
  const [binding] = load(readFileSync(installedPreset, 'utf8'))
  assert.equal(binding.id, 'harness-model-binding')
  assert.equal(fileURLToPath(binding.name), join(f.root, 'runtime/model-binding-runtime.js'))
  assert.equal(binding.config.presetId, 'demo')
  assert.equal(readFileSync(join(bundle, 'presets/demo/agent.cordis.yml'), 'utf8'), '[]\n')
  assert.match(readFileSync(installedBundle, 'utf8'), /demo-ui/)
  assert.doesNotMatch(readFileSync(installedBundle, 'utf8'), /agent-default-model/)
  assert.equal(readFileSync(join(bundle, 'cordis.patch.yml'), 'utf8'), original)
  assert.doesNotMatch(readFileSync(join(f.home, 'standalone/runtime.patch.yml'), 'utf8'), /harness-native-mcp|demo-ui/)
  const config = readStandaloneConfig(f.home)
  assert.equal(config.mcp.servers[0].url, 'http://127.0.0.1:18087/test/mcp')
  config.mcp.servers[0].url = 'http://127.0.0.1:18088/test/mcp'
  writeStandaloneConfig(config, f.home)
  writeFileSync(join(profileHome, 'cordis.patch.yml'), '# 已保存的模型设置\n[]\n')
  assert.equal(initializeStandalone(f).initialized, false)
  assert.equal(readStandaloneConfig(f.home).mcp.servers[0].url, 'http://127.0.0.1:18088/test/mcp')
  assert.match(readFileSync(join(profileHome, 'cordis.patch.yml'), 'utf8'), /已保存的模型设置/)
})

test('缺项使用独立包投影，装载后保留既有 HOME 的 MCP 地址及凭据', t => {
  const f = fixture(t)
  const source = join(f.root, 'assets/managed/agent.patch.yml')
  writeFileSync(source, readFileSync(source, 'utf8').replace('http://platform.test/mcp/groups/group-one/v2', '/mcp/groups/group-one/v2'))
  const group = { id: 'group-one', url: 'https://published.invalid/current/mcp/groups/group-one/v2', headers: [{ name: 'Authorization', value: 'Bearer seeded-fixture' }] }
  const seed = join(f.root, 'config-seed/standalone.json')
  const mcp = { ...f.seed.mcp, groups: [] }
  writeFileSync(seed, JSON.stringify({ ...f.seed, mcp: { ...mcp, servers: [group] } }))
  writeStandaloneConfig({ ...f.seed, mcp: { ...mcp, sharedToken: 'user-token' } }, f.home)
  initializeStandalone(f)
  const first = readStandaloneConfig(f.home)
  assert.equal(first.mcp.servers[0].url, group.url)
  assert.equal(first.mcp.sharedToken, 'user-token')
  const saved = { ...first, mcp: { ...first.mcp, servers: [{ ...first.mcp.servers[0], url: 'https://local.invalid/mcp/groups/group-one/v2' }] } }
  writeStandaloneConfig(saved, f.home)
  const current = join(f.home, 'standalone/config.json')
  const before = readFileSync(current, 'utf8')
  initializeStandalone(f)
  assert.equal(readFileSync(current, 'utf8'), before)
  assert.match(readFileSync(source, 'utf8'), /url: \/mcp\/groups\/group-one\/v2/)
})

test('配置读取不生成 MCP Token，安装保存一次并保留用户已有值', t => {
  const f = fixture(t)
  delete f.seed.mcp.sharedToken
  assert.equal(validateStandaloneConfig(f.seed).mcp.sharedToken, '')
  assert.equal(validateStandaloneConfig(f.seed).mcp.sharedToken, '')
  mkdirSync(join(f.home, 'standalone'), { recursive: true })
  const path = join(f.home, 'standalone/config.json')
  writeFileSync(path, JSON.stringify(f.seed))
  const original = readFileSync(path, 'utf8')
  assert.equal(readStandaloneConfig(f.home).mcp.sharedToken, '')
  assert.equal(readStandaloneConfig(f.home).mcp.sharedToken, '')
  assert.equal(readFileSync(path, 'utf8'), original, '普通读取保持文件原字节')
  const saved = writeStandaloneConfig(f.seed, f.home)
  assert.match(saved.mcp.sharedToken, /^[a-f0-9]{64}$/)
  assert.equal(readStandaloneConfig(f.home).mcp.sharedToken, saved.mcp.sharedToken)
  assert.equal(writeStandaloneConfig(f.seed, f.home).mcp.sharedToken, saved.mcp.sharedToken,
    '缺省 Token 的后续保存保留当前值')
  const userToken = 'd'.repeat(64)
  writeStandaloneConfig({ ...f.seed, mcp: { ...f.seed.mcp, sharedToken: userToken } }, f.home)
  assert.equal(readStandaloneConfig(f.home).mcp.sharedToken, userToken)
  writeFileSync(join(f.root, 'config-seed/standalone.json'), JSON.stringify(f.seed))
  assert.equal(initializeStandalone(f).initialized, true)
  assert.equal(readStandaloneConfig(f.home).mcp.sharedToken, userToken)
  const initialized = readFileSync(path, 'utf8')
  assert.equal(initializeStandalone(f).initialized, false)
  assert.equal(readFileSync(path, 'utf8'), initialized, '重启不重写已保存的 Token')
})

test('无 Token 的新安装与已有初始化目录均只在初始化时补存 Token', t => {
  const f = fixture(t)
  delete f.seed.mcp.sharedToken
  writeFileSync(join(f.root, 'config-seed/standalone.json'), JSON.stringify(f.seed))
  initializeStandalone(f)
  const first = readStandaloneConfig(f.home).mcp.sharedToken
  assert.match(first, /^[a-f0-9]{64}$/)
  assert.equal(initializeStandalone(f).initialized, false)
  assert.equal(readStandaloneConfig(f.home).mcp.sharedToken, first)
  const path = join(f.home, 'standalone/config.json'), previous = JSON.parse(readFileSync(path, 'utf8'))
  delete previous.mcp.sharedToken
  writeFileSync(path, JSON.stringify(previous))
  assert.equal(readStandaloneConfig(f.home).mcp.sharedToken, '')
  initializeStandalone(f)
  const restored = readStandaloneConfig(f.home).mcp.sharedToken
  assert.match(restored, /^[a-f0-9]{64}$/)
  assert.equal(initializeStandalone(f).initialized, false)
  assert.equal(readStandaloneConfig(f.home).mcp.sharedToken, restored)
})

test('原生目录布局在 HOME 生成投影，重启读取新资产且保留当前模型、连接和会话', async t => {
  const f = fixture(t)
  mkdirSync(join(f.root, 'harness/dsh'), { recursive: true })
  renameSync(join(f.root, 'assets/managed'), join(f.root, 'harness/dsh/managed'))
  mkdirSync(join(f.root, 'harness/dsh/presets'), { recursive: true })
  mkdirSync(join(f.root, 'config'), { recursive: true })
  renameSync(join(f.root, 'config-seed'), join(f.root, 'config/seed'))
  writeFileSync(join(f.root, 'harness/harness.yaml'), 'loadable_assets: {}\n')
  const managed = join(f.root, 'harness/dsh/managed')
  const patch = join(managed, 'agent.patch.yml')
  const original = readFileSync(patch)
  const native = "export const standaloneProjection='native-v1'; export const inject=['tools']"
  const platform = "export const standaloneProjection='platform-only-v1'; export const inject=['platformService']; export function apply(ctx){ctx.platformService.start()}"
  mkdirSync(join(f.root, 'packages/tooling/hep-deploy/platform-support/plugin/node_modules'), { recursive: true })
  symlinkSync(new URL('../node_modules/typescript', import.meta.url), join(f.root, 'packages/tooling/hep-deploy/platform-support/plugin/node_modules/typescript'), 'dir')
  writeFileSync(join(managed, 'native-tool.mjs'), native)
  const sidecar = join(managed, 'platform-sidecar.mjs')
  writeFileSync(sidecar, platform)
  const sourceDigest = createHash('sha256').update(platform).digest('hex')
  assert.equal(initializeStandalone(f).initialized, true)
  assert.deepEqual(readFileSync(patch), original)
  assert.equal(createHash('sha256').update(readFileSync(sidecar)).digest('hex'), sourceDigest)
  assert.equal(realpathSync(join(f.home, 'standalone/managed/agent.patch.yml')), patch)
  assert.equal(realpathSync(join(f.home, 'standalone/managed/native-tool.mjs')), join(managed, 'native-tool.mjs'))
  const projected = await import(pathToFileURL(join(f.home, 'standalone/managed/platform-sidecar.mjs')).href)
  assert.deepEqual(projected.inject, [])
  let calls = 0
  projected.apply({ platformService: { start: () => { calls++ } } })
  assert.equal(calls, 0)
  const model = join(f.home, 'profiles/web/cordis.patch.yml')
  writeFileSync(model, '- id: agent-default-model\n  config: {provider: api, model: current-model}\n')
  const config = readStandaloneConfig(f.home)
  writeFileSync(join(f.home, 'session'), 'keep session')
  writeFileSync(patch, original + '\n- id: newly-added-business-tool\n  name: /opt/dsh-managed/new.mjs\n')
  assert.equal(initializeStandalone(f).initialized, false)
  assert.match(readFileSync(join(f.home, 'standalone/runtime.patch.yml'), 'utf8'), /newly-added-business-tool/)
  assert.match(readFileSync(model, 'utf8'), /current-model/)
  assert.deepEqual(readStandaloneConfig(f.home).mcp, config.mcp)
  assert.equal(readFileSync(join(f.home, 'session'), 'utf8'), 'keep session')
})

test('独立 Web 访问声明随 Harness 读取，不支持的模式明确报错而非静默匿名运行', t => {
  const f = fixture(t)
  writeFileSync(join(f.root, 'assets/harness.yaml'), 'standalone:\n  web:\n    access: anonymous-lan\n')
  initializeStandalone(f)
  writeFileSync(join(f.root, 'assets/harness.yaml'), 'standalone:\n  web:\n    access: authenticated\n')
  assert.throws(() => initializeStandalone(f), /standalone.web.access/)
})

test('初始化保留 Harness 直连 MCP，已有连接优先，平台地址保持原样，重配后重启不覆盖', async t => {
  const f = fixture(t)
  const direct = { id: 'report-write', enabled: true, serverName: 'report-write', url: 'http://external.test/mcp', headers: [{ name: 'X-API-Key', value: 'fixture-key' }], tools: { mode: 'selected', names: ['save', 'get'] } }
  const existing = { id: 'existing', enabled: true, url: 'http://current.test/mcp', tools: { mode: 'all', names: [] } }
  f.seed.mcp.servers = [existing]
  writeFileSync(join(f.root, 'config-seed/standalone.json'), JSON.stringify(f.seed))
  writeFileSync(join(f.root, 'assets/managed/agent.patch.yml'), dump([{ id: 'mcp-session-manager', config: { servers: [
    { id: 'group-one', url: 'http://old-platform.test/mcp/groups/group-one/v2' },
    direct, { ...existing, url: 'http://stale.test/mcp' }, { id: 'minimal', url: 'http://minimal.test/mcp' }, { id: 'disabled', enabled: false, url: 'http://disabled.test/mcp' },
  ] } }]))
  initializeStandalone(f)
  const first = readStandaloneConfig(f.home)
  assert.deepEqual(first.mcp.servers.map(server => server.id), ['existing', 'group-one', 'report-write', 'minimal', 'disabled'])
  assert.equal(first.mcp.servers[1].url, 'http://old-platform.test/mcp/groups/group-one/v2')
  assert.equal(first.mcp.servers[4].enabled, false)
  assert.equal(first.mcp.mountServerIds, undefined)
  await configureMcpConnection({ id: 'report-write', url: 'http://new.test/mcp', token: 'new-token' }, f)
  const changed = readStandaloneConfig(f.home)
  assert.equal(initializeStandalone(f).initialized, false)
  assert.deepEqual(readStandaloneConfig(f.home), changed)
  assert.equal(changed.mcp.servers[2].url, 'http://new.test/mcp')
  assert.deepEqual(changed.mcp.servers[2].headers, [...direct.headers, { name: 'Authorization', value: 'Bearer new-token' }])
})

test('已有安装升级移除嵌入执行配置，恢复远程连接并保留原生模型及会话', t => {
  const f = fixture(t)
  initializeStandalone(f)
  const current = readStandaloneConfig(f.home)
  const direct = { id: 'direct', enabled: true, url: 'https://saved.invalid/mcp', tools: { mode: 'selected', names: ['status'] } }
  const bound = { id: 'bound', enabled: true, url: 'https://published.invalid/hep/mcp/groups/bound/v2', tools: { mode: 'all', names: [] } }
  const retainedGroup = { id: 'saved-group', members: [{ serverId: direct.id, names: ['status'] }] }
  const nativeGroup = { id: 'native-group', members: [{ serverId: bound.id, names: ['read'] }] }
  writeFileSync(join(f.root, 'config-seed/standalone.json'), JSON.stringify({ ...f.seed, mcp: { ...f.seed.mcp, servers: [bound] } }))
  writeFileSync(join(f.root, 'assets/managed/agent.patch.yml'), dump([{ id: 'mcp-session-manager', config: {
    servers: [
      { id: direct.id, url: 'https://stale.invalid/mcp' },
      { id: 'group-one', url: 'http://platform.test/mcp/groups/group-one/v2' },
      { id: bound.id, url: '/mcp/groups/bound/v2' },
      { id: 'unbound', url: '/mcp/groups/unbound/v2' },
    ],
    groups: [nativeGroup],
  } }]))
  const legacy = {
    ...current, compositions: { flows: ['old-flow'] }, extensions: ['old-runtime'], fixedBindings: [],
    mcp: {
      ...current.mcp,
      servers: [{ id: 'platform-compositions', url: 'http://localhost/embedded' }, direct],
      groups: [{ id: 'local-executor', members: [{ serverId: 'platform-compositions' }] }, retainedGroup],
      mountServerIds: ['local-executor', direct.id, 'platform-compositions', retainedGroup.id, 'missing', bound.id, 'unbound'],
    },
  }
  writeFileSync(join(f.home, 'standalone/config.json'), JSON.stringify(legacy))
  writeFileSync(join(f.home, 'profiles/web/cordis.patch.yml'), '# 用户原生模型\n[]\n')
  mkdirSync(join(f.home, 'sessions'), { recursive: true })
  writeFileSync(join(f.home, 'sessions/retained.json'), '{"id":"retained"}')
  assert.equal(initializeStandalone(f).initialized, false)
  const migrated = readStandaloneConfig(f.home)
  assert.deepEqual(migrated.mcp.servers, [
    direct,
    { id: 'group-one', enabled: true, url: 'http://platform.test/mcp/groups/group-one/v2', tools: { mode: 'all', names: [] } },
    bound,
    { id: 'unbound', enabled: false, tools: { mode: 'all', names: [] } },
  ])
  assert.deepEqual(migrated.mcp.groups, [retainedGroup, nativeGroup])
  assert.deepEqual(migrated.mcp.mountServerIds, [direct.id, retainedGroup.id, bound.id, 'unbound'])
  assert.equal('compositions' in migrated, false)
  assert.equal('extensions' in migrated, false)
  assert.equal('fixedBindings' in migrated, false)
  assert.match(readFileSync(join(f.home, 'profiles/web/cordis.patch.yml'), 'utf8'), /用户原生模型/)
  assert.equal(readFileSync(join(f.home, 'sessions/retained.json'), 'utf8'), '{"id":"retained"}')
})

test('明确重配仅更新模型/MCP，保留业务身份及专用凭据路径', async t => {
  const f = fixture(t)
  initializeStandalone(f)
  const path = join(f.root, 'replacement.json')
  writeFileSync(path, JSON.stringify({ modelPatch: [{ id: 'agent-default-model', config: { provider: 'new-api', model: '本地模型' } }], environment: { DEMO_LLM_API_KEY: 'new-value', MODEL_DISPLAY_NAME: '业务智能体' } }))
  assert.equal((await configureStandalone(path, f)).restartRequired, true)
  assert.equal(readStandaloneConfig(f.home).agentId, 'demo')
  assert.match(readFileSync(join(f.home, 'profiles/web/cordis.patch.yml'), 'utf8'), /new-api/)
  const environment = readFileSync(join(f.home, 'standalone/environment.llm-api-key'), 'utf8')
  assert.equal(environment, JSON.stringify({ DEMO_LLM_API_KEY: 'new-value', MODEL_DISPLAY_NAME: '业务智能体' }, null, 2) + '\n')
  const config = readFileSync(join(f.home, 'standalone/config.json'), 'utf8')
  assert.equal(config, JSON.stringify(JSON.parse(config), null, 2) + '\n')
  assert.ok(readFileSync(join(f.home, 'profiles/web/cordis.patch.yml'), 'utf8').includes('本地模型'))
  writeFileSync(path, JSON.stringify({ agentId: 'different' }))
  await assert.rejects(configureStandalone(path, f), /只接受/)
  assert.equal(readStandaloneConfig(f.home).agentId, 'demo')
})

test('业务 Patch 的 JS 表达式作为数据保留，剥离仅限平台包装而保留业务 Guard', () => {
  const result = projectManagedPatch('- insert:\n    - id: business-guard\n      name: /opt/dsh-managed/guard.mjs\n      config:\n        enabled: !!js process.env.ENABLED\n    - id: harness-model-runtime\n      name: /opt/runtime/business-runtime.js\n')
  assert.equal(result[0].insert[0].id, 'business-guard')
  assert.equal(result[0].insert.length, 1)
  assert.equal(result[0].insert[0].config.enabled.__dshExpression, 'process.env.ENABLED')
})

test('仅重配 MCP 时不回写过期模型种子，原生设置页面的新模型保持', async t => {
  const f = fixture(t)
  initializeStandalone(f)
  const native = '# 原生UI当前配置与JS表达式保持原字节\n- id: agent-default-model\n  config: {provider: native-ui, model: model-from-ui}\n- id: llm-deepseek\n  config:\n    apiKey: !!js process.env.MODEL_API_KEY\n'
  writeFileSync(join(f.home, 'profiles/web/cordis.patch.yml'), native)
  const path = join(f.root, 'mcp-only.json')
  writeFileSync(path, JSON.stringify({ mcp: { servers: [], groups: [], sharedToken: 'c'.repeat(64) } }))
  await configureStandalone(path, f)
  assert.equal(readFileSync(join(f.home, 'profiles/web/cordis.patch.yml'), 'utf8'), native)
  assert.equal(readStandaloneConfig(f.home).mcp.sharedToken, 'c'.repeat(64))
})

test('业务连接配置保留原生平台地址，不投影成本地执行器', () => {
  const rows = projectManagedPatch('- insert:\n    - id: threat-analysis\n      name: /opt/dsh-managed/threat.mjs\n      config:\n        connections:\n          runtimeGroup:\n            id: selected\n            url: http://platform:18120/hep/mcp/groups/selected/v2\n        external: http://independent-mcp/mcp\n')
  const plugin = rows[0].insert[0]
  assert.equal(plugin.inject, undefined)
  assert.equal(plugin.config.connections.runtimeGroup.url, 'http://platform:18120/hep/mcp/groups/selected/v2')
  assert.equal(plugin.config.external, 'http://independent-mcp/mcp')
})

test('当前模型仅保存在原生设置，MCP配置中不维护另一份可编辑模型副本', t => {
  const f = fixture(t)
  initializeStandalone(f)
  const persisted = JSON.parse(readFileSync(join(f.home, 'standalone/config.json')))
  assert.equal(persisted.modelPatch, undefined)
  assert.equal(persisted.defaultModel, undefined)
  assert.match(readFileSync(join(f.home, 'profiles/web/cordis.patch.yml'), 'utf8'), /model-a/)
})


test('MCP 重配使用真实管理器校验，坏地址和重复工具不会覆盖当前配置或凭据', async t => {
  const f = fixture(t)
  initializeStandalone(f)
  const configBefore = readFileSync(join(f.home, 'standalone/config.json'), 'utf8')
  const environmentBefore = readFileSync(join(f.home, 'standalone/environment.llm-api-key'), 'utf8')
  const modelBefore = readFileSync(join(f.home, 'profiles/web/cordis.patch.yml'), 'utf8')
  const path = join(f.root, 'invalid.json')
  const server = { id: 'test', enabled: true, url: 'not-a-url', tools: { mode: 'all', names: [] } }
  writeFileSync(path, JSON.stringify({ mcp: { servers: [server], groups: [], sharedToken: 'a'.repeat(64) }, environment: { DEMO_LLM_API_KEY: 'must-not-save' } }))
  await assert.rejects(configureStandalone(path, f), /Invalid URL/)
  server.url = 'http://127.0.0.1:1/mcp'
  server.tools = { mode: 'selected', names: ['same', 'same'] }
  writeFileSync(path, JSON.stringify({ mcp: { servers: [server], groups: [], sharedToken: 'a'.repeat(64) } }))
  await assert.rejects(configureStandalone(path, f), /工具名重复/)
  assert.equal(readFileSync(join(f.home, 'standalone/config.json'), 'utf8'), configBefore)
  assert.equal(readFileSync(join(f.home, 'standalone/environment.llm-api-key'), 'utf8'), environmentBefore)
  assert.equal(readFileSync(join(f.home, 'profiles/web/cordis.patch.yml'), 'utf8'), modelBefore)
  server.tools = { mode: 'all', names: [] }
  writeFileSync(path, JSON.stringify({ mcp: { servers: [server], groups: [], sharedToken: 'a'.repeat(64) } }))
  await configureStandalone(path, f)
  assert.equal(readStandaloneConfig(f.home).mcp.servers[0].url, server.url, '保存格式合法配置不探测不可达的外部服务')
})

test('SDK 独立环境使用原生SDK组合和固定Preset，初始化及重配不自动提交输入', async t => {
  const f = fixture(t)
  f.seed.profile = 'sdk'
  const sdk = join(dirname(f.installAnchor), 'node_modules/@deepseek-ai/dsh-sdk-client')
  mkdirSync(sdk, { recursive: true })
  writeFileSync(join(sdk, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-sdk-client', type: 'module' }))
  writeFileSync(join(f.root, 'config-seed/standalone.json'), JSON.stringify(f.seed))
  writeFileSync(join(f.root, 'runtime/sdk-profile.patch.yml'), readFileSync(new URL('../../../../../runtime/hep-business-runtime/adapter/sdk-profile.patch.yml', import.meta.url)))
  mkdirSync(join(f.root, 'sdk'), { recursive: true })
  writeFileSync(join(f.root, 'sdk/example.ts'), 'import { DeepSeekHarness } from "@deepseek-ai/dsh-sdk-client"\n')
  writeFileSync(join(f.root, 'assets/harness.yaml'), 'loadable_assets:\n  preset_id: demo\n')
  initializeStandalone(f)
  const manifest = JSON.parse(readFileSync(join(f.home, 'profiles/sdk/package.json'), 'utf8'))
  assert.deepEqual(manifest.dsh.profile.bundles, ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-sdk-app'])
  const runtime = readFileSync(join(f.home, 'standalone/runtime.patch.yml'), 'utf8')
  assert.match(runtime, /sdk-preset.mts/)
  assert.match(runtime, /host: 127\.0\.0\.1/)
  assert.match(runtime, /port: 0/)
  assert.doesNotMatch(runtime, /container-web-app|web-runtime|webStartup/)
  assert.equal(existsSync(join(f.home, 'standalone/input.json')), false)
  const options = prepareStandaloneSdk(f)
  assert.equal(options.profile, 'sdk')
  assert.equal(options.provider, 'api')
  assert.equal(options.model, 'model-a')
  assert.equal(options.reasoningEffort, 'off')
  assert.equal(JSON.stringify(options).includes('fixture-value'), false)
  assert.deepEqual(JSON.parse(readFileSync(join(f.home, 'standalone/sdk-options.json'), 'utf8')), options)
  assert.equal(existsSync(join(f.home, 'sessions')), false)
  const config = join(f.root, 'new-model.json')
  writeFileSync(config, JSON.stringify({ defaultModel: { provider: 'new-api', model: 'new-model', reasoningEffort: 'high' } }))
  await configureStandalone(config, f)
  assert.equal(prepareStandaloneSdk(f).model, 'new-model')
  assert.equal(prepareStandaloneSdk(f).reasoningEffort, 'high')
  writeFileSync(join(f.root, 'sdk/example.ts'), 'export const example = "更新后的原生 SDK 示例"\n')
  assert.equal(initializeStandalone(f).initialized, false)
  const { example } = await import(pathToFileURL(join(f.home, 'standalone/sdk-app/example.ts')).href)
  assert.equal(example, '更新后的原生 SDK 示例')
  assert.equal(prepareStandaloneSdk(f).model, 'new-model')
  assert.equal(prepareStandaloneSdk(f).reasoningEffort, 'high')
  assert.equal(existsSync(join(f.home, 'standalone/input.json')), false)

  writeFileSync(join(f.home, 'standalone/sdk-app/example.ts'), `
    import { readFileSync } from 'node:fs'
    const options = JSON.parse(readFileSync(process.env.HARNESS_SDK_OPTIONS, 'utf8'))
    console.log(JSON.stringify({ input: process.argv[2], reasoningEffort: options.reasoningEffort }))
  `)
  const stagedInput = join(f.home, 'standalone/input.json')
  const runExample = () => spawnSync(process.execPath, ['--import', new URL('./fixtures/standalone-bootstrap.mjs', import.meta.url).href,
    fileURLToPath(new URL('../../../../../runtime/hep-business-runtime/adapter/standalone/bootstrap.mts', import.meta.url)), 'sdk-example-file'],
  { env: { ...process.env, STANDALONE_ROOT: f.root, DSH_HOME: f.home }, encoding: 'utf8', timeout: 10000 })
  writeFileSync(stagedInput, JSON.stringify({ input: '复核当前任务。' }))
  const executed = runExample()
  assert.equal(executed.status, 0, executed.stderr)
  assert.deepEqual(JSON.parse(executed.stdout), { input: '复核当前任务。', reasoningEffort: 'high' })
  writeFileSync(stagedInput, JSON.stringify({ input: '复核当前任务。', session_id: 'fixture-session' }))
  const rejected = runExample()
  assert.equal(rejected.status, 1)
  assert.match(rejected.stderr, /示例仅接受输入文本/)
  assert.equal(rejected.stdout, '')
})

test('已有内嵌组合配置迁移为原生客户端，重配不再保存组合或派生服务', async t => {
  const f = fixture(t)
  f.seed.mcp.servers = [{ id: 'soc', enabled: true, specUrl: 'http://old.test/openapi.json' }]
  f.seed.mcp.groups = [{ id: 'policy-response', members: [{ serverId: 'platform-compositions', names: ['policy_change', 'get_composition_run'] }] }]
  f.seed.compositions = { schema_version: '1.0', compositions: [{ id: 'policy', published: { toolName: 'policy_change', title: '策略变更', description: '', connectionId: 'soc' } }] }
  writeFileSync(join(f.root, 'config-seed/standalone.json'), JSON.stringify(f.seed))
  initializeStandalone(f)
  await configureMcpConnection({ id: 'soc', url: 'http://platform.test/hep/mcp/servers/soc/v2', token: 'mcp-key' }, f)
  const current = readStandaloneConfig(f.home)
  assert.equal(current.mcp.servers[0].url, 'http://platform.test/hep/mcp/servers/soc/v2')
  assert.equal(current.mcp.servers[0].specUrl, undefined)
  assert.equal(current.mcp.servers[0].apiKey, undefined)
  assert.deepEqual(current.mcp.servers[0].headers, [{ name: 'Authorization', value: 'Bearer mcp-key' }])
  assert.deepEqual(current.mcp.groups, [])
  assert.equal(current.compositions, undefined)
  assert.equal(current.mcp.servers.some(server => server.id === 'platform-compositions'), false)
  await assert.rejects(configureStandalone({ mcp: { ...current.mcp, groups: [{ id: 'bad', members: [{ serverId: 'missing', names: ['query'] }] }] } }, f), /分组成员/)
  assert.deepEqual(readStandaloneConfig(f.home), current)
})

test('旧 OpenAPI 连接显式迁移到平台 MCP，清除上游凭据并保留其他连接与原生模型', async t => {
  const f = fixture(t)
  f.seed.mcp.servers = [
    { id: 'soc', enabled: true, specUrl: 'http://old.test/openapi.json', apiKey: 'old-key', authType: 'credential', authHeader: 'X-API-Key' },
    { id: 'direct', enabled: true, url: 'http://old.test/mcp', headers: [{ name: 'Authorization', value: 'Bearer old-key' }, { name: 'X-Trace', value: 'preserve' }], tools: { mode: 'all', names: [] } },
  ]
  writeFileSync(join(f.root, 'config-seed/standalone.json'), JSON.stringify(f.seed))
  initializeStandalone(f)
  const model = readFileSync(join(f.home, 'profiles/web/cordis.patch.yml'), 'utf8')
  const beforeMigration = readFileSync(join(f.home, 'standalone/config.json'), 'utf8')
  await assert.rejects(configureMcpConnection({ id: 'soc', token: 'new-key' }, f), /发布后的 MCP URL.*仅更新 Token 无法迁移/)
  assert.equal(readFileSync(join(f.home, 'standalone/config.json'), 'utf8'), beforeMigration)
  await configureMcpConnection({ id: 'soc', url: 'http://platform.test/hep/mcp/servers/soc/v2', token: 'mcp-key' }, f)
  let current = readStandaloneConfig(f.home)
  assert.equal(current.mcp.servers[0].url, 'http://platform.test/hep/mcp/servers/soc/v2')
  for (const field of ['specUrl', 'apiKey', 'authHeader', 'authType']) assert.equal(current.mcp.servers[0][field], undefined)
  assert.deepEqual(current.mcp.servers[0].headers, [{ name: 'Authorization', value: 'Bearer mcp-key' }])
  assert.deepEqual(current.mcp.servers[1], f.seed.mcp.servers[1])
  await configureMcpConnection({ id: 'direct', url: 'http://new.test/mcp' }, f)
  assert.equal(readStandaloneConfig(f.home).mcp.servers[1].headers[0].value, 'Bearer old-key')
  await configureMcpConnection({ id: 'direct', token: 'Bearer replacement' }, f)
  current = readStandaloneConfig(f.home)
  assert.deepEqual(current.mcp.servers[1].headers, [{ name: 'X-Trace', value: 'preserve' }, { name: 'Authorization', value: 'Bearer replacement' }])
  assert.equal(readFileSync(join(f.home, 'profiles/web/cordis.patch.yml'), 'utf8'), model)
  await configureMcpConnection({ id: 'direct', token: '' }, f)
  assert.deepEqual(readStandaloneConfig(f.home).mcp.servers[1].headers, [{ name: 'X-Trace', value: 'preserve' }])
  const before = readFileSync(join(f.home, 'standalone/config.json'), 'utf8')
  for (const input of [{ id: 'missing', token: 'value' }, { id: 'soc' }, { id: 'soc', url: 'invalid' }, { id: 'soc', url: 'file:///tmp/private' }, { id: 'soc', token: 'bad\r\nvalue' }]) {
    await assert.rejects(configureMcpConnection(input, f))
    assert.equal(readFileSync(join(f.home, 'standalone/config.json'), 'utf8'), before)
  }
})
