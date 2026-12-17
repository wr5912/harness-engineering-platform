import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { createServer as createHttpServer } from 'node:http'
import { createServer as createSocketServer } from 'node:net'
import test from 'node:test'
import { apply } from './sdk-preset.mts'
import { sdkExecutionStatus } from './sdk-instance-state.mts'
import { runSdk, sdkCliSummary, sdkRootOutcome } from './sdk-runner.mts'
import { sdkControlStatus } from './sdk-control-client.mts'
import { issueSdkDirectoryTask, sdkDirectoryOperation } from './sdk-task.mts'
import { readHostSdkInput, readSdkInput } from './sdk-input.mts'
import { chmodSync, closeSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createRequire } from 'node:module'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const sdkBinding = { workspaceId: 'workspace-test', agentId: 'agent-test', instanceId: 'instance-test',
  operationId: 'request-test', sourceRef: `git:${'a'.repeat(40)}` }
const directoryRequest = { operation: sdkDirectoryOperation }

test('SDK 本机只读工作目录拒绝缺 Task、过期、异 Session 和提示词替换', async () => {
  const cwd = '/work/harness/workspace', emit = () => assert.fail('拒绝前不应启动 SDK')
  const task = issueSdkDirectoryTask(sdkBinding, cwd)
  assert.throws(() => issueSdkDirectoryTask({ ...sdkBinding, sourceRef: 'worktree' }, cwd), /固定来源/)
  await assert.rejects(runSdk({ cwd }, directoryRequest, emit), /Task 与本次/)
  await assert.rejects(runSdk({ cwd, task: { ...task, sessionId: 'another-session' } }, directoryRequest, emit), /Task 与本次/)
  await assert.rejects(runSdk({ cwd, task: issueSdkDirectoryTask(sdkBinding, cwd, Date.now() - 61_000) }, directoryRequest, emit), /已失效/)
  await assert.rejects(runSdk({ cwd, task }, { ...directoryRequest, session_id: 'another-session' }, emit), /不接受其他操作或会话参数/)
  await assert.rejects(runSdk({ cwd, task }, { input: 'fixture prompt' }, emit), /不接受其他操作或会话参数/)
  await assert.rejects(runSdk({ cwd }, { input: 'fixture prompt', session_id: task.sessionId }, emit), /不能通过 SDK 提示词入口恢复/)
})

test('仅宿主 SDK 输入接受中性 Task，请求体不能提供执行主体或目标会话', t => {
  const directory = mkdtempSync(join(tmpdir(), 'hep-sdk-task-input-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const path = join(directory, 'input.json')
  writeFileSync(path, JSON.stringify(directoryRequest))
  assert.deepEqual(readHostSdkInput(path), directoryRequest)
  assert.throws(() => readSdkInput(path), /须包含非空 input/)
  writeFileSync(path, JSON.stringify({ ...directoryRequest, session_id: 'another-session' }))
  assert.throws(() => readHostSdkInput(path), /须包含非空 input/)
  const task = issueSdkDirectoryTask(sdkBinding, '/work/harness/workspace')
  writeFileSync(path, JSON.stringify({ input: 'fixture prompt', session_id: task.sessionId }))
  assert.throws(() => readHostSdkInput(path), /不能通过 SDK 提示词入口恢复/)
})

test('SDK 原生关闭失败仍清理本次操作的进程信号监听', async t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-sdk-close-failure-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const [name, code] of [
    ['dsh-app-boot', 'export {}'],
    ['dsh-sdk-client', `export class HarnessClient {
      start() {}
      async initialize({ model }) {
        if (model === 'interrupted') process.rawListeners('SIGTERM').at(-1)()
        throw new Error('fixture initialization failed')
      }
      async close() { throw new Error('fixture native close failed') }
    }`],
  ]) {
    const directory = join(root, 'node_modules/@deepseek-ai', name)
    mkdirSync(directory, { recursive: true })
    writeFileSync(join(directory, 'package.json'), JSON.stringify({ type: 'module', exports: './index.js' }))
    writeFileSync(join(directory, 'index.js'), code)
  }
  const signals = ['SIGINT', 'SIGTERM']
  const before = signals.map(signal => process.rawListeners(signal))
  t.after(() => {
    for (const [index, signal] of signals.entries()) {
      for (const listener of process.rawListeners(signal)) {
        if (!before[index].includes(listener)) process.removeListener(signal, listener)
      }
    }
  })
  for (const model of ['fixture', 'interrupted']) {
    await assert.rejects(runSdk({ dshHome: root, cwd: root, patches: [], provider: 'fixture', model },
      { input: 'fixture' }, () => assert.fail('初始化失败后不可发布事件'), join(root, 'package.json')), /fixture native close failed/)
    assert.deepEqual(signals.map(signal => process.rawListeners(signal)), before)
  }
})

