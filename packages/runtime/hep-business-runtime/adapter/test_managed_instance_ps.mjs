import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { writeNativeHarnessFixture } from '../../../../tests/support/business-workspace.mjs'
import test from 'node:test'
import { installHistoricalInstanceIoFixture, installInstanceIoFixture } from './fixtures/managed-instance.mts'
import { observedInstanceState } from './managed-instance-ps-entry.mts'

const program = fileURLToPath(new URL('../../../../', import.meta.url))

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'hep-managed-ps-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const state = join(root, '.hep/state/instances')
  const observation = join(root, 'fixture-docker.json')
  const trace = join(root, 'docker.jsonl')
  writeFileSync(join(root, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: 'workspace-fixture' }))
  const saved = (name, values = {}) => {
    const directory = join(state, name)
    mkdirSync(directory, { recursive: true })
    const manifest = { name, source_id: 'business:neutral-agent', asset_root: root, workspace_id: 'workspace-fixture', ...values }
    writeFileSync(join(directory, 'instance.json'), typeof values === 'string' ? values : JSON.stringify(manifest))
    return manifest
  }
  writeFileSync(join(root, 'docker'), `#!${process.execPath}
const fs = require('node:fs')
const command = process.argv[2]
const observed = JSON.parse(fs.readFileSync(${JSON.stringify(observation)}, 'utf8'))
fs.appendFileSync(${JSON.stringify(trace)}, JSON.stringify(process.argv.slice(2)) + '\\n')
if (observed[command] === null) process.exit(1)
for (const item of observed[command] || []) console.log(JSON.stringify(item))
`, { mode: 0o700 })
  const writeDocker = values => writeFileSync(observation, JSON.stringify(values))
  const row = (name, status, values = {}) => ({
    ID: name + '-id', Name: name + '-container', Project: 'dsh-dev-' + name, Service: 'dsh', State: status,
    Status: status, WorkingDir: join(state, name), ConfigFiles: join(state, name, 'compose.yaml'), ...values,
  })
  const environment = {
    ...process.env, PATH: root + ':' + process.env.PATH, HOME: root, HEP_NODE: process.execPath,
    HARNESS_PLATFORM_SERVICE_ROOT: '', HARNESS_BUSINESS_AGENTS_ROOT: '', HEP_DATA_ROOT: '', HARNESS_ASSET_ROOT: root, XDG_STATE_HOME: '',
    HARNESS_INSTANCE_STATE_ROOT: state, HEP_TEST_INSTANCE_REGISTRY: 'file',
    HEP_PYTHON: join(root, 'missing-python'), HARNESS_PYTHON: join(root, 'missing-python'),
  }
  const run = (options, entry = 'apps/cli/hep', extra = {}) => spawnSync(join(program, entry), ['instance', ...options],
    { cwd: root, env: { ...environment, ...extra }, encoding: 'utf8', timeout: 25_000 })
  const report = (options, entry, env) => {
    const result = run(options, entry, env)
    assert.equal(result.status, 0, result.error?.message ?? result.stderr)
    return JSON.parse(result.stdout)
  }
  const calls = () => readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  return { root, state, trace, saved, writeDocker, row, run, report, calls }
}

