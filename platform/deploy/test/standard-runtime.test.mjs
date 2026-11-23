import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { assertStandardRuntimeDependencies, checkRuntimePeerDependencies } from '../agent/dependencies.mts'
import { assertStandardRuntimeImage } from '../standard-runtime.mts'
import { prepareRuntimeImage } from '../prepare.mts'
import { releasePlan } from '../release-config.mts'
import { pnpmLockCheck } from '../../check/dependency-rules.mts'
import { assertStandaloneRuntimeRole } from '../../../runtime/adapters/dsh-container/runtime-role.mts'
import { fixture, write, catalog, command, writeRuntimeProjection } from './agent-fixture.mjs'

test('标准镜像按 active 清单或明确来源核对依赖，并按智能体报告', t => {
  const f = fixture(t), other = join(f.business, 'agents/beta')
  const manifest = join(f.business, 'manifest.yaml')
  const manifestWithBeta = status => `agents:
- {agent_id: alpha, path: agents/alpha, status: active}
- {agent_id: beta, path: agents/beta, status: ${status}}
`
  write(manifest, manifestWithBeta('inactive'))
  write(join(other, 'harness.yaml'), 'agent: {id: beta}\n')
  write(join(other, 'dsh/managed/package.json'), JSON.stringify({ optionalDependencies: { 'missing-runtime': '^1.0.0' } }))
  assert.deepEqual(assertStandardRuntimeDependencies(f.program, f.data).agents, ['alpha'])
  assert.throws(() => assertStandardRuntimeDependencies(f.program, f.data, { source: 'business:beta' }), /beta.*missing-runtime/s)
  write(manifest, manifestWithBeta('active'))
  assert.throws(() => assertStandardRuntimeDependencies(f.program, f.data), /beta.*missing-runtime/s)
  assert.deepEqual(assertStandardRuntimeDependencies(f.program, f.data, { source: 'business:alpha' }).agents, ['alpha'])
  catalog(f, { 'missing-runtime': '1.0.0' })
  const contract = assertStandardRuntimeDependencies(f.program, f.data)
  assert.deepEqual(contract.agents, ['alpha', 'beta'])
  assert.deepEqual(contract.agentReports.map(({ agent, imports }) => [agent, imports]), [['alpha', []], ['beta', ['missing-runtime']]])
})

test('C-DEP-06 构建只检查所选或 active，发布预检独立检查全清单', t => {
  const f = fixture(t), manifest = join(f.business, 'manifest.yaml')
  const alpha = '- {agent_id: alpha, path: agents/alpha, status: active}\n'
  const beta = '- {agent_id: beta, path: agents/beta, status: inactive}\n'
  write(manifest, 'agents:\n' + alpha + beta)
  write(join(f.program, '.hep/checks.json'), JSON.stringify({ checks: ['C-DEP-06'] }))
  write(join(f.program, '.hep/check-exemptions.yaml'), '[]\n')
  command('git', ['init', '-q'], f.program)
  command('git', ['add', '.hep'], f.program)
  command('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', '登记检查'], f.program)
  write(join(f.business, 'agents/beta/harness.yaml'), 'agent: {id: beta}\n')
  write(join(f.business, 'agents/beta/dsh/managed/package.json'), JSON.stringify({ dependencies: { 'fixture-missing': '1.0.0' } }))
  const invoke = (path, ...args) => spawnSync(process.execPath, [fileURLToPath(new URL(path, import.meta.url)), ...args],
    { env: { ...process.env, HEP_DATA_ROOT: f.data }, encoding: 'utf8', timeout: 10000 })
  const buildCheck = (...args) => invoke('../standard-runtime-cli.mts', f.program, f.data, ...args)
  const audit = (...args) => invoke('../../hep.mts', 'image', 'audit-dependencies', '--root', f.program, '--data-root', f.data, ...args, '--json')
  const gate = () => invoke('../../hep.mts', 'check', '--root', f.program, '--point', 'B', '--id', 'C-DEP-06', '--json')
  for (const [scope, args] of [['active', []], ['selected', ['--agent', 'business:alpha']]]) {
    const result = buildCheck(...args)
    assert.equal(result.status, 0, result.stderr)
    const receipt = JSON.parse(result.stdout)
    assert.equal(receipt.scope, scope)
    assert.deepEqual(receipt.agents, ['alpha'])
  }
  const checked = gate()
  assert.equal(checked.status, 0, checked.stderr || checked.stdout)
  assert.notEqual(buildCheck('--release-audit').status, 0)
  const failure = audit()
  assert.notEqual(failure.status, 0)
  assert.match(failure.stderr, /beta.*fixture-missing/)
  assert.notEqual(audit('--agent', 'business:alpha').status, 0)
  catalog(f, { 'fixture-missing': '1.0.0' })
  const success = audit('--runtime-role', 'managed', '--arch', 'amd64')
  assert.equal(success.status, 0, success.stderr)
  const receipt = JSON.parse(success.stdout)
  assert.equal(receipt.scope, 'release')
  assert.equal(receipt.role, 'managed')
  assert.deepEqual(receipt.agents, ['alpha', 'beta'])
  write(manifest, 'agents:\n' + alpha + alpha + beta)
  assert.match(buildCheck().stderr, /重复智能体/)
  const blocked = gate()
  assert.equal(blocked.status, 1)
  assert.match(blocked.stdout, /重复智能体/)
})

