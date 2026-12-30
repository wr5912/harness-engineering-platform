import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createBusinessRepository, isolateBusinessEnvironment, writeNativeHarnessFixture } from '../../support/business-workspace.mjs'
import { initializeTestWorkspace } from '../../support/resilience-program.mts'
import { sdkOperationPath, sdkOperationScratchPath } from '../../../packages/host/hep-instances/contracts/sdk-operation-paths.ts'
import { acknowledgeSdkControl, bootstrapSdkControl, sdkControlStatus } from '../../../packages/runtime/hep-business-runtime/adapter/sdk-control-client.mts'
import { registerProgramPluginSources } from '../../support/program-plugin-sources.mjs'

isolateBusinessEnvironment(test)
test.beforeEach(() => {
  process.env.NODE_OPTIONS = [process.env.NODE_OPTIONS, '--experimental-transform-types'].filter(Boolean).join(' ')
})

const programRoot = new URL('../../../', import.meta.url)
const programSources = registerProgramPluginSources(programRoot)
test.after(() => programSources.deregister())
const { createSdkHandler, stopSdkInstance } = await import('@harness-engineering-platform/hep-sdk/operations')
const sdkWorker = `import { registerProgramPluginSources } from ${JSON.stringify(new URL('../../support/program-plugin-sources.mjs', import.meta.url).href)}
registerProgramPluginSources(new URL(${JSON.stringify(programRoot.href)}))
await import(${JSON.stringify(new URL('packages/host/hep-sdk/src/worker.ts', programRoot).href)})`
const source = 'business:sdk-test'
const registrationLine = "const reg = join(process.env.HARNESS_ASSET_ROOT, '.hep/state/instances/sdk-demo')"
const completedLine = 'console.log(JSON.stringify(success))'
function fixture(t, { slow = false, fail = false, linger = false, profile = 'sdk', modelPolicy, control } = {}) {
  const controlRoot = mkdtempSync(join(tmpdir(), 'hep-sdk-operation-'))
  const paths = initializeTestWorkspace(controlRoot, { split: true })
  const root = paths.data
  cpSync(process.env.HARNESS_PROGRAM_ROOT, paths.program, { recursive: true, verbatimSymlinks: true })
  process.env.HARNESS_PROGRAM_ROOT = paths.program
  const business = createBusinessRepository(root, { id: 'sdk-test', profile, business: paths.business, managerHome: paths.home })
  const candidate = business.agent
  mkdirSync(join(candidate, 'sdk'), { recursive: true })
  writeFileSync(join(candidate, 'sdk/README.md'), '# SDK 接入\n唯一指南正文。\n')
  writeFileSync(join(candidate, 'sdk/example.ts'), "import { DeepSeekHarness } from '@deepseek-ai/dsh-sdk-client'\n")
  const cli = join(root, 'fake-cli.mjs')
  writeFileSync(cli, `import assert from 'node:assert/strict'
import { appendFileSync, existsSync, mkdirSync, writeFileSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
assert(process.argv.includes('sdk-run'))
process.on('SIGTERM', () => process.exit(0))
appendFileSync(join(${JSON.stringify(root)}, 'calls'), '1')
${registrationLine}
mkdirSync(reg, { recursive: true })
writeFileSync(join(reg, 'instance.json'), JSON.stringify({ profile: 'sdk', source_id: '${source}',
  sdk_operation_id: process.env.HARNESS_SDK_OPERATION_ID, asset_root: process.env.HARNESS_ASSET_ROOT }))
console.log('{"event":"started"}')
await delay(${slow ? 20_000 : 100})
const success = { name: 'sdk-demo', profile: 'sdk', status: 'completed', session_id: 'session-sdk-test', final_response: 'SDK调用完成' }
${fail ? "console.log(JSON.stringify({ ...success, status: 'failed', message: process.env.SDK_TEST_KEY || 'failure' })); process.exitCode = 1" : completedLine}
`)
  const stopCli = join(root, 'fake-stop.mjs')
  writeFileSync(stopCli, `import assert from 'node:assert/strict'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'
const [repoFlag, root, stop, name, versionFlag, id] = process.argv.slice(2)
assert.deepEqual([repoFlag, stop, name, versionFlag], ['--repo', 'stop', 'sdk-demo', '--expected-sdk-operation-id'])
assert.equal(JSON.parse(readFileSync(join(root, '.hep/state/instances', name, 'instance.json'), 'utf8')).sdk_operation_id, id)
`)
  const worker = join(root, 'worker.mjs')
  writeFileSync(worker, `${sdkWorker}\n${linger ? 'setTimeout(() => {}, 3000)\n' : ''}`)
  const handler = createSdkHandler(root, { worker, cli, stopCli, modelPolicy, control })
  const rpc = (method, body) => handler(method, body, new AbortController().signal, undefined)
  t.after(async () => {
    const listed = await rpc('list', {})
    for (const op of listed.value ?? []) if (['starting', 'running', 'unknown', 'stopping'].includes(op.status)) {
      await rpc('stop', { operation_id: op.id })
      await terminal(rpc, op.id).catch(() => {})
    }
    rmSync(controlRoot, { recursive: true, force: true })
  })
  return { root, candidate, business, rpc, handler, cli, stopCli }
}
const operationFile = (root, id) => join(sdkOperationPath(root, id), 'operation.json')
const scratchFor = (root, id) => sdkOperationScratchPath(root, JSON.parse(readFileSync(operationFile(root, id), 'utf8')).temporary)
const request = (id, extra = {}) => ({ request_id: id, source, instance_id: 'sdk-demo', input: '执行测试', ...extra })

