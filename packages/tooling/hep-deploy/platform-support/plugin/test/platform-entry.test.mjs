import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { createServer } from 'node:net'
import { Context } from '@deepseek-ai/cordis'
import { platformEntryUrl, platformGroupUrl, platformSourceUrl } from '../../../../../host/hep-mcp/contracts/platform-links.ts'
import { validateBusinessGateway } from '@harness-engineering-platform/hep-business-control/configuration'
import { prepareBusinessRuntimeFile } from '@harness-engineering-platform/hep-business-control/secret-file'
import { effectiveBusinessAccess } from '../../../../../host/hep-instances/contracts/business-access.ts'
import { bindPlatformEntry, bindPlatformEntryProjection, platformAddressArgs, platformEntryProjectionPath, processBirth, publishPlatformEntry, runningPlatformEntry } from '../../../../../host/hep-context/contracts/platform-entry.ts'
import { defaultProgramRoot } from '../../../../../host/hep-context/contracts/paths.ts'

test('冻结程序无 H02、包链接或编译制品时可发布 H01 入口并解析 H03 地址', t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-cold-entry-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const program = join(root, 'program with spaces'), data = join(root, 'data')
  const entry = 'packages/host/hep-context/contracts/platform-entry.ts'
  const links = 'packages/host/hep-mcp/contracts/platform-links.ts'
  for (const path of [
    entry, 'packages/host/hep-context/package.json', 'packages/host/hep-context/contracts/paths.ts', 'packages/host/hep-context/contracts/applied-platform.ts',
    links, 'packages/host/hep-mcp/package.json',
    'packages/host/hep-context/contracts/workspace.ts', 'packages/host/hep-context/contracts/strict-json.ts',
    'packages/host/hep-context/contracts/migration-file.ts', 'packages/host/hep-context/contracts/temporary-gc.ts',
    'packages/host/hep-context/contracts/temporary-gc-tree.ts',
    'packages/host/hep-context/contracts/business-plugin-source.ts', 'packages/host/hep-context/contracts/installed-workspace-identity.ts',
    'packages/host/hep-context/contracts/directory-layout.ts', 'packages/host/hep-context/resources/directory-layout.json',
    'packages/host/hep-context/contracts/directory-layout-error.ts',
    'packages/host/hep-context/resources/plugin-catalog.json',
  ]) {
    const target = join(program, path)
    mkdirSync(dirname(target), { recursive: true })
    copyFileSync(new URL('../../../../../../' + path, import.meta.url), target)
  }
  mkdirSync(join(data, 'config'), { recursive: true })
  writeFileSync(join(data, 'config/sites.json'), '{"platform":"/fixture/hep/"}')
  writeFileSync(join(data, 'workspace.json'), '{"schemaVersion":1,"id":"workspace-cold-entry"}')
  const env = { ...process.env }
  for (const key of ['HEP_ROOT', 'HARNESS_PROGRAM_ROOT', 'HARNESS_PLATFORM_SERVICE_ROOT']) delete env[key]
  const command = `
    import assert from 'node:assert/strict'
    import { existsSync, readFileSync } from 'node:fs'
    import { bindPlatformEntryProjection, platformEntryProjectionPath, publishPlatformEntry, runningPlatformEntry } from './${entry}'
    import { platformEntryUrl, platformGroupUrl, platformSourceUrl } from './${links}'
    import { programRoot, workspaceIdentity } from './packages/host/hep-context/contracts/workspace.ts'
    const data = process.argv[1]
    const program = process.cwd()
    const url = 'https://proxy.example/fixture/hep/'
    assert.equal(existsSync('node_modules'), false)
    assert.equal(existsSync('packages/tooling/hep-deploy/platform-support/plugin/lib'), false)
    assert.equal(existsSync('packages/host/hep-assets'), false)
    process.chdir(data)
    assert.equal(programRoot(), program)
    process.env.HARNESS_PROGRAM_ROOT = data
    assert.equal(programRoot(), data)
    process.env.HEP_ROOT = program
    assert.equal(programRoot(), program)
    delete process.env.HEP_ROOT
    delete process.env.HARNESS_PROGRAM_ROOT
    assert.deepEqual(workspaceIdentity(data), { id: 'workspace-cold-entry', root: data, legacyRoots: [] })
    publishPlatformEntry(data, url)
    bindPlatformEntryProjection(data, 'workspace-cold-entry')
    assert.equal(runningPlatformEntry(data), url)
    assert.equal(platformEntryUrl(data), url)
    assert.equal(platformGroupUrl(data, 'fixture'), url + 'mcp/groups/fixture/v2')
    assert.equal(platformSourceUrl(data, 'fixture'), url + 'mcp/servers/fixture/v2')
    assert.deepEqual(JSON.parse(readFileSync(platformEntryProjectionPath(data), 'utf8')), {
      schemaVersion: 1, workspaceId: 'workspace-cold-entry', publicUrl: url,
    })
  `
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', command, data], { cwd: program, env, encoding: 'utf8', timeout: 5000 })
  if (result.error) throw result.error
  assert.equal(result.status, 0, result.stdout + result.stderr)
})

