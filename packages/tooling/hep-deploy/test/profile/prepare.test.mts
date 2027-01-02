import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { readProgramPluginCatalog } from '../../../../host/hep-context/contracts/plugin-catalog.ts'
import { workspaceScratchDirectory } from '../../../../host/hep-context/contracts/paths.ts'
import { readDshSourceLock } from '../../../../host/hep-context/contracts/source-lock.ts'
import { lfxRuntimeDirectory } from '../../../../host/hep-mcp/contracts/lfx-runtime-layout.ts'
import { resolveWorkspaceExtensionEntry } from '../../extensions/entries.mts'
import { initializeTestWorkspace, prepareResilienceProgram, useInstallationFixtureIdentity } from '../../../../../tests/support/resilience-program.mts'
import { dshExecutable } from '../../profile/manager-context.mts'
import { legacyManagementHostBundle, managementHostBundle } from '../../profile/management-host-bundle.mts'
import { readManagementProjection } from '../../profile/management-projection.mts'
import { prepareContext, preparePlatform, renderPreparedProfile, renderPreparedProfileProjection } from '../../profile/prepare.mts'
import { linkProfile } from '../../profile/program-links.mts'
import { packagedDshVersion } from '../../profile/runtime-dsh.mts'

const programUrl = new URL('../../../../../', import.meta.url)
const programSource = fileURLToPath(programUrl)
const version = '0.3.0-rc.1'
const sessionContent = '本次构建不能改变原生会话\n'
const credentialsContent = 'fixture: test-only\n'
const offline = { offline: true, usePrebuilt: false, buildOnly: false }
const prebuilt = { ...offline, usePrebuilt: true }
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
const hostBundleManifest = `${managementHostBundle.directory}/package.json`
const hostBundlePatch = `${managementHostBundle.directory}/cordis.patch.yml`
const hostBundleLink = (profile: string) => join(profile, 'node_modules', managementHostBundle.package)
const profileManifest = 'packages/tooling/hep-deploy/platform-support/profile/package.json'

function write(path: string, content: string, mode?: number) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content, { mode })
}

