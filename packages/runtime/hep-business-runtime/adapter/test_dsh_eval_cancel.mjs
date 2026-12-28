import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import { createBusinessRepository, isolateBusinessEnvironment } from '../../../../tests/support/business-workspace.mjs'
import { readRunManifest } from './run-record.mts'

isolateBusinessEnvironment(test)
const adapter = import.meta.dirname

function readJson(path) { return JSON.parse(readFileSync(path, 'utf8')) }

function running(pid) {
  try { return !/^Z\b/.test(readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1]) }
  catch (error) { if (error.code === 'ENOENT') return false; throw error }
}

test('无效或已过截止时间在访问来源前返回，复用实例保持原状态', t => {
  const repo = mkdtempSync(join(tmpdir(), 'hep-eval-deadline-'))
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  for (const [deadline, cancelled] of [['invalid', false], ['2020-01-01T00:00:00Z', true]]) {
    const completed = spawnSync(process.execPath, [join(adapter, 'dsh-eval.mts'), '--repo', repo, '--source', 'business:missing', '--instance-name', 'existing'], {
      env: { ...process.env, HARNESS_EVAL_DEADLINE_AT: deadline, HEP_PYTHON: '/unavailable/python' }, encoding: 'utf8', timeout: 10_000,
    })
    assert.equal(completed.status, 2, completed.stderr)
    const { instance_owned, instance_stopped, cleanup_complete, cancelled: response } = JSON.parse(completed.stdout)
    assert.deepEqual([instance_owned, instance_stopped, cleanup_complete, response], [false, false, true, cancelled])
    assert.equal(existsSync(join(repo, 'evolution')), false)
  }
})

async function probe(t, mode, waitForMarker, cancelDuringCleanup = false) {
  const repo = mkdtempSync(join(tmpdir(), 'hep-eval-cancel-'))
  const { agent } = createBusinessRepository(repo, { id: 'cancel-fixture' })
  const runId = 'run-' + randomUUID(), run = join(repo, 'evolution/runs', runId)
  const write = (name, value) => writeFileSync(join(repo, name), value)
  write('workspace.json', JSON.stringify({ schemaVersion: 1, id: 'workspace-fixture' }))
  write('config/business-model-default.json', JSON.stringify({ schema_version: '1.2', default: { provider: 'fixture-direct', model: 'fixture-model', reasoningEffort: 'off' } }))
  writeFileSync(join(agent, 'evaluation.md'), '# 评测\n\n#### U-BASIC-001 核对\n\n**用户输入**\n\n> 核对固定材料。\n\n**预期**\n\n回读固定记录。\n')
  writeFileSync(join(agent, 'dsh/managed/main.patch.yml'), [
    '- id: agent-default-model', '  config:', '    provider: fixture-direct', '    model: fixture-model',
    '- id: llm-pi-ai', '  config:', '    providers:', '      fixture-direct:', '        models:', '          - id: fixture-model', '',
  ].join('\n'))
  writeFileSync(join(repo, 'docker'), '#!/bin/sh\ncase "$1" in ps|network|volume) exit 0;; *) exit 9;; esac\n', { mode: 0o755 })
  const child = spawn(process.execPath, [join(adapter, 'fixtures/evaluation-cancellation.mjs'), repo, mode, runId], {
    cwd: repo, env: { ...process.env, HEP_ROOT: join(adapter, '../../../..'), HEP_TEST_INSTANCE_REGISTRY: 'file',
      HARNESS_PLATFORM_SERVICE_ROOT: process.env.HARNESS_PROGRAM_ROOT,
      HARNESS_EVAL_DEADLINE_AT: new Date(Date.now() + 20_000).toISOString(), PATH: `${repo}:${process.env.PATH}`,
      HEP_PYTHON: '/unavailable/python' }, stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = '', error = '', done = false
  child.stdout.setEncoding('utf8').on('data', value => { output += value })
  child.stderr.setEncoding('utf8').on('data', value => { error += value })
  const completion = new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('close', code => { done = true; resolve(code) })
  })
  t.after(async () => {
    if (!done) {
      child.kill('SIGTERM')
      const timer = AbortSignal.timeout(3_000)
      try { await Promise.race([completion, delay(3_100, null, { signal: timer })]) }
      catch (failure) { if (!timer.aborted) throw failure; child.kill('SIGKILL') }
    }
    for (const path of ['startup.pid', 'driver-pids.json']) {
      if (!existsSync(join(repo, path))) continue
      for (const pid of [readJson(join(repo, path))].flat()) {
        if (!running(pid)) continue
        try { if (readlinkSync(`/proc/${pid}/cwd`) === repo) process.kill(pid, 'SIGKILL') }
        catch (failure) { if (!['ESRCH', 'ENOENT'].includes(failure.code)) throw failure }
      }
    }
    rmSync(repo, { recursive: true, force: true })
  })
  async function marker(name) {
    const deadline = performance.now() + 10_000
    while (!existsSync(join(repo, name))) {
      assert.ok(!done && performance.now() < deadline, `未观察到 ${name}\n${error}\n${output}`)
      await delay(20)
    }
  }
  if (waitForMarker) {
    await marker(waitForMarker)
    assert.equal(child.kill('SIGTERM'), true)
  }
  if (cancelDuringCleanup) {
    await marker('stopping')
    assert.equal(child.kill('SIGTERM'), true)
  }
  assert.equal(await completion, 2, error)
  const result = JSON.parse(output)
  assert.equal(result.run_id, runId, error)
  return { result, run, repo, receipt: readJson(join(run, 'execution.json')), manifest: readRunManifest(join(run, 'run.yaml')) }
}

