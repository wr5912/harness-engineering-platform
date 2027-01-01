import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, symlinkSync, unlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { assertStandardRuntimeDependencies, checkRuntimePeerDependencies } from '../agent/dependencies.mts'
import { assertStandardRuntimeImage, runtimeDependencyProbe } from '../standard-runtime.mts'
import { assertDshNativePrebuilds } from '../../../runtime/hep-business-runtime/adapter/dsh-native-prebuilds.mjs'
import { prepareRuntimeImage } from '../prepare.mts'
import { bundlePaths } from '../bundle-layout.mts'
import { assertOfflineProgramDependencies } from '../program-dependencies.mts'
import { releasePlan } from '../release-config.mts'
import { pnpmLockCheck } from '../../../../scripts/check/dependency-rules.mts'
import { pythonDependencyQuery, runtimeProbeCommand, verifyPythonDependencyObservations } from '../../../runtime/hep-business-runtime/adapter/python-dependency-probe.mts'
import { fixture, write, catalog, command, elf, writeDshNativePrebuildFixture, writeRuntimeProjection } from './agent-fixture.mjs'

const webBundle = 'dsh-home/profiles/web/harness-bundle'
const dependencyPlugin = `${webBundle}/plugins/fixture-dependencies`
const nativeHarness = id => JSON.stringify({ schema_version: '3.0', agent: { id },
  loadable_assets: { home: 'dsh-home', profile: 'web', preset_id: id } })

test('DSH 原生制品按自身的目标架构清单验证，缺件、错误架构和权限均拒绝', t => {
  const dsh = join(fixture(t).root, 'dsh-prebuilds')
  for (const arch of ['amd64', 'arm64']) {
    const directory = writeDshNativePrebuildFixture(dsh, arch)
    const launcher = join(directory, 'bin/landlock-run')
    const musl = join(directory, 'bin/musl/system.node')
    assert.doesNotThrow(() => assertDshNativePrebuilds(dsh, arch))
    chmodSync(launcher, 0o644)
    assert.throws(() => assertDshNativePrebuilds(dsh, arch), /Landlock 启动器不可执行/)
    chmodSync(launcher, 0o755)
    unlinkSync(musl)
    assert.throws(() => assertDshNativePrebuilds(dsh, arch), /缺少 DSH 原生产物.*musl/)
    write(musl, elf(arch === 'amd64' ? 'arm64' : 'amd64'))
    assert.throws(() => assertDshNativePrebuilds(dsh, arch), /ELF 架构不匹配.*musl/)
  }
})

test('标准镜像按 active 清单或明确来源核对依赖，并按智能体报告', t => {
  const f = fixture(t), other = join(f.business, 'agents/beta')
  const manifest = join(f.business, 'manifest.yaml')
  const manifestWithBeta = status => `agents:
- {agent_id: alpha, path: agents/alpha, status: active}
- {agent_id: beta, path: agents/beta, status: ${status}}
`
  write(manifest, manifestWithBeta('inactive'))
  write(join(other, 'harness.yaml'), nativeHarness('beta'))
  write(join(other, dependencyPlugin, 'package.json'), JSON.stringify({ optionalDependencies: { 'missing-runtime': '^1.0.0' } }))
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
  write(join(f.business, 'agents/beta/harness.yaml'), nativeHarness('beta'))
  write(join(f.business, 'agents/beta', dependencyPlugin, 'package.json'), JSON.stringify({ dependencies: { 'fixture-missing': '1.0.0' } }))
  const invoke = (path, ...args) => spawnSync(process.execPath, [fileURLToPath(new URL(path, import.meta.url)), ...args],
    { env: { ...process.env, HEP_DATA_ROOT: f.data }, encoding: 'utf8', timeout: 10000 })
  const buildCheck = (...args) => invoke('../standard-runtime-cli.mts', f.program, f.data, ...args)
  const audit = (...args) => invoke('../../../../apps/cli/hep.mts', 'image', 'audit-dependencies', '--root', f.program, '--data-root', f.data, ...args, '--json')
  const gate = () => invoke('../../../../apps/cli/hep.mts', 'check', '--root', f.program, '--point', 'B', '--id', 'C-DEP-06', '--json')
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
  const success = audit('--arch', 'amd64')
  assert.equal(success.status, 0, success.stderr)
  const receipt = JSON.parse(success.stdout)
  assert.equal(receipt.scope, 'release')
  assert.equal(receipt.role, undefined)
  assert.deepEqual(receipt.agents, ['alpha', 'beta'])
  write(manifest, 'agents:\n' + alpha + alpha + beta)
  assert.match(buildCheck().stderr, /重复智能体/)
  const blocked = gate()
  assert.equal(blocked.status, 1)
  assert.match(blocked.stdout, /重复智能体/)
})

