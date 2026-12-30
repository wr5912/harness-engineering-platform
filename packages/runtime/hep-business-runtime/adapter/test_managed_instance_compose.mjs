import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { readDshSourceLock } from '../../../host/hep-context/contracts/source-lock.ts'
import { acquireExistingManagedSdkLock, acquireManagedInstanceLifecycleLock } from './managed-instance-host-lock.mts'

const program = fileURLToPath(new URL('../../../../', import.meta.url))
const version = readDshSourceLock(program).cli_version
const targetImage = 'sha256:' + '1'.repeat(64)
const existingImage = 'sha256:' + '2'.repeat(64)

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'hep-managed-compose-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const target = join(root, 'state/fixture')
  const manifest = join(target, 'instance.json')
  const records = join(root, 'docker.jsonl')
  const mock = join(root, 'fixture.json')
  mkdirSync(target, { recursive: true })
  writeFileSync(join(root, 'workspace.json'), '{"schemaVersion":1,"id":"workspace-fixture"}')
  writeFileSync(join(target, 'compose.yaml'), 'services: {}\n')
  writeFileSync(manifest, JSON.stringify({ name: 'fixture', source_id: 'business:neutral',
    asset_root: root, workspace_id: 'workspace-fixture', image_tag: 'dsh:fixture',
    managed_patch: '/opt/dsh-managed/neutral.patch.yml',
    mounts: { workspace: join(root, 'workspace') },
  }))
  const settings = values => writeFileSync(mock, JSON.stringify(values))
  settings({})
  writeFileSync(join(root, 'docker'), `#!${process.execPath}
const fs = require('node:fs')
const argv = process.argv.slice(2)
const fixture = JSON.parse(fs.readFileSync(${JSON.stringify(mock)}, 'utf8'))
const selected = ${JSON.stringify(target)} + (fixture.foreign ? '-foreign' : '')
const metadata = { ID: 'aaaaaaaaaaaa', ConfigFiles: selected + '/compose.yaml', WorkingDir: selected }
fs.appendFileSync(${JSON.stringify(records)}, JSON.stringify({ argv, image: process.env.DSH_IMAGE_TAG,
  adapter: process.env.DSH_ADAPTER_HOST, managedPatch: process.env.DSH_MANAGED_PATCH,
  overlay: process.env.DSH_MANAGED_PATCH_OVERLAY, home: process.env.DSH_HOME_HOST,
  workspace: process.env.DSH_WORKSPACE_HOST, unsafe: process.env.DEEPSEEK_API_KEY,
  composeFile: process.env.COMPOSE_FILE }) + '\\n')
if (argv[0] === 'ps') {
  if (!fixture.empty) console.log(JSON.stringify(metadata))
} else if (argv[0] === 'image') {
  const item = { Id: fixture.driftedId ? ${JSON.stringify(existingImage)} : ${JSON.stringify(targetImage)}, Os: 'linux',
    Architecture: process.arch === 'x64' ? 'amd64' : process.arch, Config: { Labels: {} } }
  console.log(JSON.stringify(argv.includes('--format') ? item : [item]))
} else if (argv[0] === 'inspect') {
  console.log(${JSON.stringify(existingImage)})
} else if (argv[0] === 'run') {
  if (fixture.waitForVersion) {
    process.on('SIGTERM', () => { fs.writeFileSync(${JSON.stringify(join(root, 'version-terminated'))}, ''); process.exit(0) })
    fs.writeFileSync(${JSON.stringify(join(root, 'version-started'))}, '')
    setInterval(() => {}, 1000)
  } else console.log(fixture.stale && argv.includes(${JSON.stringify(existingImage)}) ? '0.1.0' : ${JSON.stringify(version)})
} else if (argv[0] === 'compose') {
  if (fixture.wait) {
    process.on('SIGTERM', () => { fs.writeFileSync(${JSON.stringify(join(root, 'compose-terminated'))}, ''); process.exit(0) })
    fs.writeFileSync(${JSON.stringify(join(root, 'compose-started'))}, '')
    setInterval(() => {}, 1000)
  } else {
    const tty = Boolean(process.stdin.isTTY && process.stdout.isTTY)
    console.log(JSON.stringify({ input: tty ? '' : fs.readFileSync(0, 'utf8'), tty }))
    if (argv.includes('exec')) process.exitCode = 17
  }
} else process.exit(82)
`, { mode: 0o700 })
  const env = {
    ...process.env, HOME: root, PATH: root + ':' + process.env.PATH, HEP_NODE: process.execPath,
    HARNESS_PLATFORM_SERVICE_ROOT: '', HEP_DATA_ROOT: '', HARNESS_ASSET_ROOT: root, HARNESS_INSTANCE_STATE_ROOT: join(root, 'state'),
    HEP_TEST_INSTANCE_REGISTRY: 'file', HEP_PYTHON: join(root, 'missing-python'), HARNESS_PYTHON: join(root, 'missing-python'),
    DEEPSEEK_API_KEY: 'neutral-shell-fixture', COMPOSE_FILE: '/not-admitted/docker-compose.yaml',
    DSH_MANAGED_PATCH_OVERLAY: '/not-admitted/host.patch.yml',
  }
  const run = (argv, input = '', entry = 'packages/tooling/hep-deploy/platform-support/hep') => spawnSync(join(program, entry), ['instance', ...argv], {
    input, env, cwd: root, encoding: 'utf8', timeout: 15_000,
  })
  const calls = () => readFileSync(records, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  return { root, target, manifest, records, env, settings, run, calls }
}