test('托管 ps 的公开入口独立于 Python，批量区分归属、旧实例和状态', t => {
  const fx = fixture(t)
  mkdirSync(join(fx.root, 'config'))
  writeFileSync(join(fx.root, 'config', 'deployment.yaml'), 'runtimeEnvironment: []\n')
  fx.saved('absent')
  fx.saved('broken', '{broken')
  fx.saved('completed', { profile: 'sdk', status: 'completed' })
  fx.saved('failed')
  fx.saved('foreign', { workspace_id: 'workspace-other' })
  fx.saved('pending-delete')
  fx.saved('running', { schema_version: '1.0', port: 12345, web_base_path: '/sample/', model_policy: { sha256: 'recorded-model' } })
  fx.saved('wrong-owner')
  fx.saved('wrong-root', '[]')
  writeFileSync(join(fx.state, '.deleting-pending-delete.json'), '{}')
  fx.writeDocker({
    ps: [fx.row('running', 'running'), fx.row('pending-delete', 'running'),
      fx.row('failed', 'exited', { Status: 'Exited (17) 1 second ago' }), fx.row('completed', 'exited'),
      fx.row('wrong-owner', 'running', { WorkingDir: '/different', ConfigFiles: '/different/compose.yaml' })],
    volume: [{ name: 'actual-home', project: 'dsh-dev-running', volume: 'dsh-dev-running-home' }],
  })
  const report = fx.report(['--repo=~/', 'ps', '-a'], 'packages/tooling/hep-deploy/platform-support/hep')
  assert.equal(report.schema_version, '1.0')
  assert.equal(report.unowned_record_count, 2)
  assert.deepEqual(report.instances.map(row => [row.name, row.state]), [
    ['absent', 'absent'], ['completed', 'completed'], ['failed', 'failed'], ['pending-delete', 'running'],
    ['running', 'running'], ['wrong-owner', 'unknown'],
  ])
  const running = report.instances.find(row => row.name === 'running')
  assert.equal(running.container_name, 'running-container')
  assert.equal(running.home_volume, 'actual-home')
  assert.equal(running.home_preserved, true)
  assert.equal(running.needs_migration, true)
  assert.equal(running.base_url, 'http://127.0.0.1:12345/sample/')
  assert.deepEqual(running.model_policy, { sha256: 'recorded-model' })
  assert.equal(running.asset_status.status, 'unknown')
  assert.equal(report.instances.find(row => row.name === 'pending-delete').asset_status, undefined)
  assert.equal(report.instances.find(row => row.name === 'wrong-owner').ps_query, 'unknown')
  assert.deepEqual(fx.calls().map(argv => argv[0]).sort(), ['inspect', 'ps', 'volume'])
  assert.deepEqual(fx.report(['ps']).instances.map(row => row.name), ['running'])
})

test('指定实例生命周期不扫描资产，损坏或缺失登记与 Docker 失败保持独立', t => {
  const fx = fixture(t)
  fx.saved('known', { asset_load: { digest: 'history', source_files: [{ path: 'legacy.txt' }] } })
  fx.saved('broken', 'false')
  fx.writeDocker({ ps: null, volume: null })
  const known = fx.report(['--repo', fx.root, 'ps', '--all', '--name', 'known', '--lifecycle-only'])
  assert.equal(known.instances.length, 1)
  assert.equal(known.instances[0].state, 'unknown')
  assert.equal(known.instances[0].home_preserved, null)
  assert.equal(known.instances[0].asset_status, undefined)
  assert.deepEqual(fx.report(['ps', '--all', '--name=missing']), { schema_version: '1.0', instances: [], unowned_record_count: 0 })
  assert.deepEqual(fx.report(['ps', '--name=broken']), { schema_version: '1.0', instances: [], unowned_record_count: 1 })
  assert.equal(fx.report(['ps', '--all', '--name=known']).instances[0].asset_status.loaded.digest, 'history')
  assert.equal(fx.report(['ps', '--all', '--name=known']).instances[0].asset_status.loaded.source_files, undefined)
})

test('生命周期状态覆盖旧退出与过渡状态', () => {
  for (const [State, ExitCode, expected] of [
    ['created', null, 'stopped'], ['running', 0, 'running'], ['exited', 0, 'stopped'], ['exited', 17, 'failed'],
    ['dead', 0, 'failed'], ['restarting', null, 'unknown'], ['paused', null, 'unknown'], ['removing', 0, 'unknown'],
    ['restarting', 1, 'unknown'], ['paused', 1, 'unknown'], ['removing', 1, 'unknown'],
    ['unexpected', 0, 'unknown'], ['', null, 'unknown'],
  ]) assert.equal(observedInstanceState([{ Service: 'dsh', State, ExitCode }]), expected)
  assert.equal(observedInstanceState([{ Service: 'home-init', State: 'exited' }]), 'absent')
})

