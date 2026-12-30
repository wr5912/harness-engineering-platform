import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { temporaryDirectory } from '../../../../../tests/support/testkit.mts'
import { runResilienceChild, stageRecorder, writeReport } from '../../../../../tests/support/resilience-run.mts'
import { scenarioIds, targetFor, testArguments } from '../../../../../tests/support/resilience-contract.mts'

const program = fileURLToPath(new URL('../../../../../', import.meta.url))

test('快速与完整故障回归由同一清单选择，不能沿用重型夹具的准备步骤', () => {
  assert.equal(scenarioIds.length, 8)
  for (const id of scenarioIds) {
    assert.ok(!targetFor(id, true).build)
    assert.ok(testArguments(id, false, '/private').includes(targetFor(id, false).file))
  }
  assert.ok(targetFor('model-429', false).lfx)
  assert.ok(targetFor('postgres-offline', false).postgres)
  assert.throws(() => testArguments('evidence-disk', true), /隔离证据盘/)
})

test('真实测试进程按阶段输出，清理失败或缺少断言不能通过', async t => {
  const root = temporaryDirectory(t, 'hep-trace-')
  const file = join(root, 'example.test.mjs')
  const trace = new URL('../../../../../tests/support/resilience-trace.mts', import.meta.url)
  const env = { ...process.env }
  delete env.NODE_TEST_CONTEXT
  const run = async (body, stage = {}) => {
    writeFileSync(file, "import test from 'node:test'\nimport { resilienceTrace } from '" + trace.href + "'\n" + body)
    return runResilienceChild([process.execPath, '--test', '--test-reporter=tap', file], root, env,
      AbortSignal.timeout(8000), stage, () => {})
  }
  const stage = {}
  const ok = await run("test('ok', t => { const mark = resilienceTrace(); mark('setup'); t.after(() => mark('cleanup-complete')) })", stage)
  assert.equal(ok.passed, 1)
  assert.deepEqual(stage.steps.map(step => step.step), ['setup', 'cleanup-complete'])
  await assert.rejects(run("test.skip('skipped', () => {})"), /退出码/)
  await assert.rejects(run("test('bad', t => { t.after(() => { resilienceTrace()('cleanup'); throw Error('cleanup failed') }) })"), /清理未完成/)
})

test('测试进程先输出通过再挂起或收到取消时必须失败，拒绝 SIGTERM 也有界收尾', { timeout: 10000 }, async () => {
  for (const cancel of [true, false]) {
    const controller = new AbortController()
    const source = "process.on('SIGTERM', () => {});console.log('# pass 1\\n# fail 0');setInterval(() => {}, 1000)"
    const pending = runResilienceChild([process.execPath, '-e', source], program, process.env, controller.signal,
      { name: 'fixture', timeoutMs: cancel ? 8000 : 300 }, () => {})
    if (cancel) setTimeout(() => controller.abort(Error('受控取消')), 300)
    await assert.rejects(pending, cancel ? /受控取消/ : /超时/)
  }
})

test('取消独占夹具时等待真实脱离进程组的资源清理', { timeout: 10_000 }, async t => {
  const root = temporaryDirectory(t, 'hep-cancel-detached-')
  const file = join(root, 'cancel.test.mjs')
  const pidFile = join(root, 'worker.pid')
  const trace = new URL('../../../../../tests/support/resilience-trace.mts', import.meta.url)
  const marker = join(root, 'owned-worker')
  const env = { ...process.env }
  delete env.NODE_TEST_CONTEXT
  t.after(() => {
    if (!existsSync(pidFile)) return
    const pid = Number(readFileSync(pidFile, 'utf8'))
    const cmdline = '/proc/' + pid + '/cmdline'
    if (pid > 1 && existsSync(cmdline) && readFileSync(cmdline, 'utf8').split('\0').includes(marker)) process.kill(pid, 'SIGKILL')
  })
  writeFileSync(file, [
    "import test from 'node:test'",
    "import { spawn } from 'node:child_process'",
    "import { once } from 'node:events'",
    "import { writeFileSync } from 'node:fs'",
    "import { setTimeout as delay } from 'node:timers/promises'",
    "import { resilienceFixture } from " + JSON.stringify(trace.href),
    "test('owned fixture', async t => {",
    "  const { registerCleanup, mark, signal } = resilienceFixture(t)",
    "  const worker = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', " + JSON.stringify(marker) +
      "], { detached: true, stdio: 'ignore' })",
    "  const exited = once(worker, 'exit')",
    "  registerCleanup(async () => { await delay(1800); worker.kill('SIGTERM'); await exited })",
    "  await once(worker, 'spawn')",
    "  writeFileSync(" + JSON.stringify(pidFile) + ", String(worker.pid))",
    "  mark('allocated')",
    "  await delay(8000, undefined, { signal })",
    "})",
  ].join('\n'))
  const controller = new AbortController()
  const stage = { name: 'fixture', timeoutMs: 5000 }
  await assert.rejects(runResilienceChild(
    [process.execPath, '--test', '--test-isolation=none', '--test-reporter=tap', file], root, env, controller.signal, stage, point => {
      if (point.step === 'allocated') controller.abort(Error('受控取消独占夹具'))
    },
    { cleanupGraceMs: 4000 },
  ), /受控取消独占夹具/)
  assert.deepEqual(stage.steps.map(({ step }) => step), ['allocated', 'cleanup', 'cleanup-complete'])
  const owned = Number(readFileSync(pidFile, 'utf8'))
  assert.throws(() => process.kill(owned, 0), { code: 'ESRCH' })
})

test('失败阶段落盘覆盖旧成功报告，保留最早异常与单调计时', async t => {
  const path = join(temporaryDirectory(t, 'hep-stage-'), 'state.json')
  writeReport(path, { complete: true })
  const stages = []
  const measure = stageRecorder(stages, () => writeReport(path, { complete: false, stages }), new AbortController().signal)
  await assert.rejects(measure('prepare', async () => {
    assert.equal(JSON.parse(readFileSync(path)).stages[0].status, 'running')
    throw Error('准备失败')
  }), /准备失败/)
  const report = JSON.parse(readFileSync(path))
  assert.equal(report.complete, false)
  assert.equal(report.stages[0].error, '准备失败')
  assert.equal(report.stages[0].status, 'failed')
  assert.ok(report.stages[0].endMs >= report.stages[0].startMs)
})