function fixture(t: TestContext) {
  const root = mkdtempSync(join(workspaceScratchDirectory(programSource, 'work'), 'test-platform-prepare-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const { program, data, home } = initializeTestWorkspace(root)
  const auxiliary = join(root, '.tmp/work/test-profile-inputs')
  const bin = join(auxiliary, 'bin'), trace = join(auxiliary, 'trace.jsonl')
  const launcher = join(bin, 'dsh')
  const session = join(home, 'sessions/keep.txt'), credentials = join(home, '.credentials.yaml')
  const descriptor = join(data, 'workspace.json')
  const web = join(program, 'apps/web/dsh-adapter/lib/platform-webserver.mjs')
  const sources = join(home, 'profiles/harness-platform/harness-platform.sources.json')
  write(join(dirname(sources), 'package.json'), readFileSync(new URL(profileManifest, programUrl), 'utf8'))
  write(launcher, `#!/bin/sh\nprintf '%s\\n' '${version}'\n`, 0o700)
  write(session, sessionContent)
  write(credentials, credentialsContent)
  write(descriptor, JSON.stringify({ schemaVersion: 1, id: 'workspace-prebuilt', extensions: [] }))
  write(join(data, 'config/sites.json'), '{"platform":"/hep/","assistant":"/assistant/"}')
  write(join(data, 'config/assistant-workspace.json'), '{"workspaceRoot":"..","defaultRepositoryId":"manager-workspace"}')
  for (const [group, name] of [['host', 'hep-mcp'], ['runtime', 'hep-business-runtime']]) {
    write(join(program, 'packages', group, name, 'package.json'), JSON.stringify({ name: '@harness-engineering-platform/' + name }))
  }
  write(join(program, 'packages/tooling/hep-deploy/platform-support/plugin/catalog.json'), '{"nodes":[],"packages":{}}')
  const { name, dsh } = JSON.parse(readFileSync(new URL('packages/tooling/hep-deploy/platform-support/plugin/package.json', programUrl), 'utf8'))
  write(join(program, 'packages/tooling/hep-deploy/platform-support/plugin/package.json'), JSON.stringify({ name, dsh, peerDependencies: { '@deepseek-ai/dsh-base': version } }))
  const legacyPatch = 'packages/tooling/hep-deploy/platform-support/plugin/management-host.patch.yml'
  symlinkSync(readlinkSync(new URL(legacyPatch, programUrl)), join(program, legacyPatch))
  write(join(program, 'packages/tooling/hep-deploy/platform-support/plugin/pnpm-lock.yaml'), 'lockfileVersion: "9.0"\n')
  write(join(program, 'packages/runtime/hep-business-runtime/adapter/source.lock.json'), JSON.stringify({ cli_version: version }))
  for (const name of ['package.json', 'cordis.patch.yml', 'pnpm-workspace.yaml']) {
    write(join(program, 'packages/tooling/hep-deploy/platform-support/profile', name), readFileSync(new URL(`packages/tooling/hep-deploy/platform-support/profile/${name}`, programUrl), 'utf8'))
  }
  for (const path of [hostBundleManifest, hostBundlePatch]) write(join(program, path), readFileSync(new URL(path, programUrl), 'utf8'))

  const subprocess = (entry: string, reply = '') => {
    write(join(program, entry), `import { appendFileSync } from 'node:fs'
appendFileSync(${JSON.stringify(trace)}, JSON.stringify(process.argv.slice(2)) + '\\n')
process.stdout.write(${JSON.stringify(reply)})
`)
  }
  const build = (records: { id: string; output: string }[] = []) =>
  subprocess('packages/tooling/hep-deploy/build/source-build.mts', JSON.stringify(records))
  subprocess('packages/tooling/hep-deploy/profile/native-store.mts', '{}')
  subprocess('packages/tooling/hep-deploy/mcp-store-prepare.mts')
  build()
  write(web, 'export {}\n')
  mkdirSync(join(program, 'packages/tooling/hep-deploy/platform-support/plugin/node_modules'))

  const context = prepareContext(program, data, { HOME: home, PATH: bin, HEP_DSH: launcher,
    HARNESS_MANAGER_DSH_HOME: home, HEP_PYTHON: '/must-not-execute/python' })
  const calls = (): string[][] => existsSync(trace)
    ? readFileSync(trace, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line)) : []
  const readSources = () => JSON.parse(readFileSync(sources, 'utf8'))
  const assertKept = () => {
    assert.equal(readFileSync(session, 'utf8'), sessionContent)
    assert.equal(readFileSync(credentials, 'utf8'), credentialsContent)
  }
  return { context, descriptor, sources, web, build, calls, readSources, assertKept, subprocess }
}

function declareExtension(f: ReturnType<typeof fixture>) {
  const { programRoot, dataRoot } = f.context
  const extension = { id: 'fixture-extension', path: 'mcp', entry: 'mcp/extensions/fixture-extension/build.mts' }
  const record = { id: extension.id, output: '.hep/state/mcp/build-cache/fixture-frozen-output' }
  const plugin = join(dataRoot, record.output, 'plugin.js')
  const install = join(programRoot, '.hep/state/installation.json')
  write(f.descriptor, JSON.stringify({ schemaVersion: 1, id: 'workspace-prebuilt', extensions: [extension] }))
  write(join(dataRoot, extension.entry), "throw Error('预构建模式不能运行源码构建器')\n")
  write(plugin, 'export default {}\n')
  write(install, JSON.stringify({ extensions: [record] }))
  return { extension, install, plugin, record }
}

function prepareLauncherFixture(t: TestContext) {
  const source = programSource
  const scratch = mkdtempSync(join(workspaceScratchDirectory(source, 'work'), 'test-prepare-launcher-'))
  t.after(() => rmSync(scratch, { recursive: true, force: true }))
  const root = join(scratch, 'workspace with spaces')
  const { program, data, home } = initializeTestWorkspace(root)
  const auxiliary = join(root, '.tmp/work/test-launcher-inputs')
  const [user, bin, cwd, trace] = ['user', 'bin', 'other cwd', 'pnpm.jsonl'].map(name => join(auxiliary, name))
  for (const path of [bin, cwd, user]) mkdirSync(path, { recursive: true })
  for (const tool of ['git', 'flock']) {
    const path = execFileSync('sh', ['-c', `command -v ${tool}`], { encoding: 'utf8' }).trim()
    symlinkSync(path, join(bin, tool))
  }
  prepareResilienceProgram(program, source)
  for (const path of ['package.json', 'packages/tooling/hep-deploy/platform-support/plugin']) rmSync(join(program, path))
  rmSync(lfxRuntimeDirectory(program), { recursive: true })
  const plugin = join(program, 'packages/tooling/hep-deploy/platform-support/plugin')
  const catalog = readProgramPluginCatalog(source)
  const web = catalog.nodes.find(node => node.id === 'H12')!
  assert.ok(web)
  const webDirectory = join(program, catalog.packages[web.package])
  rmSync(join(webDirectory, 'lib'), { force: true })
  cpSync(join(source, catalog.packages[web.package], 'lib'), join(webDirectory, 'lib'), { recursive: true })
  mkdirSync(plugin, { recursive: true })
  for (const name of ['package.json', 'pnpm-lock.yaml', 'node_modules']) {
    symlinkSync(join(source, 'packages/tooling/hep-deploy/platform-support/plugin', name), join(plugin, name))
  }
  const webserver = join(program, 'apps/web/dsh-adapter/lib/platform-webserver.mjs')
  // Web 制品目录与源码分开，pnpm 替身只向本次程序根写入输出。
  const webAdapter = dirname(dirname(webserver))
  rmSync(webAdapter)
  const dsh = join(bin, 'dsh'), pnpm = join(bin, 'pnpm')
  write(dsh, `#!/bin/sh\ntest "$*" = --version && printf '%s\\n' '${readDshSourceLock(source).cli_version}'\n`, 0o700)
  write(pnpm, `#!${process.execPath}
const { appendFileSync, mkdirSync, writeFileSync } = require('node:fs')
const { dirname } = require('node:path')
const args = process.argv.slice(2)
appendFileSync(${JSON.stringify(trace)}, JSON.stringify({ args, cwd: process.cwd() }) + '\\n')
if (args.join(' ') === 'run build') {
  const output = ${JSON.stringify(webserver)}
  mkdirSync(dirname(output), { recursive: true }); writeFileSync(output, 'export {}\\n')
}
`, 0o700)
  write(join(data, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: 'workspace-prepare-launcher', extensions: [] }))
  const profile = join(home, 'profiles/harness-platform')
  write(join(profile, 'package.json'), readFileSync(new URL(profileManifest, programUrl), 'utf8'))
  const overlay = join(profile, 'harness-platform.patch.yml'), nativePatch = join(profile, 'cordis.patch.yml')
  const env = (inherited: NodeJS.ProcessEnv = process.env) => ({ LANG: inherited.LANG, LC_ALL: inherited.LC_ALL,
    HOME: user, XDG_CONFIG_HOME: join(user, '.config'), PATH: bin, HEP_ROOT: program, HEP_DATA_ROOT: data,
    HEP_NODE: process.execPath, HEP_PNPM: pnpm, HEP_DSH: dsh, DSH_HOME: join(auxiliary, 'unrelated native home') })
  const prepare = (inherited?: NodeJS.ProcessEnv, workingDirectory = cwd) => {
    const result = spawnSync(process.execPath, [join(program, 'packages/tooling/hep-deploy/profile/prepare.mts'), 'prepare'], {
      cwd: workingDirectory, env: env(inherited), encoding: 'utf8', timeout: 25_000,
    })
    assert.equal(result.status, 0, result.stderr || String(result.error))
    return result.stdout
  }
  return { root, auxiliary, cwd, program, data, home, profile, overlay, nativePatch, plugin, web, webserver, env, prepare,
    calls: () => readFileSync(trace, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line)) }
}

