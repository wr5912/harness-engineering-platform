import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { createServer } from 'node:net'
import { dirname, join, relative } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { appliedPlatformPath, readAppliedPlatform } from '../../../../host/hep-context/contracts/applied-platform.ts'
import { readProgramPluginCatalog } from '../../../../host/hep-context/contracts/plugin-catalog.ts'
import { workspaceScratchDirectory } from '../../../../host/hep-context/contracts/paths.ts'
import { publishAppliedBinding, writeAppliedPlatform } from '../../profile/applied-platform-prepare.mts'
import { overlayName, profileSourcesName } from '../../profile/management-projection.mts'
import { installPathsCliFixture } from '../../../../../apps/cli/tests/fixtures/paths.mts'
import { initializeTestWorkspace, useInstallationFixtureIdentity } from '../../../../../tests/support/resilience-program.mts'
import mcpMigrationLayout from '../../mcp-migration-layout.json' with { type: 'json' }

const programSource = fileURLToPath(new URL('../../../../../', import.meta.url))
const sourceLock = 'packages/runtime/hep-business-runtime/adapter/source.lock.json'
const managementHostPackage = '@harness-engineering-platform/hep-management-host'
const managementHostDirectory = 'apps/cli/management-host'
const legacyHostPackage = '@harness-engineering-platform/harness-platform'
const legacyHostDirectory = 'packages/tooling/hep-deploy/platform-support/plugin'