function nativeSdkFixture(t, prefix) {
  const arch = process.arch === 'arm64' ? 'arm64' : 'amd64'
  const anchor = fileURLToPath(new URL(`../../../../.hep/state/deploy-platform-assets/${arch}/dsh/apps/cli/package.json`, import.meta.url))
  const dshBin = resolve(anchor, '../lib/bin.js')
  if (!existsSync(dshBin)) return t.skip('此工作区缺少已准备的锁定 DSH')
  const root = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const cwd = join(root, 'workspace'), home = join(root, 'home')
  mkdirSync(cwd)
  mkdirSync(join(home, 'profiles/sdk'), { recursive: true })
  copyFileSync(new URL('./verification-home-controls/sdk-profile.package.json', import.meta.url), join(home, 'profiles/sdk/package.json'))
  return { root, anchor, dshBin, cwd, home }
}

test('真实 DSH SDK stdio 读取 Task 自有原生 Session 目录并拒绝重放', { timeout: 45_000 }, async t => {
  const fixture = nativeSdkFixture(t, 'hep-sdk-task-read-')
  if (!fixture) return
  const { anchor, dshBin, cwd, home } = fixture
  const task = issueSdkDirectoryTask(sdkBinding, cwd)
  const options = { dshBin, cwd, dshHome: home, patches: [], provider: 'deepseek-official', model: 'deepseek-v4-flash', reasoningEffort: 'off', task,
    env: { PATH: process.env.PATH, HOME: home, DSH_TELEMETRY_DISABLED: '1', DEEPSEEK_API_KEY: 'fixture-no-model-request' } }
  const events = []
  const receipt = await runSdk(options, directoryRequest, event => events.push(event), anchor)
  assert.equal(receipt.status, 'completed')
  assert.equal(receipt.working_directory, cwd)
  assert.equal(receipt.session_id, task.sessionId)
  assert.deepEqual(receipt.task.subject, task.subject)
  assert.equal(receipt.task.operationId, sdkBinding.operationId)
  assert.equal(Object.hasOwn(receipt.task, 'nonce'), false)
  assert.deepEqual(events, [{ type: 'initialized', session_id: task.sessionId }])
  await assert.rejects(runSdk(options, directoryRequest, () => assert.fail('重放前不应启动 SDK'), anchor), /已使用/)

  const { HarnessClient } = await import(createRequire(anchor).resolve('@deepseek-ai/dsh-sdk-client'))
  const client = new HarnessClient({ ...options, profile: 'sdk', processCwd: cwd })
  try {
    await client.initialize({ cwd, provider: options.provider, model: options.model, reasoningEffort: options.reasoningEffort })
    await client.resumeSession(task.sessionId)
    assert.equal(await client.getWorkingDirectory(task.sessionId), cwd)
  } finally { await client.close() }
})