test('托管 ps 批量核对真实工作树及固定 Git 装载，代次与源修改可区分', async t => {
  const fx = fixture(t)
  const business = join(fx.root, 'business')
  const agent = join(business, 'agents/neutral-agent')
  const workspace = join(agent, 'dsh-home')
  writeNativeHarnessFixture(business, agent, 'neutral-agent')
  mkdirSync(join(fx.root, 'config'), { recursive: true })
  writeFileSync(join(fx.root, 'config/repositories.json'), JSON.stringify({ repositories: [{ id: 'business-agents', path: business }] }))
  writeFileSync(join(business, 'manifest.yaml'), JSON.stringify({ schema_version: 1, agents: [
    { agent_id: 'neutral-agent', path: 'agents/neutral-agent', status: 'active', evaluation_path: 'agents/neutral-agent/evaluation.md' },
  ] }))
  writeFileSync(join(agent, 'evaluation.md'), '# 本地固定夹具\n')
  writeFileSync(join(workspace, 'AGENTS.md'), '原装载资产\n')
  const profile = join(workspace, 'profiles/web/package.json')
  const git = (...args) => {
    const output = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false', '-C', business, ...args],
      { encoding: 'utf8' })
    assert.equal(output.status, 0, output.stderr)
    return output.stdout.trim()
  }
  git('init', '-q'); git('add', '.'); git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Fixed source')
  const ref = 'git:' + git('rev-parse', 'HEAD')
  const { resolveSource } = await import('./source-contract.mts')
  const { sourceAssets } = await import('./instance-assets.ts')
  const source = 'business:neutral-agent'
  const buffer = '2020-01-01T00:00:00.000000000Z'
  for (const [name, pinned] of [['current', false], ['pinned', true], ['stale', false]]) {
    const contract = resolveSource(pinned ? source + '@' + ref.slice(4) : source, { repo: fx.root, sourceRef: pinned ? ref : undefined })
    contract.source_id = source
    const manifest = fx.saved(name, { source_id: source, ...(pinned ? { source_ref: ref } : {}),
      container_name: name + '-container', profile: 'web', target_preset: 'neutral-agent', session_preset: 'neutral-agent' })
    const loaded = sourceAssets(contract, manifest, join(fx.state, name))
    fx.saved(name, { ...manifest, asset_load: {
      verification: 'runtime-observer', ok: true, source_id: source, preset_id: 'neutral-agent', loaded_at: buffer, pid: 42,
      digest: loaded.digest, files_digest: loaded.digest, source_files: loaded.files, configuration_digest: loaded.configuration_digest,
      container_id: name + '-id', started_at: name === 'stale' ? 'previous-generation' : buffer,
    } })
  }
  fx.writeDocker({
    ps: ['current', 'pinned', 'stale'].map(name => fx.row(name, 'running')),
    inspect: ['current', 'pinned', 'stale'].map(name => ({ name: '/' + name + '-container', id: name + '-id', running: true, started_at: buffer })),
  })
  const status = rows => Object.fromEntries(rows.map(row => [row.name, row.asset_status?.status]))
  assert.deepEqual(status(fx.report(['ps', '--all', '--lifecycle-only']).instances), { current: undefined, pinned: undefined, stale: undefined })
  assert.equal(existsSync(join(fx.state, 'current/asset-file-cache.json')), false)
  const original = fx.report(['ps', '--all']).instances
  assert.deepEqual(status(original), { current: 'current', pinned: 'current', stale: 'unknown' })
  assert.equal(original[1].source_ref, ref)
  assert.equal(original[1].asset_status.loaded.source_files, undefined)
  writeFileSync(join(workspace, 'AGENTS.md'), '修改工作树\n')
  const after = fx.report(['ps', '--all']).instances
  assert.deepEqual(status(after), { current: 'pending_reload', pinned: 'current', stale: 'unknown' })
  assert.deepEqual(after[0].asset_status.changed_files, [{ path: '/var/lib/dsh/AGENTS.md', change: 'modified' }])
  writeFileSync(profile, '{')
  assert.deepEqual(status(fx.report(['ps', '--all']).instances), { current: 'unknown', pinned: 'current', stale: 'unknown' })
})

