import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createRequire, stripTypeScriptTypes } from 'node:module'
import { connectSdkFixtureSocket } from '../../../../tests/support/sdk-workspace.mjs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { PassThrough, Readable } from 'node:stream'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { registerProgramPluginSources } from '../../../../tests/support/program-plugin-sources.mjs'
import { acknowledgeSdkControl, authorizeSdkText, bootstrapSdkControl, openSdkPtcWorker, sdkControlStatus, waitSdkPtcWorker } from './sdk-control-client.mts'
import sourceLock from './source.lock.json' with { type: 'json' }

const programSources = registerProgramPluginSources(new URL('../../../../', import.meta.url))
test.after(() => programSources.deregister())
const { openSdkControlChannel, createSdkPtcWorkerAuthority, startIsolatedPtcWorker } = await import('@harness-engineering-platform/hep-sdk/control-channel')
const programDigest = 'sha256:' + '1'.repeat(64)

async function fixture(t, authorizePtcWorker, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'hep-sdk-ptc-test-'))
  const input = '查询合成测试数据'
  const bindingDigest = 'sha256:' + 'e'.repeat(64)
  const scope = { workspaceId: 'fixture-workspace', agentId: 'fixture-agent', instanceId: 'fixture-sdk', runtimeInstanceId: 'fixture-incarnation',
    runtimeGeneration: 'operation-1', operationId: 'operation-1', sourceRef: 'git:' + 'a'.repeat(40), sourceDigest: 'sha256:' + 'b'.repeat(64) }
  const subjectId = 'fixture-machine'
  const registration = { scope, subjectId, providers: { authentication: 'auth', identityTrust: 'trust', accessAuthorization: 'access' } }
  const expiresAt = new Date(Date.now() + (options.identityMs ?? 60_000)).toISOString()
  const evidence = { scope: { ...scope, providerBindingRevision: 'sha256:' + 'c'.repeat(64) },
    method: 'sdk-machine-credential', externalSubject: subjectId, expiresAt }
  const identity = { subject: { kind: 'service', id: subjectId }, evidence, expiresAt }
  let current = registration
  const signal = AbortSignal.timeout(12_000)
  const channel = await openSdkControlChannel({ receiptDirectory: directory, temporaryDirectory: directory }, registration, {
    read: async () => current, issue: async () => identity, verify: async () => identity, lifetime: signal,
    authorizeMessage: async () => {}, authorizePtcWorker, ptcAvailability: options.ptcAvailability,
  }, input)
  t.after(async () => {
    try {
      channel.close()
      if (options.cleanupFails) await assert.rejects(channel.waitForPtcWorkers(), /回收未确认/)
      else await channel.waitForPtcWorkers()
    }
    finally { await rm(directory, { force: true, recursive: true }) }
  })
  const connection = JSON.parse(await readFile(channel.controlFile, 'utf8'))
  const boot = await bootstrapSdkControl(connection, signal)
  await acknowledgeSdkControl(connection, evidence.scope, bindingDigest, signal)
  const { textSessionId: sessionId } = await sdkControlStatus(connection, signal)
  const binding = { sessionId, bindingDigest }
  return { binding, boot, connection, channel, signal, revoke: () => { current = undefined },
    allowInput: () => authorizeSdkText(connection, binding, { inputDigest: 'sha256:' + createHash('sha256').update(input).digest('hex') }, signal),
    open: (actionId = randomUUID(), selector = binding, active = signal) => openSdkPtcWorker(connection, selector,
      { actionId, programDigest: options.programDigest ?? programDigest }, active) }
}

test('SDK PTC 缺少宿主授权时拒绝连接', async t => {
  const f = await fixture(t)
  assert.equal(f.boot.ptcAvailable, undefined)
  await f.allowInput()
  await assert.rejects(f.open(), /控制通道不可用/)
})