test('真实 SDK Profile 经私有通道确认 R02，实际模型和工具均未进入', { timeout: 45_000 }, async t => {
  const fixture = nativeSdkFixture(t, 'hep-sdk-control-')
  if (!fixture) return
  const { root, anchor, dshBin, cwd, home } = fixture
  const controlRoot = join(root, 'control')
  const control = { socketPath: join(root, 'control.sock'), capabilityFile: join(root, 'capability'), operationId: 'fixture-sdk-op' }
  const token = randomBytes(32).toString('base64url')
  const scope = { workspaceId: 'workspace-sdk-fixture', agentId: 'agent-fixture', instanceId: 'instance-fixture',
    runtimeInstanceId: 'local-fixture', runtimeGeneration: control.operationId, operationId: control.operationId,
    sourceRef: `git:${'a'.repeat(40)}`, sourceDigest: `sha256:${'b'.repeat(64)}`, providerBindingRevision: `sha256:${'c'.repeat(64)}` }
  const providers = { authentication: 'fixture-auth', identityTrust: 'fixture-trust' }
  const requests = []
  let bindingDigest, modelCalls = 0, promptAllowed = false
  const broker = createSocketServer(socket => {
    let line = ''
    socket.on('data', bytes => {
      line += bytes.toString('utf8')
      if (!line.endsWith('\n')) return
      const request = JSON.parse(line)
      requests.push(request.type)
      assert.equal(request.version, 1)
      assert.equal(request.token, token)
      assert.equal(request.operationId, control.operationId)
      if (request.type === 'bootstrap') {
        socket.end(JSON.stringify({ ok: true, scope, subject: 'fixture-machine', expiresAt: Date.now() + 60_000, providers }) + '\n')
        return
      }
      if (request.type === 'ack') {
        assert.deepEqual(request.scope, scope)
        assert.match(request.bindingDigest, /^sha256:[a-f0-9]{64}$/)
        bindingDigest = request.bindingDigest
      }
      assert.ok(bindingDigest)
      socket.end(JSON.stringify({ ok: true, scope, bindingDigest, acknowledged: true, promptAllowed }) + '\n')
    })
  })
  const model = createHttpServer((_request, response) => { modelCalls++; response.writeHead(503).end() })
  const socketDirectory = openSync(root, 'r')
  t.after(async () => {
    try { await Promise.all([broker, model].map(server => server.listening ? new Promise(resolve => server.close(resolve)) : undefined)) }
    finally { closeSync(socketDirectory) }
  })
  mkdirSync(join(controlRoot, 'lib'), { recursive: true })
  writeFileSync(control.capabilityFile, token, { mode: 0o600 })
  writeFileSync(join(controlRoot, 'package.json'), JSON.stringify({ type: 'module' }))
  const r02 = new URL('../../hep-business-control-client/', import.meta.url)
  for (const [name, source] of [['contracts', 'contracts/binding.ts'], ['core', 'src/core.ts'], ['dsh-adapter', 'src/dsh-adapter.ts']]) {
    writeFileSync(join(controlRoot, 'lib', `${name}.js`), `export * from ${JSON.stringify(new URL(source, r02).href)}\n`)
  }
  broker.listen(`/proc/self/fd/${socketDirectory}/control.sock`)
  model.listen(0, '127.0.0.1')
  await Promise.all([once(broker, 'listening'), once(model, 'listening')])
  const patch = join(root, 'control.patch.json')
  writeFileSync(patch, JSON.stringify([
    ...['tool-registry-native', 'tool-registry-ptc', 'schedule', 'tool-schedule', 'tool-plugin-manager', 'tool-skill'].map(id => ({ id, disabled: true })),
    { id: 'llm-deepseek', config: { baseURL: `http://127.0.0.1:${model.address().port}`, apiKeyEnv: 'DEEPSEEK_API_KEY' } },
    { insert: [{ id: 'harness-sdk-business-control', name: new URL('./sdk-control-plugin.mts', import.meta.url).href, config: { ...control, controlRoot } }] },
    { id: 'sdk-jsonrpc-server', inject: ['sdkAppStartup', 'loader', 'sdkBusinessControlReady'] },
  ]))
  const events = []
  await assert.rejects(runSdk({ dshBin, cwd, dshHome: home, patches: [patch], provider: 'deepseek-official',
    model: 'deepseek-v4-flash', reasoningEffort: 'off', control, initializeTimeoutMs: 20_000,
    env: { PATH: process.env.PATH, HOME: home, DSH_TELEMETRY_DISABLED: '1', DEEPSEEK_API_KEY: 'fixture-not-used',
      NODE_OPTIONS: '--experimental-transform-types' } }, { input: 'fixture' }, event => events.push(event), anchor), /没有可执行的动作授权/)
  assert.deepEqual(requests, ['bootstrap', 'ack', 'status'])
  assert.equal(modelCalls, 0)
  assert.deepEqual(events, [{ type: 'sdk-control-ack', sdk_operation_id: scope.operationId,
    runtime_generation: scope.runtimeGeneration, binding_digest: bindingDigest }])
  const signal = AbortSignal.timeout(3000)
  promptAllowed = true
  await assert.rejects(sdkControlStatus(control, signal), /控制通道不可用或回执无效/)
  chmodSync(control.capabilityFile, 0o644)
  await assert.rejects(sdkControlStatus(control, signal), /控制通道不可用或回执无效/)
  assert.deepEqual(requests, ['bootstrap', 'ack', 'status', 'status'])
})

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
    const target = join(directory, 'sdk-example'); mkdirSync(target)
    const old = JSON.stringify({ profile: 'sdk', status: 'completed', sdk_operation_id: 'old-operation' })
    writeFileSync(join(target, 'instance.json'), old)
    const marker = join(directory, 'stop-requested'); writeFileSync(marker, '')
    const config = join(directory, 'launch.json')
    writeFileSync(config, JSON.stringify({ target, name: 'sdk-example', project: 'sdk-example', contract: {}, identity: {},
      manifest: { sdk_operation_id: 'new-operation', asset_root: directory } }))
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

