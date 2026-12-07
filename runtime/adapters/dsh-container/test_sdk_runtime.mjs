import assert from 'node:assert/strict'
import test from 'node:test'
import { apply } from './sdk-preset.mts'
import { sdkExecutionStatus } from './sdk-instance-state.mts'
import { sdkCliSummary, sdkRootOutcome } from './sdk-runner.mts'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

function binding(recorded) {
  let listener
  const calls = []
  const ctx = {
    on(name, callback, options) { assert.equal(name, 'agent/created'); assert.equal(options.prepend, true); listener = callback },
    sessionProjections: { stateOf() { return recorded } },
    agentPresets: {
      async select(agent, id) { calls.push(['select', agent, id]) },
      async mount(scope, id) { calls.push(['mount', scope, id]) },
    },
  }
  apply(ctx, { presetId: 'sdk-business' })
  return { listener, calls }
}

test('SDK 新根会话在输入前选择固定业务 Preset，子会话保留原有绑定', async () => {
  const { listener, calls } = binding()
  const agent = { session: { header: {} }, ctx: {} }
  await listener({ agent, source: 'startup' })
  assert.deepEqual(calls, [['select', agent, 'sdk-business']])
  await listener({ agent: { session: { header: { parentSession: 'parent' } } }, source: 'startup' })
  assert.equal(calls.length, 1)
})

test('SDK 恢复使用持久 Preset，不改写已运行会话的选择事件', async () => {
  const { listener, calls } = binding('sdk-business')
  const agent = { session: { header: {} }, ctx: {} }
  await listener({ agent, source: 'resume' })
  assert.deepEqual(calls, [['mount', agent.ctx, 'sdk-business']])
})

test('SDK 恢复来源不一致时明确失败，不退回默认 Agent', async () => {
  const { listener, calls } = binding('another-business')
  await assert.rejects(listener({ agent: { session: { header: {} } }, source: 'resume' }), /不一致/)
  assert.deepEqual(calls, [])
})

test('停止信号只有在确认容器停妥后才成为 stopped', () => {
  assert.equal(sdkExecutionStatus(true, 1, undefined, { state: 'exited', stopped: true }), 'stopped')
  assert.equal(sdkExecutionStatus(true, 1, undefined, { state: 'running', stopped: false }), 'unknown')
  assert.equal(sdkExecutionStatus(true, 1, undefined, { state: 'unknown', stopped: null }), 'unknown')
  assert.equal(sdkExecutionStatus(false, 1, { status: 'stopped' }, { state: 'exited', stopped: true }), 'stopped')
  assert.equal(sdkExecutionStatus(false, 1, { status: 'stopped' }, { state: 'running', stopped: false }), 'unknown')
})

test('Compose 异常退出且无 SDK 最终回执时保留 unknown', () => {
  assert.equal(sdkExecutionStatus(false, 1, undefined, { state: 'running', stopped: false }), 'unknown')
  assert.equal(sdkExecutionStatus(false, 1, undefined, { state: 'exited', stopped: true }), 'unknown')
  assert.equal(sdkExecutionStatus(false, 0, undefined, { state: 'unknown', stopped: null }), 'unknown')
  assert.equal(sdkExecutionStatus(false, 1, { status: 'failed' }, { state: 'exited', stopped: true }), 'failed')
  assert.equal(sdkExecutionStatus(false, 0, { status: 'completed' }, { state: 'exited', stopped: true }), 'completed')
})

test('子任务失败或取消后根会话最终完成，不扩大为整体失败', () => {
  const turn = (sessionId, kind) => ({ sessionId, event: { type: 'turn/end', data: { reason: { kind } } } })
  assert.deepEqual(sdkRootOutcome('root', [turn('root', 'completed'), turn('child', 'error'), turn('root', 'completed')]), { status: 'completed' })
  assert.deepEqual(sdkRootOutcome('root', [turn('child', 'aborted'), turn('root', 'completed')]), { status: 'completed' })
})

test('根会话最后回合错误仍明确失败，缺失回执保留 unknown', () => {
  const turns = [{ sessionId: 'root', event: { type: 'turn/end', data: { reason: { kind: 'completed' } } } },
    { sessionId: 'root', event: { type: 'turn/end', data: { reason: { kind: 'error', error: { message: 'root failed' } } } } }]
  assert.deepEqual(sdkRootOutcome('root', turns), { status: 'failed', message: 'root failed' })
  assert.equal(sdkRootOutcome('root', []).status, 'unknown')
})

test('CLI 终态不重复发送超过 1 MiB 的事件数组，函数结果仍保留事件', () => {
  const events = Array.from({ length: 8 }, () => ({ type: 'tool/result', data: { text: 'x'.repeat(256 * 1024) } }))
  const result = { type: 'result', status: 'completed', session_id: 'session-example', final_response: 'ok', events }
  const summary = sdkCliSummary(result)
  assert.equal(summary.event_count, 8)
  assert.equal(Object.hasOwn(summary, 'events'), false)
  assert.ok(JSON.stringify(summary).length < 1024)
  assert.equal(result.events, events)
  assert.ok(JSON.stringify(result).length > 1024 * 1024)
})