test('SDK PTC 引导和状态只公开当前宿主核实的可用标记', async t => {
  let eligible = true
  const f = await fixture(t, async () => undefined, { ptcAvailability: async (_evidence, sessionId) => {
    assert.match(sessionId, /^session-/)
    return eligible
  } })
  assert.equal(f.boot.ptcAvailable, true)
  assert.equal((await sdkControlStatus(f.connection, f.signal)).ptcAvailable, true)
  eligible = false
  assert.equal((await sdkControlStatus(f.connection, f.signal)).ptcAvailable, undefined)
})

test('SDK PTC 确认拒绝其它会话、失败终态与未回收 Worker', async t => {
  for (const cleanupFails of [false, true]) await t.test(cleanupFails ? '回收失败' : '终态失败', async child => {
    const terminal = Promise.withResolvers()
    const f = await fixture(child, async () => ({ expiresAt: Date.now() + 8000, async start() {
      const control = new PassThrough()
      return { control, done: terminal.promise, async close() {
        control.destroy()
        terminal.reject(new Error('运行失败'))
        if (cleanupFails) throw new Error('回收失败')
      } }
    } }), { cleanupFails })
    await f.allowInput()
    const actionId = randomUUID()
    const worker = await f.open(actionId)
    await assert.rejects(waitSdkPtcWorker(f.connection, { ...f.binding, sessionId: 'session-' + randomUUID() }, actionId, f.signal), /控制通道不可用/)
    const completion = waitSdkPtcWorker(f.connection, f.binding, actionId, f.signal)
    worker.destroy()
    await assert.rejects(completion, /控制通道不可用/)
  })
})

test('SDK PTC 已回收的授权超时 Worker 也不出具完成确认', async t => {
  let closed = 0
  const f = await fixture(t, async () => ({ expiresAt: Date.now() + 350, async start() {
    const control = new PassThrough()
    return { control, async close() { control.destroy(); closed++ } }
  } }))
  await f.allowInput()
  const actionId = randomUUID(), worker = await f.open(actionId)
  await once(worker, 'close', { signal: f.signal })
  assert.equal(closed, 1)
  await assert.rejects(waitSdkPtcWorker(f.connection, f.binding, actionId, f.signal), /控制通道不可用/)
})

test('SDK PTC 运行端提交镜像 ID 时通道直接拒绝', async t => {
  const f = await fixture(t, async () => assert.fail('不应进入宿主授权'))
  await f.allowInput()
  const { socketPath, capabilityFile, operationId } = f.connection
  const token = await readFile(capabilityFile, 'utf8')
  const socket = connectSdkFixtureSocket(socketPath, { signal: f.signal })
  socket.write(JSON.stringify({ type: 'ptc-worker', version: 1, operationId, token, ...f.binding,
    actionId: randomUUID(), programDigest, imageId: 'sha256:' + 'e'.repeat(64) }) + '\n')
  const response = []
  for await (const chunk of socket) response.push(chunk)
  assert.deepEqual(JSON.parse(Buffer.concat(response).toString('utf8')), { ok: false, error: 'sdk_control_denied' })
})

test('SDK PTC 宿主按已核验镜像授权，登记漂移时拒绝或回收', async t => {
  const image = 'sha256:' + 'a'.repeat(64)
  const replacement = 'sha256:' + 'b'.repeat(64)
  for (const scenario of ['缺少镜像', '策略拒绝', '授权期间换镜像', '启动前换镜像', '启动后换镜像']) await t.test(scenario, async subtest => {
    let selected = scenario === '缺少镜像' ? undefined : image
    let reads = 0, authorized = 0, started = 0, closed = 0
    const authority = createSdkPtcWorkerAuthority({
      async readImage(evidence) {
        assert.equal(evidence.scope.operationId, 'operation-1')
        reads++
        if (scenario === '启动前换镜像' && reads === 3) selected = replacement
        return selected
      },
      async authorize(_evidence, request) {
        authorized++
        assert.equal(request.imageId, image)
        assert.equal(request.programDigest, programDigest)
        if (scenario === '策略拒绝') throw new Error('策略拒绝')
        if (scenario === '授权期间换镜像') selected = replacement
        return { expiresAt: Date.now() + 8000 }
      },
      async start(imageId, digest) {
        started++
        assert.equal(imageId, image)
        assert.equal(digest, programDigest)
        selected = replacement
        const control = new PassThrough()
        return { control, async close() { closed++; control.destroy() } }
      },
    })
    const f = await fixture(subtest, authority)
    await f.allowInput()
    await assert.rejects(f.open(), /控制通道不可用/)
    await f.channel.waitForPtcWorkers()
    assert.equal(authorized, scenario === '缺少镜像' ? 0 : 1)
    assert.equal(started, scenario === '启动后换镜像' ? 1 : 0)
    assert.equal(closed, started)
  })
})