test('固定来源的依赖按实际 Git 资产校验', t => {
  const f = fixture(t, 'amd64', 'business:alpha@locked')
  write(join(f.candidate, dependencyPlugin, 'package.json'), JSON.stringify({ dependencies: { 'missing-at-head': '1.0.0' } }))
  assert.throws(() => assertStandardRuntimeDependencies(f.program, f.data, { source: 'business:alpha' }), /missing-at-head/)
  const pinned = command('git', ['rev-parse', 'refs/tags/locked'], f.business)
  for (const source of ['business:alpha@locked', `business:alpha@${pinned}`]) {
    const contract = assertStandardRuntimeDependencies(f.program, f.data, { source })
    assert.deepEqual(contract.agentReports, [{ agent: 'alpha', source, imports: [], python: [], problems: [] }])
  }
})

test('标准 Runtime 的依赖和对等包校验拒绝旧装载合同', t => {
  const f = fixture(t, 'amd64', 'business:alpha', { legacy: true })
  assert.throws(() => assertStandardRuntimeDependencies(f.program, f.data), /使用 dsh-home 的 Harness v3/)
  assert.throws(() => checkRuntimePeerDependencies(f.program, f.data), /使用 dsh-home 的 Harness v3/)
})

test('无清单业务脚本和平台注入的 MCP 入口也不得漏锁依赖', t => {
  const f = fixture(t)
  write(join(f.candidate, dependencyPlugin, 'entry.mjs'), "import '@modelcontextprotocol/server'\n")
  assert.throws(() => assertStandardRuntimeDependencies(f.program, f.data), /alpha.*@modelcontextprotocol\/server/s)
  write(join(f.candidate, dependencyPlugin, 'entry.mjs'), 'export {}\n')
  catalog(f, { jose: '6.2.12' })
  write(join(f.program, 'packages/tooling/hep-deploy/platform-support/plugin/package.json'), JSON.stringify({ dependencies: { jose: '^7.0.0' } }))
  write(join(f.program, 'packages/tooling/hep-deploy/platform-support/plugin/lib/mcp-manager.js'), "import 'jose'\n")
  assert.throws(() => assertStandardRuntimeDependencies(f.program, f.data), /依赖投影与产物不一致.*mcp-manager\.js/)
  writeRuntimeProjection(f.program, ['jose'])
  assert.throws(() => assertStandardRuntimeDependencies(f.program, f.data), /platform\/mcp-manager\.js.*jose/s)
})