async function registerControlledSdkFixture(fx, revision, groups) {
  const { value: { workspace_id: workspaceId } } = await fx.rpc('guide', { source })
  writeFileSync(join(fx.root, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: workspaceId }))
  const instance = join(fx.root, '.hep/state/instances/sdk-demo')
  mkdirSync(instance, { recursive: true })
  const row = { name: 'sdk-demo', profile: 'sdk', agent_id: 'sdk-test', asset_root: fx.root, source_id: source,
    source_ref: `git:${fx.business.commit}`, workspace_id: workspaceId, instance_id: 'sdk-fixture-instance',
    business_control: { access_mode: 'authenticated', identity_mode: 'published', source_digest: `sha256:${'a'.repeat(64)}`,
      sdk_machine_subject_id: 'sdk-fixture-subject', provider_bindings: { authentication: 'fixture-provider', identityTrust: 'fixture-identity' },
      sdk_provider_binding_revision: revision, ...(groups === undefined ? {} : { native_mcp_group_ids: groups }) } }
  writeFileSync(join(instance, 'instance.json'), JSON.stringify(row))
  return row
}

async function terminal(rpc, id, ready = () => true) {
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    const status = await rpc('status', { operation_id: id })
    assert.equal(status.ok, true, JSON.stringify(status))
    if (['completed', 'failed', 'stopped', 'unknown'].includes(status.value.status) && ready()) return status.value
    await delay(50)
  }
  throw new Error('SDK 操作未结束')
}

test('SDK 在接纳前取消不会登记操作或启动 Worker，同一请求可重新提交', { timeout: 15_000 }, async t => {
  const fx = fixture(t)
  const worker = join(fx.root, 'admission-worker.mjs')
  writeFileSync(worker, `import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
const file = join(process.argv[2], 'operation.json')
const record = JSON.parse(readFileSync(file, 'utf8'))
appendFileSync(${JSON.stringify(join(fx.root, 'worker-calls'))}, '1')
writeFileSync(file, JSON.stringify({ ...record, status: 'completed' }))
`)
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  let projections = 0, pause = false
  const handler = createSdkHandler(fx.root, { worker, modelPolicy: async () => {
    projections++
    entered.resolve()
    if (pause) await release.promise
    return { policy: {}, environment: {} }
  } })
  const id = 'sdk-admission-cancel'
  const invoke = signal => handler('start', request(id), signal)
  const before = await invoke(AbortSignal.abort())
  assert.equal(before.error?.code, 'aborted')
  assert.equal(projections, 0)
  pause = true
  const controller = new AbortController()
  const pending = invoke(controller.signal)
  await entered.promise
  const duplicate = invoke(controller.signal)
  const conflict = await handler('start', request(id, { input: '不同输入' }), controller.signal)
  assert.match(conflict.error?.message, /同一请求标识/)
  const busy = await handler('start', request('sdk-other-id'), controller.signal)
  assert.match(busy.error?.message, /该实例已有/)
  controller.abort()
  release.resolve()
  assert.equal((await pending).error?.code, 'aborted')
  assert.equal((await duplicate).error?.code, 'aborted')
  assert.equal(projections, 1)
  assert.equal(existsSync(sdkOperationPath(fx.root, id)), false)
  assert.equal(existsSync(join(fx.root, 'worker-calls')), false)
  assert.equal((await invoke(new AbortController().signal)).ok, true)
  assert.equal((await terminal(fx.rpc, id)).status, 'completed')
  assert.equal(readFileSync(join(fx.root, 'worker-calls'), 'utf8'), '1')
})

test('SDK调试从持久记录回读结果，回执丢失后同一请求不重复执行', async t => {
  const fx = fixture(t)
  const started = await fx.rpc('start', request('sdk-request-1'))
  assert.equal(started.ok, true, JSON.stringify(started))
  const done = await terminal(fx.rpc, 'sdk-request-1')
  assert.equal(done.status, 'completed'); assert.equal(done.final_response, 'SDK调用完成')
  assert.equal(done.session_id, 'session-sdk-test'); assert.equal(done.events[0].event, 'started')
  const recovered = createSdkHandler(fx.root)
  const repeated = await recovered('start', request('sdk-request-1'), new AbortController().signal)
  assert.equal(repeated.ok, true); assert.equal(repeated.value.id, done.id)
  assert.equal(readFileSync(join(fx.root, 'calls'), 'utf8'), '1')
  assert.equal((await fx.rpc('start', request('sdk-request-1', { input: '其他任务' }))).ok, false)
})