test('PG 生命周期按权威登记筛选并保留重绑资格，断连时不读取旧文件', t => {
  const fx = fixture(t)
  const service = join(fx.root, 'program')
  const archive = join(fx.root, 'fixture-postgres.json')
  const requests = join(fx.root, 'fixture-postgres.jsonl')
  const base = fx.saved('filesystem-only')
  installHistoricalInstanceIoFixture(service, `
import { appendFileSync, readFileSync } from 'node:fs'
const [operation, program, data, name] = process.argv.slice(2)
appendFileSync(${JSON.stringify(requests)}, JSON.stringify({ operation, program, data, name }) + '\\n')
const payload = JSON.parse(readFileSync(${JSON.stringify(archive)}, 'utf8'))
if (operation === 'authority') console.log('{"enabled":true}')
else if (!payload) { console.error('无法访问 PostgreSQL 实例登记'); process.exitCode = 1 }
else if (operation === 'read') console.log(JSON.stringify(payload.find(row => row.name === name) ?? null))
else console.log(JSON.stringify(payload))
`)
  writeFileSync(archive, JSON.stringify([{ ...base, name: 'pg-only', route_ready: true, business_control: { identity_mode: 'published' } }]))
  fx.writeDocker({ ps: [fx.row('pg-only', 'running'), fx.row('filesystem-only', 'running')] })
  const env = { HARNESS_PLATFORM_SERVICE_ROOT: service, HEP_TEST_INSTANCE_REGISTRY: '' }
  const status = fx.report(['ps', '--all', '--lifecycle-only'], 'apps/cli/hep', env)
  assert.equal(status.instances.length, 1)
  assert.equal(status.instances[0].name, 'pg-only')
  assert.equal(status.instances[0].provider_rebind_available, true)
  assert.equal(status.instances[0].asset_status, undefined)
  assert.equal(fx.report(['ps', '--all', '--name', 'pg-only'], 'apps/cli/hep', env).instances[0].provider_rebind_available, undefined)
  assert.deepEqual(readFileSync(requests, 'utf8').trim().split('\n').map(line => JSON.parse(line)), [
    { operation: 'authority', program: service, data: fx.root }, { operation: 'list', program: service, data: fx.root },
    { operation: 'authority', program: service, data: fx.root }, { operation: 'read', program: service, data: fx.root, name: 'pg-only' },
  ])
  const calls = fx.calls().length
  writeFileSync(archive, 'null')
  const disconnected = fx.run(['ps', '--all'], 'apps/cli/hep', env)
  assert.equal(disconnected.status, 1, disconnected.stderr)
  assert.match(disconnected.stderr, /无法访问 PostgreSQL 实例登记/)
  assert.equal(fx.calls().length, calls)

  const before = readFileSync(requests, 'utf8')
  writeFileSync(join(service, '.hep/state/installation.json'), '{}')
  rmSync(join(service, '.hep/state/config/hep-platform.env'))
  const missing = fx.run(['ps', '--all'], 'apps/cli/hep', env)
  assert.equal(missing.status, 1, missing.stderr)
  assert.match(missing.stderr, /当前安装缺少 PostgreSQL 平台配置文件/)
  assert.equal(readFileSync(requests, 'utf8'), before)
  assert.equal(fx.calls().length, calls)
})

test('当前安装从平台配置确定实例登记，缺少配置时在观察容器前拒绝', t => {
  const fx = fixture(t)
  const service = join(fx.root, 'program')
  const trace = join(fx.root, 'registry-requests.jsonl')
  const row = { ...fx.saved('filesystem-only'), name: 'pg-only' }
  installInstanceIoFixture(service, true)
  writeFileSync(join(service, '.hep/state/installation.json'), '{}')
  const config = join(service, '.hep/state/config/hep-platform.env')
  const url = join(service, '.hep/state/config/database-url')
  writeFileSync(url, 'postgres://fixture@127.0.0.1:1/fixture\n', { mode: 0o600 })
  writeFileSync(config, [
    'HEP_INSTANCE_PG_ENABLED=true', 'HEP_BUSINESS_CONTROL_PG_ENABLED=true', 'HEP_EVALUATION_PG_ENABLED=true',
    'HEP_DATABASE_URL_FILE=' + url, '',
  ].join('\n'))
  writeFileSync(join(service, 'apps/cli/instance-io.mts'), `
import assert from 'node:assert/strict'
import { appendFileSync } from 'node:fs'
const [operation, program, data] = process.argv.slice(2)
appendFileSync(${JSON.stringify(trace)}, JSON.stringify({ operation, program, data }) + '\\n')
assert.equal(operation, 'list')
console.log(JSON.stringify(${JSON.stringify([row])}))
`)
  fx.writeDocker({ ps: [fx.row('pg-only', 'running'), fx.row('filesystem-only', 'running')] })
  const environment = { HARNESS_PLATFORM_SERVICE_ROOT: service, HEP_TEST_INSTANCE_REGISTRY: '' }
  const options = ['ps', '--all', '--lifecycle-only']
  const report = fx.report(options, 'apps/cli/hep', environment)
  assert.deepEqual(report.instances.map(item => item.name), ['pg-only'])
  const requests = readFileSync(trace, 'utf8')
  const calls = fx.calls().length
  assert.deepEqual(JSON.parse(requests), { operation: 'list', program: service, data: fx.root })

  rmSync(config)
  const missing = fx.run(options, 'apps/cli/hep', environment)
  assert.equal(missing.status, 1, missing.stderr)
  assert.match(missing.stderr, /当前安装缺少 PostgreSQL 平台配置文件/)
  assert.equal(readFileSync(trace, 'utf8'), requests)
  assert.equal(fx.calls().length, calls)
})
