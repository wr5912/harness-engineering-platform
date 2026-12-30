import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { installHistoricalInstanceIoFixture, installInstanceIoFixture } from './fixtures/managed-instance.mts'
import { managedInstanceEnvironment } from './managed-instance-environment.mts'

const exec = promisify(execFile)
const program = fileURLToPath(new URL('../../../../', import.meta.url))
const driver = join(program, 'packages/runtime/hep-business-runtime/adapter/managed-instance-stop.mts')

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'hep-managed-stop-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const target = join(root, 'state/fixture')
  const manifest = join(target, 'instance.json')
  const trace = join(root, 'docker.jsonl')
  const config = join(root, 'mock.json')
  const locking = join(root, 'host-lock.jsonl')
  mkdirSync(target, { recursive: true })
  writeFileSync(join(root, 'workspace.json'), '{"schemaVersion":1,"id":"workspace-fixture"}')
  writeFileSync(join(target, 'compose.yaml'), 'services: {}\n')
  const save = values => writeFileSync(manifest, JSON.stringify({
    name: 'fixture', source_id: 'business:neutral', asset_root: root, workspace_id: 'workspace-fixture',
    port: 12341, image_tag: 'dsh:fixture', ...values,
  }), { mode: 0o640 })
  save({})
  const settings = (values = {}) => writeFileSync(config, JSON.stringify(values))
  settings()
  writeFileSync(join(root, 'docker'), `#!${process.execPath}
const fs = require('node:fs'), args = process.argv.slice(2)
const mock = JSON.parse(fs.readFileSync(${JSON.stringify(config)}, 'utf8'))
fs.appendFileSync(${JSON.stringify(trace)}, JSON.stringify({ argv: args, image: process.env.DSH_IMAGE_TAG, key: process.env.DEEPSEEK_API_KEY }) + '\\n')
if (args[0] === 'compose') {
  if (mock.failure) { console.error('x'.repeat(500) + ' token=local-fixture-error'); process.exitCode = 17 }
  else if (mock.replaceSdk) {
    const file = ${JSON.stringify(manifest)}
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file)), sdk_operation_id: 'another-sdk', status: 'running' }))
  } else if (mock.wait) {
    const cancelled = ${JSON.stringify(join(root, 'docker-cancelled'))}
    process.on('SIGTERM', () => { fs.writeFileSync(cancelled, ''); process.exit(0) })
    fs.writeFileSync(${JSON.stringify(join(root, 'docker-started'))}, '')
    setInterval(() => {}, 1000)
  }
} else if (args[0] === 'ps') {
  const format = args.at(-1)
  const target = ${JSON.stringify(target)}
  const selected = mock.foreign ? target + '-foreign' : target
  const labels = { ConfigFiles: selected + '/compose.yaml', WorkingDir: selected }
  if (!format.includes('State')) console.log(JSON.stringify(labels))
  else if (mock.unqueryable) process.exitCode = 9
  else if (!mock.absent) console.log(JSON.stringify({ ...labels, ID: 'aaaaaaaaaaaa', Name: 'fixture', Service: 'dsh',
    State: mock.state || 'exited', Status: mock.state || 'Exited (23)' }))
} else if (args[0] === 'volume') {
  if (!mock.noVolume) console.log('fixture-preserved-home')
} else process.exit(82)
`, { mode: 0o700 })
  const hook = join(root, 'node-fixture.mjs')
  const actualLock = new URL('./managed-instance-host-lock.mts', import.meta.url).href
  const shim = join(root, 'host-lock.mjs')
  writeFileSync(shim, `import { appendFileSync } from 'node:fs'
import { acquireManagedInstanceMutationLock as acquire } from ${JSON.stringify(actualLock)}
export function acquireManagedInstanceMutationLock(dataRoot, directory, wait, signal) {
  appendFileSync(${JSON.stringify(locking)}, String(wait) + '\\n')
  return acquire(dataRoot, directory, wait, signal, ${JSON.stringify(join(root, 'fixture.lock'))})
}
`)
  writeFileSync(hook, `import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
registerHooks({ resolve(specifier, context, next) {
  if (specifier === './managed-instance-host-lock.mts' && context.parentURL?.endsWith('/managed-instance-stop.mts')) {
    return next(pathToFileURL(${JSON.stringify(shim)}).href, context)
  }
  return next(specifier, context)
} })
`)
  const environment = {
    ...process.env, PATH: root + ':' + process.env.PATH, HOME: root, HEP_NODE: process.execPath, NODE_OPTIONS: '--import=' + hook,
    HARNESS_PLATFORM_SERVICE_ROOT: '', HEP_DATA_ROOT: '', HARNESS_ASSET_ROOT: root,
    HARNESS_INSTANCE_STATE_ROOT: join(root, 'state'), HEP_TEST_INSTANCE_REGISTRY: 'file',
    HEP_PYTHON: join(root, 'missing-python'), HARNESS_PYTHON: join(root, 'missing-python'), DEEPSEEK_API_KEY: 'ambient-fixture',
  }
  const run = (args, overrides = {}, entry = 'packages/tooling/hep-deploy/platform-support/hep') => exec(join(program, entry), ['instance', ...args],
    { env: { ...environment, ...overrides }, cwd: root, encoding: 'utf8', timeout: 18_000 })
  const calls = () => readFileSync(trace, 'utf8').trim().split('\n').map(value => JSON.parse(value))
  return { root, target, manifest, locking, environment, trace, save, settings, run, calls }
}