test('SDK PTC 验证输入、绑定、并发和一次性动作并原样传输控制字节', async t => {
  const actionId = randomUUID()
  const firstFrame = Buffer.from([0, 255, 10, 3])
  let authorizations = 0
  let closed = 0
  const f = await fixture(t, async (evidence, request) => {
    authorizations++
    assert.equal(evidence.externalSubject, 'fixture-machine')
    assert.equal(request.programDigest, programDigest)
    if (request.actionId !== actionId) return undefined
    return { expiresAt: Date.now() + 8000, async start() {
      const control = new PassThrough()
      control.write(firstFrame)
      return { control, async close() { closed++; control.destroy() } }
    } }
  })
  await assert.rejects(f.open(actionId), /控制通道不可用/)
  await f.allowInput()
  await assert.rejects(f.open(actionId, { ...f.binding, bindingDigest: 'sha256:' + 'a'.repeat(64) }), /控制通道不可用/)
  assert.equal(authorizations, 0)
  const socket = await f.open(actionId)
  const first = once(socket, 'data', { signal: f.signal })
  socket.resume()
  assert.deepEqual((await first)[0], firstFrame)
  const echo = once(socket, 'data', { signal: f.signal })
  const message = Buffer.from([7, 10, 0, 225])
  socket.write(message)
  assert.deepEqual((await echo)[0], message)
  await assert.rejects(f.open(), /控制通道不可用/)
  const stage = () => authorizeSdkText(f.connection, f.binding, { text: '合成最终输出' }, f.signal)
  await assert.rejects(stage(), /控制通道不可用/)
  const disconnected = once(socket, 'close')
  socket.destroy()
  await disconnected
  await f.channel.waitForPtcWorkers()
  assert.equal(closed, 1)
  await assert.rejects(f.open(actionId), /控制通道不可用/)
  assert.equal(authorizations, 1)
  await stage()
})

test('SDK PTC 启动时撤销登记会拒绝接入并回收 Worker', async t => {
  let closed = 0
  const f = await fixture(t, async () => ({ expiresAt: Date.now() + 8000, async start() {
    f.revoke()
    return { control: new PassThrough(), async close() { closed++ } }
  } }))
  await f.allowInput()
  await assert.rejects(f.open(), /控制通道不可用/)
  await f.channel.waitForPtcWorkers()
  assert.equal(closed, 1)
})

test('SDK PTC 在已核验身份到期时断开并回收 Worker', async t => {
  let closed = 0
  const f = await fixture(t, async () => ({ expiresAt: Date.now() + 8000, async start() {
    return { control: new PassThrough(), async close() { closed++ } }
  } }), { identityMs: 650 })
  await f.allowInput()
  const socket = await f.open()
  socket.resume()
  await once(socket, 'close', { signal: AbortSignal.timeout(2000) })
  await f.channel.waitForPtcWorkers()
  assert.equal(closed, 1)
})

const imageId = process.env.PTC_TEST_IMAGE_ID
const dshRoot = process.env.PTC_TEST_DSH_ROOT

