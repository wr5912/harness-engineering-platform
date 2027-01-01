import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { createBusinessRepository, isolateBusinessEnvironment } from '../../../../tests/support/business-workspace.mjs'
import { dockerCommands, startupDescriptor } from './fixtures/managed-instance.mts'
import { switchedSource } from './managed-instance-switch-input.mts'

isolateBusinessEnvironment(test)

const name = 'zz-test-load-receipt', workspace = 'workspace-load-receipt'
const image = 'sha256:' + 'e'.repeat(64), container = 'c'.repeat(64), startedAt = '2026-12-09T00:00:01Z'
const script = fileURLToPath(new URL('./managed-instance-load-receipt.mts', import.meta.url))
const start = fileURLToPath(new URL('./managed-instance-start.mts', import.meta.url))
const json = path => JSON.parse(readFileSync(path, 'utf8'))

function writeFixtureDocker(bin, { state, log, expected, compose, target }) {
  writeFileSync(join(bin, 'docker'), `#!${process.execPath}
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
const args = process.argv.slice(2), path = ${JSON.stringify(state)}, data = JSON.parse(readFileSync(path, 'utf8'))
const id = data.id || ${JSON.stringify(container)}, started = data.startedAt || ${JSON.stringify(startedAt)}, expected = ${JSON.stringify(expected)}
appendFileSync(${JSON.stringify(log)},JSON.stringify(args)+'\\n')
if (args[0] === 'ps') {
  const states = args.some(value => value.includes('.State'))
  if (data.psFailed && states) process.exit(26)
  if (!data.stopped && (!data.emptyBeforeUp || data.started)) console.log(JSON.stringify({ID:id,State:'running',Name:'fixture',Status:'running',Service:'dsh',
    ConfigFiles:data.foreign?'/not-owned/compose.yaml':${JSON.stringify(compose)},WorkingDir:${JSON.stringify(target)}}))
} else if (args[0] === 'compose') {
  if (args.includes('config')) process.exit(data.configFailed ? 17 : 0)
  if (args.includes('up') && args.includes('--no-build')) {
    if (data.upFailed) process.exit(18)
    writeFileSync(path, JSON.stringify({ ...data, started: true, stopped: false }))
    process.exit(0)
  }
  if (args.includes('down') && args.includes('--remove-orphans') && !args.includes('--volumes')) {
    writeFileSync(path,JSON.stringify({...data,stopped:true}));process.exit(0)
  }
  process.exit(90)
}
else if (args[0] === 'inspect' && args[1] === id) {
  console.log(JSON.stringify([{Id:id,Image:data.image || ${JSON.stringify(image)},State:{Running:!data.noListener,StartedAt:data.replaced||started}}]))
} else if (args[0] === 'exec' && args[1] === id && args[2] === 'node') {
  process.exit(data.listenerBlocked ? 6 : 0)
} else if (args[0] === 'exec' && args[1] === id && args[2] === 'cat') {
  const { nonce, source_id, digest, preset_id, files } = JSON.parse(readFileSync(expected, 'utf8'))
  if (data.rotate) writeFileSync(path,JSON.stringify({...data,replaced:'another-generation'}))
  if (data.required || data.localFailure) console.log(JSON.stringify({ok:false,nonce,required_plugin_failed:Boolean(data.required),
    error:data.required?'fixture required plugin':"EACCES: permission denied, open '/opt/harness-config/sites.json'"}))
  else console.log(JSON.stringify({nonce,source_id,digest,preset_id,ok:true,pid:42,loaded_at:data.loadedAt || started,
    files_digest:data.invalidFiles?'invalid':'sha256:'+createHash('sha256').update(JSON.stringify(files)).digest('hex')}))
} else process.exit(91)
`, { mode: 0o755 })
}

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'hep-startup-asset-receipt-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const dataRoot = join(root, 'data'), bin = join(root, 'bin'), target = join(dataRoot, '.hep/state/instances', name)
  const { agent, source } = createBusinessRepository(dataRoot, { id: name })
  const state = join(root, 'state.json'), log = join(root, 'docker.jsonl')
  const home = join(target, 'dsh-home/session.jsonl'), expected = join(target, 'dsh-home/profiles/web/asset-load/expected.json')
  const registration = join(target, 'instance.json'), compose = join(target, 'compose.yaml')
  mkdirSync(bin)
  mkdirSync(dirname(home), { recursive: true })
  writeFileSync(home, '保留既有会话\n')
  writeFileSync(compose, '{}\n')
  writeFileSync(join(dataRoot, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: workspace }))
  const manifest = { name, asset_root: dataRoot, source_id: source, agent_id: name, profile: 'web', mode: 'verification',
    session_preset: name, target_preset: name, image_id: image, project: `hep-${workspace}-${name}`, workspace_id: workspace,
    container_name: `hep-${workspace}-${name}-dsh`, workspace_path: '/work/harness/workspace', web_base_path: '/assistant/',
    asset_load: { nonce: 'previous-process' }, port: 31897, home_directory: dirname(home) }
  const contract = switchedSource(dataRoot, manifest)
  writeFileSync(registration, JSON.stringify({ ...manifest, harness_schema_version: contract.harness_schema_version,
    native_home: contract.native_home, mounts: { workspace: contract.workspace, presets: contract.presets, managed: contract.managed } }))
  writeFileSync(state, '{}')
  writeFixtureDocker(bin, { state, log, expected, compose, target })
  const env = { PATH: bin + ':' + process.env.PATH, HOME: root, HARNESS_PLATFORM_SERVICE_ROOT: root,
    DOCKER_HOST: 'unix://' + join(root, 'no-docker.sock') }
  const invoke = (action, expectation) => {
    const request = action === 'reattach' ? { action, name, dataRoot } : { action, name, dataRoot, contract, expectation }
    const result = spawnSync(process.execPath, [script], { input: JSON.stringify(request), encoding: 'utf8',
      env, timeout: 18_000 })
    if (result.error) throw result.error
    return { ...result, value: result.stdout.trim() && JSON.parse(result.stdout) }
  }
  const request = (overrides = {}) => ({
    name, dataRoot, directory: target, project: manifest.project, port: manifest.port, descriptor: 3,
    compose: { mode: 'verification', resolvedEnvironment: true,
      contract: { ...contract, image: { local_image_tag: 'fixture:current' }, preset_id: name, reload_manifest: { home_directory: dirname(home) } } },
    assetContract: contract, identity: { image_id: image }, progress: true, ...overrides,
  })
  const launch = (lock, overrides) => {
    const result = spawnSync(process.execPath, [start], { input: JSON.stringify(request(overrides)), stdio: ['pipe', 'pipe', 'pipe', lock],
      encoding: 'utf8', env, timeout: 18_000 })
    if (result.error) throw result.error
    return { ...result, value: result.stdout.trim() && JSON.parse(result.stdout) }
  }
  const launchPending = (lock, overrides) => {
    const child = spawn(process.execPath, [start], { stdio: ['pipe', 'pipe', 'pipe', lock], env })
    child.stdin.end(JSON.stringify(request(overrides)))
    return child
  }
  return { agent, home, expected, registration, invoke, launch, launchPending, setScenario: value => writeFileSync(state, JSON.stringify(value)),
    calls: () => dockerCommands(log) }
}