test('固定来源的依赖按实际 Git 资产校验', t => {
  const f = fixture(t, 'amd64', 'business:alpha@locked')
  write(join(f.candidate, 'dsh/managed/package.json'), JSON.stringify({ dependencies: { 'missing-at-head': '1.0.0' } }))
  assert.throws(() => assertStandardRuntimeDependencies(f.program, f.data, { source: 'business:alpha' }), /missing-at-head/)
  const pinned = command('git', ['rev-parse', 'refs/tags/locked'], f.business)
  for (const source of ['business:alpha@locked', `business:alpha@${pinned}`]) {
    const contract = assertStandardRuntimeDependencies(f.program, f.data, { source })
    assert.deepEqual(contract.agentReports, [{ agent: 'alpha', source, imports: [], python: [], problems: [] }])
  }
})

test('无清单业务脚本和平台注入的 MCP 入口也不得漏锁依赖', t => {
  const f = fixture(t)
  write(join(f.candidate, 'dsh/managed/entry.mjs'), "import '@modelcontextprotocol/server'\n")
  assert.throws(() => assertStandardRuntimeDependencies(f.program, f.data), /alpha.*@modelcontextprotocol\/server/s)
  catalog(f, { '@modelcontextprotocol/server': '2.0.0' })
  write(join(f.program, 'platform/plugin/package.json'), JSON.stringify({ dependencies: { '@modelcontextprotocol/server': '^3.0.0' } }))
  const artifact = 'alternate-runtime.js'
  const source = join(f.program, 'platform/plugin/lib', artifact)
  write(source, "import '@modelcontextprotocol/server'\n")
  writeRuntimeProjection(f.program, { [artifact]: ['@modelcontextprotocol/server'] })
  assert.throws(() => assertStandardRuntimeDependencies(f.program, f.data), /platform\/alternate-runtime.js.*server/s)
  write(source, 'export {}\n')
  assert.throws(() => assertStandardRuntimeDependencies(f.program, f.data), /平台业务依赖投影与产物不一致/)
})

test('托管锁仅略过实际替换的原生 MCP manager 入口，独立包继续校验其依赖', t => {
  const f = fixture(t)
  const managed = join(f.candidate, 'dsh/managed')
  const harness = join(f.candidate, 'harness.yaml')
  write(harness, readFileSync(harness, 'utf8').replace('loadable_assets:\n', 'loadable_assets:\n  profile_manifest: dsh/managed/web-profile.package.json\n'))
  const entry = "import '@modelcontextprotocol/server'\n"
  write(join(managed, 'mcp-manager/index.mjs'), entry)
  catalog(f, { '@modelcontextprotocol/server': '2.0.0', zod: '4.6.6' })
  assert.throws(() => assertStandardRuntimeDependencies(f.program, f.data, { role: 'managed' }), /index\.mjs.*server/)
  const seed = join(managed, 'web-profile.seed.patch.yml')
  write(seed, '- id: mcp-session-manager\n  name: file:///opt/dsh-managed/mcp-manager/index.mjs\n  config: {}\n')
  assert.deepEqual(assertStandardRuntimeDependencies(f.program, f.data, { role: 'managed' }).node, { zod: '4.6.6' })
  assert.ok(assertStandardRuntimeDependencies(f.program, f.data).node['@modelcontextprotocol/server'])
  write(join(managed, 'other.mjs'), entry)
  assert.throws(() => assertStandardRuntimeDependencies(f.program, f.data, { role: 'managed' }), /other\.mjs.*server/)
  assert.throws(() => assertStandaloneRuntimeRole({ 'io.hep.runtime-role': 'managed' }), /包含浏览器/)
  assert.doesNotThrow(() => assertStandaloneRuntimeRole())
})