test('锁定 DSH 的 Docker Worker 只运行宿主批准摘要的程序', { skip: imageId === undefined || dshRoot === undefined }, async t => {
  const { isolatedPtcFrameLimit, isolatedPtcOutputLimit, isolatedPtcWorkerCwd } = await import('../../../host/hep-sdk/src/ptc-worker-bootstrap.ts')
  const requireDsh = createRequire(join(dshRoot, 'packages/ptc-runtime/ptc-runtime-node/package.json'))
  const load = name => import(pathToFileURL(requireDsh.resolve(name)).href)
  const [{ Context }, { NodePtcRuntime }] = await Promise.all([load('@deepseek-ai/cordis'), load('@deepseek-ai/dsh-ptc-runtime-node')])
  const approvedProgram = 'const n: number = 21; return await tools.double({ n })'
  const prefix = 'async function __dsh_program__() {\n', suffix = '\n}'
  const executable = stripTypeScriptTypes(prefix + approvedProgram + suffix).slice(prefix.length, -suffix.length)
  const approvedDigest = 'sha256:' + createHash('sha256').update(executable).digest('hex')
  const actionId = randomUUID(), cancelledId = randomUUID(), changedId = randomUUID()
  const allowed = new Set([actionId, cancelledId, changedId])
  const authority = createSdkPtcWorkerAuthority({
    async readImage() { return imageId },
    async authorize(_evidence, request) {
      assert.equal(request.imageId, imageId)
      if (!allowed.has(request.actionId) || request.programDigest !== approvedDigest) throw new Error('测试程序未获许可')
      return { expiresAt: Date.now() + 10_000 }
    },
    start: (image, digest, signal) => startIsolatedPtcWorker(image, digest, signal, sourceLock.cli_version),
  })
  const f = await fixture(t, authority, { programDigest: approvedDigest })
  await f.allowInput()
  let currentControl
  const ctx = new Context()
  t.after(async () => { await ctx.fiber.dispose() })
  ctx.provide('fs', {})
  ctx.provide('sandboxPolicy', { defaultMode: 'read-only' })
  ctx.provide('sandbox', { async confine(argv, policy) {
    assert.equal(policy.mode, 'read-only')
    return { argv, enforcement: 'full', denialSignatures: [] }
  } })
  ctx.provide('subprocess', {
    async resolveExecutable(executable) { return executable },
    spawn({ cwd, stdio }) {
      assert.equal(cwd, isolatedPtcWorkerCwd)
      assert.equal(stdio.control, 'pipe')
      const control = currentControl
      const done = once(control, 'close').then(() => ({ exitCode: 0, signal: null }))
      queueMicrotask(() => control.resume())
      return { control, stdout: Readable.from([]), stderr: Readable.from([]), done,
        terminate: () => control.destroy(), waitForExit: async () => { await done; await f.channel.waitForPtcWorkers(); return true } }
    },
  })
  await ctx.plugin(NodePtcRuntime, { timeoutMs: 5000, maxTimeoutMs: 5000, maxMessageBytes: isolatedPtcFrameLimit, maxOutputBytes: isolatedPtcOutputLimit,
    launch: { kind: 'node-script', executable: '/usr/local/bin/node', bootstrapPath: '/opt/dsh/packages/ptc-runtime/ptc-runtime-node/lib/process.js' } })
  const seen = []
  const run = async (action, program) => {
    currentControl = await f.open(action)
    return ctx.ptcRuntime.run({ program, cwd: isolatedPtcWorkerCwd, timeoutMs: 5000,
      sandboxPolicy: { mode: 'read-only', workspaceRoot: isolatedPtcWorkerCwd }, bindings: [{ global: 'tools', functions: {
        async double(input) { seen.push(input); return input.n * 2 },
      } }], signal: f.signal })
  }
  const result = await run(actionId, approvedProgram)
  assert.deepEqual(seen, [{ n: 21 }], JSON.stringify(result))
  assert.equal(result.error, undefined, JSON.stringify(result))
  assert.equal(result.value, 42)
  const changed = await run(changedId, 'return await tools.double({ n: 7 })')
  assert.ok(changed.error, JSON.stringify(changed))
  assert.equal(changed.value, undefined)
  assert.deepEqual(seen, [{ n: 21 }])
  await f.channel.waitForPtcWorkers()
  const cancel = new AbortController()
  const worker = await f.open(cancelledId, f.binding, cancel.signal)
  const disconnected = new Promise(resolve => worker.once('close', resolve))
  const ready = once(worker, 'data', { signal: f.signal })
  worker.resume()
  await ready
  cancel.abort()
  await disconnected
  await f.channel.waitForPtcWorkers()
})