test('原生启动和明确恢复使用已解析的监听和公开地址', () => {
  const address = { host: '127.0.0.1', port: 18121 }
  const listen = ['--host', address.host, '--port', '18121']
  assert.deepEqual(platformAddressArgs(address), listen)
  for (const publicUrl of ['http://127.0.0.1:18121/hep/', 'http://192.0.2.1:18121/hep/', 'https://proxy.example/hep/']) {
    assert.deepEqual(platformAddressArgs({ ...address, publicUrl }), [...listen, '--public-url', publicUrl])
  }
})

test('空白工作区可以绑定实际启动入口，选址不生成业务配置', t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-empty-entry-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  assert.throws(() => platformEntryUrl(root), /入口不可用/)
  bindPlatformEntry(root, 'http://127.0.0.1:18120/hep/')
  assert.equal(platformGroupUrl(root, 'test'), 'http://127.0.0.1:18120/hep/mcp/groups/test/v2')
  const { gateway } = effectiveBusinessAccess(root, { gateway: {} })
  assert.equal(gateway.port, 53105)
  assert.equal(gateway.publicOrigin, 'http://127.0.0.1:53105')
  assert.deepEqual(gateway.instances, [])
  assert.equal(existsSync(join(root, 'config')), false)
  assert.equal(existsSync(join(root, '.hep/state')), false)
})

test('已有配置内容不变时仍修复 Runtime 读取权限且不重写内容', t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-entry-permissions-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const file = join(root, 'config/business-access.json')
  mkdirSync(join(root, 'config'))
  writeFileSync(file, '{"schemaVersion":1,"enabled":false,"agents":[]}\n')
  const before = readFileSync(file)
  chmodSync(file, 0o644)
  const inode = statSync(file).ino
  prepareBusinessRuntimeFile(file)
  assert.deepEqual(readFileSync(file), before)
  assert.equal(statSync(file).ino, inode)
  assert.equal(statSync(file).mode & 0o777, 0o600)
  if (process.geteuid?.() === 0) assert.equal(statSync(file).uid, 1000)
})

for (const enabled of [true, false]) test(`业务控制${enabled ? '开启' : '关闭'}时可启动真实业务监听，释放插件时关闭监听`, async t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-entry-listener-'))
  const reserved = createServer()
  await new Promise(resolve => reserved.listen(0, '127.0.0.1', resolve))
  const port = reserved.address().port
  await new Promise(resolve => reserved.close(resolve))
  assert.notEqual(port, 18120)
  const ctx = new Context()
  t.after(async () => { await ctx.fiber.dispose(); rmSync(root, { recursive: true, force: true }) })
  const { applyBusinessGateway } = await import('@harness-engineering-platform/hep-gateway/gateway')
  const file = join(root, 'config/business-access.json')
  mkdirSync(join(root, 'config'))
  writeFileSync(file, JSON.stringify({ schemaVersion: 1, enabled, agents: [], gateway: {
    host: '127.0.0.1', port, publicOrigin: `http://127.0.0.1:${port}`, instances: [],
  } }))
  const routes = await applyBusinessGateway(ctx, root)
  assert.deepEqual(routes.readRoutes(), [])
  await assert.rejects(routes.resolveTarget('unknown', 'unknown'), /没有登记/)
  const response = await fetch(`http://127.0.0.1:${port}/`)
  assert.equal(response.status, 200)
  assert.match(await response.text(), /业务|智能体/)
  await ctx.fiber.dispose()
  assert.throws(() => routes.readRoutes(), { name: 'AbortError' })
  await assert.rejects(fetch(`http://127.0.0.1:${port}/`))
})

