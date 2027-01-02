import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { renderManagedCompose } from './managed-compose.mts'

const { load } = createRequire(new URL('../../../tooling/hep-deploy/platform-support/plugin/package.json', import.meta.url))('js-yaml')
const template = readFileSync(new URL('./verification.compose.yaml', import.meta.url), 'utf8')
const render = (options = {}) => load(renderManagedCompose({ template, name: 'probe', project: 'dsh-dev-probe', port: 3081, ...options }))
const patchRoot = '/opt/dsh-adapter/verification-home-controls/'
const listening = patchRoot + 'lan-listen.patch.yml'
const notice = patchRoot + 'web-skip-testing-notice.patch.yml'
const noAuth = patchRoot + 'web-unsafe-no-auth.patch.yml'
const adapterPolicy = '/opt/dsh-adapter/runtime-model.patch.yml'
const instancePolicy = '/opt/harness-model-runtime/model.patch.yml'
const mount = (service, target) => service.volumes.find(entry => entry.target === target)

for (const analysis of [false, true]) {
  test(`模型授权 Patch 在来源和运行模式 Patch 之后且只装载一次，analysis=${analysis}`, () => {
    const config = render({ analysisWorkspace: analysis, lanAccess: !analysis, unsafeNoAuth: !analysis, skipTestingNotice: true })
    const runtime = config.services.dsh
    const policyIndex = runtime.command.indexOf(adapterPolicy)
    assert.equal(runtime.command.filter(value => value === adapterPolicy).length, 1)
    assert.deepEqual(runtime.command.slice(policyIndex, policyIndex + 4), [adapterPolicy, '--patch', instancePolicy, '--no-open'])
    assert.equal(mount(runtime, '/opt/harness-model-runtime/model-runtime.mjs').read_only, true)
    assert.equal(mount(runtime, instancePolicy).read_only, true)
    const before = runtime.command.slice(0, policyIndex)
    assert.ok(before.includes(notice))
    assert.equal(before.some(value => value.startsWith('${DSH_MANAGED_PATCH:')), !analysis)
    assert.equal(before.includes(listening), !analysis)
  })

  test(`真实 Compose 渲染保留 host 网络的标准宿主别名，analysis=${analysis}`, () => {
    const runtime = render({ analysisWorkspace: analysis }).services.dsh
    assert.equal(runtime.network_mode, 'host')
    assert.deepEqual(runtime.extra_hosts, ['host.docker.internal:host-gateway'])
  })
}

test('托管 Web 用发布基址装配入口与健康检查', () => {
  const base = '/custom/assistant/'
  const { dsh } = render({ healthPath: base, runtimeEnvNames: ['DSH_HEP_WEB_BASE_PATH'] }).services
  assert.deepEqual(dsh.environment.filter(value => value.startsWith('DSH_HEP_WEB_BASE_PATH')), ['DSH_HEP_WEB_BASE_PATH=' + base])
  assert.equal(mount(dsh, '/opt/harness-config/sites.json'), undefined)
  assert.ok(dsh.healthcheck.test.includes(base))
  assert.throws(() => render({ healthPath: '/invalid//path/' }), /无效实例 Web 基址/)
  const analysis = render({ analysisWorkspace: true }).services.dsh
  assert.ok(!analysis.environment.some(value => value.startsWith('DSH_HEP_WEB_BASE_PATH=')))
  assert.ok(analysis.healthcheck.test.includes('/'))
})

