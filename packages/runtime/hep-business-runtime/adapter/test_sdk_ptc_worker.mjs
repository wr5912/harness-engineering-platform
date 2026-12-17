import assert from 'node:assert/strict'
import { once } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { isolatedPtcWorkerBootstrap } from '../../../host/hep-sdk/src/ptc-worker-bootstrap.ts'
import { startIsolatedPtcWorker } from '../../../host/hep-sdk/src/ptc-worker.ts'
import sourceLock from './source.lock.json' with { type: 'json' }

const image = 'sha256:' + 'a'.repeat(64)
const programDigest = 'sha256:' + 'd'.repeat(64)
const startWorker = (imageId, signal, dockerEnvironment) => startIsolatedPtcWorker(imageId, programDigest, signal, sourceLock.cli_version, dockerEnvironment)
const id = 'b'.repeat(64)
const expectedOwnerLabel = 'io.hep.sdk-ptc.owner='

function fixture(t, setup = {}) {
  const root = mkdtempSync(join(tmpdir(), 'hep-sdk-ptc-worker-test-'))
  const trace = join(root, 'calls.jsonl')
  const state = join(root, 'container.json')
  const previousPath = process.env.PATH
  process.env.PATH = root + ':' + previousPath
  t.after(() => { process.env.PATH = previousPath; rmSync(root, { recursive: true, force: true }) })
  writeFileSync(join(root, 'docker'), `#!${process.execPath}\n` + String.raw`
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { join } = require('node:path')
const trace = join(__dirname, 'calls.jsonl')
const state = join(__dirname, 'container.json')
const setup = JSON.parse(fs.readFileSync(join(__dirname, 'fixture.json'), 'utf8'))
const argv = process.argv.slice(2)
const [command, action] = argv
if (setup.dockerContext) {
  assert.equal(process.env.DOCKER_CONTEXT, setup.dockerContext)
  assert.equal(process.env.HEP_TEST_FOO, undefined)
}
fs.appendFileSync(trace, JSON.stringify(argv) + '\n')
const value = flag => argv[argv.indexOf(flag) + 1]
const container = () => JSON.parse(fs.readFileSync(state, 'utf8'))
if (command === 'image') {
  assert.deepEqual(argv.slice(0, 3), ['image', 'inspect', '--format'])
  console.log(JSON.stringify(setup.volumes || null))
} else if (command === 'create') {
  const [directory, options] = value('--tmpfs').split(':', 2)
  fs.writeFileSync(state, JSON.stringify({
    id: setup.id, name: '/' + value('--name'), image: setup.image, owner: value('--label').split('=')[1],
    user: '1000:1000', network: 'none', readOnly: true, privileged: false,
    capabilities: ['ALL'], security: ['no-new-privileges:true'], binds: null, mounts: [],
    tmpfs: { [directory]: options }, ...setup.observed,
  }))
  setTimeout(() => {
    if (!setup.createFailure) console.log(setup.id)
    process.exitCode = setup.createFailure || 0
  }, setup.createDelay || 0)
} else if (command === 'start') {
  assert.deepEqual(argv, ['start', '--attach', '--interactive', setup.id])
  assert.ok(fs.existsSync(state))
  process.stderr.write('未授权诊断')
  if (setup.startFailure) process.exitCode = setup.startFailure
  else {
    process.stdout.write('控制首帧\n')
    process.stdin.pipe(process.stdout)
  }
} else if (command === 'container' && action === 'inspect') {
  assert.equal(argv.at(-1), setup.id)
  console.log(JSON.stringify(container()))
} else if (command === 'container' && action === 'ls') {
  if (fs.existsSync(state)) {
    const found = container()
    if ([('id=' + setup.id), ('name=^' + found.name + '$')].includes(argv.at(-1))) console.log(setup.id)
  }
} else if (command === 'container' && action === 'rm') {
  assert.deepEqual(argv, ['container', 'rm', '--force', setup.id])
  if (!setup.removeFailure) fs.unlinkSync(state)
  else process.exitCode = setup.removeFailure
} else assert.fail('未声明调用 ' + JSON.stringify(argv))
`, { mode: 0o700 })
  writeFileSync(join(root, 'fixture.json'), JSON.stringify({ image, id, ...setup }))
  return { exists: () => existsSync(state), calls: () => existsSync(trace) ? readFileSync(trace, 'utf8').trim().split('\n').map(JSON.parse) : [] }
}

function created(calls) {
  return calls.find(args => args[0] === 'create')
}

function removed(calls) {
  return calls.some(args => args[0] === 'container' && args[1] === 'rm')
}

test('PTC worker 仅使用固定镜像和隔离参数，控制流可双向传输并确认回收', async t => {
  const dockerContext = 'fixture-daemon'
  const f = fixture(t, { dockerContext })
  const worker = await startWorker(image, new AbortController().signal, { DOCKER_CONTEXT: dockerContext, HEP_TEST_FOO: 'excluded' })
  try {
    const args = created(f.calls())
    assert.deepEqual(args.slice(-7), [image, '--input-type=module', '-e', isolatedPtcWorkerBootstrap, '--', sourceLock.cli_version, programDigest])
    for (const [flag, value] of [
      ['--pull', 'never'], ['--network', 'none'], ['--cap-drop', 'ALL'], ['--security-opt', 'no-new-privileges:true'],
      ['--user', '1000:1000'], ['--pids-limit', '48'], ['--memory', '256m'], ['--memory-swap', '256m'], ['--cpus', '1'],
      ['--tmpfs', '/.tmp:rw,nosuid,nodev,noexec,mode=1777,size=16m'], ['--workdir', '/.tmp'], ['--entrypoint', '/usr/local/bin/node'],
    ]) assert.equal(args[args.indexOf(flag) + 1], value, flag)
    assert.ok(args.includes('--read-only') && args.includes('--interactive') && args.includes('--no-healthcheck'))
    assert.ok(args[args.indexOf('--label') + 1].startsWith(expectedOwnerLabel))
    assert.ok(['TMPDIR', 'TMP', 'TEMP'].every(name => args.includes(name + '=/.tmp')))
    assert.ok(['--mount', '--volume', '-v', '--privileged', '--env-file'].every(flag => !args.includes(flag)))
    worker.control.end('控制回应\n')
    const chunks = []
    for await (const chunk of worker.control) chunks.push(chunk)
    assert.equal(Buffer.concat(chunks).toString('utf8'), '控制首帧\n控制回应\n')
    await worker.done
    assert.deepEqual(f.calls().find(args => args[0] === 'start'), ['start', '--attach', '--interactive', id])
    assert.equal(f.exists(), false)
    assert.equal(removed(f.calls()), true)
  } finally { await worker.close() }
})

