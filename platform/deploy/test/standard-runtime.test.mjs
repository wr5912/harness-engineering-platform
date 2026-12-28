import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { assertStandardRuntimeDependencies } from '../agent/dependencies.mts'
import { assertStandardRuntimeImage, runtimeDependencyProbe } from '../standard-runtime-validation.mts'
import { prepareRuntimeImage } from '../prepare.mts'
import { fixture, write, catalog } from './agent-fixture.mjs'

test('标准镜像检查覆盖未选择的业务智能体及可选依赖', t => {
  const f = fixture(t), other = join(f.business, 'agents/beta')
  write(join(other, 'harness.yaml'), 'agent: {id: beta}\n')
  write(join(other, 'dsh/managed/package.json'), JSON.stringify({ optionalDependencies: { 'missing-runtime': '^1.0.0' } }))
  assert.throws(() => assertStandardRuntimeDependencies(f.program, f.data), /beta.*missing-runtime/s)
  catalog(f, { 'missing-runtime': '1.0.0' })
  assert.deepEqual(assertStandardRuntimeDependencies(f.program, f.data).agents, ['alpha', 'beta'])
})

test('无清单业务脚本和平台注入的 MCP 入口也不得漏锁依赖', t => {
  const f = fixture(t)
  write(join(f.candidate, 'dsh/managed/entry.mjs'), "import '@modelcontextprotocol/server'\n")
  assert.throws(() => assertStandardRuntimeDependencies(f.program, f.data), /alpha.*@modelcontextprotocol\/server/s)
  write(join(f.candidate, 'dsh/managed/entry.mjs'), 'export {}\n')
  catalog(f, { jose: '6.2.12' })
  write(join(f.program, 'platform/plugin/package.json'), JSON.stringify({ dependencies: { jose: '^7.0.0' } }))
  for (const entry of ['mcp-client-manager.js', 'mcp-manager.js']) {
    const path = join(f.program, 'platform/plugin/lib', entry)
    write(path, "import 'jose'\n")
    assert.throws(() => assertStandardRuntimeDependencies(f.program, f.data), new RegExp(`platform/${entry}.*jose`, 's'))
    write(path, 'export {}\n')
  }
})

test('预构建 DSH Web 插件以发布产物校验其浏览器构建依赖', t => {
  const f = fixture(t), plugin = join(f.candidate, 'dsh/managed/web-plugin')
  write(join(plugin, 'package.json'), JSON.stringify({
    main: 'lib/index.js',
    files: ['lib'],
    dsh: { client: { platform: 'web' } },
    devDependencies: { 'browser-build-only': '1.0.0' },
  }))
  write(join(plugin, 'src/browser.ts'), "import 'browser-build-only'\n")
  assert.throws(() => assertStandardRuntimeDependencies(f.program, f.data), /src\/browser\.ts.*browser-build-only/)
  write(join(plugin, 'lib/index.js'), 'export {}\n')
  assert.ok(!assertStandardRuntimeDependencies(f.program, f.data).imports.includes('browser-build-only'))
  write(join(plugin, 'lib/browser.js'), "import 'browser-build-only'\n")
  assert.throws(() => assertStandardRuntimeDependencies(f.program, f.data), /lib\/browser\.js.*browser-build-only/)
})

test('仅忽略缺失时会被捕获的可选 require，必需的导入仍须锁定', t => {
  const f = fixture(t), entry = join(f.candidate, 'dsh/managed/entry.cjs')
  const optional = "try { require('optional-native')() } catch {}\n"
  write(entry, optional)
  assert.ok(!assertStandardRuntimeDependencies(f.program, f.data).imports.includes('optional-native'))
  for (const required of [
    "require('optional-native')\n",
    "import('optional-native')\n",
    "try { exports.load = () => require('optional-native') } catch {}\n",
    "try { require('optional-native') } catch (error) { throw error }\n",
  ]) {
    write(entry, optional + required)
    assert.throws(() => assertStandardRuntimeDependencies(f.program, f.data), /entry\.cjs.*optional-native/)
  }
})

