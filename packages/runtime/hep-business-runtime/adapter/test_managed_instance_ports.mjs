import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { tcpPortAvailable } from './tcp-port-probe.mts'

const tool = fileURLToPath(new URL('./managed-instance-ports.mts', import.meta.url))

function fixture(t, [start, end] = [18500, 28999]) {
  const root = mkdtempSync(join(tmpdir(), 'hep-instance-port-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const bin = join(root, 'bin'), dataRoot = join(root, 'data'), authority = join(root, 'program')
  const state = join(root, 'docker.json'), envPath = join(authority, '.hep/state/config/hep-platform.env')
  const write = (path, value) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, value) }
  const configure = (pg = false) => write(envPath, `HEP_INSTANCE_PG_ENABLED=${pg}\nHEP_INSTANCE_PORT_RANGE=${start}-${end}\n`)
  configure()
  write(join(authority, 'packages/tooling/hep-deploy/platform-support/store/instance-io-cli.mts'), `if (process.argv[2] === 'authority') console.log('{"enabled":false}'); else process.exitCode = 1`)
  write(join(dataRoot, 'workspace.json'), '{"schemaVersion":1,"id":"workspace-port-test"}')
  write(state, '{"rows":[]}')
  write(join(bin, 'docker'), `#!${process.execPath}
import { readFileSync } from 'node:fs'
const { rows, unknown } = JSON.parse(readFileSync(${JSON.stringify(state)}, 'utf8'))
const args = process.argv.slice(2)
if (args[0] === 'volume' && args[1] === 'ls') process.exit(0)
if (args[0] === 'ps' && args[1] === '--all') {
  if (unknown) { console.log('daemon unavailable'); process.exit(1) }
  for (const row of rows) console.log(JSON.stringify(row))
} else if (args[0] === 'inspect') {
  for (const row of rows.filter(row=>args.includes(row.ID))) console.log(JSON.stringify({name:'/'+row.Name,id:row.ID,port_bindings:row.port_bindings}))
} else process.exit(96)
`)
  chmodSync(join(bin, 'docker'), 0o755)
  const record = (name, port, extra = {}) => write(join(dataRoot, '.hep/state/instances', name, 'instance.json'), JSON.stringify({
    name, source_id: 'business:neutral-fixture', asset_root: dataRoot, port, ...extra,
  }))
  const call = (action, args) => {
    const result = spawnSync(process.execPath, [tool], { input: JSON.stringify({ action, dataRoot, ...args }), encoding: 'utf8', timeout: 10_000,
      env: { PATH: bin + ':' + process.env.PATH, HOME: root, HARNESS_PLATFORM_SERVICE_ROOT: authority, DOCKER_HOST: 'unix://' + join(root, 'no-docker.sock') } })
    if (result.error) throw result.error
    return { ...result, value: result.stdout.trim() ? JSON.parse(result.stdout) : undefined }
  }
  const pg = (records, failed = false) => {
    configure(true)
    write(join(authority, 'packages/tooling/hep-deploy/platform-support/store/instance-io-cli.mts'), `const [operation] = process.argv.slice(2)
if (operation === 'authority') console.log('{"enabled":true}')
else if (operation === 'list' && !${JSON.stringify(failed)}) console.log(${JSON.stringify(JSON.stringify(records))})
else { console.error('测试 PostgreSQL 登记不可用'); process.exitCode = 1 }
`)
  }
  return { root, dataRoot, record, call, pg, observe: (rows, unknown) => write(state, JSON.stringify({ rows, unknown })) }
}

function binding(name, root, port, overrides = {}) {
  const directory = join(root, '.hep/state/instances', name)
  return { ID: String(port).padStart(64, '0'), Name: name, Service: 'dsh', Project: 'dsh-dev-' + name, State: 'exited',
    ConfigFiles: join(directory, 'compose.yaml'), WorkingDir: directory, port_bindings: { '3000/tcp': [{ HostPort: String(port) }] }, ...overrides }
}