test('PTC worker 拒绝镜像标签、已有卷声明和实际边界漂移', async t => {
  await t.test('浮动镜像和预先取消未调用 Docker', async subtest => {
    const f = fixture(subtest)
    await assert.rejects(startWorker('runtime:latest', new AbortController().signal), /不可变镜像 ID/)
    await assert.rejects(startIsolatedPtcWorker(image, 'unapproved', new AbortController().signal, sourceLock.cli_version), /程序摘要/)
    await assert.rejects(startIsolatedPtcWorker(image, programDigest, new AbortController().signal, 'latest'), /锁定的 DSH/)
    await assert.rejects(startWorker(image, AbortSignal.abort(new Error('预先取消'))), /预先取消/)
    assert.deepEqual(f.calls(), [])
  })
  await t.test('拒绝镜像匿名卷', async subtest => {
    const f = fixture(subtest, { volumes: { '/workspace': {} } })
    await assert.rejects(startWorker(image, new AbortController().signal), /镜像声明挂载卷/)
    assert.equal(created(f.calls()), undefined)
  })
  await t.test('容器未按隔离参数创建时只回收，不启动', async subtest => {
    const f = fixture(subtest, { observed: { network: 'bridge' } })
    await assert.rejects(startWorker(image, new AbortController().signal), /隔离边界/)
    assert.equal(f.calls().some(args => args[0] === 'start'), false)
    assert.equal(removed(f.calls()), true)
    assert.equal(f.exists(), false)
  })
  await t.test('缺少登记的 .tmp 挂载时回收容器', async subtest => {
    const f = fixture(subtest, { observed: { tmpfs: { '/tmp': 'rw' } } })
    await assert.rejects(startWorker(image, new AbortController().signal), /隔离边界/)
    assert.equal(f.calls().some(args => args[0] === 'start'), false)
    assert.equal(f.exists(), false)
  })
})

test('PTC worker 创建失败、创建期间取消和运行期间取消均核对回收', async t => {
  await t.test('未收到 create ID 的失败也按本次登记清理', async subtest => {
    const f = fixture(subtest, { createFailure: 37 })
    await assert.rejects(startWorker(image, new AbortController().signal), /未能启动/)
    assert.ok(f.calls().some(args => args.at(-1).startsWith('name=^/hep-sdk-ptc-')))
    assert.equal(removed(f.calls()), true)
    assert.equal(f.exists(), false)
  })
  await t.test('等待 create 时取消，容器零启动', async subtest => {
    const f = fixture(subtest, { createDelay: 300 })
    const controller = new AbortController()
    const pending = assert.rejects(startWorker(image, controller.signal), /操作已取消/)
    const deadline = Date.now() + 2_000
    while (!f.exists() && Date.now() < deadline) await delay(15)
    assert.equal(f.exists(), true)
    controller.abort(new Error('操作已取消'))
    await pending
    assert.equal(f.calls().some(args => args[0] === 'start'), false)
    assert.equal(f.exists(), false)
  })
  await t.test('运行中取消，close 幂等且仅删除一次', async subtest => {
    const f = fixture(subtest)
    const controller = new AbortController()
    const worker = await startWorker(image, controller.signal)
    try {
      await once(worker.control, 'data')
      controller.abort()
      assert.equal(worker.close(), worker.close())
      await worker.done
      assert.equal(f.calls().filter(args => args[0] === 'container' && args[1] === 'rm').length, 1)
      assert.equal(f.exists(), false)
    } finally { await worker.close() }
  })
})

test('PTC worker 报告启动和回收失败，保留非本次容器', async t => {
  await t.test('Docker 进程异常退出，done 报错并回收', async subtest => {
    const f = fixture(subtest, { startFailure: 39 })
    const worker = await startWorker(image, new AbortController().signal)
    await assert.rejects(worker.done, /容器执行失败/)
    assert.equal(f.exists(), false)
  })
  await t.test('回收仍可见时报错', async subtest => {
    const f = fixture(subtest, { removeFailure: 3 })
    const worker = await startWorker(image, new AbortController().signal)
    await assert.rejects(worker.close(), /无法确认受控 PTC 容器已回收/)
    await assert.rejects(worker.done, /无法确认受控 PTC 容器已回收/)
    assert.equal(f.exists(), true)
  })
  await t.test('容器归属不符时不启动或删除', async subtest => {
    const f = fixture(subtest, { observed: { owner: 'external-owner' } })
    await assert.rejects(startWorker(image, new AbortController().signal), /无法确认受控 PTC 容器已回收/)
    assert.equal(f.calls().some(args => args[0] === 'start'), false)
    assert.equal(removed(f.calls()), false)
  })
})