test('反代入口、业务入口和平台分组各按所属配置解析', t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-entry-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'config'))
  writeFileSync(join(root, 'config/sites.json'), '{"platform":"/tools/hep/"}')
  const file = join(root, 'config/business-access.json')
  const external = 'http://external.example/tools/hep/mcp/groups/ops/v2'
  const saved = JSON.stringify({ gateway: { port: 53106, publicOriginMode: 'auto' },
    operations: [{ target: '/mcp/groups/ops/v2' }, { target: external }] })
  writeFileSync(file, saved)
  const entry = 'https://proxy.example/tools/hep/'
  bindPlatformEntry(root, entry, '0.0.0.0')
  const runtime = effectiveBusinessAccess(root, JSON.parse(saved))
  assert.equal(runtime.gateway.host, '0.0.0.0')
  assert.equal(runtime.gateway.publicOrigin, 'http://proxy.example:53106')
  assert.deepEqual(runtime.operations.map(rule => rule.target), [platformGroupUrl(root, 'ops'), external])
  assert.equal(platformGroupUrl(root, 'ops'), entry + 'mcp/groups/ops/v2')
  assert.equal(platformSourceUrl(root, 'example'), entry + 'mcp/servers/example/v2')
  assert.equal(readFileSync(file, 'utf8'), saved)
  assert.throws(() => bindPlatformEntry(root, 'https://proxy.example/hep/'), /基址不一致/)
  assert.equal(platformEntryUrl(root), entry)
})

test('容器读取当前工作区的只读投影，原子换地址后下一次请求使用新 URL', t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-entry-projection-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const path = platformEntryProjectionPath(root)
  const workspaceFile = join(root, 'workspace.json'), sitesFile = join(root, 'config/sites.json')
  mkdirSync(dirname(sitesFile))
  const workspaceId = 'workspace-projection'
  writeFileSync(workspaceFile, JSON.stringify({ schemaVersion: 1, id: workspaceId }))
  bindPlatformEntryProjection(root, workspaceId)
  assert.throws(() => platformEntryUrl(root), /入口不可用/)
  publishPlatformEntry(root, 'http://platform.example/hep/')
  assert.equal(statSync(dirname(path)).mode & 0o777, 0o711)
  assert.equal(statSync(path).mode & 0o777, 0o644)
  assert.equal(statSync(dirname(dirname(path))).mode & 0o777, 0o700)
  assert.equal(platformGroupUrl(root, 'ops'), 'http://platform.example/hep/mcp/groups/ops/v2')
  writeFileSync(sitesFile, '{"platform":"/tools/hep/"}')
  publishPlatformEntry(root, 'https://platform.example/tools/hep/')
  assert.equal(platformGroupUrl(root, 'ops'), 'https://platform.example/tools/hep/mcp/groups/ops/v2')
  writeFileSync(workspaceFile, '{"schemaVersion":1,"id":"workspace-another"}')
  publishPlatformEntry(root, 'https://platform.example/tools/hep/')
  assert.throws(() => platformEntryUrl(root), /入口不可用/)
  writeFileSync(path, JSON.stringify({ schemaVersion: 1, workspaceId, publicUrl: 'https://platform.example/tools/hep/?fixture=invalid' }))
  assert.throws(() => platformEntryUrl(root), /入口不可用/)
  rmSync(path)
  assert.throws(() => platformEntryUrl(root), /入口不可用/)
})