test('同实例互斥且停止会结束真实SDK调试进程，状态可查询', async t => {
  const fx = fixture(t, { slow: true })
  assert.equal((await fx.rpc('start', request('sdk-stop-1'))).ok, true)
  while (!(await fx.rpc('status', { operation_id: 'sdk-stop-1' })).value.worker_pid) await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal((await fx.rpc('start', request('sdk-stop-2'))).ok, false)
  assert.equal((await fx.rpc('stop', { operation_id: 'sdk-stop-1' })).ok, true)
  assert.equal((await terminal(fx.rpc, 'sdk-stop-1')).status, 'stopped')
})

test('SDK Worker 最终核对已持久化的停止，确认同代次停妥并清空结果文本', async t => {
  for (const [name, receipt, expected] of [
    ['已完成回执且容器停妥', { status: 'completed', container_stopped: true }, 'stopped'],
    ['已停止回执且容器停妥', { status: 'stopped', container_stopped: true }, 'stopped'],
    ['容器状态未确认', { status: 'stopped', container_stopped: null }, 'unknown'],
    ['回执来自其他代次', { status: 'stopped', sdk_operation_id: 'sdk-other-generation', container_stopped: true }, 'unknown'],
  ]) await t.test(name, async t => {
    const fx = fixture(t), id = 'sdk-stop-before-worker-signal'
    const finish = `writeFileSync(process.env.HARNESS_SDK_STOP_FILE, '')
console.log(JSON.stringify({ ...success, sdk_operation_id: process.env.HARNESS_SDK_OPERATION_ID, runtime_started: true, ...${JSON.stringify(receipt)} }))`
    writeFileSync(fx.cli, readFileSync(fx.cli, 'utf8').replace(completedLine, finish))
    assert.equal((await fx.rpc('start', request(id))).ok, true)
    const done = await terminal(fx.rpc, id)
    assert.equal(done.status, expected)
    assert.equal(done.final_response, '')
    assert.equal(JSON.stringify(done).includes('SDK调用完成'), false)
  })
})

test('SDK Worker 在辅助停止失败时采纳当前代次确认停妥的回执', async t => {
  const fx = fixture(t), id = 'sdk-stop-auxiliary-failed'
  const released = join(fx.root, 'stop-failed')
  const stopHandler = `function stopWithReceipt() {
  assert.ok(existsSync(${JSON.stringify(released)}))
  writeSync(1, JSON.stringify({ name: 'sdk-demo', profile: 'sdk', sdk_operation_id: process.env.HARNESS_SDK_OPERATION_ID,
    status: 'stopped', runtime_started: true, container_stopped: true, final_response: 'SDK调用完成' }) + '\\n')
  process.exit(0)
}
process.on('SIGTERM', stopWithReceipt)`
  const finish = `for (let attempt = 0; !existsSync(${JSON.stringify(released)}) && attempt < 300; attempt++) await delay(20)
stopWithReceipt()`
  writeFileSync(fx.cli, readFileSync(fx.cli, 'utf8')
    .replace("process.on('SIGTERM', () => process.exit(0))", stopHandler)
    .replace(completedLine, finish))
  writeFileSync(fx.stopCli, `import { writeFileSync } from 'node:fs'
writeFileSync(${JSON.stringify(released)}, '')
process.exitCode = 1
`)
  assert.equal((await fx.rpc('start', request(id))).ok, true)
  const deadline = Date.now() + 5_000
  const status = async () => (await fx.rpc('status', { operation_id: id })).value
  while (!(await status()).events.some(event => event.event === 'started') && Date.now() < deadline) await delay(25)
  assert.ok((await status()).events.some(event => event.event === 'started'))
  assert.equal((await fx.rpc('stop', { operation_id: id })).ok, true)
  const input = join(scratchFor(fx.root, id), 'input.json')
  const done = await terminal(fx.rpc, id, () => !existsSync(input))
  assert.equal(existsSync(released), true)
  assert.equal(done.status, 'stopped')
  assert.equal(done.final_response, '')
  assert.equal(done.error, undefined)
})

