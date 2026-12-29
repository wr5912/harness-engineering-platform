import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { lfxRuntimeDirectory } from '../../../../host/hep-mcp/contracts/lfx-runtime-layout.ts'
import { managementHostBundle } from '../../profile/management-host-bundle.mts'
import { initializeTestWorkspace, prepareResilienceProgram, useInstallationFixtureIdentity } from '../../../../../tests/support/resilience-program.mts'

const source = fileURLToPath(new URL('../../../../../', import.meta.url))
const lockFile = 'packages/runtime/hep-business-runtime/adapter/source.lock.json'
const write = (path, content, mode) => {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content, { mode })
}
const json = path => JSON.parse(readFileSync(path, 'utf8'))
const putJson = (path, value) => write(path, JSON.stringify(value))
const rows = path => existsSync(path) ? readFileSync(path, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line)) : []

function fixture(t, { versioned = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'zz-test-prepare-extensions-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const workspaceRoot = join(root, 'workspace with spaces')
  const { program, data, home } = initializeTestWorkspace(workspaceRoot, { split: true })
  const installation = versioned ? undefined : useInstallationFixtureIdentity(workspaceRoot)
  const bin = join(root, 'tool bin'), cwd = join(root, 'unrelated cwd'), profile = join(home, 'profiles/harness-platform')
  const plugin = join(program, 'packages/tooling/hep-deploy/platform-support/plugin'), templates = join(program, 'packages/tooling/hep-deploy/platform-support/profile')
  const overlay = join(profile, 'harness-platform.patch.yml'), pnpmTrace = join(root, 'pnpm.jsonl'), npmTrace = join(root, 'npm.jsonl')
  const descriptor = join(data, 'workspace.json'), workspace = { schemaVersion: 1, id: 'workspace-prepare-extensions' }
  const parser = join(plugin, 'node_modules/yaml'), parserSource = realpathSync(join(source, 'packages/tooling/hep-deploy/platform-support/plugin/node_modules/yaml'))
  prepareResilienceProgram(program, source, { workspaceDependencies: true })
  rmSync(lfxRuntimeDirectory(program), { recursive: true, force: true })
  for (const path of [templates, plugin, join(program, 'apps/web/dsh-adapter'),
    join(program, '.hep/state/deploy-platform-assets'), join(program, '.hep/toolchain/installed/pnpm')]) rmSync(path, { force: true })
  for (const name of ['package.json', 'pnpm-workspace.yaml', 'cordis.patch.yml']) {
    write(join(templates, name), readFileSync(join(source, 'packages/tooling/hep-deploy/platform-support/profile', name)))
  }
  putJson(descriptor, workspace)
  putJson(join(data, 'config/sites.json'), { platform: '/hep/', assistant: '/assistant/' })
  putJson(join(data, 'config/assistant-workspace.json'), { workspaceRoot: '../manager-workspace', defaultRepositoryId: 'manager-workspace' })
  const { cli_version: version, package_manager: manager } = json(join(program, lockFile))
  assert.match(manager, /^pnpm@\d+\.\d+\.\d+$/)
  const nativeVersion = manager.slice(5), buildVersion = '10.30.3'
  putJson(join(plugin, 'package.json'), { peerDependencies: { '@deepseek-ai/dsh-client-connection': version } })
  write(join(plugin, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n")
  write(join(program, 'apps/web/dsh-adapter/lib/platform-webserver.mjs'), 'export {}\n')
  for (const path of [cwd, bin, dirname(parser), join(program, 'apps/web/dsh-adapter/node_modules')]) mkdirSync(path, { recursive: true })
  for (const name of ['js-yaml', 'yaml', 'zod']) {
    symlinkSync(realpathSync(join(source, 'packages/tooling/hep-deploy/platform-support/plugin/node_modules', name)), join(plugin, 'node_modules', name), 'dir')
  }
  const dsh = join(bin, 'dsh'), pnpm = join(bin, 'pnpm'), node = join(bin, 'node')
  symlinkSync(process.execPath, node)
  write(dsh, `#!/bin/sh\ntest "$*" = --version && printf '%s\\n' '${version}'\n`, 0o700)
  for (const id of ['exec-host', 'exec-host-policy', 'session-store']) {
    const name = '@deepseek-ai/dsh-' + id, directory = join(bin, 'node_modules', name)
    putJson(join(directory, 'package.json'), { name, version, main: 'index.cjs' })
    write(join(directory, 'index.cjs'), 'module.exports = {}\n')
  }
  const pnpmScript = version => `#!${process.execPath}
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path')
const args = process.argv.slice(2)
if (args.join(' ') === '--version') { console.log(${JSON.stringify(version)}); process.exit(0); }
fs.appendFileSync(${JSON.stringify(pnpmTrace)}, JSON.stringify({ args, cwd:process.cwd(), executable:process.argv[1], pnpm:process.env.HEP_PNPM }) + '\\n')
switch (args.join(' ')) {
  case 'run build': break
  case 'install --no-frozen-lockfile':
    assert.equal(process.cwd(), ${JSON.stringify(plugin)})
    if (!fs.existsSync(${JSON.stringify(parser)})) fs.symlinkSync(${JSON.stringify(parserSource)}, ${JSON.stringify(parser)}, 'dir')
    break
  case 'install --frozen-lockfile':
    assert.equal(process.cwd(), ${JSON.stringify(profile)})
    for (const name of Object.keys(JSON.parse(fs.readFileSync('package.json')).dependencies)) {
      const target = path.join('node_modules', name)
      fs.mkdirSync(target, { recursive:true })
      fs.writeFileSync(path.join(target, 'package.json'), JSON.stringify({name}))
    }
    fs.mkdirSync('node_modules/.pnpm', { recursive:true })
    fs.copyFileSync('pnpm-lock.yaml', 'node_modules/.pnpm/lock.yaml')
    break
  default: process.exit(92)
}
`
  write(pnpm, pnpmScript(buildVersion), 0o700)
  write(join(bin, 'npm'), `#!${process.execPath}
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path')
const args = process.argv.slice(2)
if (args.join(' ') === '--version') { console.log('11.9.0'); process.exit(0); }
assert.equal(args[0], 'install')
assert.equal(args.at(-1), ${JSON.stringify(manager)})
assert.ok(args.includes('--ignore-scripts'))
const target = path.join(args[args.indexOf('--prefix') + 1], 'node_modules/pnpm')
fs.mkdirSync(path.join(target, 'bin'), { recursive:true })
fs.appendFileSync(${JSON.stringify(npmTrace)}, JSON.stringify({ args, cwd:process.cwd() }) + '\\n')
fs.writeFileSync(path.join(target, 'package.json'), JSON.stringify({name:'pnpm', version:${JSON.stringify(nativeVersion)}, bin:{pnpm:'bin/pnpm.cjs'}}))
fs.writeFileSync(path.join(target, 'bin/pnpm.cjs'), ${JSON.stringify(pnpmScript(nativeVersion))}, {mode:0o700})
`, 0o700)
  const env = { HOME: join(root, 'user'), PATH: `${bin}:/usr/bin:/bin`, HEP_ROOT: program, HEP_DATA_ROOT: data,
    HARNESS_ASSET_ROOT: data, HEP_NODE: node, HEP_DSH: dsh, HEP_PNPM: pnpm }
  const options = { cwd, env, encoding: 'utf8', timeout: 20_000 }
  const prepare = (...args) => spawnSync(node, [join(program, 'packages/tooling/hep-deploy/profile/prepare.mts'), 'prepare', ...args], options)
  const launcher = (...args) => spawnSync(join(program, 'packages/tooling/hep-deploy/platform-support/dsh-platform'), ['prepare', ...args], options)
  return { program, data, home, profile, overlay, descriptor, workspace, installation, plugin, templates, parser, pnpm, pnpmTrace, npmTrace,
    nativePnpm: join(program, '.hep/state/toolchain/pnpm', nativeVersion, 'node_modules/pnpm/bin/pnpm.cjs'), prepare, launcher }
}

const assertPrepared = result => assert.equal(result.status, 0, result.error?.message ?? (result.stderr || result.stdout))
const sources = f => json(join(f.profile, 'harness-platform.sources.json')).extensions

test('真实预构建准备分别保持声明顺序和记录顺序，缺件保留现有 Profile', t => {
  const f = fixture(t)
  assertPrepared(f.prepare())
  rmSync(f.pnpmTrace)
  const lfxTrace = join(f.program, '.hep/state/prepare-lfx.jsonl')
  write(join(lfxRuntimeDirectory(f.program), 'requirements.txt'), 'lfx==1.13.1\n')
  write(join(f.program, 'packages/tooling/hep-deploy/cli.mts'), `
import assert from 'node:assert/strict'
import { appendFileSync } from 'node:fs'
const args = process.argv.slice(2)
assert.equal(args[0], 'lfx-prepare')
appendFileSync(${JSON.stringify(lfxTrace)}, JSON.stringify(args) + '\\n')
`)
  const retained = new Map([[join(f.home, 'sessions/retained'), 'preserve session'],
    [join(f.home, '.credentials.yaml'), 'fixture-only: preserve value\n'],
    [join(f.profile, 'cordis.patch.yml'), '- id: retained-user-plugin\n  disabled: true\n']])
  for (const [path, content] of retained) write(path, content)
  const extensions = ['declared-second', 'declared-first'].map(id => ({ id, path: 'mcp', entry: `mcp/extensions/${id}/build.mts` }))
  const records = extensions.map(({ id }) => ({ id, output: `.hep/state/mcp/build-cache/${id} 汉字😀 "$&"` }))
  for (const { entry } of extensions) write(join(f.data, entry), 'throw Error("预构建不能执行源码构建入口")\n')
  for (const { output } of records) write(join(f.data, output, 'plugin.js'), 'export {}\n')
  putJson(f.descriptor, { ...f.workspace, extensions })
  const staged = [...records].reverse()
  putJson(f.installation, { ...json(f.installation), extensions: staged })
  const flags = ['--offline', '--use-prebuilt']
  assertPrepared(f.prepare(...flags))
  const before = readFileSync(f.overlay), rendered = before.toString()
  const paths = [...rendered.matchAll(/^    - id: "(declared-\w+)"\n      name: (".*")$/gm)]
    .map(([, id, path]) => ({ id, path: JSON.parse(path) }))
  assert.deepEqual(paths, records.map(({ id, output }) => ({ id, path: join(f.data, output, 'plugin.js') })))
  assert.deepEqual(sources(f), staged)
  assert.deepEqual(rows(lfxTrace), [['lfx-prepare', '--program-root', f.program, '--offline']])
  for (const { output } of records) {
    assert.equal(realpathSync(join(f.data, output, 'node_modules')), realpathSync(join(f.plugin, 'node_modules')))
  }
  const savedSources = readFileSync(join(f.profile, 'harness-platform.sources.json'))
  for (const [path, diagnostic] of [
    [join(f.data, records[0].output, 'plugin.js'), /扩展 declared-second 的编译制品不可用/],
    [join(f.templates, 'pnpm-workspace.yaml'), /缺少平台 Profile 模板：.*pnpm-workspace\.yaml/],
  ]) {
    rmSync(path)
    const result = f.prepare(...flags)
    assert.equal(result.status, 78, result.stderr)
    assert.match(result.stderr, diagnostic)
    assert.deepEqual(readFileSync(f.overlay), before)
    assert.deepEqual(readFileSync(join(f.profile, 'harness-platform.sources.json')), savedSources)
  }
  assert.equal(existsSync(f.pnpmTrace), false)
  for (const [path, content] of retained) assert.equal(readFileSync(path, 'utf8'), content)
})

test('真实 prepare 只执行声明的构建入口，文件型根与互斥参数保留 HOME', t => {
  const f = fixture(t)
  const extension = { id: 'example', path: 'mcp', entry: 'mcp/extensions/example/build.mts' }
  const record = { id: extension.id, output: '.hep/state/mcp/build-cache/example' }
  const entry = join(f.data, extension.entry), output = join(f.data, record.output, 'plugin.js')
  const builder = `import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
const output = join(process.env.HARNESS_ASSET_ROOT, ${JSON.stringify(record.output)})
mkdirSync(output, { recursive: true })
writeFileSync(join(output, 'plugin.js'), 'export {}\\n')
console.log(output)
`
  const declaration = { ...f.workspace, extensions: [extension] }
  putJson(f.descriptor, declaration)
  write(entry, builder)
  write(join(f.data, 'mcp/extensions/undeclared/build.mts'), 'throw Error("源码准备只能执行声明的扩展")\n')
  const rejected = f.prepare('--build-only', '--use-prebuilt')
  assert.equal(rejected.status, 78, rejected.stderr)
  assert.match(rejected.stderr, /不能同时使用/)
  assert.equal(existsSync(f.profile), false)
  assert.equal(existsSync(f.pnpmTrace), false)
  assertPrepared(f.prepare('--offline', '--build-only'))
  assert.equal(readFileSync(output, 'utf8'), 'export {}\n')
  assert.equal(existsSync(f.profile), false)
  rmSync(f.descriptor)
  write(entry, 'throw Error("文件型根不能执行扩展构建")\n')
  assertPrepared(f.prepare('--offline', '--build-only'))
  assert.equal(existsSync(f.profile), false)
  putJson(f.descriptor, declaration)
  write(entry, builder)
  const session = join(f.home, 'sessions/keep')
  write(session, 'keep history')
  assertPrepared(f.prepare('--offline'))
  assert.deepEqual(sources(f), [record])
  assert.equal(readFileSync(session, 'utf8'), 'keep history')
  assert.deepEqual(rows(f.pnpmTrace).map(call => call.args), Array.from({ length: 3 }, () => ['run', 'build']))
})

test('公开 prepare 使用锁定原生 pnpm 安装声明依赖，保留清单与平台链接', t => {
  const f = fixture(t, { versioned: true })
  const packagePath = join(f.profile, 'package.json'), lock = join(f.profile, 'pnpm-lock.yaml')
  const manifest = json(join(f.templates, 'package.json'))
  manifest.dependencies = { 'dsh-think-zh': 'file:../fixture-only' }
  manifest.dsh.profile.bundles.push('dsh-think-zh')
  putJson(packagePath, manifest)
  write(lock, "lockfileVersion: '9.0'\n")
  const before = readFileSync(packagePath)
  assertPrepared(f.launcher())
  const calls = rows(f.pnpmTrace)
  assert.deepEqual(calls.map(call => [call.args, call.cwd, call.executable, call.pnpm]), [
    [['install', '--frozen-lockfile'], f.profile, f.nativePnpm, f.nativePnpm],
    [['install', '--no-frozen-lockfile'], f.plugin, f.pnpm, f.pnpm],
    [['run', 'build'], f.plugin, f.pnpm, f.pnpm],
  ])
  assert.equal(rows(f.npmTrace).length, 1)
  assert.deepEqual(readFileSync(packagePath), before)
  assert.deepEqual(readFileSync(join(f.profile, 'node_modules/.pnpm/lock.yaml')), readFileSync(lock))
  assert.equal(json(join(f.profile, 'node_modules/dsh-think-zh/package.json')).name, 'dsh-think-zh')
  assert.equal(realpathSync(join(f.profile, 'node_modules', managementHostBundle.package)),
    realpathSync(join(f.program, managementHostBundle.directory)))
  assert.deepEqual(json(join(f.data, 'mcp/manager.json')), { schemaVersion: 2, servers: [], groups: [], publicationAuth: { bearerToken: '' } })
})

test('真实冷 prepare 离线缺 YAML 不写 Patch，普通准备一次构建后只退役 Codex 行', t => {
  const f = fixture(t), patch = join(f.profile, 'cordis.patch.yml')
  rmSync(f.parser)
  const retained = '- id: local-model\n  config: {}\n', original = '- id: llm-openai-codex\n  config: {}\n' + retained
  write(patch, original)
  const refused = f.prepare('--offline')
  assert.equal(refused.status, 78, refused.stderr)
  assert.match(refused.stderr, /缺少随程序固定的 YAML 解析器/)
  assert.deepEqual(readFileSync(patch), Buffer.from(original))
  assert.equal(existsSync(f.pnpmTrace), false)
  assertPrepared(f.prepare())
  assert.deepEqual(readFileSync(patch), Buffer.from(retained))
  assert.deepEqual(rows(f.pnpmTrace).map(call => call.args), [['install', '--no-frozen-lockfile'], ['run', 'build']])
})