test('托管 CLI 停止已登记容器且保留端口、文件登记和 HOME，兼容评测等待参数', async t => {
  const fx = fixture(t)
  mkdirSync(join(fx.root, 'config'))
  writeFileSync(join(fx.root, 'config', 'deployment.yaml'), 'runtimeEnvironment: []\n')
  const before = readFileSync(fx.manifest)
  const result = await fx.run(['--repo=~/', 'stop', 'fixture', '--evaluation-cleanup'])
  assert.deepEqual(JSON.parse(result.stdout), {
    name: 'fixture', project: null, home_volume: 'fixture-preserved-home', home_preserved: true,
    containers: [{ id: 'aaaaaaaaaaaa', state: 'exited', status: 'Exited (23)', name: 'fixture', service: 'dsh', exit_code: 23 }],
    stopped: true, containers_removed: false,
  })
  assert.deepEqual(readFileSync(fx.manifest), before)
  assert.deepEqual(fx.calls().map(row => row.argv[0]).sort(), ['compose', 'ps', 'ps', 'volume'])
  const compose = fx.calls().find(row => row.argv[0] === 'compose')
  assert.deepEqual(compose.argv, ['compose', '--env-file', '/dev/null', '--project-directory', fx.target,
    '-p', 'dsh-dev-fixture', '-f', join(fx.target, 'compose.yaml'), 'stop'])
  assert.equal(compose.image, 'dsh:fixture')
  assert.equal(compose.key, undefined)
  assert.equal(readFileSync(fx.locking, 'utf8'), '360000\n')
})

test('托管 CLI 停止未登记实例时指向现行启动命令且不调用 Docker', async t => {
  const fx = fixture(t)
  rmSync(fx.manifest)
  await assert.rejects(fx.run(['stop', 'fixture']), error => {
    assert.equal(error.code, 1)
    assert.match(error.stderr, /未找到实例 fixture 的登记.*hep instance up/)
    assert.equal(error.stdout, '')
    return true
  })
  assert.equal(existsSync(fx.trace), false)
})

test('归属冲突、Docker 失败与停止结果未知不得成功', async t => {
  const fx = fixture(t)
  fx.settings({ foreign: true })
  await assert.rejects(fx.run(['stop', 'fixture']), error => {
    assert.equal(error.code, 1)
    assert.match(error.stderr, /同名 Docker 项目.*不属于当前实例登记/)
    assert.equal(error.stdout, '')
    return true
  })
  assert.deepEqual(fx.calls().map(row => row.argv[0]), ['ps'])
  fx.settings({ failure: true })
  await assert.rejects(fx.run(['stop', 'fixture']), error => {
    assert.equal(error.code, 1)
    assert.match(error.stderr, /退出码 17.*token=<redacted>/)
    assert.doesNotMatch(error.stderr, /local-fixture-error/)
    assert.ok(error.stderr.length < 490)
    return true
  })
  fx.settings({ unqueryable: true })
  await assert.rejects(fx.run(['stop', 'fixture']), error => {
    assert.equal(error.code, 1)
    assert.match(error.stderr, /"stopped"\s*:\s*"unknown"/)
    assert.equal(error.stdout, '')
    return true
  })
  fx.settings({ state: 'running' })
  await assert.rejects(fx.run(['stop', 'fixture']), error => {
    assert.equal(error.code, 1)
    assert.match(error.stderr, /"stopped"\s*:\s*false/)
    assert.equal(error.stdout, '')
    return true
  })
  fx.settings({ state: 'restarting' })
  await assert.rejects(fx.run(['stop', 'fixture']), error => {
    assert.equal(error.code, 1)
    assert.match(error.stderr, /"stopped"\s*:\s*"unknown"/)
    assert.match(error.stderr, /过渡或未知状态/)
    return true
  })
})