test('真实 Docker Worker 拒绝在同一批准通道提交第二次运行', { skip: imageId === undefined, timeout: 7000 }, async t => {
  const { isolatedPtcWorkerCwd } = await import('../../../host/hep-sdk/src/ptc-worker-bootstrap.ts')
  const code = 'return 42'
  const approved = 'sha256:' + createHash('sha256').update(code).digest('hex')
  const f = await fixture(t, async (_evidence, request) => request.programDigest === approved
    ? { expiresAt: Date.now() + 5000, start: signal => startIsolatedPtcWorker(imageId, approved, signal, sourceLock.cli_version) } : undefined,
  { programDigest: approved })
  await f.allowInput()
  const worker = await f.open()
  const lines = createInterface({ input: worker, crlfDelay: Infinity })
  t.after(() => lines.close())
  const frames = lines[Symbol.asyncIterator]()
  worker.resume()
  assert.equal(JSON.parse((await frames.next()).value).m, 'ready')
  const run = id => worker.write(JSON.stringify({ t: 'q', m: 'run', i: id, a: [isolatedPtcWorkerCwd,
    { code, programFormat: 'function-body', retainsState: false, maxOutputBytes: 1024, namespaces: [] }] }) + '\n')
  run('first-program')
  const result = JSON.parse((await frames.next()).value)
  assert.equal(result.t, 's')
  assert.equal(result.i, 'first-program')
  assert.equal(result.e, undefined)
  run('replayed-program')
  assert.equal((await frames.next()).done, true)
  await f.channel.waitForPtcWorkers()
})

test('锁定 DSH 的 run_code 由原生执行器持有，R02 注册工具检查无法批准该根调用', { skip: dshRoot === undefined }, async t => {
  const requireDsh = createRequire(join(dshRoot, 'apps/cli/package.json'))
  const load = name => import(pathToFileURL(requireDsh.resolve(name)).href)
  const [{ Context }, { default: PersistedSessionDataService }, { default: SessionProjectionRegistry }, { default: SystemPrompt }, { default: Tools }, executor, { installDispatchControl }] = await Promise.all([
    load('@deepseek-ai/cordis'), load('@deepseek-ai/dsh-session-data-persisted'), load('@deepseek-ai/dsh-session-projection'), load('@deepseek-ai/dsh-system-prompt'), load('@deepseek-ai/dsh-tools'), load('@deepseek-ai/dsh-tool-registry-ptc'),
    import('../../hep-business-control-client/src/dsh-adapter.ts'),
  ])
  const ctx = new Context()
  t.after(async () => { await ctx.fiber.dispose() })
  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(Tools)
  let executions = 0
  ctx.provide('ptcRuntime', { language: 'typescript', programFormat: 'function-body', retainsState: false,
    resolve() { executions++; throw new Error('未授权时不得执行程序') } })
  await ctx.plugin(executor)
  assert.deepEqual(ctx.tools.getAll().map(tool => tool.name), ['run_code'])
  const rejected = []
  const off = installDispatchControl(ctx, { currentClient: () => ({}), reportRejectedPrecheck: stage => rejected.push(stage) })
  t.after(off)
  const batch = await ctx.tools.execute({ calls: [{ type: 'tool-call', id: 'fixture-root', name: 'run_code',
    arguments: JSON.stringify({ description: '返回本地合成数值', code: 'return 42' }) }], signal: AbortSignal.timeout(2000) })
  assert.equal(batch.results[0].result.isError, true)
  assert.equal(executions, 0)
  assert.deepEqual(rejected, ['binding'])
})
