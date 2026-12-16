import { bindPlatformEntry } from '../../../packages/host/hep-context/contracts/platform-entry.ts'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { businessGatewayEntry, checkBusinessGatewayEntry } from '@harness-engineering-platform/hep-gateway/entry'
import { startBusinessGateway } from '@harness-engineering-platform/hep-gateway/gateway'
import { gatewayProjectionPath } from '@harness-engineering-platform/hep-gateway/projection-path'
import { businessGatewayEntry as instanceEntry } from '../../../packages/host/hep-instances/contracts/business-access.ts'
import { gatewayProjectionPath as instanceProjectionPath } from '../../../packages/host/hep-instances/contracts/route-projection.ts'
import { BUSINESS_TRANSPORT_HEADER, BUSINESS_TRANSPORT_VERSION } from '@harness-engineering-platform/hep-business-control/contract'
import { checkRunningBusinessEntries } from '../../../packages/tooling/hep-deploy/business-readiness.mts'
import { platformGroupUrl } from '../../../packages/host/hep-mcp/contracts/platform-links.ts'
import { businessAccess, updateGatewayRegistration } from '@harness-engineering-platform/hep-instances/gateway-registration'
import { resolveBusinessSecretFile } from '@harness-engineering-platform/hep-business-control/secret-file'
import { useFileMcpRegistries } from '../../../tests/support/mcp.mts'

async function fixture(t) {
  useFileMcpRegistries(t)
  const root = mkdtempSync(join(tmpdir(), 'business-entry-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const loaded = { version: undefined, status: 403, type: 'text/plain', requests: [] }
  const sourceDigest = 'sha256:' + 'a'.repeat(64)
  const runtime = createServer((req, res) => {
    loaded.requests.push(req.headers)
    if (loaded.hang) return
    if (loaded.version) res.setHeader(BUSINESS_TRANSPORT_HEADER, loaded.version)
    res.writeHead(loaded.status, { 'content-type': loaded.type, ...(loaded.status === 302 ? { location: '/unexpected' } : {}) })
    res.end(loaded.type === 'text/html' ? `<html><head>${loaded.metaVersion ? `<meta name="${BUSINESS_TRANSPORT_HEADER}" content="${loaded.metaVersion}">` : ''}</head>业务对话</html>` : '业务访问被拒绝')
  })
  await new Promise(resolve => runtime.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => runtime.close(resolve)))
  const reserve = createServer()
  await new Promise(resolve => reserve.listen(0, '127.0.0.1', resolve))
  const port = reserve.address().port
  await new Promise(resolve => reserve.close(resolve))
  const config = { schemaVersion: 1, enabled: true, agents: [], authentication: { endpoint: 'http://127.0.0.1:1/auth' }, identityTrust: { endpoint: 'http://127.0.0.1:1/trust' }, gateway: {
    host: '127.0.0.1', port, publicOrigin: `http://127.0.0.1:${port}`, instances: [
      { agentId: 'soc', instanceId: 'soc-business', sourceId: 'business:soc', sourceDigest, identityMode: 'development', accessMode: 'anonymous' },
    ],
  } }
  mkdirSync(join(root, 'config'))
  mkdirSync(join(root, '.hep/state/instances/soc-business'), { recursive: true })
  writeFileSync(join(root, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: 'workspace-fixture' }))
  writeFileSync(join(root, '.hep/state/instances/soc-business/instance.json'), JSON.stringify({
    workspace_id: 'workspace-fixture', asset_root: root, agent_id: 'soc', source_id: 'business:soc', web_base_path: '/agents/soc/instances/soc-business/',
    business_control: { runtime_generation: 'generation-fixture', source_digest: sourceDigest, origin: `http://127.0.0.1:${runtime.address().port}` },
  }))
  const save = () => writeFileSync(join(root, 'config/business-access.json'), JSON.stringify(config))
  save()
  bindPlatformEntry(root, 'http://127.0.0.1:18121/hep/')
  const { gateway: options } = await businessAccess(root)
  const gateway = await startBusinessGateway(root, { ...options, sharedSecretFile: resolveBusinessSecretFile(root, options.sharedSecretFile) })
  t.after(() => gateway.close())
  const check = () => checkBusinessGatewayEntry(root, 'soc', 'soc-business')
  return { root, loaded, config, save, check, runtime }
}

