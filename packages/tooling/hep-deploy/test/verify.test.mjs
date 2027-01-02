import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { verifyDeployment, verifyInstalledDeployment } from '../verify.mts'
import { activationSnapshot } from '../remote-update.mts'
import { sha256File } from '../manifest.mts'
import { bundlePaths } from '../bundle-layout.mts'
import { setEnvironment } from '../../../host/hep-context/contracts/environment.ts'
import { processBirth } from '../../../host/hep-context/contracts/platform-entry.ts'

function installationFixture(t, label) {
  const root = mkdtempSync(join(tmpdir(), label))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const prefix = join(root, bundlePaths.program), dataRoot = join(root, bundlePaths.data)
  for (const directory of [join(prefix, '.hep/state'), dataRoot, join(root, bundlePaths.managerHome)]) {
    mkdirSync(directory, { recursive: true })
  }
  return { prefix, dataRoot }
}

test('安装后的在线核验使用目标入口装载随包环境，忽略安装器的宿主 Python', async t => {
  const { prefix, dataRoot } = installationFixture(t, 'hep-installed-verify-')
  mkdirSync(join(prefix, 'packages/tooling/hep-deploy/platform-support'), { recursive: true })
  const launcher = join(prefix, 'packages/tooling/hep-deploy/platform-support/dsh-deploy')
  writeFileSync(launcher, `#!/bin/sh
export HARNESS_PYTHON=target-bundled-python
exec '${process.execPath}' -e 'if(process.env.HARNESS_PYTHON!=="target-bundled-python")process.exit(9); console.log(JSON.stringify({ok:true,onlineVerified:true,checks:[],args:process.argv.slice(1),dataRoot:process.env.HARNESS_ASSET_ROOT}))' -- "$@"
`, { mode: 0o755 })
  const before = process.env.HARNESS_PYTHON
  process.env.HARNESS_PYTHON = '/missing-host-python'
  try {
    const result = await verifyInstalledDeployment({ prefix, dataRoot, url: 'http://127.0.0.1:18121/hep/' })
    assert.equal(result.ok, true)
    assert.deepEqual(result.args, ['verify', '--prefix', prefix, '--data-root', dataRoot, '--url', 'http://127.0.0.1:18121/hep/', '--json'])
    assert.equal(result.dataRoot, dataRoot)
    assert.equal(process.env.HARNESS_PYTHON, '/missing-host-python')
    writeFileSync(launcher, '#!/bin/sh\necho \'{"ok":false,"onlineVerified":false,"checks":[{"id":"online-business-instances","status":"mismatch","detail":"实例 soc：HTTP 503"}]}\'\nexit 1\n', { mode: 0o755 })
    assert.equal((await verifyInstalledDeployment({ prefix, dataRoot })).checks[0].detail, '实例 soc：HTTP 503')
    writeFileSync(launcher, '#!/bin/sh\necho "ModuleNotFoundError: yaml" >&2\nexit 1\n', { mode: 0o755 })
    await assert.rejects(verifyInstalledDeployment({ prefix, dataRoot }), /dsh-deploy.*ModuleNotFoundError: yaml/)
  } finally {
    if (before === undefined) delete process.env.HARNESS_PYTHON
    else process.env.HARNESS_PYTHON = before
  }
})

test('无关 HTTP 200 不通过在线工作区核验，也不向它发送登录凭据', async t => {
  const { prefix, dataRoot } = installationFixture(t, 'hep-verify-')
  let requests = 0
  const server = createServer((req, res) => { requests++; res.end('ok') })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const report = await verifyDeployment({ prefix, dataRoot, url: `http://127.0.0.1:${server.address().port}/hep/` })
    assert.equal(report.onlineVerified, false)
    assert.equal(report.ok, false)
    assert.equal(report.checks.find(check => check.id === 'online-workspace').status, 'mismatch')
    assert.equal(requests, 0)
  } finally { await new Promise(resolve => server.close(resolve)) }
})