test('Compose CLI 沿用登记参数、stdin 与退出码，并清洗宿主环境', t => {
  const fx = fixture(t)
  const args = ['exec', '-T', 'dsh', 'neutral-fixture', '--file', 'argument with a space']
  const result = fx.run(['--repo=~/', 'compose', 'fixture', '--', ...args], 'fixture stdin\n')
  assert.equal(result.status, 17, result.error?.message ?? result.stderr)
  assert.deepEqual(JSON.parse(result.stdout), { input: 'fixture stdin\n', tty: false })
  const called = fx.calls().at(-1)
  assert.deepEqual(called.argv, ['compose', '--env-file', '/dev/null', '--project-directory', fx.target,
    '-p', 'dsh-dev-fixture', '-f', join(fx.target, 'compose.yaml'), ...args])
  assert.equal(called.image, 'dsh:fixture')
  assert.equal(called.workspace, join(fx.root, 'workspace'))
  assert.equal(called.adapter, join(program, 'packages/runtime/hep-business-runtime/adapter'))
  assert.equal(called.managedPatch, '/opt/dsh-managed/neutral.patch.yml')
  assert.equal(called.overlay, undefined)
  assert.equal(called.home, undefined)
  assert.equal(called.unsafe, undefined)
  assert.equal(called.composeFile, undefined)
  assert.deepEqual(fx.calls().map(row => row.argv[0]), ['ps', 'compose'])
})