test('Docker 和本地登记保留已停止与外部实例端口，仅归属可信的同名项目允许复用', t => {
  const f = fixture(t)
  const name = 'same-name', other = join(f.root, 'other')
  f.record(name, 18500)
  f.record('local-stopped', 18503)
  const ours = binding(name, f.dataRoot, 18500)
  const foreign = binding(name, other, 18501, { Name: 'hep-other-workspace-same-name-dsh' })
  f.observe([ours, foreign, binding('running', other, 18502, { State: 'running' })])
  assert.deepEqual(f.call('reserved', { name }).value, [18501, 18502, 18503])
  const moved = { ...ours, WorkingDir: other }
  f.observe([moved, foreign])
  assert.deepEqual(f.call('reserved', { name }).value, [18500, 18501, 18503])
  f.record(name, 18500, { asset_root: null })
  f.observe([ours])
  assert.deepEqual(f.call('reserved', { name }).value, [18500, 18503])
})

test('保护独立实例与任意宿主地址的 TCP 端口，跳过 UDP 等无效状态', t => {
  const f = fixture(t), other = join(f.root, 'other')
  f.observe([binding('standalone', other, 18500, { Project: 'hep-agent-independent' }),
    binding('mixed', other, 0, { port_bindings: {
      '3000/tcp': [{ HostIp: '', HostPort: '18501' }, { HostIp: '::', HostPort: '18502' }, { HostPort: '0' },
        { HostPort: '65536' }, { HostPort: 18503 }, { HostPort: 'invalid' }, null],
      '3000/udp': [{ HostPort: '18503' }], invalid: [{ HostPort: '18504' }], '123/tcp': null,
    } }), binding('other-service', other, 18505, { Service: 'redis' })])
  assert.deepEqual(f.call('reserved', { name: 'new-instance' }).value, [18500, 18501, 18502])
})

test('Docker 观察不可用时保留本地端口，PG 权威失败时停止且不回退旧文件', t => {
  const f = fixture(t)
  f.record('legacy', 18500)
  f.observe([], true)
  assert.deepEqual(f.call('reserved', { name: 'new-instance' }).value, [18500])
  f.pg([{ name: 'registered', port: 18501 }])
  assert.deepEqual(f.call('reserved', { name: 'new-instance' }).value, [18501])
  f.pg([], true)
  const result = f.call('reserved', { name: 'new-instance' })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /测试 PostgreSQL 登记不可用/)
  assert.equal(result.stdout, '')
})

async function temporaryPortRange() {
  for (let attempt = 0; attempt < 8; attempt++) {
    const listener = createServer()
    listener.listen(0, '127.0.0.2')
    await once(listener, 'listening')
    const port = listener.address().port
    if (await tcpPortAvailable(port + 2, '0.0.0.0') && await tcpPortAvailable(port + 3, '0.0.0.0')) return { listener, port }
    listener.close()
    await once(listener, 'close')
  }
  throw new Error('无法为夹具分配与测试监听相邻的临时端口')
}

test('实际内核探测遵守不同 IPv4 绑定范围和托管端口保留顺序', async t => {
  const { listener, port: occupied } = await temporaryPortRange()
  t.after(() => { if (listener.listening) listener.close() })
  assert.equal(await tcpPortAvailable(occupied, '127.0.0.1'), true)
  assert.equal(await tcpPortAvailable(occupied, '0.0.0.0'), false)
  const f = fixture(t, [occupied, occupied + 3])
  f.record('other-stopped', occupied + 1)
  assert.equal(f.call('busy', { port: occupied }).value, true)
  assert.equal(f.call('choose', { name: 'new-instance', attempted: [occupied + 2] }).value, occupied + 3)
  const exhausted = f.call('choose', { name: 'new-instance', attempted: [occupied + 2, occupied + 3] })
  assert.equal(exhausted.status, 1)
  assert.match(exhausted.stderr, /没有可用 TCP 端口/)
  listener.close()
  await once(listener, 'close')
  assert.equal(f.call('busy', { port: occupied }).value, false)
  assert.equal(f.call('busy', { port: 65536 }).status, 1)
})