test('prepare 夹具隔离从父进程继承的程序、工作区、状态和管理 HOME', t => {
  const f = prepareLauncherFixture(t), outside = join(f.auxiliary, 'external-context')
  const profile = join(outside, 'manager/profiles/harness-platform'), patch = join(profile, 'cordis.patch.yml')
  const packageLink = join(profile, 'node_modules/@harness-engineering-platform/harness-platform')
  const original = join(outside, 'original-plugin'), sentinel = '# 外部管理 HOME 不得改变\n'
  write(patch, sentinel)
  mkdirSync(dirname(packageLink), { recursive: true })
  symlinkSync(original, packageLink, 'dir')
  const inherited: NodeJS.ProcessEnv = { ...process.env, HEP_ROOT: join(outside, 'program'), HARNESS_PROGRAM_ROOT: join(outside, 'program'),
    HEP_PROGRAM_ROOT: join(outside, 'program'), HARNESS_ASSET_ROOT: join(outside, 'data'), HEP_ASSET_ROOT: join(outside, 'data'),
    HEP_DATA_ROOT: join(outside, 'data'), HARNESS_MANAGER_DSH_HOME: join(outside, 'manager'), DSH_HOME: join(outside, 'manager'),
    HARNESS_MANAGER_WORKSPACE_ROOT: join(outside, 'workspace'), HARNESS_BUSINESS_AGENTS_ROOT: join(outside, 'business'),
    HARNESS_INSTANCE_STATE_ROOT: join(outside, 'instances'), HEP_ENV_FILE: join(outside, 'env.sh') }
  const actual = f.env(inherited)
  for (const key of Object.keys(inherited).filter(key => inherited[key]?.startsWith(outside))) {
    assert.notEqual((actual as NodeJS.ProcessEnv)[key], inherited[key], key)
  }
  assert.ok(f.prepare(inherited).includes(f.profile))
  assert.equal(realpathSync(hostBundleLink(f.profile)), realpathSync(join(f.program, managementHostBundle.directory)))
  assert.equal(readlinkSync(packageLink), original)
  assert.equal(readFileSync(patch, 'utf8'), sentinel)
  assert.equal(existsSync(join(profile, 'harness-platform.patch.yml')), false)
  assert.equal(existsSync(join(outside, 'data')), false)
})