test('运行中取消会回收原 Driver 与继承进程，重复信号仍完成清理和封存', async t => {
  const { result, repo, receipt, manifest } = await probe(t, 'driver', 'driver-pids.json', true)
  for (const pid of readJson(join(repo, 'driver-pids.json'))) assert.equal(running(pid), false)
  assert.ok(existsSync(join(repo, 'stopped')))
  assert.deepEqual([result.cancelled, result.instance_stopped, result.cleanup_complete, receipt.status, manifest.status], [true, true, true, 'cancelled', 'cancelled'])
})

test('复用实例取消时回收评测进程并保留实例', async t => {
  const { result, repo, receipt } = await probe(t, 'existing', 'driver-pids.json')
  for (const pid of readJson(join(repo, 'driver-pids.json'))) assert.equal(running(pid), false)
  assert.equal(existsSync(join(repo, 'stopped')), false)
  assert.deepEqual([result.cancelled, result.instance_stopped, result.instance_owned, result.cleanup_complete, receipt.status], [true, false, false, true, 'cancelled'])
})

test('初始化交接时取消仍保存原 Run，评测实例未启动', async t => {
  const { result, repo, manifest } = await probe(t, 'handoff')
  assert.equal(existsSync(join(repo, 'started')), false)
  assert.equal(existsSync(join(repo, 'stopped')), false)
  assert.equal(result.cancelled, true)
  assert.equal(manifest.status, 'cancelled')
})

for (const registered of [false, true]) {
  test(registered ? '取消未完成启动时回收已有登记' : '取消未完成启动且已证明资源不存在时跳过停止', async t => {
    const { result, repo, receipt } = await probe(t, registered ? 'starting-registered' : 'starting-absent', 'startup.pid')
    assert.equal(running(Number(readFileSync(join(repo, 'startup.pid'), 'utf8'))), false)
    assert.equal(existsSync(join(repo, 'stopped')), registered)
    assert.deepEqual([result.cancelled, result.instance_stopped, result.cleanup_complete, receipt.status, receipt.failure_reason],
      [true, true, true, 'cancelled', 'evaluation-interrupted'])
  })
}

test('试次写入后收到信号只记录一次，封存状态为取消', async t => {
  const { result, manifest, run } = await probe(t, 'record')
  const rows = readFileSync(join(run, 'results.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].input_id, 'U-BASIC-001')
  assert.equal(result.cancelled, true)
  assert.equal(manifest.status, 'cancelled')
})

test('清理完成时首次收到取消信号，仍如实封存先前的运行失败', async t => {
  const { result, manifest, receipt } = await probe(t, 'post-cleanup')
  assert.equal(result.instance_stopped, true)
  assert.equal(result.cleanup_complete, true)
  assert.equal(manifest.status, 'failed')
  assert.equal(receipt.failure_reason, 'fixture-primary-failure')
})

for (const [mode, ready, reason] of [
  ['stop-failed', 'driver-pids.json', 'evaluation-interrupted'],
  ['cleanup-failed', undefined, 'driver-container-stop-unconfirmed'],
]) {
  test(`清理无法确认时 Run 保留失败状态（${mode}）`, async t => {
    const { result, manifest, receipt, repo } = await probe(t, mode, ready)
    assert.equal(existsSync(join(repo, 'stopped')), true)
    assert.equal(result.cleanup_complete, false)
    assert.equal(receipt.failure_reason, reason)
    assert.equal(manifest.status, 'failed')
  })
}
