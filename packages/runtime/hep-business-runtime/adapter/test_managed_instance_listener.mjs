import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const tool = new URL('./managed-instance-listener.mts', import.meta.url), name = 'zz-test-listener'
const image = 'sha256:' + '1'.repeat(64), container = 'a'.repeat(64), workspace = 'workspace-listener-test'

function fixture(t, behavior = {}) {
  const root = mkdtempSync(join(tmpdir(), 'hep-launch-listener-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const bin = join(root, 'bin'), dataRoot = join(root, 'data'), authority = join(root, 'program')
  const directory = join(dataRoot, '.hep/state/instances', name), state = join(root, 'state.json'), log = join(root, 'docker.jsonl')
  const file = join(directory, 'compose.yaml'), manifest = { name, asset_root: dataRoot, source_id: 'business:neutral-fixture',
    project: `hep-${workspace}-${name}`, workspace_id: workspace, image_id: image }
  mkdirSync(bin)
  mkdirSync(directory, { recursive: true })
  mkdirSync(join(authority, 'config'), { recursive: true })
  writeFileSync(join(authority, '.hep/state/config/hep-platform.env'), 'HEP_INSTANCE_PG_ENABLED=false\n')
  writeFileSync(join(dataRoot, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: workspace }))
  writeFileSync(join(directory, 'instance.json'), JSON.stringify(manifest))
  writeFileSync(file, '{}\n')
  writeFileSync(state, JSON.stringify({ running: true, ...behavior }))
  writeFileSync(join(bin, 'docker'), `#!${process.execPath}
import { spawnSync } from 'node:child_process'
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
const state = ${JSON.stringify(state)}, id = ${JSON.stringify(container)}, image = ${JSON.stringify(image)}, args = process.argv.slice(2)
const data = JSON.parse(readFileSync(state, 'utf8'))
appendFileSync(${JSON.stringify(log)}, JSON.stringify(args.slice(0, 2)) + '\\n')
if (args[0] === 'ps') {
  if (data.wait) await new Promise(resolve => setTimeout(resolve, 10_000))
  if (data.failed) process.exit(31)
  if (data.running || args.includes('-a')) console.log(JSON.stringify({ID:id,State:data.running?'running':'exited',Name:'fixture',Service:'dsh',Status:'fixture',
    ConfigFiles:data.foreign?'/wrong/compose.yaml':${JSON.stringify(file)},WorkingDir:${JSON.stringify(dirname(file))}}))
} else if (args[0] === 'inspect' && args[1] === id) {
  console.log(JSON.stringify([{ Id:id, Image:data.wrongImage ? 'sha256:'+'2'.repeat(64) : image,
    State:{Running:data.running,StartedAt:data.start || '2026-12-09T00:00:01Z'} }]))
} else if (args[0] === 'exec' && args[1] === id) {
  if (data.foreignSocket) process.exit(1)
  const probe = spawnSync(process.execPath, args.slice(3), { encoding:'utf8' })
  if (data.exitAfterProbe) { data.running=false; writeFileSync(state,JSON.stringify(data)) }
  if (data.changedAfterProbe) { data.start='2026-12-09T00:00:02Z'; writeFileSync(state,JSON.stringify(data)) }
  process.exit(probe.status ?? 1)
} else process.exit(99)
`, { mode: 0o755 })
  const run = (args, input) => spawnSync(process.execPath, args, { input: JSON.stringify(input), encoding: 'utf8', timeout: 7_000,
    env: { PATH: bin + ':' + process.env.PATH, HOME: root, HARNESS_PLATFORM_SERVICE_ROOT: authority, HEP_TEST_INSTANCE_REGISTRY: 'file',
      DOCKER_HOST: 'unix://' + join(root, 'no-docker.sock') } })
  return {
    call: (action, port) => run([fileURLToPath(tool)], { dataRoot, name, action, port }),
    bounded: (action, port, timeout) => run(['--input-type=module', '-e', `
import { readFileSync } from 'node:fs'
import { waitForManagedInstanceListener, waitForManagedInstanceService } from ${JSON.stringify(tool.href)}
const { target, action, port, timeout } = JSON.parse(readFileSync(0,'utf8'))
const signal = new AbortController().signal
try { console.log(JSON.stringify(action === 'service' ? await waitForManagedInstanceService(target, signal, timeout)
  : Boolean(await waitForManagedInstanceListener(target, port, '', signal, timeout)))) }
catch { console.log('false') }
`], { target: { directory, file, name, dataRoot, project: manifest.project, manifest, legacyRoots: [] }, action, port, timeout }),
    calls: () => readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse),
  }
}

test('普通启动的服务和监听回执观察实际归属、不可变镜像和有效 socket', async t => {
  const server = createServer(); server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const f = fixture(t)
  const ready = f.call('service')
  assert.equal(ready.status, 0, ready.stderr)
  assert.deepEqual(JSON.parse(ready.stdout), [{ id: container, state: 'running', status: 'fixture', name: 'fixture', service: 'dsh', exit_code: null }])
  const owned = f.call('listener', server.address().port)
  assert.equal(owned.status, 0, owned.stderr)
  assert.equal(owned.stdout, 'true\n')
  assert.deepEqual(f.calls().map(([command]) => command), ['ps', 'ps', 'inspect', 'exec', 'ps', 'inspect'])
})

test('实例退出、换代或镜像变化时拒绝交付本次监听', async t => {
  const server = createServer(); server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  for (const state of [{ exitAfterProbe: true }, { changedAfterProbe: true }, { wrongImage: true }, { foreign: true }]) {
    const f = fixture(t, state)
    const result = f.call('listener', server.address().port)
    assert.equal(result.status, 1)
    assert.equal(result.stdout, '')
    if (state.wrongImage || state.foreign) assert.ok(!f.calls().some(([command]) => command === 'exec'))
  }
})

test('服务请求超时保留未知状态，未拥有端口的容器无法借用同宿主监听', async t => {
  const server = createServer(); server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const stuck = fixture(t, { wait: true })
  const started = performance.now(), deadline = stuck.bounded('service', undefined, 1_500)
  assert.equal(deadline.status, 0, deadline.stderr)
  assert.equal(deadline.stdout, 'null\n')
  assert.ok(performance.now() - started < 7_000)
  assert.equal(stuck.calls().length, 1)
  const wrong = fixture(t, { foreignSocket: true })
  const listener = wrong.bounded('listener', server.address().port, 2_000)
  assert.equal(listener.status, 0, listener.stderr)
  assert.equal(listener.stdout, 'false\n')
  assert.ok(wrong.calls().some(([cmd]) => cmd === 'exec'))
})