test('启动和重载共用资产预期原子写入、代次绑定与真实来源重读', t => {
  const f = fixture(t)
  const prepare = () => {
    const result = f.invoke('prepare')
    assert.equal(result.status, 0, result.stderr)
    return result.value
  }
  const previous = prepare(), current = prepare()
  assert.notEqual(previous.nonce, current.nonce)
  assert.deepEqual(json(f.expected), current)
  assert.equal(statSync(f.expected).mode & 0o777, 0o644)
  assert.equal(statSync(dirname(f.expected)).mode & 0o777, 0o755)
  const verified = f.invoke('verify', current)
  assert.equal(verified.status, 0, verified.stderr)
  assert.equal(verified.value.status, 'current')
  assert.equal(verified.value.loaded.container_id, container)
  assert.equal(verified.value.loaded.started_at, startedAt)
  assert.equal(verified.value.loaded.nonce, current.nonce)
  assert.equal(verified.value.loaded.verification, 'runtime-observer')
  assert.deepEqual(verified.value.loaded.source_files, current.source_files)
  assert.equal(verified.value.loaded.configuration_digest, current.configuration_digest)
  assert.deepEqual(json(f.registration).asset_load, verified.value.loaded)
  writeFileSync(join(f.agent, 'dsh-home/AGENTS.md'), '新版来源已准备，原运行代次仍保留\n')
  const drifted = f.invoke('verify', current)
  assert.equal(drifted.status, 0, drifted.stderr)
  assert.equal(drifted.value.status, 'pending_reload')
  assert.notEqual(drifted.value.current_digest, drifted.value.loaded.digest)
  assert.equal(readFileSync(f.home, 'utf8'), '保留既有会话\n')
})

