import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const entry = fileURLToPath(new URL('./managed-instance-publish.mts', import.meta.url))
const name = 'zz-test-managed-publish', workspace = 'workspace-publish-fixture', project = 'hep-' + workspace + '-' + name
const digest = character => 'sha256:' + character.repeat(64)
const json = path => JSON.parse(readFileSync(path, 'utf8'))
const yaml = createRequire(new URL('../../../tooling/hep-deploy/platform-support/plugin/package.json', import.meta.url))('js-yaml')

function fixture(t, { postgres = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'hep-managed-publish-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const repository = join(root, 'data'), program = join(root, 'program')
  const directory = join(repository, '.hep/state/instances', name), home = join(directory, 'dsh-home')
  const compose = join(directory, 'compose.yaml'), instance = join(directory, 'instance.json')
  const secret = join(directory, 'runtime-environment.secret.json'), override = join(directory, 'hep-instance.env')
  const authority = join(root, 'authority.json'), operation = join(root, 'postgres-operation')
  for (const folder of [home, join(program, '.hep/state/config'), join(program, 'packages/tooling/hep-deploy/platform-support/store'), join(repository, 'config')]) {
    mkdirSync(folder, { recursive: true })
  }
  writeFileSync(join(repository, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: workspace }))
  writeFileSync(join(repository, 'config/sites.json'), JSON.stringify({ assistant: '/assistant/' }))
  const label = { 'io.hep.workspace': workspace, 'io.hep.instance': name }
  const specification = { name: project, services: { dsh: { container_name: project + '-dsh', labels: label, volumes: [],
    command: ['--no-open'] } }, volumes: { optional: { labels: label }, external: { external: true } } }
  const input = { repository, directory, name, mode: 'verification', project, port: 31867, runtimeHome: home,
    compose: JSON.stringify(specification), workspacePath: '/work/harness/workspace', basePath: '/assistant/', imageId: digest('1'),
    profiles: { original: '/fixture/profile.json', runtime: '/fixture/runtime-profile.json', web: '/fixture/web-profile.json', seedDirectory: '/fixture' },
    source: { agent_id: 'neutral-fixture', source_id: 'business:neutral-fixture', source_kind: 'business', preset_id: 'neutral-fixture',
      workspace: '/fixture/ws', presets: '/fixture/presets', managed: '/fixture/managed', image: { local_image_tag: 'hep:current' },
      runtime_environment_sources: { FIXTURE_RUNTIME: 'deployment' }, evaluation_patch: '/fixture/eval.patch.yml',
      patch: '/opt/dsh-managed/fixture.patch.yml' },
    policy: { agent_id: 'neutral-fixture', source: 'business-config', patch: [], allowed: [], credential_refs: [], default: null },
    launch: { lanAccess: false, unsafeNoAuth: false, skipTestingNotice: false, trustedHost: null },
    requiredEnvironment: ['FIXTURE_RUNTIME'], runtimeEnvironmentNames: ['FIXTURE_RUNTIME', 'OPTIONAL_FIXTURE'],
    runtimeEnvironment: { FIXTURE_RUNTIME: 'fixture-private-value' } }
  const env = { PATH: process.env.PATH, HOME: root, DOCKER_HOST: 'unix://' + join(root, 'blocked.sock'),
    HARNESS_PLATFORM_SERVICE_ROOT: program, ...(!postgres ? { HEP_TEST_INSTANCE_REGISTRY: 'file' } : {}) }
  const call = (changes = {}) => {
    const result = spawnSync(process.execPath, [entry], { input: JSON.stringify({ ...input, ...changes }), encoding: 'utf8', env, timeout: 15_000 })
    if (result.error) throw result.error
    return result
  }
  if (postgres) fakeAuthority(program, authority, operation)
  return { root, directory, instance, compose, secret, override, input, authority, operation, call, specification }
}