test('SDK 启动预留期间收到停止会清除私有输入并禁止派发', { timeout: 10_000 }, async t => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  const id = 'sdk-stop-during-reservation', revision = `sha256:${'1'.repeat(64)}`
  const unexpected = () => assert.fail('停止在派发前生效')
  const fx = fixture(t, { control: {
    lifetime: t.signal, async prepare() { entered.resolve(); await release.promise; return revision },
    read: unexpected, issue: unexpected, verify: unexpected,
  } })
  await registerControlledSdkFixture(fx, revision)
  const pending = fx.rpc('start', request(id))
  try {
    await Promise.race([entered.promise, pending.then(result => assert.fail(JSON.stringify(result)))])
    const scratch = scratchFor(fx.root, id)
    assert.equal(existsSync(join(scratch, 'input.json')), true)
    const stopped = await fx.rpc('stop', { operation_id: id })
    assert.equal(stopped.ok, true, JSON.stringify(stopped))
    assert.equal(stopped.value.status, 'stopping')
    const repeated = await fx.rpc('stop', { operation_id: id })
    assert.equal(repeated.ok, true, JSON.stringify(repeated))
    assert.equal(repeated.value.status, 'stopping')
    assert.equal(existsSync(join(scratch, 'stop-requested')), true)
  } finally {
    release.resolve()
    await pending
  }
  const result = await pending
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.value.status, 'stopped')
  for (const file of ['input.json', 'control.json', 'worker.json']) assert.equal(existsSync(join(scratchFor(fx.root, id), file)), false, file)
  assert.equal(existsSync(join(fx.root, 'calls')), false)
})

test('SDK 模型投影拒绝时保留失败状态并清除未派发的输入', async t => {
  const fx = fixture(t, { modelPolicy: async () => { throw new Error('测试模型投影被拒') } })
  const id = 'sdk-prelaunch-policy-rejected'
  const result = await fx.rpc('start', request(id))
  assert.equal(result.ok, false, JSON.stringify(result))
  const { value: operation } = await fx.rpc('status', { operation_id: id })
  assert.equal(operation.status, 'failed')
  for (const file of ['input.json', 'model-policy.json', 'worker.json']) assert.equal(existsSync(join(scratchFor(fx.root, id), file)), false, file)
  assert.equal(existsSync(join(fx.root, 'calls')), false)
})

test('SDK 预留拒绝无效登记发布组并清理私有输入', async t => {
  const id = 'sdk-bad-group-reservation'
  let preparations = 0
  const unexpected = () => assert.fail('无效登记不得访问控制服务')
  const fx = fixture(t, { control: {
    lifetime: t.signal, prepare() { preparations++; return unexpected() },
    read: unexpected, issue: unexpected, verify: unexpected,
  } })
  await registerControlledSdkFixture(fx, `sha256:${'1'.repeat(64)}`, ['inventory', 'inventory'])
  const result = await fx.rpc('start', request(id))
  assert.equal(result.ok, false)
  assert.equal(preparations, 0)
  assert.match(result.error.message, /发布组登记无效/)
  const { value: operation } = await fx.rpc('status', { operation_id: id })
  assert.equal(operation.status, 'failed')
  for (const file of ['input.json', 'control.json', 'worker.json']) assert.equal(existsSync(join(scratchFor(fx.root, id), file)), false, file)
  assert.equal(existsSync(join(fx.root, 'calls')), false)
})

test('SDK 私有通道核对宿主预留的发布组并拒绝同代登记漂移', { timeout: 10_000 }, async t => {
  const id = 'sdk-frozen-group-reservation', revision = `sha256:${'1'.repeat(64)}`
  let current, identity
  const fx = fixture(t, { slow: true, control: {
    lifetime: t.signal, prepare: () => revision, read: async () => current,
    issue: async () => identity, verify: async () => identity,
  } })
  const row = await registerControlledSdkFixture(fx, revision, ['inventory'])
  const control = row.business_control
  const scope = { workspaceId: row.workspace_id, agentId: row.agent_id, instanceId: row.name, runtimeInstanceId: row.instance_id,
    runtimeGeneration: id, operationId: id, sourceRef: row.source_ref, sourceDigest: control.source_digest }
  current = { scope, subjectId: control.sdk_machine_subject_id, providers: control.provider_bindings,
    expectedProviderBindingRevision: revision, nativeMcpGroupIds: ['inventory'] }
  identity = { subject: { id: current.subjectId, kind: 'service' }, expiresAt: new Date(Date.now() + 30_000).toISOString(),
    evidence: { method: 'sdk-machine-credential', externalSubject: current.subjectId, scope: { ...scope, providerBindingRevision: revision } } }
  const started = await fx.rpc('start', request(id))
  assert.equal(started.ok, true, JSON.stringify(started))
  const connection = JSON.parse(readFileSync(join(scratchFor(fx.root, id), 'control.json'), 'utf8'))
  const bootstrap = await bootstrapSdkControl(connection, t.signal)
  assert.equal(bootstrap.subject, current.subjectId)
  assert.equal(Object.hasOwn(bootstrap, 'nativeMcpGroupIds'), false)
  const ack = await acknowledgeSdkControl(connection, bootstrap.scope, revision, t.signal)
  assert.equal(ack.bindingDigest, revision)
  assert.equal((await sdkControlStatus(connection, t.signal)).bindingDigest, revision)
  current = { ...current, nativeMcpGroupIds: ['different-inventory'] }
  await assert.rejects(sdkControlStatus(connection, t.signal), /SDK 本次控制通道不可用或回执无效/u)
  assert.equal((await fx.rpc('stop', { operation_id: id })).ok, true)
  assert.equal((await terminal(fx.rpc, id)).status, 'stopped')
})