const replacement = { id: 'd'.repeat(64), startedAt: '2026-12-09T00:02:00Z', loadedAt: '2026-12-09T00:02:03Z' }

function verifiedFixture(t) {
  const f = fixture(t)
  const prepared = f.invoke('prepare')
  assert.equal(prepared.status, 0, prepared.stderr)
  const verified = f.invoke('verify', prepared.value)
  assert.equal(verified.status, 0, verified.stderr)
  assert.equal(verified.value.loaded.container_id, container)
  f.setScenario(replacement)
  return f
}

test('重挂后从原预期和新容器观测重建装载回执，保留既有会话', t => {
  const f = verifiedFixture(t)
  const expected = readFileSync(f.expected)
  const before = json(f.registration).asset_load
  const result = f.invoke('reattach')
  assert.equal(result.status, 0, result.stderr)
  const current = json(f.registration)
  assert.equal(result.value.status, 'current')
  assert.deepEqual(result.value.loaded, current.asset_load)
  assert.deepEqual(current.asset_load, { ...before, container_id: replacement.id, started_at: replacement.startedAt,
    loaded_at: replacement.loadedAt })
  assert.equal(current.asset_reload_attempt.status, 'verified')
  assert.equal(current.asset_reload_attempt.at, replacement.loadedAt)
  assert.ok(f.calls().some(args => args[0] === 'exec' && args[1] === replacement.id && args[2] === 'cat'))
  assert.deepEqual(readFileSync(f.expected), expected)
  assert.equal(readFileSync(f.home, 'utf8'), '保留既有会话\n')
})

test('重挂拒绝与原装载回执不符的预期，保留原登记', t => {
  const f = verifiedFixture(t)
  const expected = json(f.expected), original = readFileSync(f.registration)
  for (const key of ['nonce', 'source_id', 'preset_id', 'digest', 'configuration_digest', 'files']) {
    const next = key === 'files' ? [] : 'changed-' + expected[key]
    assert.notDeepEqual(next, expected[key])
    writeFileSync(f.expected, JSON.stringify({ ...expected, [key]: next }))
    const result = f.invoke('reattach')
    assert.equal(result.status, 1, key)
    assert.match(result.stderr, /DSH_ASSET_LOAD_ERROR:/)
    assert.doesNotMatch(result.stderr, /检查参数无效/)
    assert.deepEqual(readFileSync(f.registration), original)
  }
  assert.ok(!f.calls().some(args => args[0] === 'exec' && args[1] === replacement.id))
})

test('重挂拒绝旧代次的装载时间及错误镜像', t => {
  const f = verifiedFixture(t), original = readFileSync(f.registration)
  for (const drift of [{ loadedAt: startedAt }, { image: 'sha256:' + 'b'.repeat(64) }]) {
    f.setScenario({ ...replacement, ...drift })
    const result = f.invoke('reattach')
    assert.equal(result.status, 1)
    assert.match(result.stderr, /DSH_ASSET_LOAD_ERROR:/)
    assert.doesNotMatch(result.stderr, /检查参数无效/)
    assert.deepEqual(readFileSync(f.registration), original)
  }
})

