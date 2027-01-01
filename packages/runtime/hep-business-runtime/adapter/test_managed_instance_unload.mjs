import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { dockerCommands, startupDescriptor } from './fixtures/managed-instance.mts'

const tool = fileURLToPath(new URL('./managed-instance-unload.mts', import.meta.url))
const name = 'zz-test-unload', workspace = 'workspace-unload-test', project = `hep-${workspace}-${name}`

function fixture(t, behavior = {}) {
  const root = mkdtempSync(join(tmpdir(), 'hep-startup-unload-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const dataRoot = join(root, 'data'), target = join(dataRoot, '.hep/state/instances', name), bin = join(root, 'bin')
  const compose = join(target, 'compose.yaml'), record = join(target, 'instance.json'), home = join(target, 'dsh-home/session.jsonl')
  const state = join(root, 'state.json'), log = join(root, 'docker.jsonl')
  mkdirSync(bin)
  mkdirSync(dirname(home), { recursive: true })
  writeFileSync(home, '原生 HOME 保留\n')
  writeFileSync(compose, '{}\n')
  writeFileSync(join(dataRoot, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: workspace }))
  const expected = { name, project, workspace_id: workspace, asset_root: dataRoot, source_id: 'business:neutral-fixture', instance_id: 'f'.repeat(32) }
  writeFileSync(record, JSON.stringify({ ...expected, ...(behavior.named ? { project_workspace_host: join(target, 'project-workspace') }
    : { home_directory: dirname(home) }) }))
  writeFileSync(state, JSON.stringify({ running: true, ...behavior }))
  writeFileSync(join(bin, 'docker'), `#!${process.execPath}
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
const state = ${JSON.stringify(state)}, args=process.argv.slice(2), data=JSON.parse(readFileSync(state,'utf8'))
appendFileSync(${JSON.stringify(log)},JSON.stringify(args)+'\\n')
if (args[0] === 'ps') {
  if (data.unknown && !data.running) process.exit(23)
  if (data.running) console.log(JSON.stringify({ID:'a'.repeat(64),State:'running',Name:'owned',Status:'running',Service:'dsh',
    ConfigFiles:data.foreign?'/unowned/compose.yaml':${JSON.stringify(compose)},WorkingDir:${JSON.stringify(target)}}))
} else if (args[0] === 'compose' && args.includes('down') && args.includes('--remove-orphans')) {
  if (args.includes('--volumes') || args.includes('-v')) process.exit(97)
  if (data.downFails) { console.error('fixture down failure'); process.exit(24) }
  if (!data.stillRunning) {data.running = false; writeFileSync(state,JSON.stringify(data))}
} else if (args[0] === 'volume' && args[1] === 'ls') process.exit(0)
else process.exit(98)
`, { mode: 0o755 })
  const env = { PATH: bin + ':' + process.env.PATH, HOME: root, HARNESS_PLATFORM_SERVICE_ROOT: root,
    DOCKER_HOST: 'unix://' + join(root, 'no-docker.sock') }
  const call = (lock, confirmation = expected) => {
    const result = spawnSync(process.execPath, [tool], { input: JSON.stringify({ name, dataRoot, descriptor: 3, expected: confirmation }),
      env, stdio: ['pipe', 'pipe', 'pipe', lock], encoding: 'utf8', timeout: 12_000 })
    if (result.error) throw result.error
    return { ...result, value: result.stdout.trim() ? JSON.parse(result.stdout) : undefined }
  }
  return { home, record, expected, call, calls: () => dockerCommands(log) }
}

test('托管重建以继承的宿主锁卸载已登记容器，保留登记、原 HOME 及其他资源', async t => {
  const f = fixture(t), lock = await startupDescriptor(t), original = readFileSync(f.record)
  const changed = f.call(lock, { ...f.expected, instance_id: 'e'.repeat(32) })
  assert.equal(changed.status, 1)
  assert.match(changed.stderr, /实例登记已变化/)
  assert.equal(changed.stdout, '')
  const generation = f.call(lock, { ...f.expected, generation: '2'.repeat(32) })
  assert.equal(generation.status, 1)
  assert.match(generation.stderr, /^DSH_INSTANCE_UNLOAD_ERROR:实例登记已变化/m)
  assert.equal(generation.stdout, '')
  assert.deepEqual(f.calls(), [])
  const complete = f.call(lock, { ...f.expected, source_ref: null, generation: null })
  assert.equal(complete.status, 0, complete.stderr)
  assert.deepEqual(complete.value, { name, project, home_volume: null, home_preserved: true, containers: [], stopped: true, containers_removed: true })
  assert.deepEqual(readFileSync(f.record), original)
  assert.equal(readFileSync(f.home, 'utf8'), '原生 HOME 保留\n')
  assert.deepEqual(f.calls().map(([command]) => command), ['ps', 'compose', 'ps'])
})

test('外部容器、卸载失败及无法观察不会伪造重建前的停止回执', async t => {
  const lock = await startupDescriptor(t)
  for (const [status, diagnosis] of [[{ foreign: true }, /不属于当前实例登记/], [{ downFails: true }, /docker compose down 退出码 24/],
    [{ stillRunning: true }, /容器仍在运行/], [{ unknown: true }, /"stopped":"unknown"/]]) {
    const f = fixture(t, status)
    const result = f.call(lock)
    assert.equal(result.status, 1)
    assert.match(result.stderr, diagnosis)
    assert.equal(result.stdout, '')
    if (status.foreign) assert.ok(!f.calls().some(([command]) => command === 'compose'))
    assert.equal(readFileSync(f.home, 'utf8'), '原生 HOME 保留\n')
  }
  const named = fixture(t, { named: true })
  const result = named.call(lock)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.value.home_volume, project + '-home')
  assert.equal(result.value.home_preserved, false)
})
