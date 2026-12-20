import assert from 'node:assert/strict'
import { chmodSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { projectProfile, projectProfileBundles } from './profile-compat.mts'
import { linkManagedProfileBundles, managedProfileBundles } from './profile-bundles.mts'
import { verifyManagedProfileBundles, verifyStartedProfileBundles } from './profile-bundle-load.mts'
import { ensureTarget, migrateVerificationMcpClient } from './prepare-verification-home.mjs'
import { clockForAgent } from './schedule-compat/root-scope.ts'
import { describeStandaloneSdkAdapter, standaloneSdkAdapterFiles, standaloneSdkAdapterPath, standaloneSdkControlPackage,
  verifyStandaloneSdkAdapter } from './standalone-sdk-adapter.mts'
import { standaloneCompose } from './standalone-compose.mts'
import { runStandaloneInstance } from './standalone-instance.mts'
import { projectSdkControl } from './sdk-control-profile.mts'

test('受控独立 SDK 只投影本次操作和运行时进程需要的只读文件', () => {
  const root = '/fixture/install'
  const launch = { root, harness: join(root, 'harness'), project: 'fixture-sdk', image: 'sha256:' + 'a'.repeat(64), uid: 1234, gid: 2345,
    owner: 'fixture-installation', profile: 'sdk', port: 11808, host: '127.0.0.1', writable: false,
    sdkAdapterPath: join(root, standaloneSdkAdapterPath), sdkAdapterIncludesProfile: true, sdkAdapterIncludesBootstrap: true }
  const directory = join(root, 'state/sdk-control/operation-$fixture')
  const projection = projectSdkControl({ operationId: 'fixture-operation', socketPath: '/fixture/broker/control.sock',
    capabilityFile: '/fixture/broker/capability', controlRoot: '/fixture/trusted/r02' }, directory,
  { workspace: '/work/harness/workspace', runtimeKind: 'standalone-dsh' })
  const controlled = { projection, options: join(directory, 'options.json'), input: join(directory, 'input.json') }
  const compose = standaloneCompose(launch, controlled)
  const { dsh } = compose.services
  assert.deepEqual(Object.keys(compose.services), ['dsh'])
  assert.deepEqual(dsh.entrypoint, ['node', '/opt/dsh-adapter/runtime-environment.mts', '/opt/dsh-adapter/sdk-runner.mts'])
  assert.deepEqual(dsh.command, ['/opt/harness-sdk/options.json', '/opt/harness-sdk/input.json'])
  assert.equal(dsh.environment.HARNESS_SDK_OPTIONS, dsh.command[0])
  assert.equal(dsh.working_dir, '/work/harness/workspace')
  assert.equal(dsh.environment.DSH_PERMISSION_MODE, 'read-only')
  assert.equal(dsh.user, '1234:2345')
  assert.equal(dsh.read_only, true)
  assert.ok(dsh.tmpfs.some(mount => mount.startsWith('/tmp:')))
  assert.ok(!Object.hasOwn(dsh, 'env_file') && !Object.hasOwn(dsh, 'secrets') && !Object.hasOwn(compose, 'secrets'))

  const protectedMounts = dsh.volumes.filter(({ target }) =>
    target.startsWith('/opt/harness-sdk/') || target.startsWith('/opt/harness-sdk-control/') || target === '/opt/hep-sdk-r02')
  const allowed = [{ source: controlled.options, target: dsh.command[0] }, { source: controlled.input, target: dsh.command[1] }, ...projection.mounts]
  assert.deepEqual(protectedMounts, allowed.map(({ source, target }) => ({ type: 'bind',
    source: source.replaceAll('$', '$$$$'), target, read_only: true, bind: { create_host_path: false } })))
  const volumeSources = dsh.volumes.map(mount => mount.source)
  for (const path of [root, dirname(directory), directory, '/fixture/broker', '/fixture/broker/release', join(dirname(directory), 'registration.json')]) {
    assert.ok(!volumeSources.includes(path))
  }

  for (const invalid of [{ profile: 'web' }, { writable: true }, { sdkAdapterPath: undefined }]) {
    assert.throws(() => standaloneCompose({ ...launch, ...invalid }, controlled), /只读 SDK/)
  }
  const ordinary = standaloneCompose(launch)
  assert.deepEqual(Object.keys(ordinary.services), ['home-init', 'dsh'])
  assert.deepEqual(ordinary.services.dsh.command, ['/var/lib/dsh/standalone/sdk-options.json', '/var/lib/dsh/standalone/input.json'])
  assert.ok(Object.hasOwn(ordinary.services.dsh, 'env_file'))
})

test('legacy Schedule profile projects without changing its fixed source and permits only exact HOME migration', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-profile-compat-'))
  try {
    const source = join(dir, 'source.json')
    const original = JSON.stringify({ name: 'dsh-profile-web', dsh: { profile: {
      bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', '@deepseek-ai/dsh-experimental-schedule-bundle'],
      patchReload: 'startup',
    } } })
    writeFileSync(source, original)
    const target = join(dir, 'projection/web-profile.package.json')
    assert.equal(projectProfile(source, target), target)
    assert.equal(projectProfile(source, target), target)
    assert.equal(readFileSync(source, 'utf8'), original)
    assert.equal(statSync(target).mode & 0o222, 0)
    assert.deepEqual(JSON.parse(readFileSync(target)).dsh.profile.bundles,
      ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'])
    const home = join(dir, 'home-package.json')
    writeFileSync(home, original)
    ensureTarget(home, target, false, false, source)
    assert.equal(readFileSync(home, 'utf8'), readFileSync(target, 'utf8'))
    writeFileSync(home, `${original}\n`)
    assert.throws(() => ensureTarget(home, target, false, false, source), /differs from controlled/)
    const settings = join(dir, 'cordis.patch.yml')
    writeFileSync(settings, '# user settings\n')
    ensureTarget(settings, source, false, true)
    assert.equal(readFileSync(settings, 'utf8'), '# user settings\n')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('selected vendored Bundle projects offline and migrates only its controlled profile entries', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-vendored-bundle-'))
  try {
    const pin = 'github:example/repo#0123456789012345678901234567890123456789'
    const earlier = { name: 'dsh-profile-web', dependencies: {}, dsh: { profile: {
      bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-experimental-schedule-bundle'],
      patchReload: 'startup',
    } } }
    const profile = structuredClone(earlier)
    profile.dependencies['example-bundle'] = pin
    profile.dsh.profile.bundles.push('example-bundle')
    const names = managedProfileBundles(profile)
    assert.deepEqual(names, ['example-bundle'])
    const modules = join(dir, 'modules')
    linkManagedProfileBundles(modules, names)
    linkManagedProfileBundles(modules, names)
    assert.equal(readlinkSync(join(modules, 'example-bundle')), '/opt/dsh-managed/example-bundle')
    assert.deepEqual(managedProfileBundles({ ...profile, dependencies: { 'example-bundle': '^1.0.0', 'unselected': pin } }), [])

    const source = join(dir, 'source.json')
    const projected = join(dir, 'projected/package.json')
    const home = join(dir, 'home-package.json')
    writeFileSync(source, JSON.stringify(profile))
    const bundle = '/var/lib/dsh/profiles/web/harness-bundle', localName = '@fixture/harness'
    const legacyBuild = projectProfileBundles(source, modules)
    const nativeProfile = join(dir, 'native.json')
    writeFileSync(nativeProfile, JSON.stringify({ dependencies: { ...profile.dependencies, [localName]: 'link:./harness-bundle' },
      dsh: { profile: { bundles: [...profile.dsh.profile.bundles, localName] } } }))
    const nativeBuild = projectProfileBundles(nativeProfile, modules, bundle)
    assert.notEqual(nativeBuild.directory, legacyBuild.directory)
    assert.equal(readlinkSync(join(legacyBuild.directory, 'example-bundle')), '/opt/dsh-managed/example-bundle')
    assert.equal(readlinkSync(join(nativeBuild.directory, 'example-bundle')), bundle + '/plugins/example-bundle')
    assert.equal(readlinkSync(join(nativeBuild.directory, localName)), bundle)
    assert.throws(() => projectProfileBundles(source, modules, bundle), /唯一的本地 Harness Bundle/)
    projectProfile(source, projected)
    writeFileSync(home, JSON.stringify(earlier))
    ensureTarget(home, projected, false, false, source)
    assert.deepEqual(JSON.parse(readFileSync(home)).dependencies, { 'example-bundle': pin })
    earlier.dsh.profile.patchReload = 'watch'
    writeFileSync(home, JSON.stringify(earlier))
    assert.throws(() => ensureTarget(home, projected, false, false, source), /differs from controlled/)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('Profile 模块只读挂载在私有 umask 下也可由容器用户读取', t => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-profile-module-mode-'))
  const umask = process.umask(0o077)
  t.after(() => {
    process.umask(umask)
    rmSync(root, { recursive: true, force: true })
  })
  const profile = join(root, 'package.json'), target = join(root, 'modules')
  const name = '@fixture/harness', bundle = '/var/lib/dsh/profiles/web/harness-bundle'
  const bundles = [name, '@hep/business-web-defaults']
  writeFileSync(profile, JSON.stringify({ dependencies: { [name]: 'link:./harness-bundle' }, dsh: { profile: { bundles } } }))
  const { directory } = projectProfileBundles(profile, target, bundle)
  const mounted = [directory, join(directory, '@fixture'), join(directory, '@hep')]
  for (const path of mounted) assert.equal(statSync(path).mode & 0o777, 0o755, path)
  for (const path of mounted) chmodSync(path, 0o700)
  assert.equal(projectProfileBundles(profile, target, bundle).directory, directory)
  for (const path of mounted) assert.equal(statSync(path).mode & 0o777, 0o755, path)
  assert.equal(statSync(target).mode & 0o777, 0o700)
  const foreign = join(root, 'foreign')
  mkdirSync(foreign)
  rmSync(join(directory, '@fixture'), { recursive: true })
  symlinkSync(foreign, join(directory, '@fixture'))
  assert.throws(() => projectProfileBundles(profile, target, bundle))
  assert.equal(statSync(foreign).mode & 0o777, 0o700)
})

test('验证 HOME 保留可用的来源入口，仅迁移到镜像内实际存在的替代模块', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-mcp-profile-'))
  try {
    const path = join(dir, 'cordis.patch.yml')
    const oldUrl = 'file:///opt/dsh-managed/mcp-manager/index.mjs'
    const newUrl = 'file:///opt/dsh-standalone/mcp-client-manager.js'
    const row = `    name: '${oldUrl}' # 保留行内备注`
    const settings = `# 中文备注 ${oldUrl}\r\n- insert:\r\n  - id: mcp-session-manager\r\n${row}\r\n    config: { sharedToken: saved-value }\r\n`
    writeFileSync(path, settings)
    const managed = join(dir, 'dsh-managed/mcp-manager')
    const standalone = join(dir, 'dsh-standalone')
    mkdirSync(managed, { recursive: true })
    mkdirSync(standalone)
    migrateVerificationMcpClient(path, dir)
    assert.equal(readFileSync(path, 'utf8'), settings)
    writeFileSync(join(managed, 'index.mjs'), '')
    writeFileSync(join(standalone, 'mcp-client-manager.js'), '')
    migrateVerificationMcpClient(path, dir)
    assert.equal(readFileSync(path, 'utf8'), settings)
    rmSync(join(managed, 'index.mjs'))
    migrateVerificationMcpClient(path, dir)
    migrateVerificationMcpClient(path, dir)
    assert.equal(readFileSync(path, 'utf8'), settings.replace(row, row.replace(oldUrl, newUrl)))
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('受管 Profile Bundle 必须实际解析到声明的包入口', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-vendored-entry-'))
  try {
    const profile = join(dir, 'web'), managedDirectory = join(dir, 'managed')
    const name = '@fixture/vendored', target = join(managedDirectory, name)
    const manifest = join(profile, 'package.json'), projection = join(profile, 'node_modules', name)
    const entry = join(target, 'lib/index.js')
    mkdirSync(join(target, 'lib'), { recursive: true })
    mkdirSync(join(profile, 'node_modules/@fixture'), { recursive: true })
    writeFileSync(manifest, JSON.stringify({
      dependencies: { [name]: 'github:example/repo#0123456789012345678901234567890123456789' },
      dsh: { profile: { bundles: [name] } },
    }))
    const bundle = { name, exports: './lib/index.js', dsh: { bundle: { patch: './cordis.patch.yml' } } }
    writeFileSync(join(target, 'package.json'), JSON.stringify(bundle))
    symlinkSync(target, projection, 'dir')
    const verify = () => verifyManagedProfileBundles(manifest, managedProfileBundles(JSON.parse(readFileSync(manifest, 'utf8'))), { managedDirectory })
    assert.throws(verify, /入口无法从 Profile 解析/)
    writeFileSync(entry, 'export const name = "fixture"')
    assert.deepEqual(verify(), [{ name, directory: target, entry }])
    assert.throws(() => verifyManagedProfileBundles(manifest, [name], { managedDirectory, resolveBundle: () => profile }),
      /实际 Patch 装配未使用声明的受管包目录/)
    rmSync(entry)
    const foreign = join(dir, 'foreign.js')
    writeFileSync(foreign, 'export const name = "foreign"')
    symlinkSync(foreign, entry)
    assert.throws(verify, /入口不在声明的受管包目录内/)
    writeFileSync(join(target, 'package.json'), JSON.stringify({ ...bundle, name: 'foreign' }))
    assert.throws(verify, /包名或 Bundle 声明与 Profile 不一致/)
    rmSync(projection)
    symlinkSync(dir, projection, 'dir')
    assert.throws(verify, /投影未指向受管包目录/)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('必需 Bundle 必须在原生启动层实际出现一次', () => {
  const required = '@fixture/vendored'
  assert.doesNotThrow(() => verifyStartedProfileBundles([required], ['@deepseek-ai/dsh-base', required]))
  assert.throws(() => verifyStartedProfileBundles([required], ['@deepseek-ai/dsh-base']), /应为 1，当前为 0/)
  assert.throws(() => verifyStartedProfileBundles([required], [required, required]), /应为 1，当前为 2/)
})

test('Schedule compatibility never loads reminder plugins for children or other presets', async () => {
  const original = process.env.DSH_EVAL_TARGET_PRESET
  process.env.DSH_EVAL_TARGET_PRESET = 'business'
  try {
    const agent = (header) => ({ session: { header }, ctx: { plugin() { throw new Error('must not load') } } })
    await clockForAgent({}, agent({ agentPreset: 'standard' }))
    await clockForAgent({}, agent({ agentPreset: 'business', origin: 'subagent', delegationDepth: 1 }))
  } finally {
    if (original === undefined) delete process.env.DSH_EVAL_TARGET_PRESET
    else process.env.DSH_EVAL_TARGET_PRESET = original
  }
})

async function checkCurrentSdkAdapter({ root, adapter, writes, render, v5, compose }) {
  writes(standaloneSdkAdapterFiles)
  const current = describeStandaloneSdkAdapter(adapter)
  assert.equal(current.schemaVersion, 7)
  assert.equal(verifyStandaloneSdkAdapter(root, current), adapter)
  assert.equal(standaloneSdkControlPackage(root, current), join(adapter, 'r02'))
  assert.deepEqual(await render(current), compose)
  const native = 'r02/lib/contracts.js'
  writeFileSync(join(adapter, native), 'different R02 contract')
  assert.throws(() => verifyStandaloneSdkAdapter(root, current), /摘要不符/)
  writes([native])
  const other = join(root, 'duplicate-contract.js')
  linkSync(join(adapter, native), other)
  assert.throws(() => standaloneSdkControlPackage(root, current), /硬链接/)
  rmSync(other)
  const contracts = join(adapter, 'r02/contracts')
  const external = join(root, 'external-contracts')
  renameSync(contracts, external)
  symlinkSync(external, contracts, 'dir')
  assert.throws(() => standaloneSdkControlPackage(root, current), /子目录必须是实体目录/)
  rmSync(contracts)
  renameSync(external, contracts)
  assert.throws(() => verifyStandaloneSdkAdapter(root, v5), /文件集合不符/)
  assert.throws(() => verifyStandaloneSdkAdapter(root, { ...current, schemaVersion: 8 }), /清单版本无效/)
  const ptcRuntime = 'sdk-ptc-runtime.mts'
  rmSync(join(adapter, ptcRuntime))
  const previous = describeStandaloneSdkAdapter(adapter, 6)
  assert.equal(verifyStandaloneSdkAdapter(root, previous), adapter)
  assert.equal(standaloneSdkControlPackage(root, previous), join(adapter, 'r02'))
  assert.throws(() => verifyStandaloneSdkAdapter(root, current), /文件集合不符/)
  writes([ptcRuntime])
  writes(['r02/lib/unexpected.js'])
  assert.throws(() => verifyStandaloneSdkAdapter(root, current), /文件集合不符/)
}

test('SDK Profile 适配保留历史清单，当前只接受 TypeScript Bundle 入口', async t => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-sdk-profile-layout-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const adapter = join(root, standaloneSdkAdapterPath)
  mkdirSync(adapter, { recursive: true })
  const writes = names => {
    for (const name of names) {
      const file = join(adapter, name)
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, name)
    }
  }
  for (const directory of ['config', 'harness/dsh/workspace', 'harness/dsh/managed', 'harness/dsh/presets']) {
    mkdirSync(join(root, directory), { recursive: true })
  }
  writeFileSync(join(root, 'harness/harness.yaml'), '{}\n')
  writeFileSync(join(root, 'config/deployment.env'), 'AGENT_ID=zz-test-sdk-profile\nAGENT_PROFILE=sdk\nIMAGE_TAG=dsh:fixture\n')
  let rendered
  t.mock.method(console, 'log', json => { rendered = JSON.parse(json).compose })
  const render = async sdkAdapter => {
    writeFileSync(join(root, 'manifest.json'), JSON.stringify({ sdkAdapter }))
    assert.equal(await runStandaloneInstance(root, ['up', '--dry-run', '--host', '127.0.0.1']), 0)
    assert.equal(statSync(join(root, 'state'), { throwIfNoEntry: false }), undefined)
    return rendered
  }
  const profileMounts = compose => compose.services['home-init'].volumes
    .filter(mount => mount.target.startsWith('/opt/dsh-standalone/sdk-'))
  writes([
    'prepare-verification-home.mjs', 'profile-bundles.mjs', 'runtime-environment.mts',
    'runtime-packages.mjs', 'sdk-module-links.mts', 'sdk-runner.mts', 'sdk-task.mts',
  ])
  const v1 = describeStandaloneSdkAdapter(adapter, 1)
  assert.equal(verifyStandaloneSdkAdapter(root, v1), adapter)
  assert.deepEqual(profileMounts(await render(v1)), [])
  writes(['sdk-preset.mts', 'sdk-profile.patch.yml'])
  const v2 = describeStandaloneSdkAdapter(adapter, 2)
  assert.equal(verifyStandaloneSdkAdapter(root, v2), adapter)
  assert.notEqual(v1.sha256, v2.sha256)
  const v2Compose = await render(v2)
  assert.deepEqual(profileMounts(v2Compose).map(mount => [mount.target, mount.read_only]),
    [['/opt/dsh-standalone/sdk-preset.mts', true], ['/opt/dsh-standalone/sdk-profile.patch.yml', true]])

  rmSync(join(adapter, 'profile-bundles.mjs'))
  writes(['profile-bundles.mts'])
  const v3 = describeStandaloneSdkAdapter(adapter, 3)
  assert.equal(verifyStandaloneSdkAdapter(root, v3), adapter)
  assert.deepEqual(await render(v3), v2Compose)
  assert.throws(() => verifyStandaloneSdkAdapter(root, v2), /文件集合不符/)
  writes(['sdk-control-client.mts'])
  const v4 = describeStandaloneSdkAdapter(adapter, 4)
  assert.equal(verifyStandaloneSdkAdapter(root, v4), adapter)
  assert.notEqual(v3.sha256, v4.sha256)
  assert.deepEqual(await render(v4), v2Compose)
  writes(['standalone-bootstrap.js'])
  const v5 = describeStandaloneSdkAdapter(adapter, 5)
  assert.equal(verifyStandaloneSdkAdapter(root, v5), adapter)
  assert.notEqual(v4.sha256, v5.sha256)
  assert.throws(() => standaloneSdkControlPackage(root, v5), /需要第 6 版/)
  const compose = await render(v5)
  for (const service of ['home-init', 'dsh']) {
    const bootstrap = compose.services[service].volumes.find(mount => mount.target === '/opt/dsh-standalone/standalone-bootstrap.js')
    assert.deepEqual(bootstrap, { type: 'bind', source: join(adapter, 'standalone-bootstrap.js'),
      target: '/opt/dsh-standalone/standalone-bootstrap.js', read_only: true, bind: { create_host_path: false } })
  }
  writeFileSync(join(adapter, 'standalone-bootstrap.js'), 'different bootstrap')
  assert.throws(() => verifyStandaloneSdkAdapter(root, v5), /摘要不符/)

  await checkCurrentSdkAdapter({ root, adapter, writes, render, v5, compose })
})