test('启用业务控制时宿主拒绝当前未接入 H04 的 SDK 只读任务', t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-sdk-controlled-task-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'config'))
  writeFileSync(join(root, 'config/business-access.json'), JSON.stringify({ schemaVersion: 1, enabled: true, agents: [] }))
  const target = join(root, 'sdk-example'), launch = join(root, 'launch.json')
  writeFileSync(launch, JSON.stringify({ target, name: 'sdk-example', project: 'sdk-example', contract: { source_ref: sdkBinding.sourceRef },
    manifest: { asset_root: root }, identity: {}, input: directoryRequest }))
  const worker = spawnSync(process.execPath, [fileURLToPath(new URL('./sdk-instance.mts', import.meta.url)), launch], {
    env: { ...process.env, HOME: root, PATH: root }, encoding: 'utf8', timeout: 10_000,
  })
  assert.equal(worker.status, 1, worker.stderr)
  assert.match(worker.stderr, /启用业务控制的工作区尚不支持/)
  assert.equal(existsSync(target), false)
})

function stageSdkWorker(source, adapter) {
  copyFileSync(join(source, 'sdk-instance.mts'), join(adapter, 'sdk-instance.mts'))
  for (const file of ['instance-compose.mts', 'instance-execution.mts', 'sdk-control-profile.mts', 'sdk-instance-state.mts',
    'sdk-managed-control.mts', 'sdk-task.mts', 'evaluation-workspace.mts', 'managed-instance-launch-report.mts',
    'profile-compat.mts']) {
    symlinkSync(join(source, file), join(adapter, file))
  }
  const assets = join(adapter, '../../../host/hep-assets')
  mkdirSync(assets, { recursive: true })
  symlinkSync(join(source, '../../../host/hep-assets/contracts'), join(assets, 'contracts'))
  symlinkSync(join(source, '../../../host/hep-context'), join(adapter, '../../../host/hep-context'))
}