test('仅核对选定原生 Profile 的 Bundle、Skill 和项目依赖', t => {
  const f = fixture(t)
  const plugin = `${webBundle}/plugins/report`
  write(join(f.candidate, 'harness.yaml'), `schema_version: '3.0'
agent: {id: alpha}
loadable_assets: {home: dsh-home, profile: web, preset_id: alpha}
project_workspace: {path: project}
`)
  write(join(f.candidate, 'dsh-home/profiles/web/package.json'), '{"dependencies":{"@hep-business/alpha":"link:./harness-bundle"}}')
  write(join(f.candidate, 'dsh-home/profiles/sdk/harness-bundle/plugins/other/index.mjs'), "import 'unused-profile-package'\n")
  write(join(f.candidate, plugin, 'package.json'), JSON.stringify({ peerDependencies: { zod: '^5.0.0' } }))
  write(join(f.candidate, plugin, 'index.mjs'), "import 'nanoid'\n")
  write(join(f.candidate, 'project/report/package.json'), JSON.stringify({ dependencies: { yaml: '^2.8.1' } }))
  write(join(f.candidate, 'dsh-home/skills/report/requirements.txt'), 'packaging==25.0\n')
  catalog(f, { zod: '4.6.6', yaml: '2.8.1' }, 'packaging==25.0\n')
  assert.deepEqual(checkRuntimePeerDependencies(f.program, f.data), [{
    path: `alpha/${plugin}/package.json`, message: 'C-DEP-03 zod 要求 ^5.0.0，锁定 Runtime 4.6.6',
  }])
  assert.throws(() => assertStandardRuntimeDependencies(f.program, f.data), /未锁定第三方导入 nanoid/)
  write(join(f.candidate, plugin, 'package.json'), JSON.stringify({ peerDependencies: { zod: '^4.6.6' } }))
  catalog(f, { zod: '4.6.6', yaml: '2.8.1', nanoid: '5.1.6' }, 'packaging==25.0\n')
  assert.deepEqual(assertStandardRuntimeDependencies(f.program, f.data).agentReports, [{
    agent: 'alpha', source: 'business:alpha', imports: ['nanoid', 'yaml', 'zod'], python: ['packaging==25.0'], problems: [],
  }])
})

test('断网探针拒绝镜像安装树中的 MCP 服务端包', t => {
  const f = fixture(t), bin = join(f.root, 'audit-bin')
  write(join(bin, 'npm'), '#!/bin/sh\necho /opt/dsh-standalone/dependencies/node_modules/jose/node_modules/@modelcontextprotocol/server\n', 0o755)
  const input = runtimeDependencyProbe({ role: 'managed', agents: ['alpha'], node: {}, imports: [], python: [] })
  const result = spawnSync(process.execPath, ['--input-type=module'], { input, encoding: 'utf8', env: { ...process.env, PATH: join(f.root, 'audit-bin') + ':' + process.env.PATH } })
  assert.equal(result.status, 1, result.stderr)
  assert.match(result.stderr, /服务端依赖.*@modelcontextprotocol\/server/)
})

test('仅有镜像 Python 锁的 Node 业务不启动 Python 探针', t => {
  const f = fixture(t), bin = join(f.root, 'probe-bin'), store = join(f.root, 'native-store')
  write(join(store, '.keep'), '')
  write(join(bin, 'npm'), '#!/bin/sh\nexit 0\n', 0o755)
  write(join(bin, 'python3'), '#!/bin/sh\necho "unexpected Python command" >&2\nexit 81\n', 0o755)
  const cli = join(f.root, 'dsh/apps/cli/package.json')
  write(cli, '{}')
  const input = runtimeDependencyProbe({ role: 'standalone', agents: ['alpha'], agentReports: [{ python: [] }],
    node: {}, imports: [], python: ['packaging==25.0'] })
    .replace("'/opt/dsh/node_modules/.pnpm'", JSON.stringify(store))
    .replace("'/opt/dsh/apps/cli/package.json'", JSON.stringify(cli))
  const runProbe = () => spawnSync(process.execPath, ['--input-type=module'], { input, encoding: 'utf8', env: { ...process.env, PATH: bin } })
  assert.match(runProbe().stderr, /Cannot find module '@deepseek-ai\/dsh-sdk-client'/)
  write(join(f.root, 'dsh/apps/cli/node_modules/@deepseek-ai/dsh-sdk-client/index.js'), 'export {}')
  const result = runProbe()
  assert.equal(result.status, 0, result.stderr)
  assert.equal(JSON.parse(result.stdout).status, 'passed')
})