test('调试错误保留失败，模型环境凭据不进入操作记录', async t => {
  const secret = 'sdk-fixture-private-value'
  const fx = fixture(t, { fail: true, modelPolicy: async () => ({ policy: { default: { provider: 'fixture', model: 'fixture' } }, environment: { SDK_TEST_KEY: secret } }) })
  await fx.rpc('start', request('sdk-failed-1'))
  const done = await terminal(fx.rpc, 'sdk-failed-1')
  assert.equal(done.status, 'failed'); assert.match(done.error, /REDACTED/)
  assert.equal(readFileSync(operationFile(fx.root, 'sdk-failed-1'), 'utf8').includes(secret), false)
})

test('指南读取所选版本唯一资产并提供工作区身份，无效路径不产生操作', async t => {
  const fx = fixture(t)
  const guide = await fx.rpc('guide', { source })
  assert.equal(guide.ok, true); assert.match(guide.value.workspace_id, /^workspace-/)
  assert.equal(guide.value.markdown, '# SDK 接入\n唯一指南正文。\n')
  assert.match(guide.value.example, /dsh-sdk-client/)
  assert.equal((await fx.rpc('start', request('../invalid'))).ok, false)
  assert.deepEqual((await fx.rpc('list', {})).value, [])
})

test('Web版本拒绝SDK调用，持久运行记录丢进程后标记未知且不重跑', async t => {
  const fx = fixture(t, { profile: 'web' })
  const invalid = await fx.rpc('start', request('sdk-wrong-profile'))
  assert.equal(invalid.ok, false)
  assert.match(invalid.error.message, /该版本使用 Web 方式/u)
  const directory = sdkOperationPath(fx.root, 'sdk-lost-1')
  mkdirSync(directory, { recursive: true })
  writeNativeHarnessFixture(fx.business.business, fx.candidate, 'sdk-test', { profile: 'sdk' })
  const guide = await fx.rpc('guide', { source })
  const instance = join(fx.root, '.hep/state/instances/sdk-demo'); mkdirSync(instance, { recursive: true }); writeFileSync(join(instance, 'instance.json'), JSON.stringify({ profile: 'sdk', source_id: source, sdk_operation_id: 'sdk-lost-1', asset_root: fx.root }))
  writeFileSync(join(directory, 'operation.json'), JSON.stringify({ id: 'sdk-lost-1', workspace_id: guide.value.workspace_id, instance_id: 'sdk-demo', source, status: 'running', worker_pid: 99999999, created_at: new Date().toISOString(), events: [] }))
  assert.equal((await fx.rpc('status', { operation_id: 'sdk-lost-1' })).value.status, 'unknown')
  assert.equal((await fx.rpc('start', request('sdk-new-after-lost'))).ok, false)
  assert.equal((await fx.rpc('stop', { operation_id: 'sdk-lost-1' })).value.status, 'stopped')
})

test('旧SDK操作不能停止后来同名的Web实例或另一SDK执行代次', async t => {
  const fx = fixture(t, { linger: true })
  await fx.rpc('start', request('sdk-old-operation'))
  await terminal(fx.rpc, 'sdk-old-operation')
  const directory = sdkOperationPath(fx.root, 'sdk-old-operation')
  const operation = JSON.parse(readFileSync(join(directory, 'operation.json'), 'utf8'))
  operation.status = 'unknown'; writeFileSync(join(directory, 'operation.json'), JSON.stringify(operation))
  const manifestFile = join(fx.root, '.hep/state/instances/sdk-demo/instance.json')
  for (const replacement of [{ profile: 'web', sdk_operation_id: 'sdk-old-operation' }, { profile: 'sdk', sdk_operation_id: 'sdk-new-operation' }]) {
    writeFileSync(manifestFile, JSON.stringify({ ...replacement, source_id: source, asset_root: fx.root }))
    const stopped = await fx.rpc('stop', { operation_id: 'sdk-old-operation' })
    assert.equal(stopped.ok, false); assert.match(stopped.error.message, /已被替换|不属于/)
    assert.equal(existsSync(join(scratchFor(fx.root, 'sdk-old-operation'), 'stop-requested')), false)
    assert.equal((await fx.rpc('status', { operation_id: 'sdk-old-operation' })).value.status, 'unknown')
  }
  // 测试清理只结束旧操作记录，不对替换后的实例执行停止。
  operation.status = 'stopped'; writeFileSync(join(directory, 'operation.json'), JSON.stringify(operation))
})