test('更新后确认和部署在线核验都要求同一受管平台的模块就绪', async t => {
  const { prefix, dataRoot } = installationFixture(t, 'zz-test-hep-activation-readiness-')
  const workspaceId = 'workspace-zz-test-online-readiness', deploy = join(prefix, 'packages/tooling/hep-deploy')
  for (const path of [deploy, join(dataRoot, 'config'), join(dataRoot, '.hep/state/credentials'),
    join(dataRoot, '.hep/state/platform-service')]) mkdirSync(path, { recursive: true })
  writeFileSync(join(dataRoot, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: workspaceId }))
  writeFileSync(join(dataRoot, '.hep/state/credentials/admin.json'), JSON.stringify({ username: 'fixture', password: 'fixture' }), { mode: 0o600 })
  const actualLifecycle = new URL('../platform-lifecycle.mts', import.meta.url).href
  writeFileSync(join(deploy, 'package.json'), JSON.stringify({ name: '@harness-engineering-platform/hep-deploy',
    exports: { './platform-lifecycle': './platform-lifecycle.mts' } }))
  writeFileSync(join(deploy, 'platform-lifecycle.mts'), `export { managedState, ownsPort } from ${JSON.stringify(actualLifecycle)}\n`)
  let healthStatus = 200, moduleStatus = 503
  const app = createServer((req, res) => {
    if (req.url === '/hep/login') return res.writeHead(303, { 'set-cookie': 'fixture=login' }).end()
    if (req.url === '/hep/healthz') return res.writeHead(healthStatus).end()
    if (req.url === '/hep/readyz') return res.writeHead(moduleStatus, { 'content-type': 'application/json' }).end(JSON.stringify({ ready: moduleStatus === 200 }))
    const value = req.url === '/hep/api/session/list' ? { items: [{ sessionId: 'fixture-session', running: false }] }
      : { root: dataRoot, workspace: { id: workspaceId, root: dataRoot } }
    res.end(JSON.stringify({ result: { ok: true, value } }))
  })
  const gateway = createServer((_req, res) => res.end())
  for (const server of [app, gateway]) {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    t.after(() => {
      server.closeAllConnections()
      return new Promise(resolve => server.close(resolve))
    })
  }
  const port = app.address().port, gatewayPort = gateway.address().port, url = `http://127.0.0.1:${port}/hep/`
  setEnvironment({ root: prefix, entries: ['HEP_PLATFORM_HOST=127.0.0.1', `HEP_PLATFORM_PORT=${port}`] })
  writeFileSync(join(dataRoot, 'config/business-access.json'), JSON.stringify({ schemaVersion: 1, enabled: true, agents: [],
    gateway: { host: '127.0.0.1', port: gatewayPort, publicOrigin: `http://127.0.0.1:${gatewayPort}`, instances: [] } }))
  writeFileSync(join(dataRoot, '.hep/state/platform-service/state.json'), JSON.stringify({
    pid: process.pid, birth: processBirth(process.pid), programRoot: prefix, dataRoot, url, host: '127.0.0.1', port,
  }))
  const target = { prefix, dataRoot }
  assert.deepEqual((await activationSnapshot(target)).sessions, ['fixture-session'])
  await assert.rejects(activationSnapshot(target, false, { timeoutMs: 750 }), /平台模块未就绪（HTTP 503）/)
  const degraded = await verifyDeployment({ ...target, url })
  assert.equal(degraded.checks.find(check => check.id === 'online-workspace').status, 'ok')
  assert.equal(degraded.checks.find(check => check.id === 'online-platform-modules').status, 'mismatch')
  assert.equal(degraded.onlineVerified, false)

  moduleStatus = 200
  assert.deepEqual((await activationSnapshot(target, false, { timeoutMs: 750 })).sessions, ['fixture-session'])
  const healthy = await verifyDeployment({ ...target, url })
  assert.equal(healthy.checks.find(check => check.id === 'online-platform-modules').status, 'ok')
  assert.equal(healthy.onlineVerified, true, JSON.stringify(healthy.checks))

  const restoration = { timeoutMs: 500, restoreWithoutHealthEndpoints: true }
  moduleStatus = 404
  await assert.rejects(activationSnapshot(target, false, restoration), /平台模块未就绪（HTTP 404）/)
  healthStatus = 404
  assert.deepEqual((await activationSnapshot(target, false, restoration)).sessions, ['fixture-session'])
  await assert.rejects(activationSnapshot(target, false, { timeoutMs: 500 }), /平台模块未就绪（HTTP 404）/)
})

test('部署核验拒绝重建后偏离随包标准镜像的输入，报告期望与实际身份', async t => {
  const { prefix, dataRoot } = installationFixture(t, 'hep-runtime-source-')
  const adapter = join(prefix, 'packages/runtime/hep-business-runtime/adapter')
  mkdirSync(adapter, { recursive: true })
  writeFileSync(join(adapter, 'image-identity.mts'), `import assert from 'node:assert/strict'
assert.deepEqual(process.argv.slice(2), ['--image-identity-for', 'linux/arm64'])
console.log(JSON.stringify({ tag: 'standard:expected', fingerprint: 'sha256:expected' }))
`)
  const source = join(prefix, 'source.mjs')
  writeFileSync(source, 'export const version = 1\n', { mode: 0o644 })
  chmodSync(source, 0o644)
  const manifest = { files: [{ path: `${bundlePaths.program}/source.mjs`, type: 'file', sha256: sha256File(source), mode: 0o644 }],
    package: { arch: 'arm64', commit: 'fixture' }, image: { tag: 'standard:actual', fingerprint: 'sha256:actual' } }
  const check = async () => {
    writeFileSync(join(prefix, '.hep/state/installation.json'), JSON.stringify(manifest))
    return (await verifyDeployment({ prefix, dataRoot })).checks.find(item => item.id === 'standard-runtime-source')
  }
  const mismatch = await check()
  assert.equal(mismatch.status, 'mismatch')
  assert.match(mismatch.detail, /standard:expected.*sha256:expected.*standard:actual.*sha256:actual/)
  manifest.image = { tag: 'standard:expected', fingerprint: 'sha256:expected' }
  assert.equal((await check()).status, 'ok')
  const id = `sha256:${'a'.repeat(64)}`
  manifest.image = { id, tag: id, arch: 'arm64', fingerprint: 'sha256:expected' }
  const untagged = await check()
  assert.equal(untagged.status, 'ok')
  assert.ok(untagged.detail.includes(id))
  manifest.image.arch = 'amd64'
  assert.match((await check()).detail, /归档架构 amd64 与源码目标 arm64 不一致/)
})