test('共享探针用原生 Python 查询 marker、版本和导入，匹配回执才通过', t => {
  const python = [process.env.HEP_PYTHON, '/usr/bin/python3', 'python3'].filter(Boolean).map(entry =>
    spawnSync(entry, ['-c', 'import packaging,sys;print(sys.executable)'], { encoding: 'utf8' })).find(result => result.status === 0)?.stdout.trim()
  if (!python) return t.skip('需要本机 Python 及已安装的 packaging 才能验证原生查询')
  const f = fixture(t), bin = join(f.root, 'native-probe-bin'), site = join(f.root, 'python-site')
  const distribution = join(site, 'hep_probe_sample-1.2.3.dist-info')
  write(join(distribution, 'METADATA'), 'Metadata-Version: 2.1\nName: hep-probe-sample\nVersion: 1.2.3\n')
  write(join(distribution, 'top_level.txt'), 'hep_probe_sample\n')
  const module = join(site, 'hep_probe_sample.py')
  write(module, 'print("fixture import chatter")\n')
  write(join(bin, 'python3'), `#!${process.execPath}\nconst result = require('node:child_process').spawnSync(${JSON.stringify(python)}, process.argv.slice(2), { stdio: 'inherit' });\nprocess.exitCode = result.status ?? 1;\n`, 0o755)
  const probe = requirements => {
    const input = `${runtimeProbeCommand}\n${pythonDependencyQuery(requirements)}\nconsole.log(pythonObservations);`
    const result = spawnSync(process.execPath, ['--input-type=module'], { input, encoding: 'utf8',
      env: { ...process.env, PATH: bin, PYTHONPATH: site, PYTHONDONTWRITEBYTECODE: '1' } })
    assert.equal(result.status, 0, result.stderr)
    return result.stdout
  }
  const requirements = ['hep-probe-absent>=1; python_version < "0"', 'hep-probe-sample~=1.2.0']
  const verified = probe(requirements)
  assert.deepEqual(verifyPythonDependencyObservations(requirements, verified), { status: 'passed', checked: 1, skipped: 1 })
  assert.throws(() => verifyPythonDependencyObservations(requirements, JSON.stringify(JSON.parse(verified).reverse())), /观测与声明不一致/)
  const incompatible = ['hep-probe-sample>=2']
  assert.throws(() => verifyPythonDependencyObservations(incompatible, probe(incompatible)), /expected >=2, got 1.2.3/)
  write(module, 'raise ImportError("fixture broken import")\n')
  assert.throws(() => verifyPythonDependencyObservations(requirements, probe(requirements)), /无法导入.*fixture broken import/)
})