test('Compose 启动固定本机镜像 ID 并核对现存 DSH，重启过期容器不派发', t => {
  const fx = fixture(t)
  const start = fx.run(['compose', 'fixture', 'up', '-d'], '', 'apps/cli/hep')
  assert.equal(start.status, 0, start.stderr)
  const calls = fx.calls()
  const prior = calls.find(row => row.argv[0] === 'compose')
  assert.equal(prior.image, targetImage)
  assert.deepEqual(calls.filter(row => row.argv[0] === 'run').map(row => row.argv.find(item => item.startsWith('sha256:'))), [targetImage, existingImage])
  assert.ok(calls.filter(row => row.argv[0] === 'run').every(row => row.argv.includes('never') && row.argv.includes('--read-only')))
  fx.settings({ stale: true })
  const restart = fx.run(['compose', 'fixture', '--', 'restart'])
  assert.equal(restart.status, 1, restart.stderr)
  assert.match(restart.stderr, /DSH 版本不匹配.*0\.1\.0/)
  assert.equal(fx.calls().filter(row => row.argv[0] === 'compose').length, 1)
  writeFileSync(fx.manifest, JSON.stringify({ ...JSON.parse(readFileSync(fx.manifest, 'utf8')), image_id: targetImage }))
  fx.settings({ driftedId: true })
  const drift = fx.run(['compose', 'fixture', '--', 'create'])
  assert.equal(drift.status, 1, drift.stderr)
  assert.match(drift.stderr, /不可变 ID/)
  assert.equal(fx.calls().at(-1).argv[2], targetImage)
  assert.equal(fx.calls().filter(row => row.argv[0] === 'compose').length, 1)
})

test('Compose 拒绝切换登记范围和当前同名外来容器', t => {
  const fx = fixture(t)
  for (const args of [['ps', '--project-name', 'other-fixture'], ['up', '--file=arbitrary.yaml'], ['ps', '--env-file', 'other.env'],
    ['ps', '--context', 'another-fixture'], ['up', '--build'], ['run', '--pull=always', 'dsh']]) {
    assert.equal(fx.run(['compose', 'fixture', '--', ...args]).status, 1)
  }
  assert.equal(existsSync(fx.records), false)
  fx.settings({ foreign: true })
  const result = fx.run(['compose', 'fixture', '--', 'ps'])
  assert.equal(result.status, 1, result.stderr)
  assert.match(result.stderr, /同名 Docker 项目.*不属于当前实例登记/)
  assert.deepEqual(fx.calls().map(row => row.argv[0]), ['ps'])
})

test('Compose 交互保留伪终端', t => {
  if (!existsSync('/usr/bin/script')) return t.skip('TTY 夹具需要 util-linux script')
  const fx = fixture(t)
  const quote = value => "'" + value.replaceAll("'", "'\\''") + "'"
  const command = [join(program, 'apps/cli/hep'), 'instance', 'compose', 'fixture', 'ps'].map(quote).join(' ')
  const result = spawnSync('/usr/bin/script', ['--quiet', '--return', '--command', command, '/dev/null'],
    { env: fx.env, cwd: fx.root, input: '', timeout: 12_000, encoding: 'utf8' })
  assert.equal(result.status, 0, result.error?.message ?? result.stderr)
  assert.deepEqual(JSON.parse(result.stdout.trim()), { input: '', tty: true })
})

test('Compose 交互中断转发给子进程并返回对应退出状态', async t => {
  const fx = fixture(t)
  fx.settings({ wait: true })
  const entry = join(program, 'packages/runtime/hep-business-runtime/adapter/managed-instance-compose.mts')
  const execution = spawn(process.execPath, [entry, 'compose', 'fixture', '--', 'ps'], {
    env: fx.env, cwd: fx.root, stdio: ['ignore', 'pipe', 'pipe'],
  })
  const closed = once(execution, 'close')
  try {
    for (let attempt = 0; attempt < 120 && !existsSync(join(fx.root, 'compose-started')); attempt++) await new Promise(resolve => setTimeout(resolve, 25))
    assert.ok(existsSync(join(fx.root, 'compose-started')))
  } finally { execution.kill('SIGTERM') }
  assert.deepEqual(await closed, [143, null])
  assert.ok(existsSync(join(fx.root, 'compose-terminated')))
})