test('安装来源按五仓原路径核对程序字节，旧别名或缺失清单不会被空遍历误判通过', async t => {
  const { prefix, dataRoot } = installationFixture(t, 'hep canonical verify ')
  const file = join(prefix, 'asset')
  writeFileSync(file, 'packaged source')
  const entry = { path: `${bundlePaths.program}/asset`, type: 'file', sha256: sha256File(file) }
  const manifest = { package: { commit: 'actual-packaged-source' }, files: [entry] }
  const check = async () => {
    writeFileSync(join(prefix, '.hep/state/installation.json'), JSON.stringify(manifest))
    return (await verifyDeployment({ prefix, dataRoot })).checks.find(row => row.id === 'program-integrity')
  }
  assert.equal((await check()).status, 'ok')
  writeFileSync(file, 'modified')
  assert.match((await check()).detail, /摘要或权限不符/)
  entry.path = 'program/asset'
  assert.match((await check()).detail, /缺少 harness-engineering-platform/)
})

test('离线核验检查网关配置与本地密钥，关闭或配置不全不得通过', async t => {
  const { prefix, dataRoot: root } = installationFixture(t, 'hep-verify-gateway-')
  const { ensureBusinessSecret } = await import('../../../host/hep-business-control/contracts/secret-file.ts')
  const { mkdirSync, readFileSync, writeFileSync } = await import('node:fs')
  setEnvironment({ root: prefix, entries: ['HEP_PLATFORM_HOST=127.0.0.1'] })
  const file = join(root, 'config/business-access.json')
  const check = async () => (await verifyDeployment({ prefix, dataRoot: root })).checks.find(item => item.id === 'business-gateway')
  assert.equal((await check()).status, 'mismatch')
  const secret = '.hep/state/credentials/business-shared.key'
  mkdirSync(join(root, 'config'))
  writeFileSync(file, JSON.stringify({ schemaVersion: 1, enabled: true, agents: [], gateway: {
    host: '127.0.0.1', port: 53105, publicOrigin: 'http://127.0.0.1:53105', instances: [], sharedSecretFile: secret,
  } }))
  ensureBusinessSecret(root, secret)
  assert.equal((await check()).status, 'ok')
  const access = JSON.parse(readFileSync(file))
  assert.match((await check()).detail, /HTTPS 未配置/)
  const https = { ip: '192.0.2.10', listenPort: 5443, issuer: { kind: 'internal' } }
  writeFileSync(file, JSON.stringify({ ...access, gateway: { ...access.gateway, https } }))
  assert.match((await check()).detail, /HTTPS 已配置 https:\/\/192\.0\.2\.10:5443.*监听状态需启动后核对/)
  writeFileSync(file, JSON.stringify({ ...access, gateway: { ...access.gateway, instances: [{ accessProtocol: 'https-only' }] } }))
  assert.match((await check()).detail, /缺少 HTTPS 配置/)
  writeFileSync(file, JSON.stringify({ ...access, enabled: false }))
  assert.match((await check()).detail, /未启用/)
  writeFileSync(file, JSON.stringify({ ...access, gateway: { port: 0, instances: [] } }))
  assert.match((await check()).detail, /配置不完整/)
  writeFileSync(file, JSON.stringify(access))
  writeFileSync(join(root, access.gateway.sharedSecretFile), 'short')
  assert.equal((await check()).status, 'ok', '没有发布实例时核验不依赖签名密钥')
  access.gateway.instances = [{ agentId: 'soc', instanceId: 'dev', identityMode: 'development' },
    { agentId: 'soc', instanceId: 'published', identityMode: 'published' }]
  writeFileSync(file, JSON.stringify(access))
  assert.match((await check()).detail, /密钥无效/)
})