test('共享状态根中的外部登记在停止、重载和镜像切换前一并拒绝', async t => {
  const fx = fixture(t)
  fx.save({ workspace_id: 'workspace-foreign' })
  const frozen = readFileSync(fx.manifest)
  for (const args of [['stop', 'fixture'], ['reload', 'fixture', '--dry-run'],
    ['image-switch', 'fixture', '--image-id', 'sha256:' + '1'.repeat(64), '--dry-run']]) {
    await assert.rejects(fx.run(args), /不属于当前工作区|缺少可确认的迁移来源/)
    assert.equal(existsSync(fx.trace), false)
    assert.deepEqual(readFileSync(fx.manifest), frozen)
  }
})

test('历史登记在生命周期装配中保留参考目录和镜像，缺少 Patch 字段时交给模板判断', () => {
  const directory = '/fixture/instances/legacy', project = 'dsh-dev-legacy'
  const environment = managedInstanceEnvironment(program, { directory, project, file: join(directory, 'compose.yaml'),
    manifest: { image_tag: 'hep:legacy', mode: 'authoring', mounts: { workspace: '/fixture/workspace' },
      context_mounts: [{ host: '/fixture/reference', container: '/work/reference' }], patch_overlay: '/fixture/overlay.yml' } })
  assert.equal(environment.DSH_IMAGE_TAG, 'hep:legacy')
  assert.equal(environment.DSH_ADAPTER_HOST, join(program, 'packages/runtime/hep-business-runtime/adapter'))
  assert.equal(environment.DSH_WORKSPACE_HOST, '/fixture/workspace')
  assert.equal(environment.DSH_REFERENCE_HOST, '/fixture/reference')
  assert.equal(environment.DSH_MANAGED_PATCH, undefined)
})

test('SDK 停止只更新同一操作的活动记录，过期操作和绑定恢复阻止派发', async t => {
  const fx = fixture(t)
  fx.save({ profile: 'sdk', sdk_operation_id: 'original', status: 'running' })
  await assert.rejects(fx.run(['stop', 'fixture', '--expected-sdk-operation-id', 'previous']), /实例已被替换/)
  assert.equal(existsSync(fx.trace), false)
  const repair = join(fx.target, 'provider-rebind.json')
  writeFileSync(repair, '{"status":"recovery_required"}')
  await assert.rejects(fx.run(['stop', 'fixture']), /provider-rebind --recover/)
  rmSync(repair)
  assert.equal(existsSync(fx.trace), false)
  const first = await fx.run(['stop', 'fixture', '--expected-sdk-operation-id', 'original'])
  assert.equal(JSON.parse(first.stdout).stopped, true)
  assert.equal(JSON.parse(readFileSync(fx.manifest, 'utf8')).status, 'stopped')
  assert.equal(statSync(fx.manifest).mode & 0o777, 0o640)
  fx.save({ profile: 'sdk', sdk_operation_id: 'original', status: 'running' })
  fx.settings({ replaceSdk: true })
  await fx.run(['stop', 'fixture'])
  const current = JSON.parse(readFileSync(fx.manifest, 'utf8'))
  assert.equal(current.sdk_operation_id, 'another-sdk')
  assert.equal(current.status, 'running')
  fx.settings({ absent: true, noVolume: true })
  fx.save({ profile: 'sdk', sdk_operation_id: 'original', status: 'completed' })
  const finished = await fx.run(['stop', 'fixture'])
  assert.equal(JSON.parse(finished.stdout).home_preserved, false)
  assert.equal(JSON.parse(readFileSync(fx.manifest, 'utf8')).status, 'completed')
})

function installHistoricalStopAuthority(service, manifest, trace, control) {
  installHistoricalInstanceIoFixture(service, `
import { appendFileSync, existsSync, readFileSync } from 'node:fs'
const [operation, program, data, name, generation] = process.argv.slice(2)
const payload = operation === 'confirm' ? JSON.parse(readFileSync(0, 'utf8')) : null
appendFileSync(${JSON.stringify(trace)}, JSON.stringify({ operation, program, data, name, generation, payload }) + '\\n')
if (operation === 'authority') console.log('{"enabled":true}')
else if (operation === 'read') console.log(${JSON.stringify(manifest)})
else if (existsSync(${JSON.stringify(control)})) { console.error('实例登记已变化，无法确认本次生命周期操作'); process.exitCode = 1 }
else console.log('{"confirmed":true}')
`)
}

function writeStopBackend(service, owner, specifier, source) {
  const directory = join(service, 'packages/host', owner)
  const entry = './contracts/' + specifier + '.ts'
  mkdirSync(join(directory, 'contracts'), { recursive: true })
  writeFileSync(join(directory, 'package.json'), JSON.stringify({ type: 'module', exports: { ['./' + specifier]: entry } }))
  writeFileSync(join(directory, entry), source)
}