test('独立 CLI 只复用存活的当前工作区入口，不采用复制来的进程状态', t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-entry-process-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, '.hep/state/platform-service'), { recursive: true })
  mkdirSync(join(root, 'config'))
  writeFileSync(join(root, 'config/business-access.json'), '{"gateway":{"managementUrl":"https://old.example/hep/"}}\n')
  assert.throws(() => platformEntryUrl(root), /入口不可用/)
  const file = join(root, '.hep/state/platform-service/state.json')
  const state = { pid: process.pid, birth: processBirth(process.pid), dataRoot: root, programRoot: defaultProgramRoot(),
    phase: 'running', publicUrl: 'http://127.0.0.1:18121/hep/' }
  writeFileSync(file, JSON.stringify(state))
  assert.equal(runningPlatformEntry(root), state.publicUrl)
  for (const patch of [{ birth: 'old' }, { dataRoot: `${root}/another` }, { pid: 0 }, { programRoot: '/another' }, { phase: 'stopped' }]) {
    writeFileSync(file, JSON.stringify({ ...state, ...patch }))
    assert.equal(runningPlatformEntry(root), undefined)
  }
  const oldServiceRoot = process.env.HARNESS_PLATFORM_SERVICE_ROOT
  t.after(() => {
    if (oldServiceRoot === undefined) delete process.env.HARNESS_PLATFORM_SERVICE_ROOT
    else process.env.HARNESS_PLATFORM_SERVICE_ROOT = oldServiceRoot
  })
  const activeService = join(root, 'separate-platform')
  process.env.HARNESS_PLATFORM_SERVICE_ROOT = activeService
  writeFileSync(file, JSON.stringify({ ...state, programRoot: activeService }))
  assert.equal(runningPlatformEntry(root), state.publicUrl)
  assert.equal(runningPlatformEntry(root, defaultProgramRoot()), undefined)
  writeFileSync(file, JSON.stringify({ ...state, programRoot: activeService, birth: 'old' }))
  assert.equal(runningPlatformEntry(root), undefined)
})

test('管理入口和业务网关可使用各自的本机绑定，重启初始化保留显式业务入口', t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-entry-separate-gateway-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'config'))
  const file = join(root, 'config/business-access.json')
  const management = 'http://192.0.2.20:18120/hep/'
  writeFileSync(file, JSON.stringify({ schemaVersion: 1, enabled: false, agents: [], gateway: {
    host: '127.0.0.1', port: 53106, publicOrigin: 'http://127.0.0.1:53106', publicOriginMode: 'explicit',
    instances: [],
  } }))
  bindPlatformEntry(root, management, '192.0.2.20')
  const { gateway } = effectiveBusinessAccess(root, JSON.parse(readFileSync(file, 'utf8')))
  assert.equal(gateway.publicOrigin, 'http://127.0.0.1:53106')
  assert.equal(gateway.publicOriginMode, 'explicit')
  assert.equal(platformEntryUrl(root), management)
})

test('启动补齐旧配置缺失字段，保留关闭开关、已有登记、自定义地址和密钥', t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-entry-existing-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'config'))
  const file = join(root, 'config/business-access.json')
  const before = { schemaVersion: 1, enabled: false, agents: [], gateway: {
    host: '127.0.0.2', port: 53106, publicOrigin: 'https://business.example',
    sharedSecretFile: 'existing.key', instances: [{ agentId: 'test', instanceId: 'existing', accessMode: 'anonymous' }],
  } }
  writeFileSync(join(root, 'existing.key'), Buffer.alloc(48, 7))
  writeFileSync(file, JSON.stringify(before))
  bindPlatformEntry(root, 'http://127.0.0.1:18120/hep/')
  const after = JSON.parse(readFileSync(file))
  assert.deepEqual(after, before)
  assert.equal(effectiveBusinessAccess(root, after).gateway.publicOrigin, 'https://business.example')
  assert.deepEqual(readFileSync(join(root, 'existing.key')), Buffer.alloc(48, 7))
  const saved = readFileSync(file, 'utf8')
  bindPlatformEntry(root, 'http://127.0.0.1:18120/hep/')
  assert.equal(readFileSync(file, 'utf8'), saved)
  for (const gateway of ['invalid', [], { port: 70000 }, { publicOrigin: 'http://localhost/path' }]) {
    writeFileSync(file, JSON.stringify({ schemaVersion: 1, enabled: true, agents: [], gateway }))
    const invalid = readFileSync(file, 'utf8')
    assert.throws(() => validateBusinessGateway(effectiveBusinessAccess(root, JSON.parse(invalid)).gateway))
    assert.equal(readFileSync(file, 'utf8'), invalid, '配置无效时不得覆盖原文件')
  }
})