test('原生 DSH 交付裁剪只删除 MCP 服务端测试依赖', t => {
  const f = fixture(t)
  const root = join(f.root, 'dsh')
  const client = join(root, 'packages/mcp/mcp-client')
  const modules = join(client, 'node_modules/@modelcontextprotocol')
  const store = join(root, 'node_modules/.pnpm')
  const serverEntry = join(store, '@modelcontextprotocol+server@2.2.0')
  const nodeEntry = join(store, '@modelcontextprotocol+node@2.0.0')
  const clientEntry = join(store, '@modelcontextprotocol+client@2.2.0')
  write(join(serverEntry, 'package.json'), '{}')
  write(join(nodeEntry, 'package.json'), '{}')
  write(join(clientEntry, 'package.json'), '{}')
  write(join(root, 'packages/experimental/cua-mcp/package.json'), JSON.stringify({
    dependencies: { '@modelcontextprotocol/server': '2.2.0' },
  }))
  write(join(client, 'package.json'), JSON.stringify({
    dependencies: { '@modelcontextprotocol/client': '2.2.0' },
    devDependencies: { '@modelcontextprotocol/node': '2.0.0' },
  }))
  write(join(modules, 'client/package.json'), '{}')
  symlinkSync(serverEntry, join(modules, 'server'), 'dir')
  symlinkSync(nodeEntry, join(modules, 'node'), 'dir')
  write(join(f.root, 'audit-bin/npm'), '#!/bin/sh\nexit 0\n', 0o755)
  write(join(f.root, 'audit-bin/python3'), '#!/bin/sh\nexit 0\n', 0o755)
  const cli = join(root, 'apps/cli/package.json')
  write(cli, '{}')
  write(join(root, 'apps/cli/node_modules/@deepseek-ai/dsh-sdk-client/index.js'), 'export {}')
  const input = runtimeDependencyProbe({ agents: [], node: {}, imports: [], python: [] })
    .replace("'/opt/dsh/node_modules/.pnpm'", JSON.stringify(store))
    .replace("'/opt/dsh/apps/cli/package.json'", JSON.stringify(cli))
  const runProbe = () => spawnSync(process.execPath, ['--input-type=module'], { input, encoding: 'utf8', env: { ...process.env, PATH: join(f.root, 'audit-bin') + ':' + process.env.PATH } })
  const probe = runProbe()
  assert.equal(probe.status, 1, probe.stderr)
  assert.match(probe.stderr, /原生 DSH.*@modelcontextprotocol\/node/)

  const script = fileURLToPath(new URL('../../../runtime/hep-business-runtime/adapter/omit-dsh-mcp-test-deps.mts', import.meta.url))
  const prune = () => spawnSync(process.execPath, [script, root], { encoding: 'utf8' })
  write(join(root, 'package.json'), '{"optionalDependencies":{"@modelcontextprotocol/node":"2.0.0"}}')
  assert.match(prune().stderr, /运行时依赖.*@modelcontextprotocol\/node/)
  assert.ok(existsSync(nodeEntry))
  write(join(root, 'package.json'), '{}')
  const result = prune()
  assert.equal(result.status, 0, result.stderr)
  assert.ok(!existsSync(nodeEntry))
  assert.ok(!existsSync(join(modules, 'node')))
  assert.ok(existsSync(serverEntry))
  assert.ok(existsSync(join(modules, 'server')))
  assert.ok(existsSync(clientEntry))
  assert.ok(existsSync(join(modules, 'client')))
  const verified = runProbe()
  assert.equal(verified.status, 0, verified.stderr)
})

test('标准依赖版本或完整性摘要未锁定即失败', t => {
  const f = fixture(t)
  catalog(f, { zod: '4.6.6' })
  const path = join(f.program, 'packages/runtime/hep-business-runtime/adapter/standalone-deps/package-lock.json')
  const lock = JSON.parse(readFileSync(path, 'utf8'))
  delete lock.packages['node_modules/zod'].integrity
  write(path, JSON.stringify(lock))
  assert.throws(() => assertStandardRuntimeDependencies(f.program, f.data), /完整性摘要.*zod/)
})

test('C-DEP-03 按来源检查对等依赖，兼容的可选缺失不影响打包', t => {
  const f = fixture(t)
  catalog(f, { zod: '4.6.6' })
  const path = join(f.candidate, dependencyPlugin, 'package.json')
  const peer = { peerDependencies: { zod: '^4.6.6', 'extra-peer': '*' }, peerDependenciesMeta: { 'extra-peer': { optional: true } } }
  write(path, JSON.stringify(peer))
  assert.deepEqual(checkRuntimePeerDependencies(f.program, f.data, { source: 'business:alpha' }), [])
  peer.peerDependencies.zod = '^5.0.0'
  write(path, JSON.stringify(peer))
  assert.deepEqual(checkRuntimePeerDependencies(f.program, f.data), [{ path: `alpha/${dependencyPlugin}/package.json`, message: 'C-DEP-03 zod 要求 ^5.0.0，锁定 Runtime 4.6.6' }])
  assert.throws(() => assertStandardRuntimeDependencies(f.program, f.data, { source: 'business:alpha' }), /C-DEP-03.*zod/)
})