test('旧网关公开入口继续使用实例包的地址和投影事实源', () => {
  assert.equal(businessGatewayEntry, instanceEntry)
  assert.equal(gatewayProjectionPath, instanceProjectionPath)
})

test('网关通过实例包执行机器身份和外接入口的拒绝，不发送业务请求', async t => {
  const { config, loaded, save } = await fixture(t)
  delete config.authentication
  delete config.identityTrust
  save()
  const machine = await fetch(new URL('/oauth/token', config.gateway.publicOrigin), {
    method: 'POST', body: new URLSearchParams({ grant_type: 'client_credentials' }),
  })
  assert.equal(machine.status, 401)
  assert.equal((await machine.json()).error, 'invalid_client')
  const external = await fetch(new URL('/api/external-instances/v1/fixture/status', config.gateway.publicOrigin))
  assert.equal(external.status, 503)
  assert.equal((await external.json()).error, 'authentication_unavailable')
  assert.equal(loaded.requests.length, 0)
})

test('运行中同步含旧 IP 的数据仓后，真实业务网关与实例入口仍可用', async t => {
  const { root, loaded, config, save, check } = await fixture(t)
  loaded.version = BUSINESS_TRANSPORT_VERSION
  loaded.status = 200
  loaded.type = 'text/html'
  config.gateway.publicOrigin = `http://10.0.160.32:${config.gateway.port}`
  config.gateway.publicOriginMode = 'auto'
  save()
  const result = await check()
  assert.equal(result.ready, true, result.detail)
  assert.equal(result.url, `http://127.0.0.1:${config.gateway.port}/agents/soc/instances/soc-business/`)
  assert.equal(platformGroupUrl(root, 'soc'), 'http://127.0.0.1:18121/hep/mcp/groups/soc/v2')
  assert.equal((await businessAccess(root)).gateway.publicOrigin, `http://127.0.0.1:${config.gateway.port}`)
})

test('文件登记的创建和删除只保存实例清单，托管分组按当前入口解析', async t => {
  const { root, config, save } = await fixture(t)
  delete config.gateway.host
  delete config.gateway.publicOrigin
  config.operations = [{ target: '/mcp/groups/soc/v2' }, { target: 'https://external.example/mcp/groups/soc/v2' }]
  save()
  const file = join(root, 'config/business-access.json')
  const existing = config.gateway.instances[0]
  const added = { ...existing, instanceId: 'soc-second' }
  await updateGatewayRegistration(root, added)
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { ...config, gateway: { ...config.gateway, instances: [existing, added] } })
  assert.deepEqual((await businessAccess(root)).operations, [
    { target: 'http://127.0.0.1:18121/hep/mcp/groups/soc/v2' }, config.operations[1],
  ])
  await updateGatewayRegistration(root, added, true)
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), config)
})

test('同步配置丢失实例清单时，从本机创建记录恢复真实网关入口且不回写共享配置', async t => {
  const { root, loaded, config, save, check } = await fixture(t)
  const file = join(root, '.hep/state/instances/soc-business/instance.json')
  const manifest = JSON.parse(readFileSync(file, 'utf8'))
  Object.assign(manifest.business_control, { access_mode: 'anonymous', identity_mode: 'development' })
  writeFileSync(file, JSON.stringify(manifest))
  Object.assign(loaded, { version: BUSINESS_TRANSPORT_VERSION, status: 200, type: 'text/html' })
  config.gateway.instances = []
  config.enabled = false
  save()
  const saved = readFileSync(join(root, 'config/business-access.json'), 'utf8')
  assert.equal((await check()).ready, true, '无需认证的实例不受认证开关影响')
  assert.equal((await businessAccess(root)).gateway.instances[0].accessMode, 'anonymous')
  assert.equal(readFileSync(join(root, 'config/business-access.json'), 'utf8'), saved)

  manifest.business_control.access_mode = 'authenticated'
  writeFileSync(file, JSON.stringify(manifest))
  await assert.rejects(check(), /实例未向业务网关开放/, '恢复登记不能把需要登录的实例改为匿名')
  config.enabled = true; save()
  assert.equal((await check()).httpStatus, 401)

  config.gateway.instances = [{ agentId: 'soc', instanceId: 'soc-business', sourceDigest: 'different-source' }]
  save()
  await assert.rejects(check(), /业务实例来源与网关登记不一致/, '保留显式登记的冲突检查')
  config.gateway.instances = []; save()
  manifest.workspace_id = 'workspace-other'
  writeFileSync(file, JSON.stringify(manifest))
  assert.deepEqual((await businessAccess(root)).gateway.instances, [], '不接管其他工作区的实例')
  manifest.workspace_id = 'workspace-fixture'
  delete manifest.business_control.access_mode
  writeFileSync(file, JSON.stringify(manifest))
  assert.deepEqual((await businessAccess(root)).gateway.instances, [], '缺少已保存的模式时不能猜测')
  rmSync(file)
  assert.deepEqual((await businessAccess(root)).gateway.instances, [], '删除实例后不能重新登记')
})