function fakeAuthority(program, authority, operation) {
  writeFileSync(join(program, '.hep/state/config/hep-platform.env'), 'HEP_INSTANCE_PG_ENABLED=true\n')
  writeFileSync(operation, 'write')
  writeFileSync(join(program, 'packages/tooling/hep-deploy/platform-support/store/instance-io-cli.mts'), `
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
const operation = readFileSync(${JSON.stringify(operation)},'utf8'), authority = ${JSON.stringify(authority)}
const [action] = process.argv.slice(2)
if (action === 'authority') console.log('{"enabled":true}')
else if (action === 'read') console.log(existsSync(authority) ? readFileSync(authority,'utf8') : 'null')
else if (action === 'write') {
  if (operation === 'conflict') { console.error('实例端口已被其他登记占用'); process.exit(73) }
  const registration = JSON.parse(readFileSync(0,'utf8'))
  writeFileSync(authority, JSON.stringify(registration))
  if (operation === 'post-commit') { console.error('模拟路由投影失败'); process.exit(1) }
  console.log('{}')
} else process.exit(91)
`)
}

function files(fixture) {
  return Object.fromEntries(readdirSync(fixture.directory).filter(name => name !== 'dsh-home').map(name => [name, readFileSync(join(fixture.directory, name))]))
}

test('文件登记保持 2.8、实例 ID、既有用户覆盖与上一代装载回执', t => {
  const f = fixture(t)
  const initial = f.call({ launch: { ...f.input.launch, lanAccess: true } })
  assert.equal(initial.status, 0, initial.stderr)
  const first = json(f.instance)
  assert.equal(first.schema_version, '2.8')
  assert.equal(first.project, project)
  assert.equal(first.container_name, project + '-dsh')
  assert.equal(first.workspace_path, '/work/harness/workspace')
  assert.deepEqual(first.mount_modes, { workspace: 'ro', presets: 'ro', managed: 'ro' })
  assert.equal(first.workspace_mode, 'read-only')
  assert.equal(first.permission_mode, 'read-only')
  assert.equal(first.project_workspace_path, null)
  assert.equal(first.purpose, 'eval')
  assert.equal(first.agent_id, 'neutral-fixture')
  assert.equal(first.target_preset, 'neutral-fixture')
  assert.equal(first.session_preset, 'neutral-fixture')
  assert.equal(first.profile, 'web')
  assert.equal(first.lan_access, true)
  assert.equal(first.unsafe_no_auth, false)
  assert.equal(first.skip_testing_notice, false)
  assert.equal(first.listen_host, '0.0.0.0')
  assert.deepEqual(first.context_mounts, [])
  assert.equal(first.patch_overlay, undefined)
  assert.equal(first.cordis_trust_accepted, undefined)
  assert.equal(first.status, undefined)
  assert.deepEqual(first.optional_env_names, ['OPTIONAL_FIXTURE'])
  assert.equal(first.runtime_environment_secret, 'runtime-environment.secret.json')
  assert.equal(statSync(f.secret).mode & 0o777, 0o600)
  assert.equal(json(f.secret).FIXTURE_RUNTIME, 'fixture-private-value')
  assert.doesNotMatch(readFileSync(f.instance, 'utf8'), /fixture-private-value|token/i)
  assert.doesNotMatch(readFileSync(f.compose, 'utf8'), /fixture-private-value|token=/i)
  writeFileSync(f.override, '# 已有覆盖保留\n')
  writeFileSync(f.instance, JSON.stringify({ ...first, asset_load: { nonce: 'old' }, asset_reload_attempt: { status: 'running' } }))
  const retry = f.call({ previous: first, runtimeEnvironment: { FIXTURE_RUNTIME: 'new-private-value' } })
  assert.equal(retry.status, 0, retry.stderr)
  const second = json(f.instance)
  assert.equal(second.instance_id, first.instance_id)
  assert.deepEqual(second.asset_load, { nonce: 'old' })
  assert.deepEqual(second.asset_reload_attempt, { status: 'running' })
  assert.equal(readFileSync(f.override, 'utf8'), '# 已有覆盖保留\n')
  assert.equal(json(f.secret).FIXTURE_RUNTIME, 'new-private-value')
  assert.ok(!readdirSync(f.directory).some(name => name.startsWith('.managed-launch-')))
})