test('C-DEP-03 冻结源码可通过符号链接使用锁定离线 DSH，安装闭包仍限制实际根', t => {
  const f = fixture(t), runtime = join(f.root, 'locked-dsh')
  const lock = 'lockfileVersion: 9.0\n'
  write(join(runtime, 'pnpm-lock.yaml'), lock)
  write(join(runtime, 'package.json'), JSON.stringify({ version: '0.3.0-rc.1', packageManager: 'pnpm@11.28.5' }))
  write(join(runtime, 'apps/cli/package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', dependencies: { '@deepseek-ai/cordis': '4.1.0' } }))
  write(join(runtime, 'node_modules/@deepseek-ai/cordis/package.json'), JSON.stringify({ name: '@deepseek-ai/cordis', version: '4.1.0' }))
  for (const version of ['18.3.1', '19.3.1']) {
    write(join(runtime, `node_modules/.pnpm/react@${version}/node_modules/react/package.json`), JSON.stringify({ name: 'react', version }))
  }
  write(join(runtime, 'apps/web/node_modules/.keep'), '')
  symlinkSync(join(runtime, 'node_modules/.pnpm/react@19.3.1/node_modules/react'), join(runtime, 'apps/web/node_modules/react'), 'dir')
  write(join(f.program, 'packages/runtime/hep-business-runtime/adapter/source.lock.json'), JSON.stringify({
    commit: 'a'.repeat(40), tree: 'b'.repeat(40), cli_version: '0.3.0-rc.1', repository: 'https://example.test/dsh.git',
    package_manager: 'pnpm@11.28.5', pnpm_lock_sha256: createHash('sha256').update(lock).digest('hex'),
  }))
  const explicit = process.env.HEP_DSH_DECLARATIONS_ROOT
  delete process.env.HEP_DSH_DECLARATIONS_ROOT
  t.after(() => { if (explicit !== undefined) process.env.HEP_DSH_DECLARATIONS_ROOT = explicit })
  const plugin = join(f.candidate, dependencyPlugin, 'package.json')
  write(plugin, JSON.stringify({ peerDependencies: { '@deepseek-ai/cordis': '^4.0.4' } }))

  const packaged = { root: join(f.root, 'platform-media'), gitRepository: f.business }
  const offline = join(packaged.root, bundlePaths.offline)
  mkdirSync(offline, { recursive: true })
  symlinkSync(runtime, join(offline, 'dsh'))
  cpSync(f.business, join(packaged.root, bundlePaths.business), { recursive: true })
  const packagedDependencies = () => assertStandardRuntimeDependencies(f.program, f.data, { packagedSources: packaged })
  assert.deepEqual(packagedDependencies().agents, ['alpha'])
  write(join(runtime, 'pnpm-lock.yaml'), lock + '# invalid\n')
  assert.throws(packagedDependencies, /DSH 声明目录.*锁摘要不匹配/)
  write(join(runtime, 'pnpm-lock.yaml'), lock)

  mkdirSync(join(f.program, '.hep/toolchain/installed'), { recursive: true })
  symlinkSync(runtime, join(f.program, '.hep/toolchain/installed/dsh'))
  unlinkSync(join(offline, 'dsh'))
  assert.throws(packagedDependencies, /未找到与.*一致的 DSH 声明/)
  write(plugin, JSON.stringify({ peerDependencies: { '@deepseek-ai/cordis': '^4.0.4', react: '^19.3.1' } }))
  assert.deepEqual(checkRuntimePeerDependencies(f.program, f.data), [])
  write(plugin, JSON.stringify({ peerDependencies: { react: '^18.0.0' } }))
  assert.match(checkRuntimePeerDependencies(f.program, f.data)[0].message, /react .*锁定 Runtime 19\.3\.1/)
  write(plugin, JSON.stringify({ peerDependencies: { '@deepseek-ai/cordis': '^4.0.4' } }))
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
  for (const path of ['packages/tooling/hep-deploy/platform-support/plugin', 'apps/web/dsh-adapter']) {
    write(join(root, path, 'package.json'), '{}\n')
    write(join(root, path, 'pnpm-lock.yaml'), lock)
    write(join(root, path, 'node_modules/.pnpm/lock.yaml'), lock)
    write(join(root, path, 'node_modules/.pnpm/sample@1.0.0/node_modules/sample/package.json'), '{"name":"sample","version":"1.0.0"}')
  }
  symlinkSync(new URL('../platform-support/plugin/node_modules/yaml', import.meta.url), join(root, 'packages/tooling/hep-deploy/platform-support/plugin/node_modules/yaml'), 'dir')
  const web = join(root, 'apps/web/dsh-adapter/node_modules/.pnpm')
  write(join(root, 'apps/web/dsh-adapter/pnpm-lock.yaml'), lock + 'patchedDependencies:\n  sample@1.0.0: { hash: patch123, path: patches/sample.patch }\n')
  const installed = lock + 'patchedDependencies:\n  sample@1.0.0: patch123\n'
  write(join(web, 'lock.yaml'), installed)
  assert.deepEqual(pnpmLockCheck.run({ root }), [])
  assert.doesNotThrow(() => assertOfflineProgramDependencies(root, root))
  write(join(web, 'lock.yaml'), installed.replace('patch123', 'invalid'))
  assert.match(pnpmLockCheck.run({ root })[0].message, /与仓库锁不一致/)
  assert.throws(() => assertOfflineProgramDependencies(root, root), /node_modules\/\.pnpm\/lock.yaml 与 pnpm-lock.yaml 不同/)
  write(join(web, 'lock.yaml'), installed)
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

test('直接构建入口使用不可变镜像 ID，断网探针由标准输入交给 Docker', t => {
  const f = fixture(t)
  assert.equal(assertStandardRuntimeImage(f.program, f.data, 'amd64', { tag: 'dsh:fixture-amd64' }).status, 'passed')
  const run = readFileSync(f.trace, 'utf8').trim().split('\n').map(JSON.parse).find(args => args[0] === 'run')
  assert.match(run.at(-3), /^sha256:[0-9a-f]{64}$/)
  assert.deepEqual(run.slice(-2), ['--input-type=module', '-'])
  assert.equal(run[run.indexOf('--workdir') + 1], '/opt/dsh-standalone')
  assert.ok(run.includes('--interactive'))
  assert.ok(!run.includes('--mount'))
})

test('正式镜像和默认镜像的依赖审计均拒绝历史用途标签', t => {
  const f = fixture(t, 'amd64', 'business:alpha', { role: 'managed' })
  const tag = 'dsh:fixture-amd64'
  assert.throws(() => assertStandardRuntimeImage(f.program, f.data, 'amd64', { tag }), /历史用途标签 managed/)
  assert.throws(() => assertStandardRuntimeImage(f.program, f.data, 'amd64', { tag, reuseDefault: true }), /历史用途标签 managed/)
})

test('平台和独立包从同一冻结归档出包，同指纹的其他本机镜像不能替代原件', async t => {
  const f = fixture(t)
  const bundle = join(f.root, 'frozen-runtime')
  const archive = join(bundle, 'dsh-runtime.tar')
  const separate = join(f.program, '.hep/state/agent/images/dsh-runtime.tar')
  write(join(f.data, 'config/deployment.yaml'), JSON.stringify({ schemaVersion: 1, environments: { lab: { arch: 'amd64',
    platform: { assetsDir: 'program:.hep/state/assets', imageArchive: 'program:.hep/state/agent/images/dsh-runtime.tar' },
    agent: { resourcesDir: 'program:.hep/state/agent', mode: 'offline' },
  } } }))
  const source = join(f.resources, 'images/dsh-runtime.tar')
  const prepared = await prepareRuntimeImage(f.program, 'amd64', source, undefined, {}, f.data)
  write(archive, readFileSync(source))
  const fingerprint = prepared.labels['org.harness-engineering-platform.dsh.image-build-fingerprint']
  write(join(bundle, 'build.json'), JSON.stringify({ local_image_id: prepared.id, build_status: 'pass', diagnostic_status: 'pass',
    platform: 'linux/amd64', image_build_fingerprint: fingerprint, image_label_fingerprint: fingerprint, apt_signed_snapshot_verified: true }))
  const plan = releasePlan(f.program, f.data, 'lab', { runtimeBundle: bundle })
  assert.equal(plan.image.id, prepared.id)
  assert.equal(plan.platform.imageArchive, archive)
  assert.equal(plan.agent.imageArchive, archive)
  assert.ok(!Object.hasOwn(plan, 'agentImage'))
  const directory = join(f.root, 'second-image')
  const bytes = JSON.stringify({ architecture: 'amd64', os: 'linux', rootfs: { type: 'layers', diff_ids: [] }, config: { Labels: prepared.labels }, created: '2000-01-01' })
  const id = createHash('sha256').update(bytes).digest('hex') + '.json'
  write(join(directory, id), bytes)
  write(join(directory, 'manifest.json'), JSON.stringify([{ Config: id, RepoTags: ['dsh:second'], Layers: [] }]))
  mkdirSync(dirname(separate), { recursive: true })
  command('tar', ['-C', directory, '-cf', separate, 'manifest.json', id])
  assert.deepEqual(releasePlan(f.program, f.data, 'lab', { runtimeBundle: bundle, lockedImage: plan.image }).image, plan.image)
  write(archive, readFileSync(separate))
  assert.throws(() => releasePlan(f.program, f.data, 'lab', { runtimeBundle: bundle, lockedImage: plan.image }), /归档 SHA-256/)
})

test('正式计划接受换名的同一镜像，拒绝来源指纹漂移和损坏的指定归档', t => {
  const f = fixture(t)
  const archive = join(f.resources, 'images/dsh-runtime.tar')
  const fixtureImage = join(f.root, 'image')
  write(join(f.data, 'config/deployment.yaml'), JSON.stringify({ schemaVersion: 1, environments: { lab: { arch: 'amd64',
    platform: { assetsDir: 'program:.hep/state/assets', imageArchive: 'data:../resources/images/dsh-runtime.tar' },
    agent: { resourcesDir: 'program:.hep/state/agent', mode: 'offline' },
  } } }))
  const plan = options => releasePlan(f.program, f.data, 'lab', options)
  const initial = plan({ strictImage: true }).image
  const imageManifest = join(fixtureImage, 'manifest.json')
  const [entry] = JSON.parse(readFileSync(imageManifest, 'utf8'))
  const tag = 'dsh:renamed-fixture'
  write(imageManifest, JSON.stringify([{ ...entry, RepoTags: [tag] }]))
  command('tar', ['-C', fixtureImage, '-cf', archive, 'manifest.json', entry.Config])
  assert.deepEqual(plan({ strictImage: true }).image, { ...initial, tag })

  const identity = join(f.program, 'packages/runtime/hep-business-runtime/adapter/image-identity.mts')
  write(identity, `console.log(JSON.stringify(${JSON.stringify({ tag, fingerprint: 'sha256:' + 'a'.repeat(64) })}))\n`)
  assert.deepEqual(plan().image, { ...initial, tag })
  assert.ok(plan().warnings.some(message => message.includes('镜像构建指纹不符')))
  assert.throws(() => plan({ strictImage: true }), /正式候选.*镜像构建指纹不符/)

  write(archive, '损坏的归档夹具')
  assert.throws(() => plan({ strictImage: true }), /正式候选.*镜像归档信息无法读取/)
})
