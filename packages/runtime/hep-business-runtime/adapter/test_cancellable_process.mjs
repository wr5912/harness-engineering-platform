import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import { ProcessCleanupError, ProcessTimeoutError, runCancellableProcess, startupTimeoutDetail } from './scenario-analysis-process.mts'

test('收到准备回执后才开始计算工作时限', async () => {
  const child = [process.execPath, '-e', `
    setTimeout(() => {
      console.error('dsh-dev startup stage: prepare')
      setTimeout(() => console.log('ready'), 360)
    }, 460)
  `]
  const result = await runCancellableProcess(child, { timeout: 0.72, startupQueueSeconds: 3 })
  assert.equal(result.returncode, 0)
  assert.equal(result.stdout, 'ready\n')
})

test('排队或工作超时保留最后一次真实启动阶段', async () => {
  for (const [stage, queue, work, message] of [
    ['host-startup-lock', 0.5, 3, '等待宿主机启动锁'],
    ['prepare', 3, 0.5, '准备实例配置'],
  ]) {
    const child = [process.execPath, '-e', `
      console.error('dsh-dev startup stage: ' + process.argv[1]); setInterval(() => {}, 1000)
    `, stage]
    await assert.rejects(runCancellableProcess(child, { timeout: work, startupQueueSeconds: queue }), error => {
      assert.ok(error instanceof ProcessTimeoutError)
      assert.equal(error.stderr, `dsh-dev startup stage: ${stage}\n`)
      assert.match(startupTimeoutDetail(error.stderr), new RegExp(message))
      return true
    })
  }
})

test('慢启动时完整收发大块数据并持续轮询回执', async () => {
  const input = '完整评测输入\n'.repeat(32_768)
  const digest = createHash('sha256').update(input).digest('hex')
  let polls = 0
  const child = [process.execPath, '-e', `
    const { createHash } = require('node:crypto')
    setTimeout(() => {
      process.stdout.write('x'.repeat(131072))
      const hash = createHash('sha256')
      process.stdin.on('data', chunk => hash.update(chunk))
      process.stdin.on('end', () => console.log(hash.digest('hex')))
    }, 530)
  `]
  const result = await runCancellableProcess(child, { timeout: 5, inputText: input, onPoll: () => { polls++ } })
  assert.equal(result.returncode, 0)
  assert.equal(result.stdout, 'x'.repeat(131_072) + digest + '\n')
  assert.ok(polls >= 3)
})

test('缺省或空输入均向子进程关闭标准输入', async () => {
  const child = [process.execPath, '-e', `
    process.stdin.on('end', () => console.log('EOF')); process.stdin.resume()
  `]
  for (const inputText of [undefined, '']) for (const onPoll of [undefined, () => {}]) {
    const result = await runCancellableProcess(child, { timeout: 5, inputText, onPoll })
    assert.deepEqual([result.returncode, result.stdout, result.stderr], [0, 'EOF\n', ''])
  }
})

test('有待处理的取消时仍核对同一个驱动容器的实际删除结果', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'hep-eval-driver-cleanup-'))
  const previous = process.env.PATH
  t.after(() => { process.env.PATH = previous; rmSync(directory, { recursive: true, force: true }) })
  process.env.PATH = `${directory}:${previous}`
  const name = join(directory, 'expected-name'), deleting = join(directory, 'deleting')
  writeFileSync(join(directory, 'docker'), `#!${process.execPath}
    const { writeFileSync } = require('node:fs');
    const [command, flag, identity] = process.argv.slice(2);
    if (command === 'run' && flag === '--name') writeFileSync(${JSON.stringify(name)}, identity);
    else if (command === 'rm' && flag === '-f') {
      writeFileSync(${JSON.stringify(deleting)}, identity);
      setTimeout(() => { console.error('模拟删除拒绝'); process.exitCode = 1 }, 140);
    } else process.exitCode = 4;
  `, { mode: 0o755 })
  const abort = new AbortController()
  const result = assert.rejects(runCancellableProcess(['docker', 'run', 'fixture'], { timeout: 5, signal: abort.signal }), error => {
    assert.ok(error instanceof ProcessCleanupError)
    assert.match(error.message, /driver-container-stop-unconfirmed/)
    return true
  })
  const deadline = performance.now() + 2000
  while (!existsSync(deleting)) {
    assert.ok(performance.now() < deadline, '未观察到隔离删除回执')
    await delay(20)
  }
  abort.abort(new Error('fixture cancellation'))
  await result
  const actual = readFileSync(name, 'utf8')
  assert.match(actual, /^dsh-eval-driver-[a-f0-9]{32}$/)
  assert.equal(readFileSync(deleting, 'utf8'), actual)
})