test('同目标 Compose 等待启动清理，前台运行不阻塞另一个工作区', { timeout: 25_000 }, async t => {
  const fx = fixture(t)
  const other = fixture(t)
  fx.settings({ wait: true })
  const release = await acquireManagedInstanceLifecycleLock(fx.root, fx.target, 8_000, AbortSignal.timeout(9_000))
  const entry = join(program, 'packages/runtime/hep-business-runtime/adapter/managed-instance-compose.mts')
  const execution = spawn(process.execPath, [entry, 'compose', 'fixture', '--', 'up', 'dsh'], {
    env: fx.env, cwd: fx.root, stdio: ['ignore', 'pipe', 'pipe'],
  })
  t.after(() => { if (execution.exitCode === null && execution.signalCode === null) execution.kill('SIGKILL') })
  const closed = once(execution, 'close')
  const fdRoot = '/proc/' + execution.pid + '/fd'
  const lockName = readlinkSync('/proc/self/fd/' + release.descriptor)
  const waiting = () => readdirSync(fdRoot, { encoding: 'utf8' }).some(fd => {
    try { return readlinkSync(join(fdRoot, fd)) === lockName }
    catch (error) { if (error.code === 'ENOENT') return false; throw error }
  })
  try {
    const deadline = performance.now() + 4_000
    while (performance.now() < deadline && !waiting()) await new Promise(resolve => setTimeout(resolve, 25))
    assert.equal(waiting(), true)
    assert.equal(existsSync(fx.records), false)
  } finally { release() }
  try {
    const started = join(fx.root, 'compose-started')
    const deadline = performance.now() + 7_000
    while (performance.now() < deadline && !existsSync(started)) await new Promise(resolve => setTimeout(resolve, 25))
    assert.ok(existsSync(started))
    const unrelated = other.run(['compose', 'fixture', '--', 'restart', 'dsh'])
    assert.equal(unrelated.status, 0, unrelated.stderr)
    assert.ok(other.calls().some(row => row.argv[0] === 'compose' && row.argv.includes('restart')))
    for (const action of ['stop', 'delete']) {
      const blocked = fx.run([action, 'fixture'])
      assert.equal(blocked.status, 1, blocked.stderr)
      assert.match(blocked.stderr, /正在启动或执行 Compose 生命周期操作/)
    }
    assert.equal(fx.calls().filter(row => row.argv[0] === 'compose').length, 1)
  } finally { execution.kill('SIGTERM') }
  assert.deepEqual(await closed, [143, null])
  assert.ok(existsSync(join(fx.root, 'compose-terminated')))
})

test('SDK 执行期间 Compose 拒绝重新启动容器', t => {
  const fx = fixture(t)
  writeFileSync(fx.manifest, JSON.stringify({ ...JSON.parse(readFileSync(fx.manifest, 'utf8')), profile: 'sdk' }))
  writeFileSync(join(fx.target, 'sdk.lock'), '')
  const release = acquireExistingManagedSdkLock(fx.target)
  try {
    const result = fx.run(['compose', 'fixture', '--', 'restart', 'dsh'])
    assert.equal(result.status, 1, result.stderr)
    assert.match(result.stderr, /SDK 实例仍有执行/)
    assert.equal(fx.calls().some(row => row.argv[0] === 'compose'), false)
  } finally { release() }
})

test('启动镜像探针中断时回收本批探针并且不派发 Compose', async t => {
  const fx = fixture(t)
  fx.settings({ waitForVersion: true })
  const entry = join(program, 'packages/runtime/hep-business-runtime/adapter/managed-instance-compose.mts')
  const execution = spawn(process.execPath, [entry, 'compose', 'fixture', '--', 'up'], {
    env: fx.env, cwd: fx.root, stdio: ['ignore', 'pipe', 'pipe'],
  })
  const closed = once(execution, 'close')
  try {
    for (let attempt = 0; attempt < 200 && !existsSync(join(fx.root, 'version-started')); attempt++) await new Promise(resolve => setTimeout(resolve, 25))
    assert.ok(existsSync(join(fx.root, 'version-started')))
  } finally { execution.kill('SIGTERM') }
  assert.deepEqual(await closed, [143, null])
  assert.ok(existsSync(join(fx.root, 'version-terminated')))
  assert.equal(fx.calls().some(row => row.argv[0] === 'compose'), false)
})