test('拒绝过期实例、错误 Compose 标签和生成路径链接，保护已留存文件', t => {
  const f = fixture(t)
  const started = f.call()
  assert.equal(started.status, 0, started.stderr)
  const previous = json(f.instance), before = files(f)
  const stale = f.call({ previous: { ...previous, instance_id: 'changed' } })
  assert.equal(stale.status, 1, stale.stderr)
  assert.match(stale.stderr, /实例登记已变化/)
  const suspicious = f.call({ previous, compose: JSON.stringify({ ...f.specification,
    services: { dsh: { container_name: project + '-dsh', labels: {} } } }) })
  assert.equal(suspicious.status, 1, suspicious.stderr)
  assert.match(suspicious.stderr, /C-DATA-04/)
  assert.deepEqual(files(f), before)
  const outside = join(f.root, 'outside')
  writeFileSync(outside, '安全保留\n')
  rmSync(f.override)
  symlinkSync(outside, f.override)
  const rejected = f.call({ previous })
  assert.equal(rejected.status, 1, rejected.stderr)
  assert.match(rejected.stderr, /单链接普通文件/)
  assert.equal(readFileSync(outside, 'utf8'), '安全保留\n')
})

test('托管实例的凭据入口使用数据仓暂存并拒绝暂存链接', t => {
  const f = fixture(t)
  const { directory, repository } = f.input
  const call = (target = directory) => spawnSync(process.execPath, [entry, 'secret'], {
    input: JSON.stringify({ repository, directory: target, values: { FIXTURE_RUNTIME: 'updated' },
      owner: { uid: process.geteuid?.() ?? 1000, gid: process.getegid?.() ?? 1000 } }),
    env: { PATH: process.env.PATH, HOME: f.root, HEP_TEST_INSTANCE_REGISTRY: 'file' },
    encoding: 'utf8', timeout: 15_000,
  })
  const missing = call()
  assert.equal(missing.status, 1)
  assert.match(missing.stderr, /实例登记缺失/)
  const initial = f.call()
  assert.equal(initial.status, 0, initial.stderr)
  const updated = call()
  assert.equal(updated.status, 0, updated.stderr)
  assert.deepEqual(json(f.secret), { FIXTURE_RUNTIME: 'updated' })
  assert.equal(statSync(f.secret).mode & 0o777, 0o600)
  const work = join(repository, '.tmp/work')
  assert.deepEqual(readdirSync(work), [])
  assert.match(call(join(f.root, name)).stderr, /只能写入当前数据仓/)
  rmSync(work, { recursive: true })
  symlinkSync(f.root, work)
  assert.match(call().stderr, /实体目录/)
  assert.deepEqual(json(f.secret), { FIXTURE_RUNTIME: 'updated' })
})