test('使用旧项目名渲染时保留项目、HOME 卷、监听、日志及 Web 适配器挂载', () => {
  const compose = render(), runtime = compose.services.dsh, home = compose.services['home-init']
  assert.equal(compose.name, 'dsh-dev-probe')
  assert.equal(runtime.container_name, 'probe')
  assert.equal(home.restart, undefined)
  assert.equal(runtime.restart, 'unless-stopped')
  assert.equal(runtime.network_mode, 'host')
  assert.deepEqual(runtime.command.slice(-4), ['--host', '127.0.0.1', '--port', '3081'])
  assert.deepEqual(Object.keys(compose.volumes).sort(), ['dsh-dev-probe-fallback', 'dsh-dev-probe-home'])
  const controlPath = fileURLToPath(new URL('./verification-home-controls', import.meta.url))
  assert.ok(home.volumes.some(entry => entry.source === controlPath))
  assert.ok(runtime.command.includes(patchRoot + 'web-base-path.patch.yml'))
  assert.match(mount(runtime, '/opt/dsh-web').source, /^\$\{DSH_WEB_ADAPTER_HOST:\?/)
  assert.equal(mount(runtime, '/opt/dsh-web').read_only, true)
  assert.deepEqual(runtime.logging.options, { 'max-size': '10m', 'max-file': '3' })
  assert.ok(runtime.environment.includes('DSH_HEP_WEB_BASE_PATH=/assistant/'))
  assert.deepEqual(runtime.healthcheck.test.slice(-3), ['3081', '/assistant/', '127.0.0.1'])
})

for (const projectWorkspaceReadOnly of [false, true]) {
  test(`托管 Web 暂存始终可写且只使用实例暂存目录，只读工作区=${projectWorkspaceReadOnly}`, () => {
    const task = '11111111-1111-4111-8111-111111111111'
    const taskTemporary = '/fixture/project-workspace/.tmp/' + task
    const guest = '/work/project/.tmp/' + task
    const extended = template.replace('    tmpfs:\n', '    tmpfs:\n      - /run:rw,nosuid\n')
    const { dsh } = render({ template: extended, projectWorkspace: true, projectWorkspaceReadOnly, taskTemporary,
      runtimeEnvNames: ['TMPDIR', 'XDG_CACHE_HOME'] }).services
    assert.equal(dsh.working_dir, '/work/project')
    assert.equal(mount(dsh, '/work/project').read_only, projectWorkspaceReadOnly)
    assert.deepEqual(dsh.tmpfs, ['/run:rw,nosuid'])
    for (const target of ['/tmp', guest]) {
      assert.deepEqual(mount(dsh, target), { type: 'bind', source: taskTemporary, target, read_only: false,
        bind: { create_host_path: false } })
    }
    const permission = projectWorkspaceReadOnly ? 'read-only' : 'workspace-write'
    assert.ok(dsh.environment.includes('DSH_PERMISSION_MODE=' + permission))
    assert.ok(['TMPDIR', 'TMP', 'TEMP'].every(name => dsh.environment.includes(name + '=' + guest)))
    assert.deepEqual(dsh.environment.filter(name => name === 'XDG_CACHE_HOME' || name.startsWith('XDG_CACHE_HOME=')),
      ['XDG_CACHE_HOME=' + guest + '/xdg-cache'])
    assert.ok(!dsh.environment.includes('TMPDIR'))
    assert.ok(render().services.dsh.tmpfs.some(path => path.startsWith('/tmp:')))
  })
}

test('LAN 监听仅装载监听 Patch，免认证和声明弹窗支持单独选择', () => {
  const { command } = render({ lanAccess: true, port: 3154 }).services.dsh
  assert.deepEqual(command.slice(0, 2), ['--profile', 'web'])
  assert.deepEqual(command.slice(command.indexOf(listening) - 1, command.indexOf(listening) + 1), ['--patch', listening])
  assert.ok(!command.includes('--host') && !command.includes(noAuth) && !command.includes(patchRoot + 'web-lan.patch.yml'))
  const configuration = readFileSync(new URL('./verification-home-controls/lan-listen.patch.yml', import.meta.url), 'utf8')
  assert.match(configuration, /- id: webserver\n[\s\S]+host: 0\.0\.0\.0\n/)
  assert.doesNotMatch(configuration, /web-remote-settings|auth-gate/)
  assert.deepEqual(command.slice(-2), ['--port', '3154'])
})

test('镜像构建指纹更新派生回退卷并保留现有 HOME 卷', () => {
  const { volumes } = render({ imageFingerprint: 'sha256:' + 'a'.repeat(64) })
  assert.deepEqual(Object.keys(volumes).sort(), ['dsh-dev-probe-fallback-aaaaaaaaaaaa', 'dsh-dev-probe-home'])
})

const switches = [false, true].flatMap(lanAccess => [false, true].flatMap(unsafeNoAuth =>
  [false, true].map(skipTestingNotice => ({ lanAccess, unsafeNoAuth, skipTestingNotice }))))
for (const flags of switches) {
  test(`三种 Web Patch 独立装载 ${JSON.stringify(flags)}`, () => {
    const { command } = render(flags).services.dsh
    assert.equal(command.includes(listening), flags.lanAccess)
    assert.equal(command.includes(noAuth), flags.unsafeNoAuth)
    assert.equal(command.includes(notice), flags.skipTestingNotice)
  })
}

test('受信 Host 须为显式合法值并按原字面值进入启动向量', () => {
  const valid = 'proxy.example.test:18120'
  assert.deepEqual(render({ trustedHost: valid }).services.dsh.command.slice(-6),
    ['--host', '127.0.0.1', '--port', '3081', '--trusted-host', valid])
  assert.ok(!render().services.dsh.command.includes('--trusted-host'))
  for (const trustedHost of ['', 'https://proxy.example.test:18120', '*.example.test', 'host:65536', 'host:18120\n']) {
    assert.throws(() => render({ trustedHost }), /--trusted-host/)
  }
})

test('模板隔离业务环境声明，输出变量去重且不包含宿主原值', () => {
  assert.doesNotMatch(template, /DEEPSEEK_API_KEY|SEC_OPS_MCP_(?:URL|TOKEN)|INSPECTION_MCP_(?:URL|TOKEN)|THREAT_ANALYSIS_MCP_(?:URL|TOKEN)/)
  const names = ['DEEPSEEK_API_KEY', 'LOCAL_LLM_BASE_URL']
  const { environment } = render({ runtimeEnvNames: [...names, names[1]] }).services.dsh
  for (const name of names) {
    assert.equal(environment.filter(value => value === name).length, 1)
    assert.ok(!environment.some(value => value.startsWith(name + '=')))
  }
})

test('普通实例和归因实例都拒绝宿主插件依赖覆盖', () => {
  for (const analysisWorkspace of [false, true]) {
    assert.throws(() => render({ analysisWorkspace, pluginNodeModules: true }), /标准 Runtime/)
    const { volumes } = render({ analysisWorkspace }).services.dsh
    assert.ok(!volumes.some(entry => entry.source.includes('DSH_PLUGIN_NODE_MODULES_HOST')))
  }
})

test('缺少启动服务或 Patch 入口的 Compose 模板停止渲染', () => {
  assert.throws(() => render({ template: 'services:\n  dsh:\n    working_dir: /tmp\n' }), /home-init/)
  assert.throws(() => render({ template: template.replace('x-hep-web-patches:', 'x-unknown:') }), /x-hep-web-patches/)
})