test('标准依赖版本或完整性摘要未锁定即失败', t => {
  const f = fixture(t)
  catalog(f, { zod: '4.6.6' })
  const path = join(f.program, 'runtime/adapters/dsh-container/standalone-deps/package-lock.json')
  const lock = JSON.parse(readFileSync(path, 'utf8'))
  delete lock.packages['node_modules/zod'].integrity
  write(path, JSON.stringify(lock))
  assert.throws(() => assertStandardRuntimeDependencies(f.program, f.data), /完整性摘要.*zod/)
})

test('C-DEP-03 按来源检查对等依赖，兼容的可选缺失不影响打包', t => {
  const f = fixture(t)
  catalog(f, { zod: '4.6.6' })
  const path = join(f.candidate, 'dsh/managed/package.json')
  const peer = { peerDependencies: { zod: '^4.6.6', 'extra-peer': '*' }, peerDependenciesMeta: { 'extra-peer': { optional: true } } }
  write(path, JSON.stringify(peer))
  assert.deepEqual(checkRuntimePeerDependencies(f.program, f.data, { source: 'business:alpha' }), [])
  peer.peerDependencies.zod = '^5.0.0'
  write(path, JSON.stringify(peer))
  assert.deepEqual(checkRuntimePeerDependencies(f.program, f.data), [{ path: 'alpha/dsh/managed/package.json', message: 'C-DEP-03 zod 要求 ^5.0.0，锁定 Runtime 4.6.6' }])
  assert.throws(() => assertStandardRuntimeDependencies(f.program, f.data, { source: 'business:alpha' }), /C-DEP-03.*zod/)
})

test('C-DEP-03 冻结源码可通过符号链接使用锁定离线 DSH，安装闭包仍限制实际根', t => {
  const f = fixture(t), runtime = join(f.root, 'locked-dsh')
  const lock = 'lockfileVersion: 9.0\n'
  write(join(runtime, 'pnpm-lock.yaml'), lock)
  write(join(runtime, 'package.json'), JSON.stringify({ version: '0.2.2-rc.2', packageManager: 'pnpm@11.28.5' }))
  write(join(runtime, 'apps/cli/package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', dependencies: { '@deepseek-ai/cordis': '4.1.0' } }))
  write(join(runtime, 'node_modules/@deepseek-ai/cordis/package.json'), JSON.stringify({ name: '@deepseek-ai/cordis', version: '4.1.0' }))
  write(join(f.program, 'runtime/adapters/dsh-container/source.lock.json'), JSON.stringify({
    commit: 'a'.repeat(40), tree: 'b'.repeat(40), cli_version: '0.2.2-rc.2', repository: 'https://example.test/dsh.git',
    package_manager: 'pnpm@11.28.5', pnpm_lock_sha256: createHash('sha256').update(lock).digest('hex'),
  }))
  const explicit = process.env.HEP_DSH_DECLARATIONS_ROOT
  delete process.env.HEP_DSH_DECLARATIONS_ROOT
  t.after(() => { if (explicit !== undefined) process.env.HEP_DSH_DECLARATIONS_ROOT = explicit })
  symlinkSync(runtime, join(f.program, 'runtime/dsh'))
  write(join(f.candidate, 'dsh/managed/package.json'), JSON.stringify({ peerDependencies: { '@deepseek-ai/cordis': '^4.0.4' } }))
  assert.deepEqual(checkRuntimePeerDependencies(f.program, f.data), [])
  const outside = join(f.root, 'foreign-package')
  write(join(outside, 'package.json'), JSON.stringify({ name: '@deepseek-ai/foreign', version: '1.0.0' }))
  symlinkSync(outside, join(runtime, 'node_modules/@deepseek-ai/foreign'))
  write(join(runtime, 'apps/cli/package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', dependencies: { '@deepseek-ai/foreign': '1.0.0' } }))
  assert.throws(() => checkRuntimePeerDependencies(f.program, f.data), /DSH dependency resolved outside immutable installation/)
})