function sdkLaunchFixture(t, scenario = {}) {
  const root = mkdtempSync(join(tmpdir(), 'hep-sdk-launch-boundary-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const program = join(root, 'program')
  const data = join(root, 'data')
  const adapter = join(program, 'packages/runtime/hep-business-runtime/adapter')
  const source = fileURLToPath(new URL('.', import.meta.url))
  const marker = join(root, 'stop-requested')
  const database = join(root, 'database.json')
  const trace = join(root, 'registry.jsonl')
  const dockerTrace = join(root, 'docker.jsonl')
  const bin = join(root, 'bin')
  const name = 'fixture-sdk', project = 'fixture-project', operationId = 'fixture-current-operation'
  const target = join(data, 'instances', name)
  const resultFile = join(target, 'sdk-result.json')
  for (const directory of [adapter, join(program, '.hep/state/config'), join(program, 'apps/cli'), bin, target]) {
    mkdirSync(directory, { recursive: true })
  }
  stageSdkWorker(source, adapter)
  writeFileSync(join(program, '.hep/state/config/hep-platform.env'), 'HEP_INSTANCE_PG_ENABLED=true\n')
  writeFileSync(join(program, 'apps/cli/package.json'), JSON.stringify({ exports: { './instance-io': './instance-io.mts' } }))
  writeFileSync(join(program, 'apps/cli/instance-io.mts'), `
import assert from 'node:assert/strict'
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
const [operation, program, data, name, expected] = process.argv.slice(2)
assert.equal(program, ${JSON.stringify(program)})
assert.equal(data, ${JSON.stringify(data)})
if (operation !== 'authority') assert.equal(name, ${JSON.stringify(name)})
const payload = operation === 'write' ? JSON.parse(readFileSync(0, 'utf8')) : null
appendFileSync(${JSON.stringify(trace)}, JSON.stringify({ operation, expected, payload }) + '\\n')
const options = ${JSON.stringify(scenario)}
const database = ${JSON.stringify(database)}
if (operation === 'authority') console.log(JSON.stringify({ enabled: !options.file }))
else if (operation === 'read') {
  if (options.unreadable) { console.error('实例登记已断连'); process.exit(1) }
  console.log(readFileSync(database, 'utf8'))
} else {
  if (options.cancel && payload.status === 'starting') writeFileSync(${JSON.stringify(marker)}, '')
  if (options.replaceOnCommit && expected !== undefined) {
    writeFileSync(database, JSON.stringify({ profile: 'sdk', sdk_operation_id: 'newer-operation' }))
    console.error('实例登记已切换运行代次'); process.exit(1)
  }
  if (expected !== undefined) assert.equal(JSON.parse(readFileSync(database, 'utf8')).sdk_operation_id, expected)
  writeFileSync(database, JSON.stringify(payload))
  console.log('{}')
}
`)
  writeFileSync(join(bin, 'docker'), `#!${process.execPath}
const fs = require('node:fs')
const args = process.argv.slice(2)
fs.appendFileSync(${JSON.stringify(dockerTrace)}, JSON.stringify(args) + '\\n')
if (args[0] === 'compose') {
  const result = { type: 'result', status: 'completed', session_id: 'fixture-session' }
  if (${Boolean(scenario.cancelDuringRuntime)}) {
    fs.writeFileSync(${JSON.stringify(marker)}, '')
    result.final_response = 'fixture-text-after-stop'
  }
  console.log(JSON.stringify(result))
} else if (args[0] !== 'ps') process.exitCode = 92
`, { mode: 0o700 })
  const plan = { target, name, project,
    manifest: { asset_root: data, name, project, sdk_operation_id: operationId },
    contract: { profile_manifest: join(source, 'verification-home-controls/sdk-profile.package.json'),
      preset_id: name, workspace: data, presets: data, managed: data, candidate_root: data, patch: '/opt/dsh-managed/fixture.yml' },
    identity: { image_id: 'fixture-image' }, input: { input: 'inert fixture' }, modelRuntime: root,
    modelPatch: '[]', environmentNames: [],
  }
  const launch = join(target, 'sdk-launch.json')
  const oldRegistration = join(target, 'instance.json')
  const run = (overrides = {}, declaredEnvironment = {}) => {
    writeFileSync(launch, JSON.stringify({ ...plan, ...overrides }), { mode: 0o600 })
    return spawnSync(process.execPath, [join(adapter, 'sdk-instance.mts'), launch], {
      env: { HOME: root, PATH: bin, HARNESS_SDK_STOP_FILE: marker, ...declaredEnvironment },
      encoding: 'utf8', timeout: 10_000,
    })
  }
  const rows = path => existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n').map(JSON.parse) : []
  return { target, operationId, resultFile, database, oldRegistration, run, calls: () => rows(trace), docker: () => rows(dockerTrace) }
}

test('SDK 计划缺少有效环境声明或需要业务控制时不写 HOME 或启动容器', t => {
  for (const [overrides, reason] of [
    [{ environmentNames: null }, /SDK 启动计划.*环境/u],
    [{ manifest: { asset_root: '/must-not-open', business_control: {} } }, /受控 SDK 尚未接入 R02/u],
  ]) {
    const fx = sdkLaunchFixture(t)
    const worker = fx.run(overrides)
    assert.equal(worker.status, 1, worker.stderr)
    assert.match(worker.stderr, reason)
    assert.equal(worker.stdout, '')
    assert.equal(existsSync(join(fx.target, 'dsh-home')), false)
    assert.deepEqual(fx.calls(), [])
    assert.deepEqual(fx.docker(), [])
  }
})

test('SDK 投影复用已有文件时重新落实私有输入与选项权限', t => {
  const fx = sdkLaunchFixture(t)
  const runtime = join(fx.target, 'sdk-runtime')
  mkdirSync(runtime)
  for (const file of ['input.json', 'options.json']) writeFileSync(join(runtime, file), '{}', { mode: 0o644 })
  const worker = fx.run()
  assert.equal(worker.status, 0, worker.stderr)
  for (const file of ['input.json', 'options.json']) assert.equal(statSync(join(runtime, file)).mode & 0o777, 0o600)
})

test('SDK 登记按工作区权威选择文件或数据库，并只在同代次确认终态', t => {
  for (const file of [false, true]) {
    const fx = sdkLaunchFixture(t, { file })
    const worker = fx.run()
    assert.equal(worker.status, 0, worker.stderr)
    const [launch, result] = worker.stdout.trim().split('\n').map(JSON.parse)
    assert.equal(launch.sdk_operation_id, fx.operationId)
    assert.equal(result.status, 'completed')
    assert.equal(result.session_id, 'fixture-session')
    const registered = JSON.parse(readFileSync(file ? fx.oldRegistration : fx.database, 'utf8'))
    assert.equal(registered.sdk_operation_id, fx.operationId)
    assert.equal(registered.status, 'completed')
    assert.equal(existsSync(file ? fx.database : fx.oldRegistration), false)
    const calls = fx.calls()
    assert.equal(calls[0].operation, 'authority')
    assert.deepEqual(calls.filter(call => call.operation === 'write').map(call => [call.payload.status, call.expected]),
      file ? [] : [['starting', undefined], ['completed', fx.operationId]])
    const compose = JSON.parse(readFileSync(join(fx.target, 'compose.yaml'), 'utf8'))
    assert.equal(Object.hasOwn(compose.services.dsh, 'ports'), false)
    assert.deepEqual(fx.docker().map(args => args[0]), ['compose', 'ps'])
  }
})

test('SDK 运行环境的同名变量保留在容器投影中，宿主仍使用已绑定的登记', t => {
  const fx = sdkLaunchFixture(t)
  const declared = { HARNESS_PLATFORM_SERVICE_ROOT: join(fx.target, 'fixture-value'), HEP_TEST_INSTANCE_REGISTRY: 'file' }
  const worker = fx.run({ environmentNames: Object.keys(declared) }, declared)
  assert.equal(worker.status, 0, worker.stderr)
  assert.equal(fx.calls()[0].operation, 'authority')
  assert.equal(JSON.parse(readFileSync(fx.database, 'utf8')).sdk_operation_id, fx.operationId)
  assert.equal(existsSync(fx.oldRegistration), false)
  assert.deepEqual(JSON.parse(readFileSync(join(fx.target, 'sdk-runtime/runtime-environment.secret.json'), 'utf8')), declared)
})

test('SDK 已登记但未派发时取消，原代次收到停止回执且无 Docker 命令', t => {
  const fx = sdkLaunchFixture(t, { cancel: true })
  const worker = fx.run()
  assert.equal(worker.status, 1, worker.stderr)
  const result = JSON.parse(worker.stdout)
  assert.equal(result.status, 'stopped')
  assert.equal(result.runtime_started, false)
  assert.deepEqual(fx.calls().filter(call => call.operation === 'write').map(call => [call.payload.status, call.expected]),
    [['starting', undefined], ['stopped', fx.operationId]])
  assert.equal(JSON.parse(readFileSync(fx.resultFile, 'utf8')).sdk_operation_id, fx.operationId)
  assert.deepEqual(fx.docker(), [])
})

test('SDK 运行中收到停止登记，即使 Compose 正常退出也只提交同代次停止结果', t => {
  const fx = sdkLaunchFixture(t, { cancelDuringRuntime: true })
  const worker = fx.run()
  const [launch, result] = worker.stdout.trim().split('\n').map(JSON.parse)
  assert.equal(result.status, 'stopped')
  assert.equal(worker.status, 1, worker.stderr)
  assert.equal(launch.sdk_operation_id, fx.operationId)
  assert.equal(result.sdk_operation_id, fx.operationId)
  assert.equal(result.runtime_started, true)
  assert.equal(result.container_stopped, true)
  assert.equal(result.final_response, '')
  assert.doesNotMatch(worker.stdout, /fixture-text-after-stop/u)
  const persisted = readFileSync(fx.resultFile, 'utf8')
  assert.deepEqual(JSON.parse(persisted), result)
  assert.doesNotMatch(persisted, /fixture-text-after-stop/u)
  const registered = JSON.parse(readFileSync(fx.database, 'utf8'))
  assert.equal(registered.sdk_operation_id, fx.operationId)
  assert.equal(registered.status, 'stopped')
  assert.deepEqual(fx.calls().filter(call => call.operation === 'write').map(call => [call.payload.status, call.expected]),
    [['starting', undefined], ['stopped', fx.operationId]])
  assert.deepEqual(fx.docker().map(args => args[0]), ['compose', 'ps'])
})

test('SDK 最终 CAS 被替换代次拒绝时保留旧结果，不发布成功', t => {
  const fx = sdkLaunchFixture(t, { replaceOnCommit: true })
  writeFileSync(fx.resultFile, '原有结果\n')
  const worker = fx.run()
  assert.equal(worker.status, 1, worker.stderr)
  assert.match(worker.stderr, /实例登记已切换运行代次/u)
  assert.deepEqual(worker.stdout.trim().split('\n').map(line => JSON.parse(line).type), ['launching'])
  assert.equal(readFileSync(fx.resultFile, 'utf8'), '原有结果\n')
  assert.equal(JSON.parse(readFileSync(fx.database, 'utf8')).sdk_operation_id, 'newer-operation')
})

test('SDK 权威登记或结果文件写入失败时不发布成功，也不回退到文件登记', t => {
  const unreadable = sdkLaunchFixture(t, { unreadable: true })
  const missingAuthority = unreadable.run()
  assert.equal(missingAuthority.status, 1, missingAuthority.stderr)
  assert.doesNotMatch(missingAuthority.stdout, /"status":"completed"/u)
  assert.equal(existsSync(unreadable.oldRegistration), false)
  assert.equal(existsSync(unreadable.resultFile), false)
  assert.deepEqual(unreadable.docker(), [])

  const occupied = sdkLaunchFixture(t)
  mkdirSync(occupied.resultFile)
  writeFileSync(join(occupied.resultFile, 'keep'), '不覆盖\n')
  const failedPublication = occupied.run()
  assert.equal(failedPublication.status, 1, failedPublication.stderr)
  assert.match(failedPublication.stderr, /SDK 结果文件不是普通文件/u)
  assert.doesNotMatch(failedPublication.stdout, /"status":"completed"/u)
  assert.equal(readFileSync(join(occupied.resultFile, 'keep'), 'utf8'), '不覆盖\n')
  assert.equal(JSON.parse(readFileSync(occupied.database, 'utf8')).status, 'completed')
  assert.equal(existsSync(occupied.oldRegistration), false)
})

test('SDK worker 投影源码保留类和私有 tmpfs，历史目录不参与运行', t => {
  const temp = mkdtempSync(join(tmpdir(), 'harness-sdk-compose-'))
  t.after(() => rmSync(temp, { recursive: true, force: true }))
  const adapter = join(temp, 'packages/runtime/hep-business-runtime/adapter')
  mkdirSync(adapter, { recursive: true })
  const source = fileURLToPath(new URL('.', import.meta.url))
  stageSdkWorker(source, adapter)
  mkdirSync(join(temp, 'packages/tooling/hep-deploy'), { recursive: true })
  symlinkSync(join(source, '../../../tooling/hep-deploy/platform-support'), join(temp, 'packages/tooling/hep-deploy/platform-support'))
  const target = join(temp, 'test-sdk')
  const runtime = join(target, 'sdk-runtime')
  const legacy = join(runtime, 'node_modules', 'saved')
  mkdirSync(join(runtime, 'node_modules'), { recursive: true })
  writeFileSync(legacy, '历史内容')
  writeFileSync(join(temp, 'docker'), '#!/bin/sh\nexit 1\n', { mode: 0o700 })
  const launch = join(temp, 'launch.json')
  const contract = { profile_manifest: join(source, 'verification-home-controls/sdk-profile.package.json'),
    preset_id: 'test-sdk', workspace: temp, presets: temp, managed: temp, candidate_root: temp }
  const manifest = { workspace_id: 'workspace-sdk-fixture', asset_root: temp }
  const build = (directory, retention, registration = manifest) => {
    writeFileSync(launch, JSON.stringify({ name: 'test-sdk', project: 'sdk', target: directory, contract: { ...contract, retention }, input: { input: 'text' },
      identity: { image_id: 'sdk-test' }, manifest: registration, modelRuntime: temp, modelPatch: '[]', environmentNames: [] }))
    const worker = spawnSync(process.execPath, [join(adapter, 'sdk-instance.mts'), launch], {
      env: { HOME: temp, PATH: temp }, encoding: 'utf8', timeout: 10000,
    })
    assert.equal(worker.status, 1, worker.stderr)
    return JSON.parse(readFileSync(join(directory, 'compose.yaml')))
  }
  const ownership = { 'io.hep.workspace': manifest.workspace_id, 'io.hep.instance': 'test-sdk' }
  const compose = build(target, 'ephemeral')
  const service = compose.services.dsh
  const ephemeral = { ...ownership, 'io.hep.retention': 'ephemeral' }
  assert.deepEqual(service.labels, ephemeral)
  assert.deepEqual(compose.networks.default.labels, ephemeral)
  const ordinary = build(join(temp, 'ordinary', 'test-sdk'), undefined, { ...manifest, retention: 'ephemeral' })
  assert.deepEqual(ordinary.services.dsh.labels, ownership)
  assert.deepEqual(ordinary.networks.default.labels, ownership)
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