test('SDK 停止核对缺登记的工作区容器，其他工作区同名实例不相互阻塞', async t => {
  const fx = fixture(t)
  const bin = join(fx.root, 'bin'), docker = join(bin, 'docker')
  mkdirSync(bin)
  const path = process.env.PATH
  process.env.PATH = bin + ':' + path
  t.after(() => { process.env.PATH = path })
  const operation = { instance_id: 'sdk-demo', workspace_id: 'workspace-sdk-test' }
  const output = workspace => writeFileSync(docker, `#!/bin/sh
test "$1" = ps || exit 99
printf '%s\\n' '{"name":"hep-${workspace}-sdk-demo-dsh","workspace":"${workspace}","instance":"sdk-demo"}'
`, { mode: 0o755 })
  output('workspace-other')
  await stopSdkInstance(fx.root, operation, fx.stopCli, process.env)
  output(operation.workspace_id)
  await assert.rejects(stopSdkInstance(fx.root, operation, fx.stopCli, process.env), /缺少本次 SDK 归属登记/)
})

test('执行进程丢失完成回执时保持结果未知，官方自定义Session ID可提交恢复', async t => {
  const fx = fixture(t)
  const code = readFileSync(fx.cli, 'utf8').replace(completedLine, 'process.exitCode = 1')
  writeFileSync(fx.cli, code)
  const started = await fx.rpc('start', request('sdk-no-receipt', { session_id: 'Caller_SessionA' }))
  assert.equal(started.ok, true)
  assert.equal((await terminal(fx.rpc, 'sdk-no-receipt')).status, 'unknown')
  assert.equal((await fx.rpc('start', request('sdk-no-receipt-again'))).ok, false)
  assert.equal((await fx.rpc('stop', { operation_id: 'sdk-no-receipt' })).ok, true)
})

test('复用已完成实例在准备阶段立即停止，只结束本次CLI而不停止旧代次', async t => {
  const fx = fixture(t)
  const instance = join(fx.root, '.hep/state/instances/sdk-demo')
  mkdirSync(instance, { recursive: true })
  const old = { profile: 'sdk', source_id: source, sdk_operation_id: 'old-completed-operation', status: 'completed', asset_root: fx.root }
  writeFileSync(join(instance, 'instance.json'), JSON.stringify(old))
  writeFileSync(fx.cli, readFileSync(fx.cli, 'utf8').replace(registrationLine, 'await delay(20_000)\n' + registrationLine))
  writeFileSync(fx.stopCli, `import { writeFileSync } from 'node:fs'
writeFileSync(${JSON.stringify(join(fx.root, 'stops'))}, '1')
`)
  assert.equal((await fx.rpc('start', request('sdk-preparing-stop'))).ok, true)
  while (!(await fx.rpc('status', { operation_id: 'sdk-preparing-stop' })).value.worker_pid) await new Promise(resolve => setTimeout(resolve, 20))
  await fx.rpc('stop', { operation_id: 'sdk-preparing-stop' })
  assert.equal((await terminal(fx.rpc, 'sdk-preparing-stop')).status, 'stopped')
  assert.deepEqual(JSON.parse(readFileSync(join(instance, 'instance.json'), 'utf8')), old)
  assert.equal(existsSync(join(fx.root, 'stops')), false)
})

test('超过1MiB的最终响应不会因分块读取丢失完成回执', async t => {
  const fx = fixture(t)
  writeFileSync(fx.cli, readFileSync(fx.cli, 'utf8').replace("'SDK调用完成'", "'x'.repeat(2 * 1024 * 1024)"))
  await fx.rpc('start', request('sdk-large-response'))
  const done = await terminal(fx.rpc, 'sdk-large-response')
  assert.equal(done.status, 'completed'); assert.equal(done.final_response.length, 2 * 1024 * 1024)
})

test('SDK真实Worker跨任意UTF8字节切块保留中文emoji、逐行事件及无末尾换行回执', async t => {
  for (const newline of [true, false]) {
    const fx = fixture(t), text = '你好😀，任务结束'
    const replacement = `const frames = [{ type: 'progress', message: '轨迹中文😀' }, { ...success, final_response: ${JSON.stringify(text)} }]
for (const [index, frame] of frames.entries()) {
  const bytes = Buffer.from(JSON.stringify(frame) + (index === 0 || ${newline} ? '\\n' : ''))
  for (const byte of bytes) { writeSync(1, Buffer.from([byte])); await delay(2) }
}`
    writeFileSync(fx.cli, readFileSync(fx.cli, 'utf8').replace(completedLine, replacement))
    const id = newline ? 'sdk-utf8-lines' : 'sdk-utf8-tail'
    await fx.rpc('start', request(id))
    const done = await terminal(fx.rpc, id)
    assert.equal(done.status, 'completed'); assert.equal(done.final_response, text)
    assert.equal(done.events.find(event => event.type === 'progress').message, '轨迹中文😀')
  }
})