test('新网关与未重载 Runtime 不得通过入口核验；重载后恢复且无需外部 MCP', async t => {
  const { root, loaded, check } = await fixture(t)
  const before = await check()
  assert.equal(before.ready, false)
  assert.equal(before.httpStatus, 403)
  assert.match(before.detail, /Runtime 接入版本未报告.*重载/)
  assert.ok(loaded.requests[0]['x-harness-business-context'], '真实网关发送开发上下文')
  assert.equal(loaded.requests[0]['x-harness-business-signature'], undefined)
  Object.assign(loaded, { version: BUSINESS_TRANSPORT_VERSION, status: 200, type: 'text/html' })
  assert.equal((await check()).ready, true)

  const program = fileURLToPath(new URL('../../../', import.meta.url)), state = join(root, '.hep/state/instances')
  const snapshot = join(root, 'docker-observation.json'), trace = join(root, 'docker-observation.log')
  writeFileSync(join(root, 'docker'), `#!${process.execPath}
const { appendFileSync, readFileSync } = require('node:fs')
const args = process.argv.slice(2)
appendFileSync(${JSON.stringify(trace)}, args[0] + '\\n')
if (args[0] === 'ps') {
  for (const row of JSON.parse(readFileSync(${JSON.stringify(snapshot)}, 'utf8'))) console.log(JSON.stringify(row))
} else if (args[0] !== 'inspect' && !(args[0] === 'volume' && args[1] === 'ls')) process.exitCode = 94
`, { mode: 0o700 })
  const unavailable = join(root, 'missing-python')
  t.mock.property(process, 'env', { ...process.env, PATH: root + ':' + process.env.PATH, HOME: root,
    HARNESS_PLATFORM_SERVICE_ROOT: root, HARNESS_INSTANCE_STATE_ROOT: state, HEP_TEST_INSTANCE_REGISTRY: 'file',
    HEP_NODE: process.execPath, HEP_PYTHON: unavailable, HARNESS_PYTHON: unavailable, DOCKER_HOST: 'unix://' + join(root, 'no-docker.sock') })
  const observeRegistration = (name, status, businessGateway = false) => {
    const directory = join(state, name)
    mkdirSync(directory, { recursive: true })
    if (name !== 'soc-business') writeFileSync(join(directory, 'instance.json'), JSON.stringify({ name, asset_root: root,
      workspace_id: 'workspace-fixture', source_id: 'business:soc', ...(businessGateway ? { business_control: {} } : {}) }))
    return { ID: name + '-container', Name: name, State: status, Status: status, Service: 'dsh',
      Project: 'dsh-dev-' + name, ConfigFiles: join(directory, 'compose.yaml'), WorkingDir: directory }
  }
  const observation = [observeRegistration('soc-business', 'running'), observeRegistration('stopped', 'exited', true)]
  const observe = () => writeFileSync(snapshot, JSON.stringify(observation))
  const readiness = () => checkRunningBusinessEntries(program, root)
  observe()
  assert.deepEqual((await readiness()).map(({ name, ready }) => [name, ready]), [['soc-business', true]])
  loaded.version = undefined; loaded.status = 403
  const outdated = await readiness()
  assert.equal(outdated[0].ready, false, '网关已监听不能掩盖旧 Runtime')
  assert.match(outdated[0].detail, /Runtime 接入版本未报告.*重载/)
  observation.push(observeRegistration('unknown', 'paused')); observe()
  const results = await readiness()
  assert.deepEqual(results.map(({ name, ready }) => [name, ready]), [['soc-business', false], ['unknown', false]])
  assert.match(results[1].detail, /容器状态读取失败/)
  assert.deepEqual(new Set(readFileSync(trace, 'utf8').trim().split('\n')), new Set(['ps', 'volume', 'inspect']))
})