test('准备前已有取消标记时不改写旧实例登记，也不启动 Docker', () => {
  const directory = mkdtempSync(join(tmpdir(), 'harness-sdk-prelaunch-'))
  try {
    const target = join(directory, 'instance'); mkdirSync(target)
    const old = JSON.stringify({ profile: 'sdk', status: 'completed', sdk_operation_id: 'old-operation' })
    writeFileSync(join(target, 'instance.json'), old)
    const marker = join(directory, 'stop-requested'); writeFileSync(marker, '')
    const config = join(directory, 'launch.json')
    writeFileSync(config, JSON.stringify({ target, name: 'sdk-example', project: 'sdk-example', contract: {}, identity: {}, manifest: { sdk_operation_id: 'new-operation' } }))
    const executed = spawnSync(process.execPath, [fileURLToPath(new URL('./sdk-instance.mts', import.meta.url)), config], {
      env: { ...process.env, HARNESS_SDK_STOP_FILE: marker }, encoding: 'utf8', timeout: 10000,
    })
    assert.equal(executed.status, 1, executed.stderr)
    const report = JSON.parse(executed.stdout.trim())
    assert.equal(report.status, 'stopped')
    assert.equal(report.runtime_started, false)
    assert.equal(readFileSync(join(target, 'instance.json'), 'utf8'), old)
    assert.equal(existsSync(join(target, 'dsh-home')), false)
  } finally { rmSync(directory, { recursive: true, force: true }) }
})

test('SDK worker 为模块闭包使用私有 tmpfs，历史目录保留且不参与运行', t => {
  const temp = mkdtempSync(join(tmpdir(), 'harness-sdk-compose-'))
  t.after(() => rmSync(temp, { recursive: true, force: true }))
  const adapter = join(temp, 'runtime/adapters/dsh-container')
  mkdirSync(adapter, { recursive: true })
  const source = fileURLToPath(new URL('.', import.meta.url))
  copyFileSync(join(source, 'sdk-instance.mts'), join(adapter, 'sdk-instance.mts'))
  for (const file of ['instance-compose.mts', 'instance-execution.mts', 'sdk-instance-state.mts']) {
    symlinkSync(join(source, file), join(adapter, file))
  }
  symlinkSync(join(source, '../../../platform'), join(temp, 'platform'))
  const target = join(temp, 'instance')
  const runtime = join(target, 'sdk-runtime')
  const legacy = join(runtime, 'node_modules', 'saved')
  mkdirSync(join(runtime, 'node_modules'), { recursive: true })
  writeFileSync(legacy, '历史内容')
  writeFileSync(join(temp, 'docker'), '#!/bin/sh\nexit 1\n', { mode: 0o700 })
  const launch = join(temp, 'launch.json')
  const contract = { profile_manifest: join(source, 'verification-home-controls/sdk-profile.package.json'),
    preset_id: 'test-sdk', workspace: temp, presets: temp, managed: temp, candidate_root: temp }
  writeFileSync(launch, JSON.stringify({ name: 'test-sdk', project: 'sdk', target, contract, input: { input: 'text' },
    identity: { image_id: 'sdk-test' }, manifest: {}, modelRuntime: temp, modelPatch: '[]', environmentNames: [] }))
  const worker = spawnSync(process.execPath, [join(adapter, 'sdk-instance.mts'), launch], {
    env: { HOME: temp, PATH: temp }, encoding: 'utf8', timeout: 10000,
  })
  assert.equal(worker.status, 1, worker.stderr)
  const service = JSON.parse(readFileSync(join(target, 'compose.yaml'))).services.dsh
  assert.ok(service.tmpfs.includes('/opt/node_modules:rw,noexec,nosuid,nodev,size=16m,mode=0700,uid=1000,gid=1000'))
  const inputs = service.volumes.filter(volume => volume.source.startsWith(runtime))
  assert.deepEqual(inputs.map(v => v.target).sort(), [
    'input.json', 'model.patch.json', 'options.json', 'preset.patch.json',
  ].map(file => '/opt/harness-sdk/' + file))
  assert.ok(inputs.every(volume => volume.read_only && !volume.bind.create_host_path))
  assert.equal(readFileSync(legacy, 'utf8'), '历史内容')
  const plugins = JSON.parse(readFileSync(join(runtime, 'preset.patch.json')))[0].insert
  assert.ok(plugins.some(plugin => plugin.id === 'legacy-prompt-variables' && plugin.name.endsWith('/runtime-compat/index.ts')))
})