function installCurrentStopAuthority(service, manifest, trace, control) {
  const historical = installInstanceIoFixture(service, true)
  const urlFile = join(service, '.hep/state/config/database-url')
  writeFileSync(urlFile, 'postgres://fixture@127.0.0.1:1/fixture\n', { mode: 0o600 })
  writeFileSync(join(service, '.hep/state/config/hep-platform.env'), `HEP_INSTANCE_PG_ENABLED=true\nHEP_DATABASE_URL_FILE=${urlFile}\n`)
  writeFileSync(join(historical, 'instance-io-cli.mts'), 'throw new Error("不应启动历史实例登记 CLI")\n')
  writeStopBackend(service, 'hep-persistence-postgres', 'instance-database', `
import assert from 'node:assert/strict'
export async function listInstances(_data, url, name) {
  assert.equal(url, ${JSON.stringify(urlFile)})
  assert.equal(name, 'fixture')
  return [{ payload: JSON.parse(${JSON.stringify(manifest)}) }]
}
`)
  writeStopBackend(service, 'hep-instances', 'postgres-registry', `
import assert from 'node:assert/strict'
import { appendFileSync, existsSync } from 'node:fs'
import { resolve } from 'node:path'
export function createPostgresRegistry(root) {
  const program = resolve(root)
  assert.equal(program, ${JSON.stringify(service)})
  return { async confirmInstanceLifecycle(data, url, name, status, generation) {
    assert.equal(url, ${JSON.stringify(urlFile)})
    appendFileSync(${JSON.stringify(trace)}, JSON.stringify({ operation: 'confirm', program, data, name, generation, payload: { status } }) + '\\n')
    if (existsSync(${JSON.stringify(control)})) throw new Error('实例登记已变化，无法确认本次生命周期操作')
  } }
}
`)
}

async function checkPostgresStop(t, installAuthority) {
  const fx = fixture(t)
  const service = join(fx.root, 'service')
  const trace = join(fx.root, 'store.jsonl')
  const control = join(fx.root, 'fixture-store-error')
  fx.save({ status: 'running', business_control: { runtime_generation: 'fixture-generation' } })
  const manifest = readFileSync(fx.manifest, 'utf8')
  installAuthority(service, manifest, trace, control)
  const env = { HARNESS_PLATFORM_SERVICE_ROOT: service, HEP_TEST_INSTANCE_REGISTRY: '' }
  assert.equal(JSON.parse((await fx.run(['stop', 'fixture'], env, 'apps/cli/hep')).stdout).stopped, true)
  const rows = () => readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(rows().filter(row => row.operation === 'confirm'), [{
    operation: 'confirm', program: service, data: fx.root, name: 'fixture', generation: 'fixture-generation', payload: { status: 'stopped' },
  }])
  fx.settings({ unqueryable: true })
  await assert.rejects(fx.run(['stop', 'fixture'], env), /无法确认实例是否已停止/)
  assert.equal(rows().filter(row => row.operation === 'confirm').length, 1)
  fx.settings()
  writeFileSync(control, '')
  await assert.rejects(fx.run(['stop', 'fixture'], env), error => {
    assert.equal(error.stdout, '')
    assert.match(error.stderr, /实例登记已变化/)
    return true
  })
  assert.equal(readFileSync(fx.manifest, 'utf8'), manifest)
}

test('Web 停止经现行及历史入口向 PG 确认同一代次，权威失败时不改文件登记', async t => {
  await t.test('现行声明入口', t => checkPostgresStop(t, installCurrentStopAuthority))
  await t.test('历史固定入口', t => checkPostgresStop(t, installHistoricalStopAuthority))
})

test('取消托管停止结束本批 Compose 进程、释放锁且不发布成功回执', async t => {
  const fx = fixture(t)
  fx.settings({ wait: true })
  const operation = spawn(process.execPath, [driver, 'stop', 'fixture'], {
    cwd: fx.root, env: fx.environment, stdio: ['ignore', 'pipe', 'pipe'],
  })
  const closed = once(operation, 'close')
  let stdout = ''
  operation.stdout.on('data', part => { stdout += part.toString() })
  const marker = join(fx.root, 'docker-started')
  try {
    for (let attempt = 0; attempt < 120 && !existsSync(marker); attempt++) await new Promise(resolve => setTimeout(resolve, 25))
    assert.ok(existsSync(marker), 'Compose 停止已进入固定进程')
  } finally { operation.kill('SIGTERM') }
  assert.deepEqual(await closed, [143, null])
  assert.ok(existsSync(join(fx.root, 'docker-cancelled')))
  assert.equal(stdout, '')
  assert.deepEqual(fx.calls().map(row => row.argv[0]), ['ps', 'compose'])
  await exec('flock', ['--nonblock', join(fx.root, 'fixture.lock'), 'true'])
})