test('C-DEP-04 拒绝当前锁以外的包与被替换的实际安装锁', t => {
  const f = fixture(t)
  // 用同一个解析器安装链接为夹具提供 YAML 解析；项目依赖树留在独立空目录。
  const root = join(f.root, 'dependency-closure')
  const lock = 'packages:\n  sample@1.0.0: {}\n'
  for (const path of ['platform/plugin', 'runtime/adapters/dsh-web']) {
    write(join(root, path, 'pnpm-lock.yaml'), lock)
    write(join(root, path, 'node_modules/.pnpm/lock.yaml'), lock)
    write(join(root, path, 'node_modules/.pnpm/sample@1.0.0/node_modules/sample/package.json'), '{"name":"sample","version":"1.0.0"}')
  }
  symlinkSync(new URL('../../plugin/node_modules/yaml', import.meta.url), join(root, 'platform/plugin/node_modules/yaml'), 'dir')
  assert.deepEqual(pnpmLockCheck.run({ root }), [])
  const web = join(root, 'runtime/adapters/dsh-web/node_modules/.pnpm')
  write(join(web, 'sample@0.9.0/node_modules/sample/package.json'), '{"name":"sample","version":"0.9.0"}')
  assert.match(pnpmLockCheck.run({ root })[0].message, /包 sample@0\.9\.0/)
  write(join(web, 'lock.yaml'), 'packages: {}\n')
  assert.match(pnpmLockCheck.run({ root })[0].message, /与仓库锁不一致/)
})

test('每次缓存复用均在断网容器实测，镜像启动失败禁止返回可用资源', async t => {
  const f = fixture(t), archive = join(f.resources, 'images/dsh-runtime.tar')
  for (let n = 0; n < 2; n++) await prepareRuntimeImage(f.program, 'amd64', archive, undefined, {}, f.data)
  const runs = readFileSync(f.trace, 'utf8').trim().split('\n').map(JSON.parse).filter(args => args[0] === 'run')
  assert.equal(runs.length, 2)
  for (const args of runs) {
    assert.equal(args[args.indexOf('--network') + 1], 'none')
    assert.equal(args[args.indexOf('--pull') + 1], 'never')
    assert.ok(args.includes('--read-only'))
  }
  write(join(f.root, 'audit-bin/docker'), '#!/bin/sh\nexit 81\n', 0o755)
  assert.throws(() => assertStandardRuntimeImage(f.program, f.data, 'amd64', { archive }), /81|docker|Command/i)
})

test('直接构建入口使用不可变镜像 ID，收紧 umask 后非 root 仍可读取探针', t => {
  const f = fixture(t)
  const previousMask = process.umask(0o077)
  try {
    assert.equal(assertStandardRuntimeImage(f.program, f.data, 'amd64', { tag: 'dsh:fixture-amd64' }).status, 'passed')
  } finally { process.umask(previousMask) }
  const run = readFileSync(f.trace, 'utf8').trim().split('\n').map(JSON.parse).find(args => args[0] === 'run')
  assert.match(run[run.length - 2], /^sha256:[0-9a-f]{64}$/)
})

test('按实际镜像用途运行离线审计，独立包拒绝托管镜像', t => {
  const f = fixture(t, 'amd64', 'business:alpha', { role: 'managed' })
  catalog(f, { '@modelcontextprotocol/server': '2.0.0' })
  const tag = 'dsh:fixture-amd64'
  assert.equal(assertStandardRuntimeImage(f.program, f.data, 'amd64', { tag }).role, 'managed')
  assert.throws(() => assertStandardRuntimeImage(f.program, f.data, 'amd64', { tag, role: 'standalone' }), /实际为 managed/)
  const calls = readFileSync(f.trace, 'utf8').trim().split('\n').map(JSON.parse).filter(args => args[0] === 'run')
  assert.equal(calls.length, 1)
  assert.ok(calls[0].includes('--read-only'))
})

test('离线平台准备和计划识别托管归档，独立业务准备保留 standalone 合同', async t => {
  const f = fixture(t, 'amd64', 'business:alpha', { role: 'managed' })
  const archive = join(f.resources, 'images/dsh-runtime.tar')
  write(join(f.data, 'config/deployment.yaml'), JSON.stringify({ schemaVersion: 1, environments: { lab: { arch: 'amd64',
    platform: { assetsDir: 'program:.local/assets', imageArchive: 'data:../resources/images/dsh-runtime.tar' },
    agent: { resourcesDir: 'program:.local/agent', mode: 'offline' },
  } } }))
  const prepared = await prepareRuntimeImage(f.program, 'amd64', archive, undefined, {}, f.data)
  assert.equal(prepared.labels['io.hep.runtime-role'], 'managed')
  assert.equal(releasePlan(f.program, f.data, 'lab').image.role, 'managed')
  await assert.rejects(prepareRuntimeImage(f.program, 'amd64', archive, 'business:alpha', {}, f.data), /需要|要求包含浏览器/)
})