test('SDK stderr跨UTF8字节解码并在完整诊断上脱敏，不把未知写成完成', async t => {
  const secret = 'sdk-stderr-fixture-secret'
  const fx = fixture(t, { modelPolicy: async () => ({ policy: { default: { provider: 'fixture', model: 'fixture' } }, environment: { SDK_TEST_KEY: secret } }) })
  const replacement = `const bytes = Buffer.from('中文诊断😀 ' + process.env.SDK_TEST_KEY)
for (const byte of bytes) { writeSync(2, Buffer.from([byte])); await delay(2) }
process.exitCode = 1`
  writeFileSync(fx.cli, readFileSync(fx.cli, 'utf8').replace(completedLine, replacement))
  await fx.rpc('start', request('sdk-stderr-utf8'))
  const done = await terminal(fx.rpc, 'sdk-stderr-utf8')
  assert.equal(done.status, 'unknown'); assert.match(done.error, /中文诊断😀/)
  assert.equal(done.error.includes(secret), false)
  assert.equal(readFileSync(operationFile(fx.root, 'sdk-stderr-utf8'), 'utf8').includes(secret), false)
})


test('业务仓 SDK 入口读取当前主线并将真实资产目录交给模型投影', async t => {
  let projected
  const fx = fixture(t, { business: true, modelPolicy: async (_id, _selection, candidate) => {
    projected = candidate
    return { policy: {}, environment: {} }
  } })
  const selected = 'business:sdk-test'
  const guide = await fx.rpc('guide', { source: selected })
  assert.equal(guide.ok, true, JSON.stringify(guide))
  assert.equal(guide.value.source, selected)
  assert.match(guide.value.markdown, /唯一指南正文/)
  const started = await fx.rpc('start', request('sdk-business-main', { source: selected }))
  assert.equal(started.ok, true, JSON.stringify(started))
  assert.equal(projected, fx.candidate)
  assert.equal((await terminal(fx.rpc, 'sdk-business-main')).status, 'completed')
  assert.equal((await fx.rpc('list', { source: selected })).value.length, 1)
  assert.equal((await fx.rpc('list', { source: 'business:other' })).value.length, 0)
})

function sdkVariant(fx) {
  const variant = join(fx.candidate, 'variants', 'VAR-sdk-guide')
  mkdirSync(join(variant, 'sdk'), { recursive: true })
  cpSync(join(fx.candidate, 'dsh-home'), join(variant, 'dsh-home'), { recursive: true })
  cpSync(join(fx.candidate, 'harness.yaml'), join(variant, 'harness.yaml'))
  const writeGuide = (scope, text) => {
    writeFileSync(join(scope, 'sdk/README.md'), `${text}指南\n`)
    writeFileSync(join(scope, 'sdk/example.ts'), `export default '${text}示例'\n`)
  }
  writeGuide(fx.candidate, '主线')
  writeGuide(variant, '固定变体')
  fx.business.git(['add', '.'])
  fx.business.git(['commit', '-m', '固定 SDK 变体接入资料'])
  const draft = `${source}/variants/VAR-sdk-guide`
  const fixed = `${draft}@${fx.business.git(['rev-parse', 'HEAD'])}`
  writeGuide(variant, '草稿变体')
  return { draft, fixed, variant }
}

test('SDK 指南和模型投影使用主线、草稿和固定变体各自的真实资产', async t => {
  let projected
  const fx = fixture(t, { modelPolicy: async (_id, _selection, candidate) => {
    projected = candidate
    return { policy: {}, environment: {} }
  } })
  const { draft, fixed, variant } = sdkVariant(fx)
  for (const [selector, text] of [[source, '主线'], [draft, '草稿变体'], [fixed, '固定变体']]) {
    const guide = await fx.rpc('guide', { source: selector })
    assert.equal(guide.ok, true, JSON.stringify(guide))
    assert.equal(guide.value.source, selector)
    assert.equal(guide.value.markdown, `${text}指南\n`)
    assert.equal(guide.value.example, `export default '${text}示例'\n`)
  }
  const id = 'sdk-fixed-variant'
  const started = await fx.rpc('start', request(id, { source: fixed }))
  assert.equal(started.ok, true, JSON.stringify(started))
  assert.equal(started.value.source, fixed)
  assert.notEqual(projected, variant)
  assert.equal(readFileSync(join(projected, 'sdk/README.md'), 'utf8'), '固定变体指南\n')
  assert.equal((await terminal(fx.rpc, id)).status, 'completed')
})

test('SDK 草稿变体在模型投影和操作登记前拒绝启动', async t => {
  let projections = 0
  const fx = fixture(t, { modelPolicy: async () => {
    projections++
    return { policy: {}, environment: {} }
  } })
  const { draft } = sdkVariant(fx), id = 'sdk-draft-variant'
  const rejected = await fx.rpc('start', request(id, { source: draft }))
  assert.equal(rejected.ok, false, JSON.stringify(rejected))
  assert.match(rejected.error.message, /变体实例须使用已冻结的 Git 提交/)
  assert.equal(projections, 0)
  assert.equal(existsSync(sdkOperationPath(fx.root, id)), false)
  assert.equal(existsSync(join(fx.root, 'calls')), false)
})