test('业务私有 Patch 按 HOME 属主发布，新建才初始化心跳，重启保留已有设置', t => {
  const f = fixture(t), source = join(f.root, 'profile'), original = join(source, 'web-profile.package.json')
  const seed = join(source, 'web-profile.seed.patch.yml'), home = f.input.runtimeHome
  const settings = join(home, 'profiles/web/cordis.patch.yml')
  mkdirSync(source)
  mkdirSync(join(home, 'profiles/web'), { recursive: true })
  const session = join(home, 'session.json')
  writeFileSync(session, '{"kept":true}\n')
  writeFileSync(original, '{"dsh":{"profile":{"bundles":[]}}}')
  const rows = [{ insert: [{ id: 'mcp-session-manager', config: { servers: [{ id: 'fixture' }] } }] },
    { id: 'typert-gateway', config: { websocketHeartbeatIntervalMs: 2000, customOption: true } }]
  const seedText = yaml.dump(rows)
  writeFileSync(seed, seedText)
  const profile = { ...f.input.profiles, original }
  const business = { config: '/fixture/business.json', patch: '[]\n',
    registration: { source_digest: digest('b'), runtime_generation: 'fixture-generation' } }
  const publish = previous => f.call({ profiles: profile, business, previous })
  const created = publish()
  assert.equal(created.status, 0, created.stderr)
  const privatePatch = statSync(join(f.directory, 'business.patch.yml')), owner = statSync(home)
  assert.equal(privatePatch.mode & 0o777, 0o600)
  assert.deepEqual([privatePatch.uid, privatePatch.gid], owner.uid ? [owner.uid, owner.gid] : [1000, 1000])
  const initial = yaml.load(readFileSync(settings, 'utf8'))
  assert.deepEqual(initial[0], rows[0])
  assert.deepEqual(initial[1].config, { websocketHeartbeatIntervalMs: 5000, customOption: true })
  assert.equal(readFileSync(seed, 'utf8'), seedText)
  const manual = readFileSync(settings, 'utf8').replace('5000', '8000')
  writeFileSync(settings, manual)
  const restarted = publish(json(f.instance))
  assert.equal(restarted.status, 0, restarted.stderr)
  assert.equal(readFileSync(settings, 'utf8'), manual)
  rmSync(f.instance)
  const replaced = publish()
  assert.equal(replaced.status, 0, replaced.stderr)
  assert.deepEqual(yaml.load(readFileSync(settings, 'utf8')), initial)
  rmSync(f.instance)
  rmSync(settings)
  rmSync(seed)
  const defaults = publish()
  assert.equal(defaults.status, 0, defaults.stderr)
  assert.deepEqual(yaml.load(readFileSync(settings, 'utf8')), [
    { id: 'typert-gateway', config: { websocketHeartbeatIntervalMs: 5000 } },
  ])
  assert.equal(readFileSync(session, 'utf8'), '{"kept":true}\n')
})

test('Mock Patch 与同一 Compose 装配一起落盘，登记保留实际 Mock 摘要', t => {
  const f = fixture(t)
  const metadata = { schema_version: 1, mode: 'mock', sha256: digest('a'), connections: [] }
  const published = f.call({ source: { ...f.input.source, mcp_fixture: metadata }, fixturePatch: '[]\n' })
  assert.equal(published.status, 0, published.stderr)
  const patch = join(f.directory, 'mcp.fixture.patch.yml')
  assert.equal(readFileSync(patch, 'utf8'), '[]\n')
  assert.match(readFileSync(f.compose, 'utf8'), /\/opt\/harness-evaluation\/mcp\.fixture\.patch\.yml/)
  assert.match(readFileSync(f.compose, 'utf8'), /read_only: true/)
  assert.deepEqual(json(f.instance).mcp_fixture, metadata)
})

test('PG 权威下端口冲突恢复生成文件，投影后失败保留已提交记录', t => {
  const f = fixture(t, { postgres: true })
  const initial = f.call()
  assert.equal(initial.status, 0, initial.stderr)
  const previous = json(f.authority), before = files(f)
  assert.equal(previous.status, 'creating')
  assert.equal(previous.route_ready, false)
  assert.equal(existsSync(f.instance), false)
  const changed = { previous, port: f.input.port + 1, runtimeEnvironment: { FIXTURE_RUNTIME: 'next-private-value' } }
  writeFileSync(f.operation, 'conflict')
  const conflict = f.call(changed)
  assert.equal(conflict.status, 73, conflict.stderr)
  assert.deepEqual(files(f), before)
  assert.deepEqual(json(f.authority), previous)
  writeFileSync(f.operation, 'post-commit')
  const committed = f.call(changed)
  assert.equal(committed.status, 1, committed.stderr)
  assert.match(committed.stderr, /模拟路由投影失败/)
  assert.equal(json(f.authority).port, changed.port)
  assert.equal(json(f.authority).instance_id, previous.instance_id)
  assert.equal(json(f.secret).FIXTURE_RUNTIME, 'next-private-value')
  assert.equal(existsSync(f.instance), false)
  assert.ok(!readdirSync(f.directory).some(name => name.startsWith('.managed-launch-')))
})
