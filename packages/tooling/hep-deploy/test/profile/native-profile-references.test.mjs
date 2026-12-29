import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, chownSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { appliedPlatformPath, readAppliedPlatform } from '../../../../host/hep-context/contracts/applied-platform.ts'
import { lfxRuntimeDirectory } from '../../../../host/hep-mcp/contracts/lfx-runtime-layout.ts'
import { migrateNativeProfileReferences, migrateProfileSource } from '../../native-profile-references.mts'
import { initializeTestWorkspace, prepareResilienceProgram, useInstallationFixtureIdentity } from '../../../../../tests/support/resilience-program.mts'

const entry = fileURLToPath(new URL('../../native-profile-references.mts', import.meta.url))
const programSource = fileURLToPath(new URL('../../../../../', import.meta.url))
const source = "\ufeff# 本地 😀\r\n- id: 'platform-branding' # 用户设置\r\n"

function profile(t, relativePath = '') {
  const root = mkdtempSync(join(tmpdir(), 'zz-test-native-profile-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const directory = join(root, relativePath)
  mkdirSync(directory, { recursive: true })
  const patch = join(directory, 'cordis.patch.yml')
  writeFileSync(patch, source)
  return { root, directory, patch }
}

test('保持原生 YAML 文档数量、锚点身份和单标量替换范围', () => {
  assert.equal(migrateProfileSource(source), source.replace('platform-branding', 'hep-branding'))
  assert.throws(() => migrateProfileSource(source + '---\n[]\n'), /YAML 格式无效/)
  assert.throws(() => migrateProfileSource('- id: *missing\n'), /YAML 格式无效/)
  assert.throws(() => migrateProfileSource('- id: &setting platform-branding\n- id: *setting\n'), /被共享/)
})

test('品牌配置迁移到独立包并保留原有配置值', () => {
  const nativePackage = "'@harness-engineering-platform/hep-branding'"
  const config = '  config: { branding: { name: 自定义平台, subtitle: "" } }\n'
  const modern = `- id: hep-branding\n  name: ${nativePackage}\n${config}`
  const previous = modern.replace(nativePackage, "'@harness-engineering-platform/harness-platform/branding'")
  const oldest = previous.replace('hep-branding', 'platform-branding')
    .replace("'@harness-engineering-platform/harness-platform/branding'", './lib/branding-config.js')
  const unrelated = previous.replace('harness-platform/branding', 'custom-branding')
  assert.equal(migrateProfileSource(previous), modern)
  assert.equal(migrateProfileSource(oldest), modern.replaceAll("'", '"'))
  assert.equal(migrateProfileSource(modern), modern)
  assert.equal(migrateProfileSource(unrelated), unrelated)
})

test('数据库浏览器迁移识别所用程序的旧绝对路径并保留配置', () => {
  const legacyPath = join(programSource, 'packages/tooling/hep-deploy/platform-support/plugin/lib/platform-database-browser.js')
  const config = '  config: { pageSize: 25 }\n'
  const previous = `- id: platform-database-browser\n  name: '${legacyPath}' # 本地设置\n${config}`
  const expected = `- id: hep-database-browser\n  name: '@harness-engineering-platform/hep-database-browser' # 本地设置\n${config}`
  assert.equal(migrateProfileSource(previous), expected)
})

test('品牌配置缺少独立制品时保留原标量并拒绝回落旧包', t => {
  const { root, directory, patch } = profile(t, 'profile')
  const previous = "- id: hep-branding\n  name: '@harness-engineering-platform/harness-platform/branding'\n"
  writeFileSync(patch, previous)
  const module = join(directory, 'node_modules/@harness-engineering-platform/hep-branding/lib')
  assert.throws(() => migrateNativeProfileReferences(directory, root), /缺少.*hep-branding/)
  assert.equal(readFileSync(patch, 'utf8'), previous)
  mkdirSync(module, { recursive: true })
  const compiled = join(module, 'index.js')
  writeFileSync(compiled, 'export {}\n')
  migrateNativeProfileReferences(directory, root)
  assert.equal(readFileSync(patch, 'utf8'), previous.replace('harness-platform/branding', 'hep-branding'))
  rmSync(compiled)
  assert.throws(() => migrateNativeProfileReferences(directory, root), /缺少.*hep-branding/)
  assert.equal(readFileSync(patch, 'utf8'), previous.replace('harness-platform/branding', 'hep-branding'))
})

test('旧模型行只接收唯一标量键，保留显式标签和含复合键的自定义映射', () => {
  const reference = "!!js " + JSON.stringify("process.env.HEP_LLM_API_KEY_PROVIDER === 'local-qwen' && process.env.HEP_LLM_API_KEY_FILE ? 'HEP_MANAGED_LLM_API_KEY' : 'LOCAL_LLM_API_KEY'")
  const tagged = `- !!js id: llm-pi-ai\n  config: {providers: {local-qwen: {!!js apiKeyEnv: ${reference}}}}\n`
  assert.equal(migrateProfileSource(tagged), tagged.replace(reference, 'LOCAL_LLM_API_KEY'))
  const custom = tagged + '  ? [field, number]\n  : custom\n'
  assert.equal(migrateProfileSource(custom), custom)
})

test('原生设置迁移保留文件权限、UID 和所属组，重试保持字节与原 inode', t => {
  const { root, directory, patch } = profile(t, 'profile')
  const old = statSync(patch), group = process.getgroups().find(gid => gid !== old.gid) ?? old.gid
  chownSync(patch, old.uid, group)
  chmodSync(patch, 0o640)
  migrateNativeProfileReferences(directory, root)
  const changed = statSync(patch, { bigint: true })
  assert.equal(changed.mode & 0o7777n, 0o640n)
  assert.equal(changed.uid, BigInt(old.uid))
  assert.equal(changed.gid, BigInt(group))
  assert.deepEqual(readFileSync(patch), Buffer.from(source.replace('platform-branding', 'hep-branding')))
  migrateNativeProfileReferences(directory, root)
  const repeated = statSync(patch, { bigint: true })
  assert.equal(repeated.ino, changed.ino)
  assert.equal(repeated.mtimeNs, changed.mtimeNs)
})

test('准备发布时原生锁已被另一写入者更换，保留原配置及接替者的锁', t => {
  const { root, directory, patch } = profile(t, 'profile')
  const preload = join(directory, 'other-writer.mjs'), lock = join(directory, 'package.json.lock')
  writeFileSync(preload, `
    import fs from 'node:fs'
    import { syncBuiltinESMExports } from 'node:module'
    const flush = fs.fsyncSync, lock = ${JSON.stringify(lock)}
    fs.fsyncSync = fd => {
      flush(fd)
      fs.unlinkSync(lock)
      fs.writeFileSync(lock, 'other-native-writer\\n', { flag: 'wx', mode: 0o600 })
    }
    syncBuiltinESMExports()
  `)
  const result = spawnSync(process.execPath, ['--import', preload, entry, directory], { encoding: 'utf8',
    env: { ...process.env, HEP_DATA_ROOT: root } })
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /原生 Profile 正在写入/)
  assert.equal(readFileSync(lock, 'utf8'), 'other-native-writer\n')
  assert.equal(readFileSync(patch, 'utf8'), source)
})

const modelReference = (provider, key) => '!!js ' + JSON.stringify(
  `process.env.HEP_LLM_API_KEY_PROVIDER === '${provider}' && process.env.HEP_LLM_API_KEY_FILE ? 'HEP_MANAGED_LLM_API_KEY' : '${key}'`,
)
const localKey = 'LOCAL_LLM_API_KEY', xiaomiKey = 'XIAOMI_TOKEN_PLAN_CN_API_KEY'
const localReference = modelReference('local-qwen', localKey), xiaomiReference = modelReference('xiaomi-token-plan-cn', xiaomiKey)
const nativeProviderSource = '- id: llm-pi-ai\n  config:\n    providers:\n'

function modelLauncher(t, { applied = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'zz-test-native-profile-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const workspace = join(root, 'workspace with spaces')
  const { program, data, home, managerWorkspace } = initializeTestWorkspace(workspace, { split: true })
  const directory = join(home, 'profiles/harness-platform'), patch = join(directory, 'cordis.patch.yml')
  const cwd = join(root, 'unrelated cwd'), bin = join(root, 'bin')
  const trace = join(root, 'dsh-start.jsonl'), pnpmTrace = join(root, 'pnpm.jsonl')
  prepareResilienceProgram(program)
  const plugin = join(program, 'packages/tooling/hep-deploy/platform-support/plugin'), web = join(program, 'apps/web/dsh-adapter')
  for (const path of [plugin, web]) rmSync(path)
  rmSync(join(program, '.hep/state/deploy-platform-assets'), { force: true })
  rmSync(lfxRuntimeDirectory(program), { recursive: true })
  for (const path of [cwd, bin, directory, join(data, 'config'), plugin, join(web, 'lib')]) {
    mkdirSync(path, { recursive: true })
  }
  const writeJson = (path, value) => writeFileSync(path, JSON.stringify(value))
  const { cli_version: version, package_manager: packageManager } = JSON.parse(readFileSync(join(program, 'packages/runtime/hep-business-runtime/adapter/source.lock.json')))
  writeJson(join(data, 'workspace.json'), { schemaVersion: 1, id: 'workspace-profile-references', legacyRoots: [] })
  writeJson(join(data, 'config/sites.json'), { platform: '/hep/', assistant: '/assistant/' })
  writeJson(join(data, 'config/assistant-workspace.json'), { workspaceRoot: '../manager-workspace', defaultRepositoryId: 'manager-workspace' })
  writeJson(join(plugin, 'package.json'), { peerDependencies: { '@deepseek-ai/dsh-client-connection': version } })
  writeFileSync(join(plugin, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n")
  writeFileSync(join(web, 'lib/platform-webserver.mjs'), 'export default class FixtureWebServer {}\n')
  symlinkSync(join(programSource, 'packages/tooling/hep-deploy/platform-support/plugin/node_modules'), join(plugin, 'node_modules'), 'dir')
  if (applied) useInstallationFixtureIdentity(workspace)
  for (const name of ['dsh-exec-host', 'dsh-exec-host-policy', 'dsh-session-store']) {
    const module = join(bin, 'node_modules/@deepseek-ai', name)
    mkdirSync(module, { recursive: true })
    writeFileSync(join(module, 'index.js'), '\n')
  }
  for (const name of ['package.json', 'pnpm-workspace.yaml']) copyFileSync(join(program, 'packages/tooling/hep-deploy/platform-support/profile', name), join(directory, name))
  writeFileSync(join(directory, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n")
  writeFileSync(patch, source)
  const dsh = join(bin, 'dsh'), pnpm = join(bin, 'pnpm')
  writeFileSync(dsh, `#!${process.execPath}
const { appendFileSync } = require('node:fs')
const args = process.argv.slice(2)
if (args.length === 1 && args[0] === '--version') console.log(${JSON.stringify(version)})
else appendFileSync(${JSON.stringify(trace)}, JSON.stringify({ args, cwd: process.cwd(), sites: process.env.HARNESS_SITES_CONFIG }) + '\\n')
`, { mode: 0o700 })
  writeFileSync(pnpm, `#!${process.execPath}
const { appendFileSync } = require('node:fs')
const args = process.argv.slice(2).join(' ')
if (args === '--version') { console.log(${JSON.stringify(packageManager.split('@').at(-1))}); process.exit(0) }
if (!['install --frozen-lockfile', 'install --no-frozen-lockfile', 'run build'].includes(args)) process.exit(92)
appendFileSync(${JSON.stringify(pnpmTrace)}, args + '\\n')
`, { mode: 0o700 })
  const env = { HOME: join(root, 'user'), PATH: `${bin}:/usr/bin:/bin`, COREPACK_HOME: join(root, 'corepack'), HEP_ROOT: program, HEP_DATA_ROOT: data,
    HEP_NODE: process.execPath, HEP_DSH: dsh, HEP_PNPM: pnpm, HARNESS_MANAGER_DSH_HOME: home }
  const run = (file, ...args) => spawnSync(process.execPath, [join(program, file), ...args], { cwd, env, encoding: 'utf8', timeout: 15_000 })
  const prepare = (...args) => run('packages/tooling/hep-deploy/profile/prepare.mts', 'prepare', ...args)
  const start = (port, ...args) => run('apps/cli/manager-start.mts', '--host', '127.0.0.1', '--port', port, ...args)
  const prepared = prepare()
  assert.equal(prepared.status, 0, prepared.stderr || prepared.stdout)
  assert.equal(Boolean(readAppliedPlatform(program, data)), applied)
  const sites = applied ? appliedPlatformPath(program) : join(data, 'config/sites.json')
  return { root, patch, directory, trace, pnpm, pnpmTrace, prepare, start, sites, managerRoot: managerWorkspace }
}

async function localPort() {
  const server = createServer()
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  assert.notEqual(port, 18120)
  return String(port)
}

function treeSnapshot(root, directory = root) {
  return readdirSync(directory).sort().flatMap(name => {
    const path = join(directory, name), key = relative(root, path)
    const info = lstatSync(path, { bigint: true })
    if (info.isDirectory()) return treeSnapshot(root, path)
    const content = info.isSymbolicLink() ? readlinkSync(path) : readFileSync(path)
    return [[key, info.ino, info.mtimeNs, info.mode, content]]
  })
}

function assertLaunches(f, port, count) {
  const launches = readFileSync(f.trace, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.equal(launches.length, count)
  for (const { args, cwd, sites } of launches) {
    assert.equal(cwd, f.managerRoot)
    assert.equal(sites, f.sites)
    assert.equal(args[args.indexOf('--host') + 1], '127.0.0.1')
    assert.equal(args[args.indexOf('--port') + 1], port)
  }
}

for (const action of ['prepare', 'prebuilt', 'start', 'applied-start']) {
  test(`原生模型引用迁移保留用户 Patch [${action}]`, async t => {
    const f = modelLauncher(t, { applied: action === 'applied-start' }), port = await localPort()
    const patchText = (local, xiaomi) => [
      '# 中文注释', '- id: llm-pi-ai', '  config:', '    providers:', '      local-qwen:',
      `        apiKeyEnv: ${local} # 保留同行注释`,
      `      xiaomi-token-plan-cn: {apiKeyEnv: ${xiaomi}, title: 固定资料}`,
      '      custom: {apiKeyEnv: !!js "process.env.CUSTOM_REFERENCE"}',
      '- id: other-plugin', `  config: {apiKeyEnv: ${localReference}}`, '',
    ].join('\r\n')
    writeFileSync(f.patch, patchText(localReference, xiaomiReference))
    chmodSync(f.patch, 0o640)
    const owner = statSync(f.patch, { bigint: true }), before = treeSnapshot(f.root)
    const preview = f.start(port, '--dry-run')
    assert.equal(preview.status, 0, preview.stderr || preview.stdout)
    assert.deepEqual(treeSnapshot(f.root), before)

    const run = {
      prepare: () => f.prepare(), prebuilt: () => f.prepare('--offline', '--use-prebuilt'),
      start: () => f.start(port), 'applied-start': () => f.start(port, '--applied'),
    }[action]
    const traceBefore = readFileSync(f.pnpmTrace)
    const result = run()
    assert.equal(result.status, 0, result.stderr || result.stdout)
    if (action === 'prebuilt') {
      assert.match(result.stdout, /使用随包编译产物/)
      assert.deepEqual(readFileSync(f.pnpmTrace), traceBefore)
    }
    assert.deepEqual(readFileSync(f.patch), Buffer.from(patchText(localKey, xiaomiKey)))
    const changed = statSync(f.patch, { bigint: true })
    assert.deepEqual([changed.mode & 0o7777n, changed.uid, changed.gid], [0o640n, owner.uid, owner.gid])
    const repeated = run()
    assert.equal(repeated.status, 0, repeated.stderr || repeated.stdout)
    const after = statSync(f.patch, { bigint: true })
    assert.deepEqual([after.mtimeNs, after.ino], [changed.mtimeNs, changed.ino])
    if (action === 'prebuilt') assert.deepEqual(readFileSync(f.pnpmTrace), traceBefore)
    if (action.endsWith('start')) assertLaunches(f, port, 2)
    else assert.equal(existsSync(f.trace), false)
  })
}

test('启动保留共享 YAML 锚点和显式自定义提供方引用', async t => {
  const f = modelLauncher(t), port = await localPort()
  const original = Buffer.from(nativeProviderSource +
    `      local-qwen: &shared {apiKeyEnv: ${localReference}}\n` +
    '      xiaomi-token-plan-cn: {apiKeyEnv: CUSTOM_PROVIDER_KEY}\n      custom: *shared\n')
  writeFileSync(f.patch, original)
  const result = f.start(port)
  assert.equal(result.status, 0, result.stderr || result.stdout)
  assert.deepEqual(readFileSync(f.patch), original)
  assertLaunches(f, port, 1)
})

test('源码和已应用的统一启动拒绝不同批生成 Profile，保留用户 Patch', async t => {
  for (const applied of [false, true]) {
    const f = modelLauncher(t, { applied }), port = await localPort()
    const flags = applied ? ['--applied'] : []
    const overlay = join(f.directory, 'harness-platform.patch.yml')
    const sources = join(f.directory, 'harness-platform.sources.json')
    const originalOverlay = readFileSync(overlay), originalSources = readFileSync(sources)
    const userPatch = '[]\n# DSH 用户配置\n'
    writeFileSync(f.patch, userPatch)
    assert.equal(f.start(port, ...flags, '--dry-run').status, 0)

    writeFileSync(overlay, Buffer.concat([originalOverlay, Buffer.from('# 另一批生成文件\n')]))
    for (const args of [flags, [...flags, '--dry-run']]) {
      const rejected = f.start(port, ...args)
      assert.equal(rejected.status, 78, rejected.stderr || rejected.stdout)
      assert.match(rejected.stderr, /生成的管理 Profile.*SHA-256/)
      assert.equal(existsSync(f.trace), false)
      assert.equal(readFileSync(f.patch, 'utf8'), userPatch)
    }

    writeFileSync(overlay, originalOverlay)
    rmSync(sources)
    const missing = f.start(port, ...flags, '--dry-run')
    assert.equal(missing.status, 78, missing.stderr || missing.stdout)
    assert.match(missing.stderr, /缺少.*harness-platform\.sources\.json/)
    writeFileSync(sources, originalSources)
    const recovered = f.start(port, ...flags)
    assert.equal(recovered.status, 0, recovered.stderr || recovered.stdout)
    assert.equal(readFileSync(f.patch, 'utf8'), userPatch)
    assertLaunches(f, port, 1)
  }
})

test('已应用启动只迁移折行的原生和裸模型条目，保留其余同 ID 条目', async t => {
  const f = modelLauncher(t, { applied: true }), port = await localPort()
  const local = localReference.replace(' && process.env.', ' &&\n          process.env.').replace(" : 'LOCAL", " :\n          'LOCAL")
  const xiaomi = xiaomiReference.replace(' && process.env.', ' &&\n          process.env.')
  const providers = '  config:\n    providers:\n'
  const native = "- id: llm-pi-ai\n  name: '@deepseek-ai/dsh-llm-pi-ai'\n" + providers
  const localField = '      local-qwen:\n        apiKeyEnv: ', xiaomiField = '      xiaomi-token-plan-cn:\n        apiKeyEnv: '
  const otherPlugin = native.replace('@deepseek-ai/dsh-llm-pi-ai', '@example.invalid/custom-fixture') + xiaomiField + xiaomi + '\n'
  const insert = '- id: llm-pi-ai\n  insert: []\n' + providers + localField + local + '\n'
  const patchText = (localValue, xiaomiValue) => native + localField + localValue + ' # 留在原行\n' +
    '- id: llm-pi-ai\n  disabled: false\n' + otherPlugin + nativeProviderSource + xiaomiField + xiaomiValue + '\n' + insert
  writeFileSync(f.patch, patchText(local, xiaomi))
  const result = f.start(port, '--applied')
  assert.equal(result.status, 0, result.stderr || result.stdout)
  assert.deepEqual(readFileSync(f.patch), Buffer.from(patchText(localKey, xiaomiKey)))
  assert.equal(existsSync(join(f.directory, 'package.json.lock')), false)
  assertLaunches(f, port, 1)
})

test('已应用启动遇到存活的原生写锁时保留原件且未派发 DSH', async t => {
  const f = modelLauncher(t, { applied: true }), port = await localPort(), lock = join(f.directory, 'package.json.lock')
  const original = Buffer.from(nativeProviderSource + `      local-qwen: {apiKeyEnv: ${localReference}}\n`)
  writeFileSync(f.patch, original)
  writeFileSync(lock, `${process.pid}\n`, { mode: 0o600 })
  const snapshot = () => treeSnapshot(f.root, f.directory)
  const before = snapshot()
  const preview = f.start(port, '--applied', '--dry-run')
  assert.equal(preview.status, 0, preview.stderr || preview.stdout)
  assert.deepEqual(snapshot(), before)
  const result = f.start(port, '--applied')
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /原生 Profile 正在写入/)
  assert.deepEqual(snapshot(), before)
  assert.equal(existsSync(f.trace), false)
})

test('已应用启动缺少锁定 pnpm 时不改写配置或执行 DSH', async t => {
  const f = modelLauncher(t, { applied: true }), port = await localPort()
  writeFileSync(f.pnpm, '#!/bin/sh\nprintf "9.0.0\\n"\n')
  const before = treeSnapshot(f.root, f.directory)
  const result = f.start(port, '--applied')
  assert.equal(result.status, 78, result.stderr || result.stdout)
  assert.match(result.stderr, /原生 DSH 缺少锁定的 pnpm@/)
  assert.deepEqual(treeSnapshot(f.root, f.directory), before)
  assert.equal(existsSync(f.trace), false)
})

for (const change of ['content', 'mode']) {
  test(`直接迁移拒绝覆盖 fsync 后的并行写入 [${change}]`, t => {
    const { root, directory, patch } = profile(t, 'profile'), lock = join(directory, 'package.json.lock')
    const original = nativeProviderSource + `      local-qwen: {apiKeyEnv: ${localReference}}\n`
    writeFileSync(patch, original)
    chmodSync(patch, 0o640)
    const preload = join(directory, 'concurrent-profile-writer.mjs')
    writeFileSync(preload, `
      import assert from 'node:assert/strict'
      import fs from 'node:fs'
      import { syncBuiltinESMExports } from 'node:module'
      const flush = fs.fsyncSync, lock = ${JSON.stringify(lock)}, patch = ${JSON.stringify(patch)}
      fs.fsyncSync = fd => {
        flush(fd)
        assert.equal(fs.readFileSync(lock, 'utf8'), process.pid + '\\n')
        assert.equal(fs.statSync(lock).mode & 0o777, 0o600)
        if (process.argv[3] === 'mode') fs.chmodSync(patch, 0o600)
        else fs.appendFileSync(patch, '# parallel user edit\\n')
      }
      syncBuiltinESMExports()
    `)
    const result = spawnSync(process.execPath, ['--import', preload, entry, directory, change], { encoding: 'utf8', timeout: 10_000,
      env: { ...process.env, HEP_DATA_ROOT: root } })
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /在迁移期间发生修改/)
    assert.equal(readFileSync(patch, 'utf8'), original + (change === 'content' ? '# parallel user edit\n' : ''))
    assert.equal(statSync(patch).mode & 0o777, change === 'mode' ? 0o600 : 0o640)
    assert.deepEqual(readdirSync(directory).sort(), ['concurrent-profile-writer.mjs', 'cordis.patch.yml'])
  })
}