test('原生 Fetch 首页通过文件装载的版本标记完成入口核对', async t => {
  const { loaded, check } = await fixture(t)
  Object.assign(loaded, { status: 200, type: 'text/html', metaVersion: BUSINESS_TRANSPORT_VERSION })
  assert.equal((await check()).ready, true)
  loaded.metaVersion = '1'
  assert.equal((await check()).ready, false)
  loaded.metaVersion = undefined
  assert.equal((await check()).ready, false)
})

test('HTTP 拒绝、重定向及非网页响应各自报告，不把当前版本的拒绝误判为版本问题', async t => {
  const { loaded, check } = await fixture(t)
  loaded.version = BUSINESS_TRANSPORT_VERSION
  for (const status of [401, 403, 500, 302]) {
    loaded.status = status
    const before = loaded.requests.length, result = await check()
    assert.equal(result.ready, false)
    assert.match(result.detail, new RegExp(`HTTP ${status}`))
    assert.doesNotMatch(result.detail, /重载/)
    assert.equal(loaded.requests.length, before + 1, '不跟随重定向')
  }
  loaded.status = 200
  assert.match((await check()).detail, /未返回 HTML/)
  loaded.type = 'text/html'; loaded.version = '1'
  const outdated = await check()
  assert.equal(outdated.ready, false)
  assert.match(outdated.detail, new RegExp(`版本为 1.*需要 ${BUSINESS_TRANSPORT_VERSION}`))
})

test('开启认证时既检查网关登录拒绝，也确认真实 Runtime 装载版本', async t => {
  const { config, save, loaded, check } = await fixture(t)
  config.gateway.instances[0].accessMode = 'authenticated'; save()
  assert.equal((await check()).ready, false, '网关 401 不代表 Runtime 已更新')
  loaded.version = BUSINESS_TRANSPORT_VERSION
  const result = await check()
  assert.equal(result.ready, true)
  assert.equal(result.httpStatus, 401)
  assert.equal(loaded.requests.at(-1).authorization, undefined, '检查不携带用户凭据')
})

test('入口检查超时显示实际失败阶段和地址，恢复后可直接重试', async t => {
  const { config, save, loaded, check, runtime } = await fixture(t)
  config.gateway.instances[0].accessMode = 'authenticated'; save()
  loaded.hang = true
  const result = await check()
  assert.equal(result.ready, false)
  assert.match(result.detail, /业务 Runtime检查超时（5 秒）/)
  assert.ok(result.detail.includes(`http://127.0.0.1:${runtime.address().port}/agents/soc/instances/soc-business/`))
  loaded.hang = false
  loaded.version = BUSINESS_TRANSPORT_VERSION
  assert.equal((await check()).ready, true)
})

test('网关拒绝发生在转发前时，不误报当前 Runtime 需要重载', async t => {
  const { config, save, loaded, check } = await fixture(t)
  config.gateway.instances[0].identityMode = 'published'; save()
  loaded.version = BUSINESS_TRANSPORT_VERSION
  const result = await check()
  assert.equal(result.ready, false)
  assert.equal(result.httpStatus, 403)
  assert.equal(result.runtimeVersion, BUSINESS_TRANSPORT_VERSION)
  assert.doesNotMatch(result.detail, /重载/)
  assert.equal(loaded.requests.length, 1, '只需直查 Runtime，无转发请求')
})