test('SDK 草稿变体仍可用相同请求读取已接受的历史操作，不重派发', async t => {
  let projections = 0
  const fx = fixture(t, { modelPolicy: async () => {
    projections++
    return { policy: {}, environment: {} }
  } })
  const { draft } = sdkVariant(fx), id = 'sdk-old-draft-variant'
  const body = request(id, { source: draft })
  const guide = await fx.rpc('guide', { source: draft })
  const fingerprint = createHash('sha256').update(JSON.stringify({ source: draft, instance_id: body.instance_id, input: body.input })).digest('hex')
  const timestamp = '2026-01-01T00:00:00.000Z'
  const receipt = { id, request_id: id, fingerprint, workspace_id: guide.value.workspace_id, source: draft, instance_id: body.instance_id,
    status: 'failed', created_at: timestamp, updated_at: timestamp, events: [], error: '历史回执' }
  const directory = sdkOperationPath(fx.root, id)
  mkdirSync(directory, { recursive: true })
  const record = join(directory, 'operation.json'), bytes = JSON.stringify(receipt)
  writeFileSync(record, bytes)

  assert.deepEqual(await fx.rpc('start', body), { ok: true, value: receipt })
  const conflict = await fx.rpc('start', { ...body, input: '不同输入' })
  assert.equal(conflict.ok, false)
  assert.match(conflict.error.message, /同一请求标识已用于其他输入/)
  assert.equal(readFileSync(record, 'utf8'), bytes)
  assert.equal(projections, 0)
  assert.equal(existsSync(join(fx.root, 'calls')), false)
})

const platformCredentials = {
  HEP_LLM_API_KEY_PROVIDER: 'deepseek-official',
  HEP_PLATFORM_INJECTED_LLM_API_KEY_REF: 'DEEPSEEK_API_KEY',
  DEEPSEEK_API_KEY: 'sdk-fixture-platform',
  LOCAL_LLM_API_KEY: 'sdk-fixture-caller',
}

for (const scenario of [
  { name: '移除继承的平台注入', projected: false, workerInherited: false },
  { name: '保留实例投影的同名凭据', projected: true, workerInherited: false },
  { name: '再次清理 Worker 自身继承的注入', projected: false, workerInherited: true },
]) {
  test(`SDK 子进程环境：${scenario.name}`, async t => {
    const before = Object.fromEntries(Object.keys(platformCredentials).map(key => [key, process.env[key]]))
    Object.assign(process.env, platformCredentials)
    t.after(() => {
      for (const [key, value] of Object.entries(before)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    })
    const fx = fixture(t), worker = join(fx.root, 'probe-worker.mjs')
    const workerReceipt = join(fx.root, 'worker-environment.json')
    const cliReceipt = join(fx.root, 'cli-environment.json')
    writeFileSync(worker, `import { writeFileSync } from 'node:fs'
writeFileSync(${JSON.stringify(workerReceipt)}, JSON.stringify({
  platform: process.env.DEEPSEEK_API_KEY === 'sdk-fixture-platform',
  marked: 'HEP_PLATFORM_INJECTED_LLM_API_KEY_REF' in process.env,
  instance: process.env.DEEPSEEK_API_KEY === 'sdk-fixture-instance',
  caller: process.env.LOCAL_LLM_API_KEY === 'sdk-fixture-caller',
}))
if (${scenario.workerInherited}) Object.assign(process.env, ${JSON.stringify(platformCredentials)})
${sdkWorker}
`)
    const cliProbe = `writeFileSync(${JSON.stringify(cliReceipt)}, JSON.stringify({
  platform: process.env.DEEPSEEK_API_KEY === 'sdk-fixture-platform',
  marked: 'HEP_PLATFORM_INJECTED_LLM_API_KEY_REF' in process.env,
  instance: process.env.DEEPSEEK_API_KEY === 'sdk-fixture-instance',
  caller: process.env.LOCAL_LLM_API_KEY === 'sdk-fixture-caller',
}))
`
    const code = readFileSync(fx.cli, 'utf8')
    writeFileSync(fx.cli, code.replace(registrationLine, cliProbe + registrationLine))
    const handler = createSdkHandler(fx.root, { worker, cli: fx.cli, stopCli: fx.stopCli,
      ...(scenario.projected ? { modelPolicy: async () => ({ policy: {}, environment: { DEEPSEEK_API_KEY: 'sdk-fixture-instance' } }) } : {}) })
    const id = 'sdk-environment'
    const started = await handler('start', request(id), new AbortController().signal)
    assert.equal(started.ok, true, JSON.stringify(started))
    assert.equal((await terminal(fx.rpc, id)).status, 'completed')
    const expected = { platform: false, marked: false, instance: scenario.projected, caller: true }
    assert.deepEqual({
      worker: JSON.parse(readFileSync(workerReceipt, 'utf8')),
      cli: JSON.parse(readFileSync(cliReceipt, 'utf8')),
    }, { worker: expected, cli: expected })
    assert.equal(process.env.DEEPSEEK_API_KEY, platformCredentials.DEEPSEEK_API_KEY)
    assert.equal(process.env.HEP_PLATFORM_INJECTED_LLM_API_KEY_REF, platformCredentials.HEP_PLATFORM_INJECTED_LLM_API_KEY_REF)
  })
}