test('标准 Runtime 拒绝直接或传递安装 MCP 服务端包', t => {
  const f = fixture(t)
  catalog(f, { '@modelcontextprotocol/server': '2.0.0' })
  assert.throws(() => assertStandardRuntimeDependencies(f.program, f.data), /服务端依赖.*@modelcontextprotocol\/server/)
  catalog(f, { jose: '6.2.12' })
  const path = join(f.program, 'runtime/adapters/dsh-container/standalone-deps/package-lock.json')
  const lock = JSON.parse(readFileSync(path, 'utf8'))
  lock.packages['node_modules/jose/node_modules/@modelcontextprotocol/node'] = { version: '2.0.0' }
  write(path, JSON.stringify(lock))
  assert.throws(() => assertStandardRuntimeDependencies(f.program, f.data), /服务端依赖.*@modelcontextprotocol\/node/)
})

test('断网探针拒绝镜像安装树中的 MCP 服务端包', t => {
  const f = fixture(t), bin = join(f.root, 'audit-bin')
  write(join(bin, 'npm'), '#!/bin/sh\necho /opt/dsh-standalone/dependencies/node_modules/jose/node_modules/@modelcontextprotocol/server\n', 0o755)
  const input = runtimeDependencyProbe({ agents: ['alpha'], node: {}, imports: [], python: [] })
  const result = spawnSync(process.execPath, ['--input-type=module'], { input, encoding: 'utf8' })
  assert.equal(result.status, 1, result.stderr)
  assert.match(result.stderr, /服务端依赖.*@modelcontextprotocol\/server/)
})

test('原生 DSH 交付裁剪只删除 MCP 服务端测试依赖', t => {
  const f = fixture(t)
  const root = join(f.root, 'dsh')
  const client = join(root, 'packages/mcp/mcp-client')
  const modules = join(client, 'node_modules/@modelcontextprotocol')
  const store = join(root, 'node_modules/.pnpm')
  const serverEntry = join(store, '@modelcontextprotocol+server@2.2.0')
  const clientEntry = join(store, '@modelcontextprotocol+client@2.2.0')
  write(join(serverEntry, 'package.json'), '{}')
  write(join(clientEntry, 'package.json'), '{}')
  write(join(client, 'package.json'), JSON.stringify({
    dependencies: { '@modelcontextprotocol/client': '2.2.0' },
    devDependencies: { '@modelcontextprotocol/server': '2.2.0' },
  }))
  write(join(modules, 'client/package.json'), '{}')
  symlinkSync(serverEntry, join(modules, 'server'), 'dir')
  write(join(f.root, 'audit-bin/npm'), '#!/bin/sh\nexit 0\n', 0o755)
  const input = runtimeDependencyProbe({ agents: [], node: {}, imports: [], python: [] })
    .replace("'/opt/dsh/node_modules/.pnpm'", JSON.stringify(store))
  const probe = spawnSync(process.execPath, ['--input-type=module'], { input, encoding: 'utf8' })
  assert.equal(probe.status, 1, probe.stderr)
  assert.match(probe.stderr, /原生 DSH.*@modelcontextprotocol\/server/)

  const script = fileURLToPath(new URL('../../../runtime/adapters/dsh-container/omit-dsh-mcp-test-deps.mjs', import.meta.url))
  const prune = () => spawnSync(process.execPath, [script, root], { encoding: 'utf8' })
  write(join(root, 'package.json'), '{"optionalDependencies":{"@modelcontextprotocol/server":"2.2.0"}}')
  assert.match(prune().stderr, /运行时依赖.*@modelcontextprotocol\/server/)
  assert.ok(existsSync(serverEntry))
  write(join(root, 'package.json'), '{}')
  const result = prune()
  assert.equal(result.status, 0, result.stderr)
  assert.ok(!existsSync(serverEntry))
  assert.ok(!existsSync(join(modules, 'server')))
  assert.ok(existsSync(clientEntry))
  assert.ok(existsSync(join(modules, 'client')))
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

test('每次缓存复用均在断网容器实测，镜像启动失败禁止返回可用资源', async t => {
  const f = fixture(t), archive = join(f.resources, 'images/dsh-runtime.tar')
  for (let n = 0; n < 2; n++) await prepareRuntimeImage(f.program, 'amd64', archive, undefined, {}, f.data)
  const runs = readFileSync(f.trace, 'utf8').trim().split('\n').map(JSON.parse).filter(args => args[0] === 'run')
  assert.equal(runs.length, 2)
  for (const args of runs) {
    assert.equal(args[args.indexOf('--network') + 1], 'none')
    assert.equal(args[args.indexOf('--pull') + 1], 'never')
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