test('重挂跳过没有已核验装载回执的旧实例', t => {
  const f = fixture(t), original = readFileSync(f.registration)
  const result = f.invoke('reattach')
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(result.value, { status: 'unverified' })
  assert.deepEqual(readFileSync(f.registration), original)
  assert.ok(!f.calls().some(args => args[0] === 'exec'))
})

test('必要插件失败、回执内容无效与代次变化不覆盖之前的装载回执', t => {
  const f = fixture(t)
  const result = f.invoke('prepare')
  assert.equal(result.status, 0, result.stderr)
  const original = readFileSync(f.registration)
  for (const [state, message] of [[{ required: true }, /DSH_ASSET_REQUIRED_PLUGIN:目标实例本地资产装载失败/],
    [{ localFailure: true }, /DSH_ASSET_LOAD_ERROR:.*EACCES.*\/opt\/harness-config\/sites\.json/],
    [{ invalidFiles: true }, /DSH_ASSET_LOAD_ERROR:目标实例加载回执不完整/],
    [{ rotate: true }, /DSH_ASSET_LOAD_ERROR:实际加载回执属于前一运行代次/]]) {
    f.setScenario(state)
    const rejected = f.invoke('verify', result.value)
    assert.equal(rejected.status, 1)
    assert.match(rejected.stderr, message)
    assert.equal(rejected.stdout, '')
    assert.deepEqual(readFileSync(f.registration), original)
  }
})

test('托管启动读已登记的容器，顺序确认配置、启动、就绪、监听和资产', async t => {
  const f = fixture(t), lock = await startupDescriptor(t)
  const result = f.launch(lock, { replaced: { stop: { stopped: true } } })
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(result.stderr.split('\n').filter(line => line.startsWith('dsh-dev startup stage:')), [
    'dsh-dev startup stage: compose-up', 'dsh-dev startup stage: service-readiness',
    'dsh-dev startup stage: listener-verify', 'dsh-dev startup stage: asset-verification'])
  assert.equal(result.value.dsh_running, true)
  assert.equal(result.value.listener_verified, true)
  assert.equal(result.value.base_url, 'http://127.0.0.1:31897/assistant/')
  assert.equal(result.value.session_preset, name)
  assert.deepEqual(result.value.replaced, { stop: { stopped: true } })
  assert.deepEqual(result.value.asset_status.loaded, json(f.registration).asset_load)
  assert.deepEqual(f.calls().filter(args => args[0] === 'compose').map(args => args.slice(9)), [
    ['config', '--quiet'], ['up', '-d', '--no-build', 'dsh']])
  assert.equal(readFileSync(f.home, 'utf8'), '保留既有会话\n')
})

test('启动只对本次必要插件失败执行一次补偿，未知回执保留服务和旧加载记录', async t => {
  const lock = await startupDescriptor(t)
  for (const [behavior, status] of [[{ required: true }, 'failed'], [{ localFailure: true }, 'unknown'],
    [{ required: true, rotate: true }, undefined]]) {
    const f = fixture(t)
    f.setScenario(behavior)
    const result = f.launch(lock)
    assert.equal(result.status, 1, JSON.stringify(behavior) + ':' + result.stderr)
    assert.equal(result.stdout, '')
    assert.deepEqual(json(f.registration).asset_load, { nonce: 'previous-process' })
    assert.equal(json(f.registration).asset_reload_attempt?.status, status)
    assert.equal(f.calls().filter(args => args.includes('down')).length, status === 'failed' ? 1 : 0)
    assert.equal(readFileSync(f.home, 'utf8'), '保留既有会话\n')
  }
})