test('从任意 cwd 准备原生 Profile、公开 Web 插件和空 MCP，重复执行保留会话', t => {
  const f = prepareLauncherFixture(t), session = join(f.home, 'sessions/keep-session')
  write(session, sessionContent)
  f.prepare()
  const expected = [{ args: ['install', '--no-frozen-lockfile'], cwd: f.profile },
    ...[['install', '--no-frozen-lockfile'], ['run', 'build']].map(args => ({ args, cwd: f.plugin }))]
  assert.deepEqual(f.calls(), expected)
  const manifest = join(f.profile, 'package.json')
  assert.deepEqual(JSON.parse(readFileSync(manifest, 'utf8')).dsh.profile, {
    bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', managementHostBundle.package], patchReload: 'startup',
  })
  assert.equal(realpathSync(hostBundleLink(f.profile)), realpathSync(join(f.program, managementHostBundle.directory)))
  assert.equal(createRequire(manifest).resolve(f.web.package), join(f.program, f.web.output))
  const patch = readFileSync(f.overlay, 'utf8'), entry = (id: string) => patch.split(`- id: ${id}\n`)[1]?.split('- id:')[0] ?? ''
  assert.match(entry('webserver'), /inject: \[webStartup\]/)
  assert.ok(entry('webserver').includes(JSON.stringify(f.webserver)))
  assert.match(entry('hep-web'), /name: ['"]@harness-engineering-platform\/hep-web['"]\n\s+inject: \[webStartup\]/)
  assert.match(entry('hep-web'), /publicUrl: !!js ctx\.webStartup\.publicUrl/)
  assert.match(entry('web-runtime'), /inject: \[webStartup, platformWeb\]/)
  assert.match(entry('skill-filesystem'), /disabled: false/)
  assert.doesNotMatch(patch, /\{\{HARNESS_|- id: hep-workspace-files\s|management-skills|hep-management-workspace/)
  for (const path of [join(f.plugin, 'lib'), join(f.home, 'skills'), join(f.data, 'skills'), join(f.program, 'platform/skills')]) {
    assert.equal(patch.includes(path), false, path)
  }
  assert.equal(readFileSync(f.nativePatch, 'utf8'), '[]\n')
  assert.deepEqual(JSON.parse(readFileSync(join(f.data, 'mcp/manager.json'), 'utf8')), {
    schemaVersion: 2, servers: [], groups: [], publicationAuth: { bearerToken: '' },
  })
  f.prepare(undefined, f.root)
  assert.deepEqual(f.calls(), [...expected, ...expected])
  assert.equal(readFileSync(session, 'utf8'), sessionContent)
  assert.equal(existsSync(f.env().DSH_HOME), false)
})

test('prepare 只在离线知识索引存在时切换页面 fetch，保留用户原生 Patch', t => {
  const f = prepareLauncherFixture(t)
  f.prepare()
  assert.doesNotMatch(readFileSync(f.overlay, 'utf8'), /harness-offline-knowledge/)
  const original = '- id: retained-user-plugin\n  disabled: true\n'
  write(f.nativePatch, original)
  const archive = join(f.data, '.hep/state/artifacts/knowledge/offline/index.json')
  write(archive, '{"schemaVersion":1,"kind":"harness-offline-knowledge","sources":[]}')
  f.prepare()
  const patch = readFileSync(f.overlay, 'utf8')
  assert.match(patch, /fetchProvider: harness-offline-knowledge/)
  assert.ok(patch.includes(JSON.stringify(archive)))
  assert.ok(patch.includes(JSON.stringify('@harness-engineering-platform/hep-delivery/offline-knowledge')))
  assert.equal(readFileSync(f.nativePatch, 'utf8'), original)
})

test('预构建准备调用独立 LFX 工具并链接 Profile，保留会话和凭据', t => {
  const f = fixture(t), { profile, programRoot } = f.context
  write(join(programRoot, 'packages/host/hep-mcp/resources/lfx/requirements.txt'), 'fixture-only\n')
  f.subprocess('packages/tooling/hep-deploy/cli.mts')
  preparePlatform(f.context, prebuilt)
  const args = f.calls()
  assert.deepEqual(args[1], ['lfx-prepare', '--program-root', programRoot, '--offline'])
  assert.equal(args.length, 3)
  assert.equal(realpathSync(hostBundleLink(profile)), join(programRoot, managementHostBundle.directory))
  const overlay = readFileSync(join(profile, 'harness-platform.patch.yml'))
  assert.equal(f.readSources().overlaySha256, sha256(overlay))
  f.assertKept()
})

test('预构建缺少 Web 制品仅诊断，且不触发源码构建', t => {
  const f = fixture(t)
  rmSync(f.web)
  const warn = t.mock.method(console, 'error', () => {})
  preparePlatform(f.context, prebuilt)
  assert.match(warn.mock.calls.map(call => call.arguments.join(' ')).join('\n'), /缺少 Web 基址适配构建产物/)
  assert.equal(existsSync(f.sources), true)
  assert.equal(f.calls().length, 2)
})

test('扩展入口使用数据根，拒绝路径逃逸和链接逃逸', t => {
  const f = fixture(t), { programRoot, dataRoot } = f.context
  const { extension } = declareExtension(f)
  const resolveEntry = (entry: string) => resolveWorkspaceExtensionEntry(programRoot, dataRoot, { ...extension, entry })
  assert.equal(resolveEntry(extension.entry), join(dataRoot, extension.entry))
  assert.throws(() => resolveEntry('../outside.mts'), /路径无效/)
  assert.throws(() => resolveEntry('/tmp/outside.mts'), /相对路径/)
  symlinkSync(programRoot, join(dataRoot, 'mcp/outside'), 'dir')
  assert.throws(() => resolveEntry('mcp/outside/packages/tooling/hep-deploy/build/source-build.mts'), /超出数据根/)
})

for (const withWorkspace of [true, false]) {
  test(`只构建模式不准备原生运行环境和 Profile，工作区声明存在=${withWorkspace}`, t => {
    const f = fixture(t)
    if (!withWorkspace) rmSync(f.descriptor)
    preparePlatform(f.context, { ...offline, buildOnly: true })
    assert.deepEqual(f.calls(), [['--offline']])
    assert.equal(existsSync(f.sources), false)
    f.assertKept()
  })
}

test('互斥构建模式在运行任何外部步骤前被拒绝', t => {
  const f = fixture(t)
  assert.throws(() => preparePlatform(f.context, { ...prebuilt, buildOnly: true }), /不能同时使用/)
  assert.deepEqual(f.calls(), [])
  assert.equal(existsSync(f.sources), false)
})

test('预构建按安装登记读取扩展，移除安装登记后可以从当前 Profile 只读回放', t => {
  const f = fixture(t), { programRoot, dataRoot } = f.context
  const { install, record, plugin } = declareExtension(f)
  preparePlatform(f.context, prebuilt)
  assert.deepEqual(f.readSources().extensions, [record])
  assert.equal(realpathSync(join(dirname(plugin), 'node_modules')), join(programRoot, 'packages/tooling/hep-deploy/platform-support/plugin/node_modules'))
  rmSync(install)
  const rendered = renderPreparedProfile(programRoot, dataRoot, f.context.env)
  assert.equal(rendered.extensions[0]?.output, dirname(plugin))
  assert.ok(rendered.overlay.includes(plugin))
  assert.equal(f.calls().length, 2)
})

test('只读回放拒绝 Git 管理 Profile 的双 Host Bundle，并保留现场文件', t => {
  const f = fixture(t), { programRoot, dataRoot, profile } = f.context
  preparePlatform(f.context, prebuilt)
  const manifest = join(profile, 'package.json')
  const declaration = JSON.parse(readFileSync(manifest, 'utf8'))
  declaration.dsh.profile.bundles.push(legacyManagementHostBundle.package)
  write(manifest, JSON.stringify(declaration))
  const protectedFiles = [manifest, f.sources, join(profile, 'harness-platform.patch.yml')]
  const before = protectedFiles.map(path => readFileSync(path))

  assert.throws(() => renderPreparedProfile(programRoot, dataRoot, f.context.env), /须且只能选择一个管理 Host Bundle/)
  assert.deepEqual(protectedFiles.map(path => readFileSync(path)), before)
  f.assertKept()
})

test('已安装 Profile 从目标程序根调用部署工具校验已应用的扩展', t => {
  const f = fixture(t), { programRoot, dataRoot, profile } = f.context
  const { install, record, plugin } = declareExtension(f)
  write(install, JSON.stringify({ workspace: {}, extensions: [] }))
  write(join(programRoot, '.hep/state/applied-components.json'), '{}')
  f.subprocess('packages/tooling/hep-deploy/cli.mts', JSON.stringify({ extensions: [record], generation: 'fixture' }))
  preparePlatform(f.context, prebuilt)
  assert.deepEqual(f.calls()[1], ['validate-component-extensions', '--program-root', programRoot, '--data-root', dataRoot])
  assert.deepEqual(f.readSources().extensions, [record])
  assert.match(readFileSync(join(profile, 'harness-platform.patch.yml'), 'utf8'), /fixture-frozen-output\/plugin\.js/)
  assert.equal(realpathSync(join(dirname(plugin), 'node_modules')), join(programRoot, 'packages/tooling/hep-deploy/platform-support/plugin/node_modules'))
  f.assertKept()
})

test('预构建缺少扩展制品时拒绝，保持 Profile 与扩展目录未写入', t => {
  const f = fixture(t), { plugin } = declareExtension(f)
  rmSync(plugin)
  assert.throws(() => preparePlatform(f.context, prebuilt), /编译制品不可用/)
  assert.equal(existsSync(f.sources), false)
  assert.equal(existsSync(join(dirname(plugin), 'node_modules')), false)
  assert.equal(f.calls().length, 1)
})

test('普通准备从源码构建取得扩展输出并记录已应用 Profile', t => {
  const f = fixture(t)
  const { install, record, plugin } = declareExtension(f)
  rmSync(install)
  f.build([record])
  preparePlatform(f.context, offline)
  assert.deepEqual(f.calls()[1], ['--offline'])
  assert.deepEqual(f.readSources().extensions, [record])
  assert.ok(readFileSync(join(f.context.profile, 'harness-platform.patch.yml'), 'utf8').includes(plugin))
})

test('待应用 Profile 按候选模板和目标路径生成一致的清单及 Overlay 字节', t => {
  const f = fixture(t), { programRoot, dataRoot, profile } = f.context
  const targetProgram = join(dirname(programRoot), 'installed program')
  const record = { id: 'fixture-extension', output: '.hep/state/mcp/build-cache/candidate' }
  const output = join(dataRoot, record.output)
  const candidate = renderPreparedProfileProjection(programRoot, dataRoot, version, [record], [{ ...record, output }], targetProgram)
  const sources = JSON.parse(candidate.sources)
  assert.deepEqual(sources.extensions, [record])
  assert.equal(sources.dshVersion, version)
  assert.equal(sources.overlaySha256, sha256(Buffer.from(candidate.overlay)))
  const manifest = 'packages/tooling/hep-deploy/platform-support/profile/package.json'
  assert.equal(sources.inputs[manifest], sha256(readFileSync(join(programRoot, manifest))))
  for (const path of [hostBundleManifest, hostBundlePatch]) {
    assert.equal(sources.inputs[path], sha256(readFileSync(join(programRoot, path))))
  }
  assert.ok(candidate.overlay.includes(join(targetProgram, 'apps/web/dsh-adapter/lib/platform-webserver.mjs')))
  assert.ok(candidate.overlay.includes(join(output, 'plugin.js')))
  assert.equal(existsSync(output), false)
  assert.equal(existsSync(f.sources), false)
})

test('候选升级生成原生管理 Profile，使用 HOME 技能和工作区标记', t => {
  const f = fixture(t)
  const { programRoot, dataRoot } = f.context
  const { overlay } = renderPreparedProfileProjection(programRoot, dataRoot, version, [], [])
  assert.match(overlay, /includeDefaultRoots: false/u)
  assert.match(overlay, /projectRootMarkers: \[\.manager-workspace, \.git\]/u)
  assert.doesNotMatch(overlay, /exec-host-policy|workspace-runtime|hep-management-workspace/u)
})

test('业务 Web 和 SDK 的项目补丁通过锁定版 DSH 原生合成并保持禁用 Bash', async t => {
  const version = readDshSourceLock(programSource).cli_version
  const native = dshExecutable(process.env)
  if (packagedDshVersion(native) !== version) return t.skip(`需要锁定版 DSH ${version}`)
  const sdkRoot = join(programSource, 'packages/runtime/hep-business-runtime/adapter')
  const workspace = process.env.HARNESS_BUSINESS_AGENTS_ROOT ?? join(programSource, '../manager-workspace/business-agents')
  const businessBundle = join(workspace, 'agents/security-operations-expert/dsh-home/profiles/web/harness-bundle')
  if (!existsSync(join(businessBundle, 'cordis.patch.yml'))) return t.skip('需要登记业务智能体源码')
  const runtime = createRequire(join(dirname(realpathSync(native)), '../package.json'))
  const { composeEntries, loadOverlayPatches } = await import(pathToFileURL(runtime.resolve('@deepseek-ai/dsh-app-boot')).href)
  const sdk = JSON.parse(readFileSync(join(sdkRoot, 'verification-home-controls/sdk-profile.package.json'), 'utf8'))
  const web = JSON.parse(readFileSync(join(dirname(businessBundle), 'package.json'), 'utf8'))
  function bundleFiles(name: string) {
    const manifest = runtime.resolve(name + '/package.json')
    const declared: string | string[] = JSON.parse(readFileSync(manifest, 'utf8')).dsh.bundle.patch
    return [declared].flat().map(file => join(dirname(manifest), file))
  }
  for (const [bundles, overlay] of [[sdk.dsh.profile.bundles, join(sdkRoot, 'sdk-profile.patch.yml')],
    [web.dsh.profile.bundles.filter((name: string) => name.startsWith('@deepseek-ai/')), join(businessBundle, 'cordis.patch.yml')]] as const) {
    const diagnostics: string[] = []
    const files = [...bundles.flatMap(bundleFiles), overlay]
    const patches = files.map((file: string) => loadOverlayPatches('dsh', file))
    const graph = composeEntries(patches, (warning: string) => diagnostics.push(warning))
    assert.deepEqual(diagnostics, [])
    type Entry = { id?: string; group?: boolean; disabled?: boolean; config?: unknown }
    const flatten = (rows: Entry[]): Entry[] => rows.flatMap(row => [row, ...(
      row.group && Array.isArray(row.config) ? flatten(row.config) : [])])
    assert.equal(flatten(graph).find(row => row.id === 'tool-bash')?.disabled, true, '业务宿主须在原生合成结果中禁用 Bash')
  }
})

test('原生管理 Profile 保留默认 Preset 和用户模型覆盖的优先级', t => {
  const required = readDshSourceLock(programSource).cli_version
  let native: string
  try { native = dshExecutable(process.env) }
  catch { t.skip(`需要锁定的原生 DSH ${required}`); return }
  if (packagedDshVersion(native) !== required) { t.skip(`需要锁定的原生 DSH ${required}`); return }

  const { context } = fixture(t)
  const profile = context.profile
  const manifest = readFileSync(new URL('packages/tooling/hep-deploy/platform-support/profile/package.json', programUrl), 'utf8')
  write(join(profile, 'package.json'), manifest)
  linkProfile(context.programRoot, profile)
  write(join(profile, 'cordis.yml'), '[]\n')
  write(join(profile, 'cordis.patch.yml'), '- id: agent-default-model\n  config:\n    model: fixture-user-model\n    reasoningEffort: high\n')
  const { overlay } = renderPreparedProfileProjection(programSource, context.dataRoot, required, [], [])
  const patch = join(profile, 'harness-platform.patch.yml')
  write(patch, overlay)
  const { parse } = createRequire(new URL('packages/tooling/hep-deploy/platform-support/plugin/package.json', programUrl))('yaml') as typeof import('../../platform-support/plugin/node_modules/yaml/dist/index.js')
  const rows = (args: string[], mode = '--dump-config') => {
    const result = spawnSync(native, ['--profile', 'harness-platform', ...args, mode], {
      env: { ...process.env, DSH_HOME: context.home }, encoding: 'utf8', timeout: 20_000,
    })
    assert.equal(result.status, 0, result.stderr)
    const parsed = parse(result.stdout, { schema: 'failsafe', logLevel: 'silent' }) as { id: string; config?: Record<string, string> }[]
    return new Map(parsed.map(row => [row.id, row]))
  }
  const defaults = rows([], '--dump-default-config')
  const expected = rows([]), actual = rows(['--patch', patch])
  assert.match(defaults.get('agent-default-model')?.config?.reasoningEffort ?? '', /^(?:off)$|'off'/)
  assert.equal(actual.get('agent-default-model')?.config?.model, 'fixture-user-model')
  assert.equal(actual.get('agent-default-model')?.config?.reasoningEffort, 'high')
  for (const id of ['preset-standard', 'preset-ptc', 'preset-cordis']) {
    assert.ok(expected.has(id) && actual.has(id), id)
    assert.deepEqual(actual.get(id), expected.get(id), id)
  }
  write(join(profile, 'package.json'), manifest.replace(managementHostBundle.package, legacyManagementHostBundle.package))
  useInstallationFixtureIdentity(dirname(context.programRoot))
  preparePlatform(context, prebuilt)
  const migrated = rows(['--patch', patch])
  for (const id of ['agent-default-model', 'llm-deepseek', 'hep-branding', 'hep-database-browser']) {
    assert.ok(actual.has(id), id)
    assert.deepEqual(migrated.get(id), actual.get(id), id)
  }
  assert.match(overlay, /includeDefaultRoots: false/u)
})

test('旧管理 HOME 的 Bundle 切换保留用户配置，拒绝选择两次或 Patch 摘要变化', t => {
  const f = fixture(t), { programRoot, profile } = f.context
  useInstallationFixtureIdentity(dirname(programRoot))
  const manifest = join(profile, 'package.json'), userPatch = join(profile, 'cordis.patch.yml')
  const custom = '@fixture/custom', retained = '- id: agent-default-model\n  config:\n    reasoningEffort: high\n'
  write(manifest, JSON.stringify({ dsh: { profile: { bundles: [legacyManagementHostBundle.package, custom] } } }))
  write(userPatch, retained)
  preparePlatform(f.context, prebuilt)
  const prepared = JSON.parse(readFileSync(manifest, 'utf8'))
  assert.deepEqual(prepared.dsh.profile.bundles, ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', managementHostBundle.package, custom])
  assert.equal(readFileSync(userPatch, 'utf8'), retained)
  assert.ok(readManagementProjection(profile, programRoot).inputs?.[hostBundlePatch])

  prepared.dsh.profile.bundles.push(legacyManagementHostBundle.package)
  write(manifest, JSON.stringify(prepared))
  assert.throws(() => readManagementProjection(profile, programRoot), /只能选择一个管理 Host Bundle/)
  prepared.dsh.profile.bundles.pop()
  write(manifest, JSON.stringify(prepared))
  const patch = join(programRoot, hostBundlePatch)
  write(patch, readFileSync(patch, 'utf8') + '\n')
  assert.throws(() => readManagementProjection(profile, programRoot), /管理 Host Bundle SHA-256/)
  rmSync(patch)
  assert.throws(() => readManagementProjection(profile, programRoot), /无法读取管理 Host Bundle 文件/)
})