function fixture(t) {
  const root = mkdtempSync(join(workspaceScratchDirectory(programSource, 'work'), 'test-applied-platform-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const { program, data, home, managerWorkspace: managerRoot, business: businessRoot } = initializeTestWorkspace(root)
  const auxiliary = join(root, '.tmp/work/test-launcher-inputs')
  mkdirSync(auxiliary, { recursive: true })
  const path = appliedPlatformPath(program)
  mkdirSync(dirname(path), { recursive: true })
  mkdirSync(join(data, 'config'), { recursive: true })
  const write = (file, value) => writeFileSync(join(data, file), JSON.stringify(value))
  write('workspace.json', { schemaVersion: 1, id: 'workspace-test', legacyRoots: ['/original-data'] })
  write('config/sites.json', { platform: '/hep/', assistant: '/assistant/' })
  const scope = { workspaceRoot: '..', defaultRepositoryId: 'manager-workspace', label: '保留范围' }
  write('config/assistant-workspace.json', scope)
  const extension = { id: 'fixture-extension', output: join(data, '.hep/state/build-cache/fixture') }
  const binding = { managerRoot, businessRoot, extensions: [extension], generation: 'Frozen-release-01' }
  return { root, auxiliary, program, data, home, path, binding, scope, write }
}

test('离线准备生成可读取的已应用启动记录，并保留扩展世代和私有权限', t => {
  const f = fixture(t)
  assert.equal(readAppliedPlatform(f.program, f.data), undefined)
  const binding = writeAppliedPlatform(f.program, f.data, f.binding)
  const original = readFileSync(f.path)
  assert.deepEqual(binding, {
    schemaVersion: 1, dataRoot: f.data, managerWorkspaceRoot: f.binding.managerRoot, businessRoot: f.binding.businessRoot,
    platform: '/hep/', assistant: '/assistant/',
    workspace: { schemaVersion: 1, id: 'workspace-test', legacyRoots: ['/original-data'] },
    assistantWorkspace: f.scope,
    extensions: [{ id: 'fixture-extension', name: join(f.binding.extensions[0].output, 'plugin.js'), disabled: false }],
    dataExtensionGeneration: 'Frozen-release-01',
  })
  assert.deepEqual(readAppliedPlatform(f.program, f.data), binding)
  assert.equal(readAppliedPlatform(f.program, join(f.root, 'other-data')), undefined)
  writeAppliedPlatform(f.program, f.data, f.binding)
  assert.deepEqual(readFileSync(f.path), original)
  assert.equal(lstatSync(f.path).mode & 0o777, 0o600)
})

test('无效候选配置和启动绑定身份拒绝继续读取或覆盖', t => {
  const f = fixture(t)
  const binding = writeAppliedPlatform(f.program, f.data, f.binding)
  const original = readFileSync(f.path)
  assert.throws(() => writeAppliedPlatform(f.program, f.data, { ...f.binding, managerRoot: f.root }), /不符合安装清单声明的布局/)
  f.write('config/sites.json', { platform: '/hep/', assistant: 'assistant' })
  assert.throws(() => writeAppliedPlatform(f.program, f.data, f.binding), /assistant 基址无效/)
  f.write('workspace.json', { schemaVersion: 1, id: 'no-identity' })
  assert.throws(() => writeAppliedPlatform(f.program, f.data, f.binding), /无法读取工作区身份/)
  assert.deepEqual(readFileSync(f.path), original)
  for (const invalid of [{ ...binding, businessRoot: f.root }, { ...binding, workspace: { id: 'no-identity' } }]) {
    writeFileSync(f.path, JSON.stringify(invalid))
    assert.throws(() => readAppliedPlatform(f.program, f.data), /无法读取已准备的平台启动记录/)
  }
  const malformed = Buffer.concat([Buffer.from(JSON.stringify(binding).slice(0, -1) + ',"metadata":"'),
    Buffer.from([0xff]), Buffer.from('"}')])
  writeFileSync(f.path, malformed)
  assert.throws(() => readAppliedPlatform(f.program, f.data), /无法读取已准备的平台启动记录/)
})

test('并行创建、替换和链接冲突保留现有记录并回收暂存文件', t => {
  const f = fixture(t)
  const binding = writeAppliedPlatform(f.program, f.data, f.binding)
  const original = readFileSync(f.path)
  const concurrent = Buffer.from('并行写入的原件\n')
  writeFileSync(f.path, concurrent)
  assert.throws(() => publishAppliedBinding(f.program, f.path, binding, original), /保留并行写入/)
  assert.throws(() => publishAppliedBinding(f.program, f.path, binding, null), /保留并行写入/)
  assert.deepEqual(readFileSync(f.path), concurrent)
  const target = join(f.auxiliary, 'outside-binding')
  writeFileSync(target, original)
  rmSync(f.path)
  symlinkSync(target, f.path)
  assert.throws(() => writeAppliedPlatform(f.program, f.data, f.binding), /保留并行写入/)
  assert.throws(() => publishAppliedBinding(f.program, f.path, binding, original), /保留并行写入/)
  assert.equal(lstatSync(f.path).isSymbolicLink(), true)
  assert.deepEqual(readFileSync(target), original)
  assert.deepEqual(readdirSync(dirname(f.path)), ['applied-platform.json'])
  assert.deepEqual(readdirSync(join(f.program, '.tmp/work')), [])
})

function launcherFixture(t) {
  const f = fixture(t)
  useInstallationFixtureIdentity(f.root)
  const bin = join(f.auxiliary, 'bin'), cwd = join(f.auxiliary, '任意工作目录')
  const lock = join(f.program, sourceLock), manifest = join(f.program, 'packages/tooling/hep-deploy/platform-support/plugin/package.json')
  const locked = readFileSync(join(programSource, sourceLock))
  const version = JSON.parse(locked).cli_version
  const peer = '@deepseek-ai/dsh-client-connection'
  const { home } = f, dsh = join(bin, 'dsh'), pnpm = join(bin, 'pnpm')
  const dshTrace = join(f.auxiliary, 'native-version-probe'), pnpmTrace = join(f.auxiliary, 'pnpm-probe')
  for (const directory of [bin, cwd, dirname(lock), dirname(manifest)]) mkdirSync(directory, { recursive: true })
  for (const [group, name] of [['host', 'hep-context'], ['host', 'hep-mcp'], ['runtime', 'hep-business-runtime']]) {
    const directory = join(f.program, 'packages', group, name)
    mkdirSync(directory, { recursive: true })
    writeFileSync(join(directory, 'package.json'), JSON.stringify({ name: '@harness-engineering-platform/' + name, type: 'module' }))
  }
  for (const tool of ['git', 'flock', 'mkdir', 'mktemp']) {
    const executable = execFileSync('sh', ['-c', `command -v ${tool}`], { encoding: 'utf8' }).trim()
    symlinkSync(executable, join(bin, tool))
  }
  writeFileSync(lock, locked)
  writeFileSync(join(dirname(manifest), 'catalog.json'), JSON.stringify({ nodes: [], packages: {} }))
  const writePeer = value => writeFileSync(manifest, JSON.stringify({ peerDependencies: { [peer]: value } }))
  writePeer(version)
  writeFileSync(pnpm, '#!/bin/sh\nprintf "%s\\n" "$*" > "$FIXTURE_PNPM_PROBE"\nexit 90\n', { mode: 0o700 })
  const env = {
    HOME: join(f.auxiliary, 'user-home'), PATH: bin, HEP_ROOT: f.program, HEP_DATA_ROOT: f.data,
    HEP_NODE: process.execPath, HEP_DSH: dsh, HEP_PNPM: pnpm, HEP_OFFLINE: '1',
    FIXTURE_DSH_PROBE: dshTrace, FIXTURE_PNPM_PROBE: pnpmTrace,
  }
  function probe(path, output, exit = 0) {
    Object.assign(env, { FIXTURE_DSH_OUTPUT: output, FIXTURE_DSH_EXIT: String(exit) })
    const program = `#!/bin/sh
printf '%s\\n' "$*" > "$FIXTURE_DSH_PROBE"
[ "$#" -eq 1 ] && [ "$1" = --version ] || exit 91
printf '%s\\n' "$FIXTURE_DSH_OUTPUT"
exit "$FIXTURE_DSH_EXIT"
`
    writeFileSync(path, program, { mode: 0o700 })
  }
  const run = (file, args, overrides) => spawnSync(process.execPath, [join(programSource, file), ...args],
    { cwd, env: { ...env, ...overrides }, encoding: 'utf8', timeout: 15_000 })
  const start = (...args) => run('apps/cli/manager-start.mts', args)
  return { ...f, version, peer, home, dsh, dshTrace, pnpm, pnpmTrace, env, locked, lock, writePeer, probe, run,
    prepare: (...args) => run('packages/tooling/hep-deploy/profile/prepare.mts', ['prepare', ...args]), start,
    migrateMcp: (...args) => run('apps/cli/hep.mts', ['mcp', 'migrate', '--program-root', f.program, '--data-root', f.data, ...args],
      { HARNESS_PROGRAM_ROOT: f.program, HARNESS_ASSET_ROOT: f.data, HARNESS_MANAGER_DSH_HOME: home }),
    preview: (...args) => start('--host', '127.0.0.1', '--port', '19293', '--dry-run', ...args) }
}

test('首次准备找不到 DSH 时保留空白 HOME 且不执行 pnpm', t => {
  const f = launcherFixture(t)
  delete f.env.HEP_DSH
  const result = f.prepare()
  assert.equal(result.status, 78, result.stderr)
  assert.match(result.stderr, /统一环境未找到 DSH/)
  assert.equal(existsSync(join(f.home, 'profiles/harness-platform')), false)
  assert.equal(existsSync(f.dshTrace), false)
  assert.equal(existsSync(f.pnpmTrace), false)
})

test('MCP 迁移预演拒绝经过链接的回执目录', t => {
  const f = withNativeMcpMigration(prepareLauncherFixture(t))
  const outside = join(f.auxiliary, 'outside-migration'), receipts = join(f.data, '.hep/state/mcp-migrations')
  mkdirSync(outside)
  mkdirSync(dirname(receipts), { recursive: true })
  symlinkSync(outside, receipts)
  const result = f.migrateMcp('--dry-run')
  assert.notEqual(result.status, 0, result.stderr || result.stdout)
  assert.match(result.stderr, /mcp-migrations.*登记目录须为实体目录/u)
  assert.equal(readlinkSync(receipts), outside)
  assert.deepEqual(readdirSync(outside), [])
})

test('空白 HOME 上的启动预检报告真实缺件并保留只读', t => {
  const f = launcherFixture(t)
  f.probe(f.dsh, f.version)
  const catalog = readProgramPluginCatalog(programSource)
  const web = catalog.nodes.find(node => node.id === 'H12')
  assert.ok(web)
  writeFileSync(join(f.program, 'packages/tooling/hep-deploy/platform-support/plugin/catalog.json'), JSON.stringify({
    nodes: [web], packages: { [web.package]: catalog.packages[web.package] },
  }))
  const missing = f.preview()
  const webserver = 'apps/web/dsh-adapter/lib/platform-webserver.mjs'
  assert.equal(missing.status, 78, missing.stderr)
  assert.match(missing.stderr, /缺少 2 项管理平台启动制品/)
  assert.ok(missing.stderr.includes(`H12 ${web.output}`))
  assert.ok(missing.stderr.includes(`Web ${webserver}`))
  assert.equal(missing.stdout, '')
  assert.equal(existsSync(join(f.home, 'profiles/harness-platform')), false)
  assert.equal(existsSync(f.dshTrace), false)
  assert.equal(existsSync(f.pnpmTrace), false)

  for (const file of [web.output, webserver]) {
    const path = join(f.program, file)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, 'export {}\n')
  }
  const webPackage = join(f.program, catalog.packages[web.package], 'package.json')
  writeFileSync(webPackage, JSON.stringify({ name: web.package, type: 'module' }))
  const withoutProfile = f.preview()
  const profile = join(f.home, 'profiles/harness-platform')
  const patch = join(profile, overlayName)
  assert.equal(withoutProfile.status, 78, withoutProfile.stderr)
  assert.match(withoutProfile.stderr, /缺少管理 Profile 生成文件/)
  assert.ok(withoutProfile.stderr.includes(patch))
  assert.equal(existsSync(join(f.home, 'profiles/harness-platform')), false)

  const overlay = '[]\n'
  const sources = JSON.stringify({ schemaVersion: 1, overlaySha256: createHash('sha256').update(overlay).digest('hex'), extensions: [] })
  mkdirSync(profile, { recursive: true })
  writeFileSync(patch, overlay)
  writeFileSync(join(profile, profileSourcesName), sources)
  const ready = f.preview()
  assert.equal(ready.status, 0, ready.stderr)
  assert.equal(JSON.parse(ready.stdout).home, f.home)
  assert.equal(readFileSync(patch, 'utf8'), overlay)
  assert.equal(readFileSync(join(profile, profileSourcesName), 'utf8'), sources)
  assert.equal(readFileSync(f.dshTrace, 'utf8'), '--version\n')
  assert.equal(existsSync(f.pnpmTrace), false)
})

for (const [output, exit, actual] of [['0.0.1-fixture', 0, '0.0.1-fixture'], ['', 0, '无法确认'], ['', 1, '无法确认']]) {
  test(`准备拒绝未验证的原生 DSH 版本 ${output || '空输出'}/${exit}，不创建 HOME 或调用 pnpm`, t => {
    const f = launcherFixture(t)
    f.probe(f.dsh, output, exit)
    const result = f.prepare()
    assert.equal(result.status, 78, result.stderr || result.stdout)
    assert.ok(result.stderr.includes(f.version), result.stderr)
    assert.ok(result.stderr.includes(actual), result.stderr)
    assert.equal(readFileSync(f.dshTrace, 'utf8'), '--version\n')
    assert.equal(existsSync(join(f.home, 'profiles/harness-platform')), false)
    assert.equal(existsSync(f.pnpmTrace), false)
  })
}

test('准备先核验 DSH 来源锁，再探测版本并拒绝非精确 peer', t => {
  const f = launcherFixture(t)
  f.probe(f.dsh, f.version)
  writeFileSync(f.lock, JSON.stringify({ cli_version: f.version + '\n' }))
  const invalid = f.prepare()
  assert.equal(invalid.status, 78, invalid.stderr || invalid.stdout)
  assert.ok(invalid.stderr.includes(`无法读取锁定的 DSH 版本：${f.lock}`), invalid.stderr)
  assert.equal(existsSync(f.dshTrace), false)

  writeFileSync(f.lock, f.locked)
  f.writePeer('^' + f.version)
  const incompatible = f.prepare()
  assert.equal(incompatible.status, 78, incompatible.stderr || incompatible.stdout)
  assert.ok(incompatible.stderr.includes(`${f.peer}=^${f.version}`), incompatible.stderr)
  assert.equal(readFileSync(f.dshTrace, 'utf8'), '--version\n')
  assert.equal(existsSync(join(f.home, 'profiles/harness-platform')), false)
  assert.equal(existsSync(f.pnpmTrace), false)
})

test('已应用预检读取原生包绑定并跳过启动器，绑定失效时回到可观测版本探测', t => {
  const f = launcherFixture(t)
  const web = join(f.program, 'apps/web/dsh-adapter/lib/platform-webserver.mjs')
  mkdirSync(dirname(web), { recursive: true })
  writeFileSync(web, 'export {}\n')
  writeAppliedPlatform(f.program, f.data, f.binding)
  const original = readFileSync(f.path)
  const profile = join(f.home, 'profiles/harness-platform')
  mkdirSync(profile, { recursive: true })
  const patch = join(profile, 'harness-platform.patch.yml')
  writeFileSync(patch, '[]\n')
  writeFileSync(join(profile, profileSourcesName), JSON.stringify({ schemaVersion: 1, extensions: [],
    overlaySha256: createHash('sha256').update(readFileSync(patch)).digest('hex') }))
  const native = join(f.auxiliary, 'native-dsh'), entry = join(native, 'lib/bin.js')
  mkdirSync(dirname(entry), { recursive: true })
  f.probe(entry, '0.0.1-fixture')
  symlinkSync(entry, f.dsh)
  const writeNative = bin => writeFileSync(join(native, 'package.json'),
    JSON.stringify({ name: '@deepseek-ai/dsh', version: f.version, bin: { dsh: bin } }))
  writeNative('lib/bin.js')
  const credentials = join(f.data, '.hep/state/credentials/models.llm-api-key')
  mkdirSync(dirname(credentials), { recursive: true })
  writeFileSync(credentials, 'invalid fixture JSON')

  const applied = f.preview('--applied')
  assert.equal(applied.status, 0, applied.stderr || applied.stdout)
  const plan = JSON.parse(applied.stdout)
  assert.equal(plan.dsh_version, f.version)
  assert.equal(plan.dsh, f.dsh)
  assert.equal(plan.patch, patch)
  assert.equal(existsSync(f.dshTrace), false)
  assert.equal(readFileSync(credentials, 'utf8'), 'invalid fixture JSON')
  rmSync(credentials)

  for (const args of [[], ['--applied']]) {
    if (args.length) writeNative('lib/different.js')
    const result = f.preview(...args)
    assert.equal(result.status, 78, result.stderr || result.stdout)
    assert.ok(result.stderr.includes(f.version) && result.stderr.includes('0.0.1-fixture'), result.stderr)
    assert.equal(readFileSync(f.dshTrace, 'utf8'), '--version\n')
    rmSync(f.dshTrace)
  }
  assert.deepEqual(readFileSync(f.path), original)
  assert.equal(readFileSync(patch, 'utf8'), '[]\n')
  assert.equal(existsSync(f.pnpmTrace), false)
})

function prepareLauncherFixture(t) {
  const f = launcherFixture(t)
  f.probe(f.dsh, f.version)
  f.env.HEP_OFFLINE = '0'
  for (const file of [
    'packages/tooling/hep-deploy/profile/native-store.mts', 'packages/tooling/hep-deploy/mcp-store-prepare.mts',
    'packages/tooling/hep-deploy/manager-workspace-mount.mts', 'packages/host/hep-context/contracts/directory-layout.ts',
    'packages/tooling/hep-deploy/extensions/entries.mts', 'packages/host/hep-mcp/contracts/workflow-imports.ts',
    'packages/host/hep-context/contracts/paths.ts',
    'packages/host/hep-context/contracts/workspace.ts', 'packages/host/hep-context/contracts/manager-home.ts',
  ]) {
    const target = join(f.program, file)
    mkdirSync(dirname(target), { recursive: true })
    symlinkSync(join(programSource, file), target)
  }
  for (const file of ['packages/tooling/hep-deploy/build/source-build.mts', 'packages/tooling/hep-deploy/platform-support/profile/cordis.patch.yml',
    'packages/tooling/hep-deploy/platform-support/profile/package.json', 'packages/tooling/hep-deploy/platform-support/profile/pnpm-workspace.yaml',
    `${managementHostDirectory}/package.json`, `${managementHostDirectory}/cordis.patch.yml`]) {
    const target = join(f.program, file)
    mkdirSync(dirname(target), { recursive: true })
    copyFileSync(join(programSource, file), target)
  }
  const legacyManifest = join(f.program, legacyHostDirectory, 'package.json')
  const { name, dsh } = JSON.parse(readFileSync(join(programSource, legacyHostDirectory, 'package.json'), 'utf8'))
  writeFileSync(legacyManifest, JSON.stringify({ ...JSON.parse(readFileSync(legacyManifest, 'utf8')), name, dsh }))
  const compatibility = join(legacyHostDirectory, 'management-host.patch.yml')
  symlinkSync(readlinkSync(join(programSource, compatibility)), join(f.program, compatibility))
  writeFileSync(join(f.program, 'packages/tooling/hep-deploy/platform-support/plugin/pnpm-lock.yaml'), "lockfileVersion: '9.0'\n")
  const web = join(f.program, 'apps/web/dsh-adapter/lib/platform-webserver.mjs')
  mkdirSync(dirname(web), { recursive: true })
  writeFileSync(web, 'export {}\n')
  writeFileSync(f.pnpm, `#!/bin/sh
printf '%s\\n' "$*" >> "$FIXTURE_PNPM_PROBE"
if [ "$*" = 'install --no-frozen-lockfile' ] || [ "$*" = 'install --frozen-lockfile' ]; then
  [ "$FIXTURE_PNPM_FAILURE" != install ]
elif [ "$*" = 'run build' ]; then
  if [ "$FIXTURE_PNPM_FAILURE" = build ]; then
    printf '%s\\n' '[ERR_PNPM_TEST_BUILD] fixture build failed' >&2
    exit 1
  fi
  printf '%s\\n' "$pnpm_config_verify_deps_before_run" > "$FIXTURE_PNPM_PROBE.build-env"
  for output in "$FIXTURE_BUILD_PLUGIN" "$FIXTURE_BUILD_CLIENT" "$FIXTURE_BUILD_WEB"; do
    [ -z "$output" ] || printf 'export {}\\n' > "$output" || exit 93
  done
else
  exit 92
fi
`, { mode: 0o700 })
  const profile = join(f.home, 'profiles/harness-platform')
  return { ...f, web, profile, overlay: join(profile, 'harness-platform.patch.yml'), sources: join(profile, 'harness-platform.sources.json'),
    buildEnv: f.pnpmTrace + '.build-env' }
}

function preparedLauncher(t) {
  const f = prepareLauncherFixture(t)
  const result = f.prepare()
  assert.equal(result.status, 0, result.stderr || result.stdout)
  assert.equal(readFileSync(f.pnpmTrace, 'utf8'), 'install --no-frozen-lockfile\nrun build\n')
  rmSync(f.pnpmTrace)
  rmSync(f.dshTrace)
  rmSync(f.buildEnv)
  return f
}

function captureNativeStart(f) {
  for (const file of ['apps/cli/manager-process.mts', 'packages/tooling/hep-deploy/manager-skill-profile.mts']) {
    const destination = join(f.program, file)
    mkdirSync(dirname(destination), { recursive: true })
    copyFileSync(join(programSource, file), destination)
  }
  symlinkSync(join(programSource, 'packages/tooling/hep-deploy/platform-support/plugin/node_modules'), join(f.program, 'packages/tooling/hep-deploy/platform-support/plugin/node_modules'))
  writeFileSync(f.dsh, `#!${process.execPath}
import { appendFileSync } from 'node:fs'
const args = process.argv.slice(2)
if (args.length === 1 && args[0] === '--version') { console.log(${JSON.stringify(f.version)}); process.exit(0) }
const { HARNESS_SITES_CONFIG, HARNESS_MANAGER_EXTENSIONS, HARNESS_DATA_EXTENSION_GENERATION, DSH_AGENTS_HOME, HARNESS_PYTHON } = process.env
appendFileSync(${JSON.stringify(f.dshTrace)}, JSON.stringify({ cwd: process.cwd(), args, HARNESS_SITES_CONFIG,
  extensions: JSON.parse(HARNESS_MANAGER_EXTENSIONS), HARNESS_DATA_EXTENSION_GENERATION, DSH_AGENTS_HOME, HARNESS_PYTHON }) + '\\n')
`)
  return () => JSON.parse(readFileSync(f.dshTrace, 'utf8'))
}

async function freeLaunchPort() {
  const server = createServer()
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  return String(port)
}

test('安装后实际启动使用冻结的管理工作区、站点和扩展绑定', async t => {
  const f = prepareLauncherFixture(t)
  const { managerRoot, businessRoot } = f.binding
  const prepared = f.prepare()
  assert.equal(prepared.status, 0, prepared.stderr || prepared.stdout)
  const original = readFileSync(f.path), snapshot = JSON.parse(original)
  assert.equal(snapshot.managerWorkspaceRoot, managerRoot)
  assert.equal(snapshot.platform, '/hep/')
  const repeated = f.prepare('--offline', '--use-prebuilt')
  assert.equal(repeated.status, 0, repeated.stderr || repeated.stdout)
  assert.deepEqual(readFileSync(f.path), original)
  assert.equal(lstatSync(f.path).mode & 0o777, 0o600)

  snapshot.dataExtensionGeneration = 'a'.repeat(64)
  snapshot.extensions = [{ id: 'frozen-extension', name: join(f.data, 'fixture/plugin.js'), disabled: false }]
  writeFileSync(f.path, JSON.stringify(snapshot))
  for (const file of ['workspace.json', 'config/sites.json', 'config/assistant-workspace.json']) f.write(file, 'invalid candidate')
  rmSync(f.dshTrace)
  const trace = captureNativeStart(f), port = await freeLaunchPort()
  const flags = ['--host', '127.0.0.1', '--port', port]
  const withheld = join(f.auxiliary, 'withheld-business')
  renameSync(businessRoot, withheld)
  const missing = f.start(...flags, '--dry-run')
  assert.equal(missing.status, 78, missing.stderr || missing.stdout)
  assert.match(missing.stderr, /缺少仓库根/)
  renameSync(withheld, businessRoot)
  const preview = f.start(...flags, '--dry-run')
  assert.equal(preview.status, 0, preview.stderr || preview.stdout)
  assert.equal(JSON.parse(preview.stdout).workspace_id, 'workspace-test')
  assert.equal(existsSync(f.dshTrace), false)

  const skillPatch = join(f.home, 'cordis.patch.yml')
  const selectSkillRoots = defaults => writeFileSync(skillPatch, `- insert:\n    - id: skill-filesystem\n      config: { includeDefaultRoots: ${defaults}, customSkillDirs: [] }\n`)
  selectSkillRoots(false)
  const rejected = f.start(...flags)
  assert.equal(rejected.status, 1, rejected.stderr || rejected.stdout)
  assert.match(rejected.stderr, /管理 Skill 发现根被覆盖/)
  assert.equal(existsSync(f.dshTrace), false)

  selectSkillRoots(true)
  f.env.HARNESS_DATA_EXTENSION_GENERATION = 'stale'
  f.env.HEP_PYTHON = process.execPath
  const launched = f.start(...flags)
  assert.equal(launched.status, 0, launched.stderr || launched.stdout)
  const native = trace()
  assert.equal(native.cwd, managerRoot)
  assert.equal(native.HARNESS_SITES_CONFIG, f.path)
  assert.deepEqual(native.extensions, snapshot.extensions)
  assert.equal(native.HARNESS_DATA_EXTENSION_GENERATION, snapshot.dataExtensionGeneration)
  assert.equal(native.DSH_AGENTS_HOME, join(f.home, '.hep/state/shared-agents'))
  assert.equal(native.HARNESS_PYTHON, process.execPath)
})

test('通配监听的原生 Patch 仅改变监听地址，实际启动使用具体公开 URL', async t => {
  const f = preparedLauncher(t)
  const overlay = join(f.program, 'packages/tooling/hep-deploy/platform-support/profile/listen-all.patch.yml')
  copyFileSync(join(programSource, 'packages/tooling/hep-deploy/platform-support/profile/listen-all.patch.yml'), overlay)
  const { load, Type, DEFAULT_SCHEMA } = createRequire(new URL('../plugin/package.json', import.meta.url))('js-yaml')
  const schema = DEFAULT_SCHEMA.extend(new Type('tag:yaml.org,2002:js', {
    kind: 'scalar', construct: expression => ({ expression }),
  }))
  const config = (file, select) => select(load(readFileSync(file, 'utf8'), { schema })).config
  const base = config(join(f.program, 'packages/tooling/hep-deploy/platform-support/profile/cordis.patch.yml'), rows => rows[0].insert[0])
  const trace = captureNativeStart(f), port = await freeLaunchPort()
  writeFileSync(join(dirname(f.dsh), 'ip'), '#!/bin/sh\n[ "$*" = "-j -4 route get 1.1.1.1" ] || exit 15\nprintf \'[{"prefsrc":"127.0.0.2"}]\\n\'\n', { mode: 0o700 })
  const flags = ['--host', '0.0.0.0', '--port', port]
  const preview = f.start(...flags, '--dry-run')
  assert.equal(preview.status, 0, preview.stderr || preview.stdout)
  const plan = JSON.parse(preview.stdout)
  assert.equal(plan.host, '0.0.0.0')
  assert.equal(plan.public_url, `http://127.0.0.2:${port}/hep/`)
  assert.equal(plan.command.includes('--host'), false)
  assert.equal(plan.command.includes('--trust-origin'), false)
  assert.equal(plan.command[plan.command.lastIndexOf('--patch') + 1], overlay)
  assert.ok(plan.command.lastIndexOf('--patch') < plan.command.indexOf('--port'))
  assert.deepEqual(config(overlay, rows => rows[0]), { ...base, host: '0.0.0.0' })
  assert.equal(existsSync(f.dshTrace), false)

  const launched = f.start(...flags)
  assert.equal(launched.status, 0, launched.stderr || launched.stdout)
  assert.deepEqual(trace().args, plan.command.slice(1))
})

for (const phase of ['已有登记', '重新准备']) test(`${phase}保留原生插件、测试依赖和用户 Patch`, t => {
  const f = preparedLauncher(t)
  const manifestPath = join(f.profile, 'package.json'), patchPath = join(f.profile, 'cordis.patch.yml')
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  manifest.dependencies = { 'enabled-plugin': 'github:owner/plugin#fixed-commit', 'disabled-plugin': '1.0.0' }
  manifest.devDependencies = { 'test-dependency': '1.0.0' }
  manifest.dsh.profile.bundles.push('enabled-plugin')
  manifest.dsh.profile.compatibility = { fixture: true }
  writeFileSync(manifestPath, JSON.stringify(manifest))
  const patch = '- id: enabled-plugin\n  config:\n    language: zh\n'
  writeFileSync(patchPath, patch)

  if (phase === '重新准备') {
    const prepared = f.prepare()
    assert.equal(prepared.status, 0, prepared.stderr || prepared.stdout)
  }
  const preview = f.preview()
  assert.equal(preview.status, 0, preview.stderr || preview.stdout)
  assert.equal(JSON.parse(preview.stdout).profile, f.profile)
  assert.deepEqual(JSON.parse(readFileSync(manifestPath, 'utf8')), manifest)
  assert.equal(readFileSync(patchPath, 'utf8'), patch)
})

test('准备把旧 Bundle 选择换成独立 Host Bundle，保持插件和原样扩展元数据', t => {
  const f = preparedLauncher(t), path = join(f.profile, 'package.json')
  const manifest = JSON.parse(readFileSync(path, 'utf8'))
  const required = [...manifest.dsh.profile.bundles]
  manifest.private = false
  manifest.dependencies = { 'disabled-plugin': '1.0.0' }
  manifest.dsh.profile.bundles = [legacyHostPackage, 'enabled-plugin']
  const metadata = '{"10":900719925474099312345,"2":"保留配置"}'
  const original = `${JSON.stringify(manifest).slice(0, -1)},"extensionMetadata":${metadata}}`
  writeFileSync(path, original)

  const preview = f.preview()
  assert.equal(preview.status, 0, preview.stderr || preview.stdout)
  assert.equal(readFileSync(path, 'utf8'), original)

  const prepared = f.prepare()
  assert.equal(prepared.status, 0, prepared.stderr || prepared.stdout)
  const text = readFileSync(path, 'utf8'), restored = JSON.parse(text)
  assert.equal(restored.private, true)
  assert.deepEqual(restored.dsh.profile.bundles, [...required, 'enabled-plugin'])
  assert.deepEqual(restored.dependencies, manifest.dependencies)
  assert.match(text, /"extensionMetadata"\s*:\s*\{\s*"10"\s*:\s*900719925474099312345\s*,\s*"2"\s*:\s*"保留配置"\s*\}/u)
})

for (const [label, bytes] of [
  ['截断 JSON', '{'], ['根数组', '[]'], ['空 DSH', '{"dsh": null}'],
  ['Profile 数组', '{"dsh": {"profile": []}}'],
  ['字符串 bundles', '{"dsh": {"profile": {"bundles": "plugin"}}}'],
  ['空 bundle 项', '{"dsh": {"profile": {"bundles": [null]}}}'],
]) test(`损坏原生清单保留原件并阻止准备（${label}）`, t => {
  const f = preparedLauncher(t), path = join(f.profile, 'package.json')
  writeFileSync(path, bytes)
  const original = [path, f.overlay, f.sources].map(file => [file, readFileSync(file)])

  const prepared = f.prepare()
  assert.equal(prepared.status, 78, prepared.stderr || prepared.stdout)
  assert.match(prepared.stderr, /保留原配置/u)
  assert.doesNotMatch(prepared.stderr, /Traceback/u)
  for (const [file, saved] of original) assert.deepEqual(readFileSync(file), saved, file)

  const preview = f.preview()
  assert.equal(preview.status, 78, preview.stderr || preview.stdout)
  assert.match(preview.stderr, /JSON|管理 Profile/u)
  assert.doesNotMatch(preview.stderr, /Traceback/u)
  for (const [file, saved] of original) assert.deepEqual(readFileSync(file), saved, file)
})

test('准备迁移原生设置名，保留用户值、相邻插件和重复准备时的原件', t => {
  const f = preparedLauncher(t), patch = join(f.profile, 'cordis.patch.yml')
  const original = [
    '# 站点配置', "- id: 'platform-branding' # 本地品牌", '  config: {branding: {name: 自定义名称}}',
    '- id: platform-database-browser', '  name: ./lib/platform-database-browser.js', '  config: {databaseBrowserEnabled: true}',
    '- id: platform-branding', '  name: unrelated-plugin', '  disabled: true', '',
  ].join('\n')
  const expected = original.replace("'platform-branding'", "'hep-branding'")
    .replace('id: platform-database-browser', 'id: hep-database-browser')
    .replace('./lib/platform-database-browser.js', '"@harness-engineering-platform/hep-database-browser"')
  writeFileSync(patch, original)

  const unavailable = f.prepare()
  assert.equal(unavailable.status, 78, unavailable.stderr || unavailable.stdout)
  assert.match(unavailable.stderr, /缺少独立插件 @harness-engineering-platform\/hep-database-browser/u)
  assert.equal(readFileSync(patch, 'utf8'), original)

  stagePreviewArtifacts(f, ['H13', 'H17'])
  const prepared = f.prepare()
  assert.equal(prepared.status, 0, prepared.stderr || prepared.stdout)
  assert.equal(readFileSync(patch, 'utf8'), expected)
  const modified = lstatSync(patch, { bigint: true }).mtimeNs
  const repeated = f.prepare()
  assert.equal(repeated.status, 0, repeated.stderr || repeated.stdout)
  assert.equal(lstatSync(patch, { bigint: true }).mtimeNs, modified)

  const conflicting = original + '- id: hep-branding\n  disabled: true\n'
  writeFileSync(patch, conflicting)
  const rejected = f.prepare()
  assert.equal(rejected.status, 78, rejected.stderr || rejected.stdout)
  assert.match(rejected.stderr, /同时声明/u)
  assert.equal(readFileSync(patch, 'utf8'), conflicting)
})

function withNativeMcpMigration(f) {
  for (const command of ['bash', 'dirname', 'uname']) symlinkSync(`/usr/bin/${command}`, join(dirname(f.dsh), command))
  installPathsCliFixture(f.program)
  return { ...f, patch: join(f.profile, 'cordis.patch.yml'), manager: join(f.data, 'mcp/manager.json'),
    bundle: join(f.profile, 'node_modules/@harness-engineering-platform/harness-platform'),
    plugin: join(f.program, 'packages/tooling/hep-deploy/platform-support/plugin') }
}

function nativeMcpIdentityFixture(t) {
  const f = withNativeMcpMigration(preparedLauncher(t))
  symlinkSync(f.plugin, f.bundle, 'dir')
  return f
}

function savedFileIdentity(path) {
  const { dev, ino, mode, uid, gid, mtimeNs } = lstatSync(path, { bigint: true })
  return { dev, ino, mode, uid, gid, mtimeNs, bytes: readFileSync(path) }
}

const nativeMcpSource = 'http://127.0.0.1:58001/openapi.json'
const nativeMcpSentinel = 'fixture-private'
for (const [name, config, diagnostic] of [
  ['在地址中携带凭据', `servers: [{id: fixture, enabled: true, tools: {mode: all, names: []}, specUrl: '${nativeMcpSource}?api_key=${nativeMcpSentinel}'}]\n    groups: []`, /地址含凭据/u],
  ['未知字段', `servers: [{id: fixture, specUrl: '${nativeMcpSource}', futureCredential: ${nativeMcpSentinel}}]\n    groups: []`, /未知字段/u],
  ['缺少插件身份', 'servers: []\n    groups: []', /缺少 name/u],
  ['重复 YAML 键', 'servers: []\n    servers: []\n    groups: []', /重复/u],
  ['缺少工具默认值', `servers: [{id: fixture, enabled: true, specUrl: '${nativeMcpSource}'}]\n    groups: []`, /enabled\/tools/u],
  ['缺少分组成员', 'servers: []\n    groups: [{id: fixture}]', /分组/u],
  ['缺少成员工具名单', 'servers: []\n    groups: [{id: fixture, members: [{serverId: fixture}]}]', /分组成员/u],
]) test(`原生 MCP 迁移拒绝${name}并保留原件`, t => {
  const f = launcherFixture(t)
  delete f.env.HEP_DSH
  for (const command of ['bash', 'dirname', 'uname']) symlinkSync(`/usr/bin/${command}`, join(dirname(f.dsh), command))
  installPathsCliFixture(f.program)
  const profile = join(f.home, 'profiles/harness-platform')
  mkdirSync(profile, { recursive: true })
  const patch = join(profile, 'cordis.patch.yml')
  const legacy = pathToFileURL(join(profile, 'node_modules/@harness-engineering-platform/harness-platform/lib/mcp.js')).href
  const identity = name === '缺少插件身份' ? '' : `  name: ${JSON.stringify(legacy)}\n`
  const original = Buffer.from(`- id: mcp-session-manager\n${identity}  config:\n    ${config}\n`)
  writeFileSync(patch, original)

  const result = f.migrateMcp()
  assert.equal(result.status, 1, result.error?.message ?? result.stderr)
  assert.match(result.stderr, diagnostic)
  assert.ok(!`${result.stdout}${result.stderr}`.includes(nativeMcpSentinel))
  assert.deepEqual(readFileSync(patch), original)
  assert.deepEqual(readdirSync(profile), ['cordis.patch.yml'])
  for (const path of ['config/mcp-manager.json', 'mcp/manager.json', '.hep/state/mcp/cache/host/manager.json',
    '.hep/state/credentials/mcp-manager.json', '.hep/state/mcp-migration.lock', '.hep/state/mcp-migrations']) {
    assert.equal(existsSync(join(f.data, path)), false, path)
  }
  assert.equal(existsSync(f.dshTrace), false)
  assert.equal(existsSync(f.pnpmTrace), false)
})

for (const dangling of [false, true]) {
  test(`仅有旧 MCP ${dangling ? '凭据断链' : '凭据文件'}时拒绝首次离线准备并保留原件`, t => {
    const f = prepareLauncherFixture(t)
    versionedProfile(f)
    const patch = join(f.profile, 'cordis.patch.yml')
    const manager = join(f.data, 'mcp/manager.json')
    const retired = join(f.data, mcpMigrationLayout.sidecars.alias)
    const oldBytes = Buffer.from('synthetic historical fixture\n')
    const missingTarget = 'mcp-manager/credentials.json'
    mkdirSync(dirname(retired), { recursive: true })
    if (dangling) symlinkSync(missingTarget, retired)
    else writeFileSync(retired, oldBytes)
    const original = readFileSync(patch)
    assert.equal(existsSync(manager), false)

    const result = f.prepare('--offline')
    assert.equal(result.status, 78, result.stderr || result.stdout)
    assert.match(result.stderr, /\.local.*目录未在合同登记/u)
    assert.equal(existsSync(manager), false)
    assert.deepEqual(readFileSync(patch), original)
    if (dangling) {
      assert.equal(readlinkSync(retired), missingTarget)
      assert.equal(existsSync(join(dirname(retired), missingTarget)), false)
    } else assert.deepEqual(readFileSync(retired), oldBytes)
  })
}

test('缺少旧私有凭据时显式迁移保留禁用服务，平台随后可预检', async t => {
  const f = nativeMcpIdentityFixture(t)
  rmSync(f.manager)
  const legacyPath = join(f.data, 'config/mcp-manager.json')
  const compositions = join(f.data, 'config/mcp-compositions.json')
  const privatePath = join(f.data, '.hep/state/credentials/mcp-manager/credentials.json')
  const server = { id: 'saved', enabled: false, tools: { mode: 'all', names: [] } }
  const legacy = JSON.stringify({ schemaVersion: 1, servers: [server], groups: [] })
  writeFileSync(legacyPath, legacy)
  writeFileSync(compositions, '{"schema_version":"1.0","compositions":[]}\n')

  const refused = f.prepare()
  assert.equal(refused.status, 78, refused.stderr || refused.stdout)
  assert.match(refused.stderr, /hep mcp migrate/)
  assert.equal(readFileSync(legacyPath, 'utf8'), legacy)
  assert.equal(existsSync(f.manager), false)
  assert.equal(existsSync(privatePath), false)

  rmSync(compositions)
  const result = f.migrateMcp()
  assert.equal(result.status, 0, result.stderr || result.stdout)
  assert.equal(JSON.parse(result.stdout).status, 'applied')
  const manager = JSON.parse(readFileSync(f.manager, 'utf8'))
  assert.equal(manager.schemaVersion, 2)
  assert.equal(manager.publicationAuth.bearerToken, '')
  assert.deepEqual(manager.servers, [{ ...server, auth: { type: 'none' } }])
  assert.equal(existsSync(legacyPath), false)
  assert.equal(existsSync(privatePath), false)
  const startup = f.preview('--port', await freeLaunchPort())
  assert.equal(startup.status, 0, startup.stderr || startup.stdout)
})

test('移动 HOME 的原生 MCP 身份可显式迁移，保留其他设置与私有原件', async t => {
  const f = nativeMcpIdentityFixture(t)
  rmSync(f.manager)
  const oldBundle = join(f.auxiliary, '旧 HOME/profiles/harness-platform/node_modules/@harness-engineering-platform/harness-platform')
  const legacyArtifact = join(f.plugin, 'lib/mcp-manager.js')
  mkdirSync(dirname(legacyArtifact), { recursive: true })
  writeFileSync(legacyArtifact, 'export {}\n')
  mkdirSync(dirname(oldBundle), { recursive: true })
  symlinkSync(f.plugin, oldBundle)
  const kept = '- id: ui-settings-general\n  name: stable-package-name\n  config:\n    welcomeNoticeVersion: 1\n'
  const credential = 'fixture-private-value', token = '0'.repeat(64)
  const legacy = [kept.trimEnd(), '- id: mcp-session-manager', `  name: ${JSON.stringify(pathToFileURL(join(oldBundle, 'lib/mcp-manager.js')).href)}`,
    '  config:', '    servers:', '      - id: fixture-api', `        apiKey: ${credential}`, '        enabled: true',
    '        tools: {mode: all, names: []}', '        specUrl: http://127.0.0.1:58001/openapi.json', '    groups:',
    '      - id: fixture-group', '        members:', '          - serverId: fixture-api', '            names: [basic_status]',
    `    sharedToken: '${token}'`, ''].join('\n')
  const original = Buffer.from(legacy)
  writeFileSync(f.patch, original)

  const preview = f.preview('--port', await freeLaunchPort())
  assert.equal(preview.status, 0, preview.stderr || preview.stdout)
  assert.ok(!preview.stderr.includes(credential))
  assert.deepEqual(readFileSync(f.patch), original)
  const ordinary = f.prepare()
  assert.equal(ordinary.status, 78, ordinary.stderr || ordinary.stdout)
  assert.match(ordinary.stderr, /hep mcp migrate/)
  assert.deepEqual(readFileSync(f.patch), original)
  assert.equal(existsSync(f.manager), false)
  const plan = f.migrateMcp('--dry-run')
  assert.equal(plan.status, 0, plan.stderr || plan.stdout)
  assert.equal(JSON.parse(plan.stdout).status, 'planned')
  assert.deepEqual(readFileSync(f.patch), original)
  assert.equal(existsSync(f.manager), false)

  const migrated = f.migrateMcp()
  assert.equal(migrated.status, 0, migrated.stderr || migrated.stdout)
  const receipt = JSON.parse(migrated.stdout)
  assert.equal(receipt.status, 'applied')
  assert.equal(readFileSync(f.patch, 'utf8'), kept)
  const manager = JSON.parse(readFileSync(f.manager, 'utf8'))
  assert.deepEqual(manager.servers.map(server => server.id), ['fixture-api'])
  assert.deepEqual(manager.groups.map(group => group.id), ['fixture-group'])
  assert.deepEqual(manager.servers[0].auth, { type: 'openapiSecurity', credential })
  assert.equal(manager.publicationAuth.bearerToken, token)
  assert.equal(lstatSync(f.manager).mode & 0o777, 0o600)
  assert.ok(!readFileSync(join(f.data, '.hep/state/mcp/cache/host/manager.json'), 'utf8').includes(credential))
  const backup = join(receipt.receipt, 'cordis.patch.yml')
  assert.deepEqual(readFileSync(backup), original)
  assert.equal(lstatSync(backup).mode & 0o777, 0o600)
  const prepared = f.prepare()
  assert.equal(prepared.status, 0, prepared.stderr || prepared.stdout)
  assert.equal(readFileSync(f.patch, 'utf8'), kept)
  const restored = f.preview('--port', await freeLaunchPort())
  assert.equal(restored.status, 0, restored.stderr || restored.stdout)
})

for (const [label, newline] of [['LF', '\n'], ['CRLF', '\r\n']]) {
  test(`原生 MCP 折行名称可迁移并按字节保留相邻配置（${label}）`, async t => {
    const f = nativeMcpIdentityFixture(t)
    rmSync(f.manager)
    const name = pathToFileURL(join(f.bundle, 'lib/mcp-manager.js')).href
    const folded = [name.slice(0, 60), name.slice(60, 120), name.slice(120)].join(`\\${newline}    `)
    const token = 'f'.repeat(64)
    const comment = '# 保留原生用户配置'
    const model = ['- id: agent-default-model', '  config: {reasoningEffort: max}', '']
    const original = Buffer.from([comment, '- id: mcp-session-manager', `  name: "${folded}" # 保留同行说明`,
      '  config:', `    sharedToken: '${token}'`, '    groups: [{id: existing-group, members: []}]', ...model].join(newline))
    const expected = Buffer.from([comment, ...model].join(newline))
    writeFileSync(f.patch, original)

    const ordinary = f.prepare('--offline')
    assert.equal(ordinary.status, 78, ordinary.stderr || ordinary.stdout)
    assert.match(ordinary.stderr, /hep mcp migrate/u)
    assert.deepEqual(readFileSync(f.patch), original)
    assert.equal(existsSync(f.manager), false)

    const result = f.migrateMcp()
    assert.equal(result.status, 0, result.stderr || result.stdout)
    const receipt = JSON.parse(result.stdout)
    assert.equal(receipt.status, 'applied')
    assert.deepEqual(readFileSync(join(receipt.receipt, 'cordis.patch.yml')), original)
    assert.deepEqual(readFileSync(f.patch), expected)
    const manager = JSON.parse(readFileSync(f.manager, 'utf8'))
    assert.equal(manager.publicationAuth.bearerToken, token)
    assert.deepEqual(manager.groups, [{ id: 'existing-group', members: [] }])

    const preview = f.preview('--port', await freeLaunchPort())
    assert.equal(preview.status, 0, preview.stderr || preview.stdout)
    assert.ok(!`${preview.stdout}${preview.stderr}`.includes(token))
    assert.deepEqual(readFileSync(f.patch), expected)
  })
}

test('原生 MCP 旧 HOME 的折行名称在 id 前时仍可迁移，保留相邻配置', async t => {
  const f = nativeMcpIdentityFixture(t)
  rmSync(f.manager)
  const oldBundle = join(f.auxiliary, 'old missing home/profiles/harness-platform/node_modules/@harness-engineering-platform/harness-platform')
  const name = pathToFileURL(join(oldBundle, 'lib/mcp-manager.js')).href
  const folded = [name.slice(0, 70), name.slice(70)].join('\\\n    ')
  const credential = 'fixture-private-value'
  const kept = '- id: other-plugin\n  config: {name: preserved}\n'
  const original = Buffer.from([`- name: "${folded}" # 原路径`, '  id: mcp-session-manager', '  config:',
    `    servers: [{id: fixture-api, apiKey: ${credential}, enabled: true, tools: {mode: all, names: []}, specUrl: '${nativeMcpSource}'}]`,
    '    groups: [{id: fixture-group, members: [{serverId: fixture-api, names: [lookup]}]}]', kept].join('\n'))
  writeFileSync(f.patch, original)
  assert.equal(existsSync(oldBundle), false)

  const preview = f.preview('--port', await freeLaunchPort())
  assert.equal(preview.status, 0, preview.stderr || preview.stdout)
  assert.ok(!`${preview.stdout}${preview.stderr}`.includes(credential))
  assert.deepEqual(readFileSync(f.patch), original)
  assert.equal(existsSync(f.manager), false)

  const result = f.migrateMcp()
  assert.equal(result.status, 0, result.stderr || result.stdout)
  assert.equal(JSON.parse(result.stdout).status, 'applied')
  assert.equal(readFileSync(f.patch, 'utf8'), kept)
  const manager = JSON.parse(readFileSync(f.manager, 'utf8'))
  assert.deepEqual(manager.servers[0].auth, { type: 'openapiSecurity', credential })
  assert.ok(!readFileSync(join(f.data, '.hep/state/mcp/cache/host/manager.json'), 'utf8').includes(credential))
  const restored = f.preview('--port', await freeLaunchPort())
  assert.equal(restored.status, 0, restored.stderr || restored.stdout)
  assert.equal(readFileSync(f.patch, 'utf8'), kept)
})

test('已有 v2 MCP 配置的版本化 HOME 离线准备保留退役凭据链接和配置原件', t => {
  const f = prepareLauncherFixture(t)
  versionedProfile(f)
  const initialized = f.prepare('--offline')
  assert.equal(initialized.status, 0, initialized.stderr || initialized.stdout)
  const manager = join(f.data, 'mcp/manager.json'), retired = join(f.data, '.hep/state/credentials/mcp-manager.json')
  const recovery = join(f.data, '.hep/state/mcp-migrations'), outside = join(f.auxiliary, 'outside-fixture.json')
  const original = readFileSync(manager), historical = Buffer.from('synthetic historical fixture\n')
  assert.equal(JSON.parse(original).schemaVersion, 2)
  mkdirSync(dirname(retired), { recursive: true })
  writeFileSync(outside, historical)
  symlinkSync(outside, retired)
  const recoveries = () => existsSync(recovery) ? readdirSync(recovery).sort() : []
  const archived = recoveries()

  const prepared = f.prepare('--offline')
  assert.equal(prepared.status, 0, prepared.stderr || prepared.stdout)
  assert.deepEqual(readFileSync(manager), original)
  assert.equal(readlinkSync(retired), outside)
  assert.deepEqual(readFileSync(outside), historical)
  assert.deepEqual(recoveries(), archived)
  assert.equal(JSON.parse(readFileSync(join(f.data, '.hep/state/mcp/cache/host/manager.json'), 'utf8')).schemaVersion, 'runtime')
})

for (const publicLocation of ['config/mcp-manager.json', 'mcp/manager.json']) {
  for (const [mode, flags] of [['普通', []], ['离线', ['--offline']], ['离线预构建', ['--offline', '--use-prebuilt']]]) {
    test(`版本化 HOME 保留 ${publicLocation} 原件，迁移后可${mode}准备`, t => {
      const f = withNativeMcpMigration(prepareLauncherFixture(t))
      const { manifest } = versionedProfile(f)
      const source = join(f.data, publicLocation)
      const server = { id: 'saved', enabled: false, tools: { mode: 'all', names: [] } }
      mkdirSync(dirname(source), { recursive: true })
      writeFileSync(source, JSON.stringify({ schemaVersion: 1, servers: [server], groups: [] }) + '\n')
      writeFileSync(f.patch, '- id: custom-plugin\n  config: {language: zh}\n')
      const before = savedFileIdentity(source)
      const preserved = [f.patch, manifest].map(path => [path, savedFileIdentity(path)])
      if (flags.includes('--use-prebuilt')) {
        const outputs = stagePreviewArtifacts(f)
        Object.assign(f.env, { FIXTURE_BUILD_PLUGIN: outputs.H12, FIXTURE_BUILD_CLIENT: outputs.C01 })
        const built = f.prepare('--offline', '--build-only')
        assert.equal(built.status, 0, built.stderr || built.stdout)
      }

      const refused = f.prepare(...flags)
      assert.equal(refused.status, 78, refused.stderr || refused.stdout)
      assert.match(refused.stderr, /hep mcp migrate/u)
      assert.deepEqual(savedFileIdentity(source), before)
      for (const [path, original] of preserved) assert.deepEqual(savedFileIdentity(path), original, path)

      const result = f.migrateMcp()
      assert.equal(result.status, 0, result.stderr || result.stdout)
      const receipt = JSON.parse(result.stdout)
      assert.equal(receipt.status, 'applied')
      const archived = join(receipt.receipt, publicLocation)
      assert.deepEqual(readFileSync(archived), before.bytes)
      assert.equal(lstatSync(archived).mode & 0o777, 0o600)
      const prepared = f.prepare()
      assert.equal(prepared.status, 0, prepared.stderr || prepared.stdout)
      for (const old of ['config/mcp-manager.json', '.hep/state/mcp/credentials/credentials.json',
        '.hep/state/credentials/mcp-manager/credentials.json']) assert.equal(existsSync(join(f.data, old)), false, old)
      const manager = JSON.parse(readFileSync(f.manager, 'utf8'))
      assert.equal(manager.schemaVersion, 2)
      assert.deepEqual(manager.servers, [{ ...server, auth: { type: 'none' } }])
      assert.equal(lstatSync(f.manager).mode & 0o777, 0o600)
      assert.equal(JSON.parse(readFileSync(join(f.data, '.hep/state/mcp/cache/host/manager.json'), 'utf8')).schemaVersion, 'runtime')
      manager.publicationAuth.bearerToken = 'fixture-group-token'
      writeFileSync(f.manager, JSON.stringify(manager) + '\n')
      preserved.push([f.manager, savedFileIdentity(f.manager)])

      const repeated = f.prepare(...flags)
      assert.equal(repeated.status, 0, repeated.stderr || repeated.stdout)
      for (const [path, original] of preserved) assert.deepEqual(savedFileIdentity(path), original, path)
    })
  }
}

test('程序和数据迁往新根后迁移 MCP，保留原根和新根的用户设置及会话', async t => {
  const f = nativeMcpIdentityFixture(t)
  rmSync(f.manager)
  const name = pathToFileURL(join(f.bundle, 'lib/mcp-manager.js')).href
  const credential = 'fixture-private-value'
  const model = '- id: agent-default-model\n  config: {reasoningEffort: max}\n'
  const comment = '# 保留全部用户配置\n'
  const original = comment + `- id: mcp-session-manager\n  name: ${JSON.stringify(name)}\n  config:\n` +
    `    servers: [{id: retained, apiKey: ${credential}, enabled: true, tools: {mode: all, names: []}, specUrl: '${nativeMcpSource}'}]\n` +
    '    groups: [{id: retained-group, members: []}]\n' + model
  writeFileSync(f.patch, original)
  const session = join(f.home, 'sessions/retained-session')
  mkdirSync(dirname(session), { recursive: true })
  writeFileSync(session, 'unchanged history')
  const kept = [f.patch, session].map(path => [path, savedFileIdentity(path)])

  const recovered = join(f.auxiliary, 'recovered workspace')
  const { program, data, home } = initializeTestWorkspace(recovered)
  useInstallationFixtureIdentity(recovered)
  copyFileSync(join(programSource, 'packages/tooling/hep-deploy/platform-support/dsh-platform'), join(f.program, 'packages/tooling/hep-deploy/platform-support/dsh-platform'))
  const copyOptions = { recursive: true, verbatimSymlinks: true, filter: path => !path.endsWith('/.git') }
  cpSync(f.program, program, copyOptions)
  cpSync(f.data, data, copyOptions)
  cpSync(f.home, home, copyOptions)
  const profile = join(home, 'profiles/harness-platform')
  const roots = { HEP_ROOT: program, HEP_DATA_ROOT: data, HARNESS_PROGRAM_ROOT: program, HARNESS_ASSET_ROOT: data }
  const oldLink = readlinkSync(f.bundle)
  const oldLinkInode = lstatSync(f.bundle, { bigint: true }).ino
  const recoveredLegacyBundle = join(profile, 'node_modules', legacyHostPackage)
  const recoveredHostBundle = join(profile, 'node_modules', managementHostPackage)
  const recoveredSession = join(home, 'sessions/retained-session')
  assert.equal(readlinkSync(recoveredLegacyBundle), oldLink)
  assert.equal(readlinkSync(recoveredHostBundle), join(f.program, managementHostDirectory))
  const recoveredSessionIdentity = savedFileIdentity(recoveredSession)
  const result = f.run('apps/cli/hep.mts', ['mcp', 'migrate', '--program-root', program, '--data-root', data],
    { ...roots, HARNESS_MANAGER_DSH_HOME: home })
  assert.equal(result.status, 0, result.stderr || result.stdout)
  assert.equal(JSON.parse(result.stdout).status, 'applied')
  const prepare = () => f.run('packages/tooling/hep-deploy/profile/prepare.mts', ['prepare'], roots)
  const prepared = prepare()
  assert.equal(prepared.status, 0, prepared.stderr || prepared.stdout)
  assert.equal(readFileSync(join(profile, 'cordis.patch.yml'), 'utf8'), comment + model)
  const manager = JSON.parse(readFileSync(join(data, 'mcp/manager.json'), 'utf8'))
  assert.deepEqual(manager.servers.map(server => server.id), ['retained'])
  assert.deepEqual(manager.groups.map(group => group.id), ['retained-group'])
  assert.deepEqual(manager.servers[0].auth, { type: 'openapiSecurity', credential })
  assert.ok(!readFileSync(join(data, '.hep/state/mcp/cache/host/manager.json'), 'utf8').includes(credential))
  assert.equal(readlinkSync(recoveredLegacyBundle), oldLink)
  assert.equal(readlinkSync(recoveredHostBundle), join(program, managementHostDirectory))
  const overlay = readFileSync(join(profile, 'harness-platform.patch.yml'), 'utf8')
  assert.doesNotMatch(overlay, /customSkillDirs|management-skills/u)
  for (const directory of [join(home, 'skills'), join(data, 'skills')]) assert.ok(!overlay.includes(directory))
  assert.equal(existsSync(join(data, '.hep/state/build-cache/management-skills')), false)

  const repeated = prepare()
  assert.equal(repeated.status, 0, repeated.stderr || repeated.stdout)
  const preview = f.run('apps/cli/manager-start.mts', ['--dry-run', '--host', '127.0.0.1', '--port', await freeLaunchPort()], roots)
  assert.equal(preview.status, 0, preview.stderr || preview.stdout)
  const plan = JSON.parse(preview.stdout)
  assert.equal(plan.repository, program)
  assert.equal(plan.asset_root, data)
  assert.equal(plan.profile, profile)
  assert.deepEqual(savedFileIdentity(recoveredSession), recoveredSessionIdentity)
  for (const [path, identity] of kept) assert.deepEqual(savedFileIdentity(path), identity, path)
  assert.equal(readlinkSync(f.bundle), oldLink)
  assert.equal(lstatSync(f.bundle, { bigint: true }).ino, oldLinkInode)
  assert.equal(existsSync(f.manager), false)
})

test('迁移的私有 MCP Header 在重建管理 Profile 后仍由原配置提供', async t => {
  const f = nativeMcpIdentityFixture(t)
  rmSync(f.manager)
  const name = pathToFileURL(join(f.bundle, 'lib/mcp-manager.js')).href
  const header = { name: 'Authorization', value: 'Bearer fixture-private-header' }
  const retained = '- id: ui-settings-general\n  config: {welcomeNoticeVersion: 1}\n'
  const token = 'a'.repeat(64)
  writeFileSync(f.patch, [`- id: mcp-session-manager\n  name: ${JSON.stringify(name)}`, '  config:',
    '    servers:', '      - id: fixture-http', '        enabled: true', '        tools: {mode: all, names: []}',
    '        url: http://127.0.0.1:58001/mcp', `        headers: [${JSON.stringify(header)}]`,
    '    groups: [{id: fixture-group, members: [{serverId: fixture-http, names: [lookup]}]}]', `    sharedToken: '${token}'`, retained].join('\n'))
  const result = f.migrateMcp()
  assert.equal(result.status, 0, result.stderr || result.stdout)
  assert.equal(JSON.parse(result.stdout).status, 'applied')
  const manager = savedFileIdentity(f.manager)
  assert.deepEqual(JSON.parse(manager.bytes).servers[0].headers, [header])
  assert.ok(!readFileSync(join(f.data, '.hep/state/mcp/cache/host/manager.json'), 'utf8').includes(header.value))
  assert.equal(existsSync(join(f.data, '.hep/state/credentials/mcp-manager.json')), false)
  assert.equal(readFileSync(f.patch, 'utf8'), retained)

  const savedHome = join(f.auxiliary, 'saved-manager-profile')
  const savedPatch = savedFileIdentity(f.patch)
  mkdirSync(savedHome)
  renameSync(join(f.home, 'profiles'), join(savedHome, 'profiles'))
  const prepared = f.prepare()
  assert.equal(prepared.status, 0, prepared.stderr || prepared.stdout)
  assert.equal(readFileSync(f.patch, 'utf8'), '[]\n')
  assert.deepEqual(savedFileIdentity(f.manager), manager)
  assert.deepEqual(savedFileIdentity(join(savedHome, 'profiles/harness-platform/cordis.patch.yml')), savedPatch)
  const preview = f.preview('--port', await freeLaunchPort())
  assert.equal(preview.status, 0, preview.stderr || preview.stdout)
  assert.equal(JSON.parse(preview.stdout).home, f.home)
})

test('现行 MCP v2 与原生旧 Patch 冲突时，准备和迁移均保留两份原件', t => {
  const f = nativeMcpIdentityFixture(t)
  const name = pathToFileURL(join(f.bundle, 'lib/mcp-manager.js')).href
  writeFileSync(f.patch, `- id: mcp-session-manager\n  name: ${JSON.stringify(name)}\n` +
    `  config: {servers: [{id: concurrent, enabled: true, tools: {mode: all, names: []}, specUrl: '${nativeMcpSource}'}], groups: []}\n`)
  const preserved = [f.patch, f.manager, join(f.data, '.hep/state/mcp/cache/host/manager.json')]
    .map(path => [path, savedFileIdentity(path)])
  const prepared = f.prepare()
  assert.equal(prepared.status, 78, prepared.stderr || prepared.stdout)
  assert.match(prepared.stderr, /hep mcp migrate/u)
  for (const [path, identity] of preserved) assert.deepEqual(savedFileIdentity(path), identity, path)

  const migrated = f.migrateMcp()
  assert.equal(migrated.status, 1, migrated.stderr || migrated.stdout)
  assert.match(migrated.stderr, /并存/u)
  for (const [path, identity] of preserved) assert.deepEqual(savedFileIdentity(path), identity, path)
  assert.equal(existsSync(join(f.data, '.hep/state/mcp-migration.lock')), false)
  assert.equal(existsSync(join(f.data, '.hep/state/mcp-migrations')), false)
})

for (const [label, sameName, diagnostic] of [
  ['未登记地址', false, /不属于已知平台 bundle/], ['另一份程序的同名文件', true, /另一份程序/],
]) test(`原生 MCP 移交拒绝${label}，保持原 Patch 和当前聚合链接`, t => {
  const f = nativeMcpIdentityFixture(t)
  const foreign = sameName
    ? join(f.auxiliary, '无关 HOME/profiles/harness-platform/node_modules/@harness-engineering-platform/harness-platform/lib/mcp-manager.js')
    : join(f.auxiliary, '无关文件/plugin.js')
  mkdirSync(dirname(foreign), { recursive: true })
  writeFileSync(foreign, 'foreign fixture\n')
  const original = Buffer.from(`- id: mcp-session-manager\n  name: ${JSON.stringify(pathToFileURL(foreign).href)}\n  config: {servers: []}\n`)
  writeFileSync(f.patch, original)
  const link = readlinkSync(f.bundle)
  const prepared = f.prepare()
  assert.equal(prepared.status, 78, prepared.stderr || prepared.stdout)
  assert.match(prepared.stderr, /hep mcp migrate/)
  const migration = f.migrateMcp('--dry-run')
  assert.notEqual(migration.status, 0, migration.stderr || migration.stdout)
  assert.match(migration.stderr, diagnostic)
  assert.deepEqual(readFileSync(f.patch), original)
  assert.equal(readlinkSync(f.bundle), link)
  assert.equal(readFileSync(foreign, 'utf8'), 'foreign fixture\n')
})

test('离线预制准备拒绝缺少 C01，保留原 Profile 且不触发重建', t => {
  const f = preparedLauncher(t), outputs = stagePreviewArtifacts(f)
  const original = [f.overlay, f.sources].map(file => [file, readFileSync(file)])
  assert.equal(existsSync(outputs.C01), false)
  const result = f.prepare('--offline', '--use-prebuilt')
  assert.equal(result.status, 78, result.stderr || result.stdout)
  assert.ok(result.stderr.includes(outputs.C01), result.stderr)
  assert.match(result.stderr, /缺少独立管理插件制品/u)
  for (const [file, bytes] of original) assert.deepEqual(readFileSync(file), bytes)
  assert.equal(existsSync(f.pnpmTrace), false)
  assert.equal(existsSync(outputs.C01), false)
})

test('没有 Python 也可执行引导预检和 MCP 配置准备', t => {
  const f = launcherFixture(t)
  initializeTestWorkspace(f.root)
  f.probe(f.dsh, f.version)
  f.env.PATH += ':/usr/bin:/bin'
  f.env.HEP_PYTHON = join(f.root, 'missing-python')
  f.env.HARNESS_PYTHON = ''
  const account = join(f.data, '.hep/state/credentials/admin.json')
  mkdirSync(dirname(account), { recursive: true })
  writeFileSync(account, '{"username":"fixture","password":"fixture-account"}\n', { mode: 0o600 })
  f.write('config/mcp-compositions.json', { schema_version: '1.0', compositions: [] })
  const entry = new URL('../../bootstrap-preflight.mts', import.meta.url).href
  const preflight = spawnSync(process.execPath, ['--input-type=module', '-e',
    `import { bootstrapPreflight } from ${JSON.stringify(entry)};
     console.log(JSON.stringify(await bootstrapPreflight(process.argv[1], '127.0.0.1', 0)));`, f.data],
  { cwd: f.root, env: f.env, encoding: 'utf8', timeout: 5000 })
  assert.equal(preflight.status, 0, preflight.stderr || preflight.stdout)
  assert.equal(JSON.parse(preflight.stdout).ready, true, preflight.stdout)

  const profile = join(f.home, 'profiles/harness-platform'), patch = join(profile, 'cordis.patch.yml')
  const manager = join(f.data, 'mcp/manager.json')
  mkdirSync(profile, { recursive: true })
  const legacy = '- id: mcp-session-manager\n'
  writeFileSync(patch, legacy)
  const prepareMcp = () => spawnSync(process.execPath, [join(programSource, 'packages/tooling/hep-deploy/mcp-store-prepare.mts'), f.data, profile],
    { cwd: f.root, env: f.env, encoding: 'utf8', timeout: 5000 })
  const rejected = prepareMcp()
  assert.equal(rejected.status, 1, rejected.stderr || rejected.stdout)
  assert.match(rejected.stderr, /hep mcp migrate/u)
  assert.equal(readFileSync(patch, 'utf8'), legacy)
  assert.equal(existsSync(manager), false)

  writeFileSync(patch, '[]\n')
  const prepared = prepareMcp()
  assert.equal(prepared.status, 0, prepared.stderr || prepared.stdout)
  assert.equal(JSON.parse(readFileSync(manager, 'utf8')).schemaVersion, 2)
})

test('首次准备使用工作区登记的 HOME，非法端口在原生启动前被拒绝', t => {
  const f = preparedLauncher(t)
  assert.equal(f.env.XDG_STATE_HOME, undefined)
  const profile = join(f.home, 'profiles/harness-platform/package.json')
  assert.equal(lstatSync(profile).isFile(), true)
  const original = readFileSync(profile)
  for (const port of ['0', '65536', 'invalid']) {
    const result = f.start('--port', port)
    assert.equal(result.status, 2, result.stderr)
    assert.match(result.stderr, /1 至 65535/)
  }
  assert.deepEqual(readFileSync(profile), original)
  assert.equal(existsSync(f.dshTrace), false)
  assert.equal(existsSync(f.pnpmTrace), false)
  assert.equal(existsSync(join(f.data, '.hep/state/platform-service/state.json')), false)
})

for (const [step, diagnostic, commands] of [
  ['install', '插件依赖安装失败（退出码 1）', 'install --no-frozen-lockfile\n'],
  ['build', '插件构建失败（退出码 1）：[ERR_PNPM_TEST_BUILD] fixture build failed', 'install --no-frozen-lockfile\nrun build\n'],
]) test(`源码 ${step} 失败保留旧 Profile 与来源回执，重试可应用已修复版本`, t => {
  const f = preparedLauncher(t)
  const overlay = readFileSync(f.overlay), sources = readFileSync(f.sources)
  writeFileSync(join(f.program, 'packages/tooling/hep-deploy/platform-support/profile/cordis.patch.yml'), '[]\n')
  f.env.FIXTURE_PNPM_FAILURE = step
  const failed = f.prepare()
  assert.equal(failed.status, 78, failed.stderr || failed.stdout)
  assert.ok(failed.stderr.includes(diagnostic), failed.stderr)
  assert.match(failed.stderr, /平台 Profile 未更新/u)
  assert.equal(readFileSync(f.pnpmTrace, 'utf8'), commands)
  assert.deepEqual(readFileSync(f.overlay), overlay)
  assert.deepEqual(readFileSync(f.sources), sources)
  assert.equal(readFileSync(f.dshTrace, 'utf8'), '--version\n')

  delete f.env.FIXTURE_PNPM_FAILURE
  rmSync(f.pnpmTrace)
  const recovered = f.prepare()
  assert.equal(recovered.status, 0, recovered.stderr || recovered.stdout)
  assert.equal(readFileSync(f.overlay, 'utf8'), '[]\n')
  assert.notDeepEqual(readFileSync(f.sources), sources)
  assert.equal(readFileSync(f.pnpmTrace, 'utf8'), 'install --no-frozen-lockfile\nrun build\n')
})

function stagePreviewArtifacts(f, ids = ['H12', 'C01']) {
  const catalog = readProgramPluginCatalog(programSource)
  const nodes = catalog.nodes.filter(node => ids.includes(node.id))
  const outputs = Object.fromEntries(nodes.map(node => [node.id, join(f.program, node.output)]))
  for (const node of nodes) {
    const directory = join(f.program, catalog.packages[node.package])
    mkdirSync(join(directory, 'lib'), { recursive: true })
    writeFileSync(join(directory, 'package.json'), JSON.stringify({ name: node.package, version: '0.0.0-fixture' }))
    writeFileSync(join(directory, 'lib/index.js'), 'export {}\n')
  }
  const packages = Object.fromEntries(nodes.map(node => [node.package, catalog.packages[node.package]]))
  writeFileSync(join(f.program, 'packages/tooling/hep-deploy/platform-support/plugin/catalog.json'), JSON.stringify({ nodes, packages }))
  return outputs
}

test('原生 Profile 从 v10 迁至 v11 时仅重链制品齐备的程序包', {
  skip: (!process.env.HEP_DSH || process.platform !== 'linux') && '需要锁定的 Linux 原生 DSH 运行资源',
}, t => {
  const f = preparedLauncher(t), dsh = process.env.HEP_DSH
  const entry = join(f.program, 'packages/tooling/hep-deploy/profile/native-store.mts')
  rmSync(entry)
  copyFileSync(join(programSource, 'packages/tooling/hep-deploy/profile/native-store.mts'), entry)
  for (const path of ['packages/tooling/hep-deploy/profile/native-store-system.mts', 'packages/tooling/hep-deploy/profile/program-links.mts',
    'packages/host/hep-context/contracts/dsh-runtime.ts', 'packages/host/hep-context/contracts/redaction.ts']) {
    const staged = join(f.program, path)
    mkdirSync(dirname(staged), { recursive: true })
    symlinkSync(join(programSource, path), staged)
  }
  const pluginModules = join(f.program, 'packages/tooling/hep-deploy/platform-support/plugin/node_modules')
  mkdirSync(pluginModules, { recursive: true })
  symlinkSync(join(programSource, 'packages/tooling/hep-deploy/platform-support/plugin/node_modules/js-yaml'), join(pluginModules, 'js-yaml'))
  symlinkSync(process.execPath, join(dirname(f.pnpm), 'node'))
  const version = spawnSync(dsh, ['--version'], { env: f.env, encoding: 'utf8', timeout: 5_000 })
  assert.equal(version.status, 0, version.stderr)
  assert.equal(version.stdout.trim(), f.version)

  const outputs = stagePreviewArtifacts(f)
  const clientIndex = join(dirname(outputs.C01), 'index.js')
  writeFileSync(outputs.C01, 'export {}\n')
  rmSync(clientIndex)
  const previous = join(f.auxiliary, 'previous program')
  mkdirSync(join(previous, 'packages/tooling/hep-deploy/platform-support'), { recursive: true })
  copyFileSync(join(programSource, 'packages/tooling/hep-deploy/platform-support/dsh-platform'), join(previous, 'packages/tooling/hep-deploy/platform-support/dsh-platform'))

  const modules = join(f.profile, 'node_modules'), metadata = join(modules, '.modules.yaml')
  const lockfile = join(f.profile, 'pnpm-lock.yaml'), manifest = join(f.profile, 'package.json')
  const nativeLock = join(f.profile, 'package.json.lock')
  const legacyMetadata = '{"storeDir":"/isolated/cache/v10"}\n'
  writeFileSync(metadata, legacyMetadata)
  writeFileSync(lockfile, "lockfileVersion: '9.0'\n")
  const links = Object.fromEntries(Object.entries(outputs).map(([id, output]) => {
    const owner = dirname(dirname(output))
    const { name } = JSON.parse(readFileSync(join(owner, 'package.json'), 'utf8'))
    const link = join(modules, name), oldOwner = join(previous, relative(f.program, owner))
    mkdirSync(oldOwner, { recursive: true })
    symlinkSync(oldOwner, link, 'dir')
    return [id, { link, owner, oldOwner }]
  }))

  const stagePnpm = join(dirname(f.pnpm), 'pnpm-stage')
  writeFileSync(stagePnpm, `#!${process.execPath}
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
const lock = ${JSON.stringify(nativeLock)}
assert.deepEqual(process.argv.slice(2), ['install', '--frozen-lockfile', '--offline'])
assert.equal(readFileSync(lock, 'utf8').trim(), String(process.ppid))
assert.equal(statSync(lock).mode & 0o777, 0o600)
mkdirSync('node_modules')
writeFileSync('node_modules/.modules.yaml', JSON.stringify({ storeDir: '/isolated/cache/v11',
  packageManager: 'pnpm@11.28.5', virtualStoreDir: '.pnpm' }))
`, { mode: 0o700 })
  const assertMigratedStore = () => {
    assert.equal(JSON.parse(readFileSync(metadata, 'utf8')).storeDir, '/isolated/cache/v11')
    assert.equal(existsSync(nativeLock), false)
    assert.equal(readdirSync(dirname(f.profile)).some(name => name.startsWith('.harness-platform-hep-pnpm11-')), false)
  }
  const preserved = [manifest, lockfile].map(path => [path, savedFileIdentity(path)])
  const originalModules = lstatSync(modules, { bigint: true }).ino
  const migrated = spawnSync(process.execPath, [entry, dsh, f.profile, stagePnpm, '--offline'], {
    cwd: f.root, env: f.env, encoding: 'utf8', timeout: 15_000,
  })
  assert.equal(migrated.status, 0, migrated.error?.message ?? migrated.stderr)
  assert.equal(JSON.parse(migrated.stdout).migrated, true)
  assert.notEqual(lstatSync(modules, { bigint: true }).ino, originalModules)
  assertMigratedStore()
  assert.equal(readlinkSync(links.H12.link), links.H12.owner)
  assert.equal(readlinkSync(links.C01.link), links.C01.oldOwner)
  assert.equal(existsSync(clientIndex), false)
  for (const [path, identity] of preserved) assert.deepEqual(savedFileIdentity(path), identity, path)

  writeFileSync(metadata, legacyMetadata)
  writeFileSync(clientIndex, 'export {}\n')
  f.env.HEP_DSH = dsh
  const prepared = f.prepare('--offline', '--native-pnpm', stagePnpm)
  assert.equal(prepared.status, 0, prepared.error?.message ?? prepared.stderr)
  assert.match(prepared.stdout, /已从 v10 迁移到 v11/u)
  assertMigratedStore()
  assert.equal(readlinkSync(links.H12.link), links.H12.owner)
  assert.equal(readlinkSync(links.C01.link), links.C01.owner)
  for (const [path, identity] of preserved) assert.deepEqual(savedFileIdentity(path), identity, path)
})

function versionedProfile(f, legacy = false) {
  mkdirSync(join(f.home, '.git'), { recursive: true })
  const dependency = join(f.profile, 'node_modules/fixture-installed-plugin/package.json')
  mkdirSync(dirname(dependency), { recursive: true })
  writeFileSync(dependency, '{"name":"fixture-installed-plugin"}\n')
  const manifest = join(f.profile, 'package.json')
  const original = JSON.parse(readFileSync(join(f.program, 'packages/tooling/hep-deploy/platform-support/profile/package.json'), 'utf8'))
  original.dependencies = { 'fixture-installed-plugin': '1.0.0' }
  if (legacy) original.dsh.profile.bundles = original.dsh.profile.bundles.map(name => name === managementHostPackage ? legacyHostPackage : name)
  original.dsh.profile.bundles.push('fixture-installed-plugin')
  writeFileSync(manifest, JSON.stringify(original) + '\n')
  copyFileSync(join(f.program, 'packages/tooling/hep-deploy/platform-support/profile/pnpm-workspace.yaml'), join(f.profile, 'pnpm-workspace.yaml'))
  writeFileSync(join(f.profile, 'cordis.patch.yml'), '[]\n')
  const lock = join(f.profile, 'pnpm-lock.yaml'), installedLock = join(f.profile, 'node_modules/.pnpm/lock.yaml')
  writeFileSync(lock, "lockfileVersion: '9.0'\n")
  return { dependency, manifest, lock, installedLock }
}

function localSourceDependencies(f) {
  for (const directory of ['packages/tooling/hep-deploy/platform-support/plugin', 'apps/web/dsh-adapter']) {
    mkdirSync(join(f.program, directory, 'node_modules'), { recursive: true })
  }
}

function modelCredentialFixture(t, content) {
  const f = prepareLauncherFixture(t)
  const credentials = join(f.data, '.hep/state/credentials/models.llm-api-key')
  mkdirSync(dirname(credentials), { recursive: true })
  writeFileSync(credentials, content, { mode: 0o600 })
  return { ...f, credentials }
}

test('准备向 DSH 传递模型凭据时只使用支持的字段，显式环境优先', t => {
  const file = { DEEPSEEK_API_KEY: 'fixture-file-key', LOCAL_LLM_BASE_URL: 'http://127.0.0.1:8000',
    LOCAL_LLM_API_KEY: 'fixture-local-key', XIAOMI_TOKEN_PLAN_CN_API_KEY: 'fixture-mimo-key',
    UNRELATED_VALUE: 'fixture-unrelated-field' }
  const original = JSON.stringify(file)
  const f = modelCredentialFixture(t, original)
  localSourceDependencies(f)
  f.env.DEEPSEEK_API_KEY = 'fixture-explicit-key'
  const { UNRELATED_VALUE, ...expected } = { ...file, DEEPSEEK_API_KEY: f.env.DEEPSEEK_API_KEY, HARNESS_ASSET_ROOT: f.data }
  writeFileSync(f.dsh, `#!${process.execPath}
import { writeFileSync } from 'node:fs'
if (JSON.stringify(process.argv.slice(2)) !== '["--version"]') process.exit(91)
if ('UNRELATED_VALUE' in process.env) process.exit(92)
if (!Object.entries(${JSON.stringify(expected)}).every(([key, value]) => process.env[key] === value)) process.exit(93)
writeFileSync(process.env.FIXTURE_DSH_PROBE, '--version\\n')
console.log(${JSON.stringify(f.version)})
`, { mode: 0o700 })
  const result = f.prepare('--offline')
  assert.equal(result.status, 0, result.stderr || result.stdout)
  assert.equal(readFileSync(f.dshTrace, 'utf8'), '--version\n')
  assert.equal(readFileSync(f.credentials, 'utf8'), original)
  const output = result.stdout + result.stderr
  for (const value of [file.DEEPSEEK_API_KEY, f.env.DEEPSEEK_API_KEY, file.LOCAL_LLM_API_KEY, file.XIAOMI_TOKEN_PLAN_CN_API_KEY, UNRELATED_VALUE]) {
    assert.equal(output.includes(value), false)
  }
})

for (const [label, content, diagnostic] of [
  ['截断 JSON', '{"DEEPSEEK_API_KEY":"fixture-sensitive"', '无法读取本地模型凭据 JSON 文件。'],
  ['数组', '["fixture-sensitive"]', '本地模型凭据必须是 JSON 字段映射。'],
  ['非字符串密钥', '{"DEEPSEEK_API_KEY":123}', '本地模型凭据字段 DEEPSEEK_API_KEY 必须是非空字符串。'],
]) test(`准备拒绝模型凭据中的${label}，保留原件且跳过 DSH 和 pnpm`, t => {
  const f = modelCredentialFixture(t, content)
  const result = f.prepare('--offline')
  assert.equal(result.status, 78, result.stderr || result.stdout)
  assert.ok(result.stderr.includes(diagnostic), result.stderr)
  assert.doesNotMatch(result.stdout + result.stderr, /fixture-sensitive|123/u)
  assert.equal(readFileSync(f.credentials, 'utf8'), content)
  assert.equal(existsSync(join(f.home, 'profiles/harness-platform')), false)
  assert.equal(existsSync(f.dshTrace), false)
  assert.equal(existsSync(f.pnpmTrace), false)
})

test('首次离线准备只派发构建，生成管理端与 Web 制品', t => {
  const f = prepareLauncherFixture(t), outputs = stagePreviewArtifacts(f)
  localSourceDependencies(f)
  rmSync(outputs.H12)
  rmSync(f.web)
  Object.assign(f.env, { FIXTURE_BUILD_PLUGIN: outputs.H12, FIXTURE_BUILD_CLIENT: outputs.C01, FIXTURE_BUILD_WEB: f.web })
  const result = f.prepare('--offline')
  assert.equal(result.status, 0, result.stderr || result.stdout)
  assert.equal(readFileSync(f.pnpmTrace, 'utf8'), 'run build\n')
  assert.equal(readFileSync(f.buildEnv, 'utf8'), 'false\n')
  assert.equal(readFileSync(outputs.H12, 'utf8'), 'export {}\n')
  assert.equal(readFileSync(outputs.C01, 'utf8'), 'export {}\n')
  assert.equal(readFileSync(f.web, 'utf8'), 'export {}\n')
  assert.equal(readFileSync(join(f.profile, 'node_modules/@harness-engineering-platform/hep-web/lib/index.js'), 'utf8'), 'export {}\n')
})

for (const [name, directory, legacy] of [
  [managementHostPackage, managementHostDirectory, false], [legacyHostPackage, legacyHostDirectory, true],
]) test(`版本化 Profile 选择 ${name} 时有无物化锁均可离线准备`, t => {
  const f = prepareLauncherFixture(t), { dependency, manifest, lock, installedLock } = versionedProfile(f, legacy)
  const preserved = [dependency, manifest, lock].map(path => [path, readFileSync(path)])
  assert.equal(existsSync(installedLock), false)
  const cold = f.prepare('--offline')
  assert.equal(cold.status, 0, cold.stderr || cold.stdout)
  assert.equal(readFileSync(f.pnpmTrace, 'utf8'), 'run build\n')
  assert.equal(existsSync(installedLock), false)
  assert.equal(readFileSync(f.dshTrace, 'utf8'), '--version\n')

  mkdirSync(dirname(installedLock), { recursive: true })
  copyFileSync(lock, installedLock)
  localSourceDependencies(f)
  rmSync(f.pnpmTrace)
  const prepared = f.prepare('--offline')
  assert.equal(prepared.status, 0, prepared.stderr || prepared.stdout)
  assert.equal(readFileSync(f.pnpmTrace, 'utf8'), 'run build\n')
  assert.equal(readFileSync(f.buildEnv, 'utf8'), 'false\n')
  assert.deepEqual(readFileSync(installedLock), readFileSync(lock))
  assert.equal(readlinkSync(join(f.profile, 'node_modules', name)), join(f.program, directory))
  const other = legacy ? managementHostPackage : legacyHostPackage
  assert.equal(existsSync(join(f.profile, 'node_modules', other)), false)
  for (const [path, bytes] of preserved) assert.deepEqual(readFileSync(path), bytes)
})

for (const flags of [[], ['--applied']]) {
  test(`版本化 Profile 缺物化锁时可执行${flags.length ? '已应用' : '普通'}预检`, t => {
    const f = prepareLauncherFixture(t), { manifest, lock, installedLock } = versionedProfile(f)
    const outputs = stagePreviewArtifacts(f)
    writeFileSync(outputs.C01, 'export {}\n')
    const originalManifest = readFileSync(manifest), originalLock = readFileSync(lock)
    const prepared = f.prepare('--offline')
    assert.equal(prepared.status, 0, prepared.stderr || prepared.stdout)
    rmSync(f.pnpmTrace)
    rmSync(f.dshTrace)
    assert.equal(existsSync(installedLock), false)

    const result = f.preview(...flags)
    assert.equal(result.status, 0, result.stderr || result.stdout)
    assert.doesNotMatch(result.stderr, /Traceback/u)
    const plan = JSON.parse(result.stdout)
    assert.equal(plan.profile, f.profile)
    assert.equal(plan.plugin, outputs.H12)
    assert.equal(plan.client, outputs.C01)
    assert.deepEqual(readFileSync(manifest), originalManifest)
    assert.deepEqual(readFileSync(lock), originalLock)
    assert.equal(existsSync(installedLock), false)
    assert.equal(existsSync(f.pnpmTrace), false)
    assert.equal(readFileSync(f.dshTrace, 'utf8'), '--version\n')
  })
}

test('已准备 Profile 的预检返回独立制品和完整启动计划，保留现场文件', t => {
  const f = preparedLauncher(t), outputs = stagePreviewArtifacts(f)
  writeFileSync(outputs.C01, 'export {}\n')
  assert.equal(existsSync(join(f.program, 'packages/tooling/hep-deploy/platform-support/plugin/lib/index.js')), false)
  assert.equal(existsSync(join(f.program, 'packages/tooling/hep-deploy/platform-support/plugin/lib/client.js')), false)
  function snapshot() {
    const entries = readdirSync(f.root, { recursive: true, withFileTypes: true })
      .map(entry => join(entry.parentPath, entry.name)).filter(path => path !== f.dshTrace).sort()
    return entries.map(path => {
      const state = lstatSync(path, { bigint: true })
      if (state.isSymbolicLink()) return [path, readlinkSync(path)]
      if (state.isFile()) return [path, state.mtimeNs, readFileSync(path)]
      return [path]
    })
  }
  const before = snapshot()
  const result = f.preview()
  assert.equal(result.status, 0, result.stderr || result.stdout)
  assert.doesNotMatch(result.stderr, /缺少插件构建产物/u)
  const { command, repository, home, profile, plugin, client, patch, host, port, base_url, webserver } = JSON.parse(result.stdout)
  assert.deepEqual({ repository, home, profile, plugin, client, patch, host, port, base_url, webserver }, {
    repository: f.program, home: f.home, profile: f.profile, plugin: outputs.H12, client: outputs.C01, patch: f.overlay,
    host: '127.0.0.1', port: 19293, base_url: 'http://127.0.0.1:19293/hep/', webserver: f.web,
  })
  assert.equal(command.includes('--from-default-profile'), false)
  assert.deepEqual(snapshot(), before)
  assert.equal(readFileSync(f.dshTrace, 'utf8'), '--version\n')
  assert.equal(existsSync(f.pnpmTrace), false)
})

test('启动预检拒绝 Host Bundle 摘要漂移，恢复原字节后返回计划', t => {
  const f = preparedLauncher(t)
  const path = `${managementHostDirectory}/cordis.patch.yml`, patch = join(f.program, path)
  const original = readFileSync(patch), sources = readFileSync(f.sources)
  assert.ok(JSON.parse(sources).inputs[path])
  writeFileSync(patch, Buffer.concat([original, Buffer.from('\n# 本轮额外修改\n')]))

  const rejected = f.preview()
  assert.equal(rejected.status, 78, rejected.stderr || rejected.stdout)
  assert.match(rejected.stderr, /管理 Host Bundle SHA-256 与装载记录不一致/u)
  assert.ok(rejected.stderr.includes(path))
  assert.equal(rejected.stdout, '')
  assert.deepEqual(readFileSync(f.sources), sources)
  assert.equal(existsSync(f.pnpmTrace), false)

  writeFileSync(patch, original)
  const restored = f.preview()
  assert.equal(restored.status, 0, restored.stderr || restored.stdout)
  assert.equal(JSON.parse(restored.stdout).profile, f.profile)
  assert.deepEqual(readFileSync(f.sources), sources)
})

test('准备拒绝覆盖外来的 Host Bundle 目录，启动预检仍保留原件并返回计划', t => {
  const f = preparedLauncher(t)
  const bundle = join(f.profile, 'node_modules', managementHostPackage), sentinel = join(bundle, 'keep')
  assert.equal(lstatSync(bundle).isSymbolicLink(), true)
  rmSync(bundle)
  mkdirSync(bundle)
  writeFileSync(sentinel, 'foreign\n')
  const before = readFileSync(sentinel)
  const rejected = f.prepare()
  assert.equal(rejected.status, 78, rejected.stderr || rejected.stdout)
  assert.match(rejected.stderr, /已被文件或目录占用，保留原路径/u)
  assert.ok(rejected.stderr.includes(bundle), rejected.stderr)
  assert.deepEqual(readFileSync(sentinel), before)
  rmSync(f.dshTrace)
  rmSync(f.pnpmTrace)

  const result = f.preview()
  assert.equal(result.status, 0, result.stderr || result.stdout)
  assert.equal(JSON.parse(result.stdout).profile, f.profile)
  assert.equal(lstatSync(bundle).isDirectory(), true)
  assert.deepEqual(readFileSync(sentinel), before)
  assert.equal(readFileSync(f.dshTrace, 'utf8'), '--version\n')
  assert.equal(existsSync(f.pnpmTrace), false)
})

test('预检缺少 C01 客户端时输出实际制品路径，补齐后保留用户 Patch', t => {
  const f = preparedLauncher(t), outputs = stagePreviewArtifacts(f)
  const userPatch = join(f.profile, 'cordis.patch.yml'), original = readFileSync(userPatch)
  const missing = f.preview()
  assert.equal(missing.status, 78, missing.stderr || missing.stdout)
  assert.ok(missing.stderr.includes(relative(f.program, outputs.C01)), missing.stderr)
  assert.equal(missing.stdout, '')
  writeFileSync(outputs.C01, 'export {}\n')
  const recovered = f.preview()
  assert.equal(recovered.status, 0, recovered.stderr || recovered.stdout)
  assert.equal(recovered.stderr.includes(outputs.C01), false)
  assert.deepEqual(readFileSync(userPatch), original)
  assert.equal(readFileSync(f.dshTrace, 'utf8'), '--version\n')
  assert.equal(existsSync(f.pnpmTrace), false)
})

test('预检缺少 Web 基址适配时拒绝启动，补齐后保留已生成的配置', t => {
  const f = preparedLauncher(t), before = readFileSync(f.overlay)
  rmSync(f.web)
  const missing = f.preview()
  assert.equal(missing.status, 78, missing.stderr || missing.stdout)
  assert.ok(missing.stderr.includes(relative(f.program, f.web)), missing.stderr)
  assert.equal(missing.stdout, '')

  writeFileSync(f.web, 'export {}\n')
  const recovered = f.preview()
  assert.equal(recovered.status, 0, recovered.stderr || recovered.stdout)
  assert.equal(JSON.parse(recovered.stdout).webserver, f.web)
  assert.deepEqual(readFileSync(f.overlay), before)
  assert.equal(readFileSync(f.dshTrace, 'utf8'), '--version\n')
  assert.equal(existsSync(f.pnpmTrace), false)
})