test('监听未就绪时取消新启动，覆盖同名重试并保护既有容器', { timeout: 25_000 }, async t => {
  const lock = await startupDescriptor(t)
  const attempt = async (f, { drift = false, stopped }) => {
    const already = f.calls().filter(args => args[0] === 'compose' && args.includes('down')).length
    const child = f.launchPending(lock)
    t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL') })
    let stderr = ''
    const listening = new Promise(resolve => child.stderr.on('data', chunk => {
      stderr += chunk
      if (stderr.includes('dsh-dev startup stage: listener-verify')) resolve()
    }))
    const closed = once(child, 'close')
    await Promise.race([listening, closed.then(() => { throw new Error(stderr) })])
    assert.ok(f.calls().some(args => args[0] === 'compose' && args.includes('up')))
    if (drift) writeFileSync(f.registration, JSON.stringify({ ...json(f.registration), instance_id: 'b'.repeat(32) }))
    assert.equal(child.kill('SIGTERM'), true)
    assert.deepEqual(await closed, [1, null], stderr)
    const unloads = f.calls().filter(args => args[0] === 'compose' && args.includes('down'))
    assert.equal(unloads.length - already, stopped ? 1 : 0, stderr)
    if (stopped) assert.ok(!unloads.at(-1).includes('--volumes'))
    if (drift) assert.match(stderr, /实例登记已变化/)
    assert.equal(readFileSync(f.home, 'utf8'), '保留既有会话\n')
  }
  const fresh = fixture(t)
  fresh.setScenario({ listenerBlocked: true, emptyBeforeUp: true })
  await attempt(fresh, { stopped: true })
  await attempt(fresh, { stopped: true })
  const running = fixture(t)
  running.setScenario({ listenerBlocked: true })
  await attempt(running, { stopped: false })
  const drifted = fixture(t)
  drifted.setScenario({ listenerBlocked: true, emptyBeforeUp: true })
  await attempt(drifted, { drift: true, stopped: false })
})

test('计划登记变化、外部容器和 Compose 无法确认时不交付端口', async t => {
  const lock = await startupDescriptor(t)
  for (const [behavior, options, message, composeCalls] of [
    [{}, { descriptor: 1 }, /未继承实例启动锁文件描述符/, 0],
    [{}, { identity: { image_id: 'sha256:' + '3'.repeat(64) } }, /启动计划不一致/, 0],
    [{}, { port: 33192 }, /启动计划不一致/, 0], [{ foreign: true }, {}, /不属于当前实例登记/, 0],
    [{ configFailed: true }, {}, /Docker Compose config/, 1], [{ upFailed: true }, {}, /Docker Compose up/, 2],
    [{ psFailed: true }, {}, /无法查询容器状态/, 2], [{ noListener: true }, {}, /未确认拥有指定端口/, 2]]) {
    const f = fixture(t)
    f.setScenario(behavior)
    const result = f.launch(lock, options)
    assert.equal(result.status, 1, JSON.stringify(behavior) + ':' + result.stderr)
    assert.equal(result.stdout, '')
    assert.match(result.stderr, message)
    assert.equal(f.calls().filter(args => args[0] === 'compose').length, composeCalls)
  }
})

test('业务网关登记失败时以当前容器代次为准，只卸载本实例并保留 HOME', async t => {
  const f = fixture(t), lock = await startupDescriptor(t)
  const business = { runtime_generation: 'a'.repeat(32), source_digest: 'sha256:' + 'f'.repeat(64), access_mode: 'anonymous' }
  const registration = json(f.registration)
  writeFileSync(f.registration, JSON.stringify({ ...registration, business_control: business }))
  const result = f.launch(lock, { business })
  assert.equal(result.status, 1, result.stderr)
  assert.match(result.stderr, /业务网关登记失败，已停止本次实例并保留 HOME/)
  assert.equal(result.stdout, '')
  assert.deepEqual(json(f.registration), { ...registration, business_control: business })
  assert.equal(f.calls().filter(args => args.includes('down')).length, 1)
  assert.equal(readFileSync(f.home, 'utf8'), '保留既有会话\n')
})
