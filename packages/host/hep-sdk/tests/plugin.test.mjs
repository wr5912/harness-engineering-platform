import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { closeSync, constants, openSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import test from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import * as plugin from '@harness-engineering-platform/hep-sdk'
import { sdkPublishedToolRevision } from '@harness-engineering-platform/hep-business-control/authorization-binding'
import { contract } from '@harness-engineering-platform/hep-context/directory-layout'
import { readSdkControlReceipt } from '@harness-engineering-platform/hep-instances/sdk-control-receipt'
import { sdkOperationPath } from '@harness-engineering-platform/hep-instances/sdk-operation-paths'
import { allocateCommandScratch } from '@harness-engineering-platform/hep-deploy/temporary-gc'
import { openSdkControlChannel } from '../src/control-channel.ts'
import { sdkToolAuthority } from '../src/control-tools.ts'

test('SDK owner 路由、卸载和在途 Worker 回执', { timeout: 15_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'hep-plugin-sdk-'))
  const ctx = new Context()
  let scratch, worker, exited
  t.after(async () => {
    try {
      if (worker && worker.exitCode === null && worker.signalCode === null) worker.kill('SIGTERM')
      await exited?.catch(() => {})
      await ctx.fiber.dispose()
      scratch?.close()
    } finally { await rm(root, { recursive: true, force: true }) }
  })
  for (const path of Object.values(contract.repositories)) {
    const repository = join(root, path)
    await mkdir(repository, { recursive: true })
    execFileSync('git', ['-C', repository, '-c', 'init.templateDir=', 'init', '-q'])
  }
  await writeFile(join(root, 'manager-workspace/.manager-workspace'), '')
  const program = join(root, contract.repositories.program), data = join(root, contract.repositories.data)
  scratch = allocateCommandScratch(root, data)
  const signal = AbortSignal.timeout(10_000)
  const routes = new Map()
  ctx.provide('platformContext', { dataRoot: data, describe: () => ({ dataRoot: data, programRoot: program }) })
  ctx.provide('platformWeb', { notify() {}, register(host, name, request) {
    host.effect(() => {
      routes.set(name, request)
      return () => routes.delete(name)
    })
  } })
  const operation = 'in-flight-owner-operation', workspace = 'workspace-sdk-owner-fixture'
  const directory = sdkOperationPath(data, operation)
  const receipt = join(directory, 'operation.json'), release = join(scratch.path, 'release-fixture')
  const cli = join(scratch.path, 'fixture-sdk.mjs'), now = new Date().toISOString()
  await mkdir(directory, { recursive: true })
  await writeFile(join(data, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: workspace }))
  await writeFile(receipt, JSON.stringify({ id: operation, workspace_id: workspace, source: 'business:fixture',
    instance_id: 'fixture', status: 'starting', events: [], created_at: now, updated_at: now, temporary: basename(scratch.path) }))
  await writeFile(join(scratch.path, 'worker.json'), JSON.stringify({ root: data, program, cli, secret_env_keys: [], model_policy: false }))
  await writeFile(join(scratch.path, 'input.json'), '{"input":"fixture"}')
  await writeFile(cli, `import { existsSync } from 'node:fs'
import { setTimeout as wait } from 'node:timers/promises'
const signal = AbortSignal.timeout(8_000)
while (!existsSync(${JSON.stringify(release)})) await wait(25, undefined, { signal })
console.log(JSON.stringify({ name: 'fixture', profile: 'sdk', status: 'completed', final_response: 'fixture terminal' }))
`)

  const fiber = ctx.plugin(plugin)
  await fiber.await()
  const request = routes.get('sdk'), owner = { principal: { kind: 'owner' } }
  const input = { operation_id: operation }
  assert.equal(request, ctx.get('platformSdk').request)
  for (const peer of [undefined, { principal: { kind: 'guest' } }]) {
    assert.equal((await request('status', input, signal, peer)).error.code, 'forbidden')
  }
  const workerPath = fileURLToPath(new URL('../lib/worker.js', import.meta.url))
  worker = spawn(process.execPath, [workerPath, directory, scratch.path], { cwd: data, stdio: 'ignore',
    env: { PATH: process.env.PATH, HOME: root, HEP_NODE: process.execPath,
      HARNESS_ASSET_ROOT: data, HARNESS_PROGRAM_ROOT: program, TMPDIR: scratch.path } })
  exited = once(worker, 'close')
  while (JSON.parse(await readFile(receipt, 'utf8')).status === 'starting') await wait(25, undefined, { signal })
  const running = await request('status', input, signal, owner)
  assert.equal(running.ok, true, JSON.stringify(running))
  assert.equal(running.value.status, 'running')
  assert.equal(Object.hasOwn(running.value, 'temporary'), false)
  await fiber.dispose()
  assert.equal(ctx.get('platformSdk'), undefined)
  assert.equal(routes.has('sdk'), false)
  assert.equal((await request('status', input, signal, owner)).error.code, 'unavailable')
  await writeFile(release, '')
  assert.deepEqual(await exited, [0, null])
  const reloaded = ctx.plugin(plugin)
  await reloaded.await()
  const completed = await routes.get('sdk')('status', input, signal, owner)
  assert.equal(completed.ok, true, JSON.stringify(completed))
  assert.equal(completed.value.status, 'completed')
  assert.equal(completed.value.final_response, 'fixture terminal')
  await assert.rejects(stat(join(directory, 'worker.json')), { code: 'ENOENT' })
  await assert.rejects(stat(join(scratch.path, 'input.json')), { code: 'ENOENT' })
})

function connectSdkFixtureSocket(path) {
  const fd = openSync(dirname(path), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try {
    const socket = createConnection(`/proc/self/fd/${fd}/${basename(path)}`)
    socket.once('close', () => closeSync(fd))
    return socket
  } catch (error) {
    closeSync(fd)
    throw error
  }
}

async function sendControlRequest(path, request) {
  const socket = connectSdkFixtureSocket(path)
  socket.write(JSON.stringify(request) + '\n')
  const chunks = []
  for await (const chunk of socket) chunks.push(chunk)
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

test('SDK Unix 属主匹配安装身份，非法或无法设置的属主不创建描述文件', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'sdk-broker-owner-'))
  const lifetime = new AbortController()
  t.after(async () => { lifetime.abort(); await rm(directory, { recursive: true, force: true }) })
  const registration = { scope: { workspaceId: 'fixture-workspace', agentId: 'fixture-agent', instanceId: 'fixture-owner',
    runtimeInstanceId: 'fixture-runtime', operationId: 'fixture-operation', runtimeGeneration: 'fixture-operation',
    sourceRef: 'git:' + 'a'.repeat(40), sourceDigest: 'sha256:' + 'b'.repeat(64) }, subjectId: 'fixture-machine', providers: {} }
  const authority = { lifetime: lifetime.signal,
    async read() { assert.fail('不应读取登记') }, async issue() { assert.fail('不应签发') }, async verify() { assert.fail('不应复核') } }
  const uid = process.geteuid(), gid = process.getegid()
  const owner = uid === 0 ? { uid: 42001, gid: 42002 } : { uid, gid }
  for (const invalid of [{ uid: 0, gid: owner.gid }, { uid: owner.uid, gid: 0x80000000 }]) {
    await assert.rejects(openSdkControlChannel({ receiptDirectory: directory, temporaryDirectory: directory }, registration, authority, undefined, invalid), /UID\/GID 无效/)
  }
  if (uid !== 0) {
    const otherUid = uid === 1 ? 2 : 1
    const otherGid = 0x7fffffff
    for (const unavailable of [{ uid: otherUid, gid }, { uid, gid: otherGid }]) {
      await assert.rejects(openSdkControlChannel({ receiptDirectory: directory, temporaryDirectory: directory }, registration, authority, undefined, unavailable), /无法设置.*UID\/GID/)
    }
  }
  await assert.rejects(stat(join(directory, 'control.json')), { code: 'ENOENT' })

  const channel = await openSdkControlChannel({ receiptDirectory: directory, temporaryDirectory: directory }, registration, authority, undefined, owner)
  const { socketPath, capabilityFile } = JSON.parse(await readFile(channel.controlFile, 'utf8'))
  const privateDirectory = dirname(socketPath)
  for (const [path, mode] of [[privateDirectory, 0o700], [socketPath, 0o600], [capabilityFile, 0o600]]) {
    const info = await stat(path)
    assert.deepEqual([info.uid, info.gid, info.mode & 0o777], [owner.uid, owner.gid, mode])
  }
  const release = await stat(join(privateDirectory, 'release'))
  assert.deepEqual([release.uid, release.mode & 0o777], [uid, 0o600])
  channel.close()
  for (const path of [privateDirectory, channel.controlFile]) await assert.rejects(stat(path), { code: 'ENOENT' })
})

test('SDK Unix 通道只确认当前受控实例代次并在宿主卸载时回收', { timeout: 10000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'sdk-broker-operation-'))
  const temporary = join(directory, '.tmp')
  await mkdir(temporary, { mode: 0o700 })
  const scope = { workspaceId: 'fixture-workspace', agentId: 'fixture-agent', instanceId: 'fixture-sdk', runtimeInstanceId: 'fixture-incarnation',
    operationId: 'fixture-operation', runtimeGeneration: 'fixture-operation', sourceRef: 'git:' + 'a'.repeat(40), sourceDigest: 'sha256:' + 'b'.repeat(64) }
  const providers = { authentication: 'local-machine-auth', identityTrust: 'local-machine-trust', accessAuthorization: 'local-sdk-policy' }
  const registration = { scope, subjectId: 'fixture-machine', providers }
  const evidence = { scope: { ...scope, providerBindingRevision: 'sha256:' + 'c'.repeat(64) }, credentialRef: 'fixture-proof',
    method: 'sdk-machine-credential', externalSubject: registration.subjectId }
  const identity = { subject: { id: registration.subjectId, kind: 'service' }, evidence, expiresAt: new Date(Date.now() + 60_000).toISOString() }
  const lifetime = new AbortController()
  const input = 'fixture exact input', decisions = []
  let current = true
  t.after(async () => { lifetime.abort(); await rm(directory, { recursive: true, force: true }) })
  const channel = await openSdkControlChannel({ receiptDirectory: directory, temporaryDirectory: temporary }, registration, {
    async read() { return current ? registration : undefined },
    async issue(instanceId, operationId) { assert.deepEqual([instanceId, operationId], [scope.instanceId, scope.operationId]); return identity },
    async verify(candidate) { assert.deepEqual(candidate, evidence); return identity },
    async authorizeMessage(candidate, message) { assert.deepEqual(candidate, evidence); decisions.push(message) },
    lifetime: lifetime.signal,
  }, input)
  const descriptor = JSON.parse(await readFile(channel.controlFile, 'utf8'))
  assert.equal(channel.controlFile, join(temporary, 'control.json'))
  assert.equal(descriptor.socketPath, join(temporary, 'sdk-control/control.sock'))
  assert.deepEqual(Object.keys(descriptor), ['version', 'instanceId', 'operationId', 'socketPath', 'capabilityFile'])
  for (const path of [descriptor.capabilityFile, descriptor.socketPath, channel.controlFile]) assert.equal((await stat(path)).mode & 0o777, 0o600)
  const token = await readFile(descriptor.capabilityFile, 'utf8')
  const request = { version: 1, token, operationId: scope.operationId }
  const call = (type, extra = {}) => sendControlRequest(descriptor.socketPath, { ...request, type, ...extra })
  assert.equal((await call('status')).ok, false)
  assert.equal((await call('bootstrap', { token: 'wrong' })).ok, false)
  assert.equal((await call('bootstrap', { operationId: 'prior-operation' })).ok, false)
  const bootstrap = await call('bootstrap')
  assert.deepEqual(bootstrap, { ok: true, scope: evidence.scope, subject: registration.subjectId, expiresAt: Date.parse(identity.expiresAt), providers })
  const bindingDigest = 'sha256:' + 'd'.repeat(64)
  assert.equal((await call('ack', { scope: { ...evidence.scope, sourceDigest: 'sha256:' + 'e'.repeat(64) }, bindingDigest })).ok, false)
  const concurrent = await Promise.all([call('ack', { scope: evidence.scope, bindingDigest }), call('ack', { scope: evidence.scope, bindingDigest })])
  const ready = { ok: true, scope: evidence.scope, bindingDigest, acknowledged: true, promptAllowed: false }
  assert.deepEqual(concurrent.filter(result => result.ok), [ready])
  const { textSessionId: sessionId, inputAuthorized, ...status } = await call('status')
  assert.deepEqual(status, ready)
  assert.equal(inputAuthorized, false)
  const receipt = readSdkControlReceipt(directory, scope.workspaceId, scope.instanceId, scope.operationId)
  assert.deepEqual({ ok: true, ...receipt }, ready)
  assert.ok(!JSON.stringify(receipt).includes(token) && !JSON.stringify(receipt).includes(evidence.credentialRef))
  const inputDigest = 'sha256:' + createHash('sha256').update(input).digest('hex')
  const args = { sessionId, bindingDigest }
  assert.equal((await call('stage-output', { ...args, text: 'before input' })).ok, false)
  assert.equal((await call('authorize-input', { ...args, inputDigest: 'sha256:' + 'f'.repeat(64) })).ok, false)
  assert.equal((await call('authorize-input', { ...args, inputDigest })).ok, true)
  assert.equal((await call('authorize-input', { ...args, inputDigest })).ok, false)
  assert.equal((await call('status')).inputDigest, inputDigest)
  const output = 'fixture held output', releaseFile = join(temporary, 'control-result.json')
  assert.equal((await call('stage-output', { ...args, text: output })).ok, true)
  assert.equal((await call('release-output', { bindingDigest })).ok, false)
  await assert.rejects(stat(releaseFile), { code: 'ENOENT' })
  const release = await readFile(join(dirname(descriptor.capabilityFile), 'release'), 'utf8')
  assert.notEqual(release, token)
  assert.equal((await call('release-output', { token: release, bindingDigest })).ok, true)
  assert.deepEqual(decisions, [{ phase: 'input', sessionId, text: input }, { phase: 'output', sessionId, text: output }])
  assert.equal(JSON.parse(await readFile(releaseFile, 'utf8')).finalResponse, output)
  await assert.rejects(stat(join(directory, 'control-result.json')), { code: 'ENOENT' })
  await assert.rejects(stat(join(temporary, 'control-ack.json')), { code: 'ENOENT' })
  assert.equal((await call('release-output', { token: release, bindingDigest })).ok, false)
  current = false
  assert.equal((await call('status')).ok, false)
  lifetime.abort()
  for (const path of [descriptor.capabilityFile, descriptor.socketPath, channel.controlFile]) await assert.rejects(stat(path), { code: 'ENOENT' })
})

test('SDK 私有通道拒绝授权等待期间变更登记的输入和最终输出', { timeout: 10000 }, async t => {
  for (const phase of ['input', 'output']) await t.test(phase, async t => {
    const directory = await mkdtemp(join(tmpdir(), 'sdk-control-authorization-'))
    const scope = { workspaceId: 'fixture-workspace', agentId: 'fixture-agent', instanceId: 'fixture-sdk', runtimeInstanceId: 'fixture-incarnation',
      operationId: 'fixture-operation', runtimeGeneration: 'fixture-operation', sourceRef: 'git:' + 'a'.repeat(40), sourceDigest: 'sha256:' + 'b'.repeat(64) }
    const registration = { scope, subjectId: 'fixture-machine', nativeMcpGroupIds: ['inventory'],
      providers: { authentication: 'local-machine-auth', identityTrust: 'local-machine-trust', accessAuthorization: 'local-sdk-policy' } }
    const evidence = { scope: { ...scope, providerBindingRevision: 'sha256:' + 'c'.repeat(64) }, credentialRef: 'fixture-proof',
      method: 'sdk-machine-credential', externalSubject: registration.subjectId }
    const identity = { subject: { id: registration.subjectId, kind: 'service' }, evidence, expiresAt: new Date(Date.now() + 60_000).toISOString() }
    const lifetime = new AbortController(), entered = Promise.withResolvers(), resume = Promise.withResolvers()
    let current = registration
    const input = 'fixture exact input'
    t.after(async () => { resume.resolve(); lifetime.abort(); await rm(directory, { recursive: true, force: true }) })
    const { controlFile } = await openSdkControlChannel({ receiptDirectory: directory, temporaryDirectory: directory }, registration, {
      async read() { return current },
      async issue() { return identity },
      async verify() { return identity },
      async authorizeMessage(_candidate, message) {
        if (message.phase === phase) { entered.resolve(); await resume.promise }
      },
      lifetime: lifetime.signal,
    }, input)
    const descriptor = JSON.parse(await readFile(controlFile, 'utf8'))
    const token = await readFile(descriptor.capabilityFile, 'utf8')
    const call = (type, extra = {}) => sendControlRequest(descriptor.socketPath, { version: 1, token, operationId: scope.operationId, type, ...extra })
    const denied = { ok: false, error: 'sdk_control_denied' }
    assert.equal((await call('bootstrap')).ok, true)
    const bindingDigest = 'sha256:' + 'd'.repeat(64)
    assert.equal((await call('ack', { scope: evidence.scope, bindingDigest })).ok, true)
    const { textSessionId: sessionId } = await call('status')
    const args = { sessionId, bindingDigest }, inputDigest = 'sha256:' + createHash('sha256').update(input).digest('hex')
    const authorize = () => call('authorize-input', { ...args, inputDigest })
    const releaseToken = await readFile(join(dirname(descriptor.capabilityFile), 'release'), 'utf8')
    const release = () => call('release-output', { token: releaseToken, bindingDigest })
    if (phase === 'output') {
      assert.equal((await authorize()).ok, true)
      assert.equal((await call('stage-output', { ...args, text: 'fixture held output' })).ok, true)
    }
    const pending = phase === 'input' ? authorize() : release()
    await Promise.race([entered.promise, pending.then(() => assert.fail('授权尚未进入等待阶段'))])
    current = { ...registration, nativeMcpGroupIds: ['changed-inventory'] }
    resume.resolve()
    assert.deepEqual(await pending, denied)
    await assert.rejects(stat(join(directory, 'control-result.json')), { code: 'ENOENT' })
    current = registration
    assert.equal((await call('status')).inputAuthorized, false)
    assert.deepEqual(await (phase === 'input' ? authorize() : release()), denied)
  })
})

async function openSdkToolFixture(t, authorizeTool, listTools) {
  const directory = await mkdtemp(join(tmpdir(), 'sdk-control-tool-'))
  const scope = { workspaceId: 'fixture-workspace', agentId: 'fixture-agent', instanceId: 'fixture-sdk', runtimeInstanceId: 'fixture-incarnation',
    operationId: 'fixture-operation', runtimeGeneration: 'fixture-operation', sourceRef: 'git:' + 'a'.repeat(40), sourceDigest: 'sha256:' + 'b'.repeat(64) }
  const registration = { scope, subjectId: 'fixture-machine', nativeMcpGroupIds: ['inventory'],
    providers: { authentication: 'local-machine-auth', identityTrust: 'local-machine-trust', accessAuthorization: 'local-sdk-policy' } }
  const evidence = { scope: { ...scope, providerBindingRevision: 'sha256:' + 'c'.repeat(64) }, credentialRef: 'fixture-proof',
    method: 'sdk-machine-credential', externalSubject: registration.subjectId }
  const identity = { subject: { id: registration.subjectId, kind: 'service' }, evidence, expiresAt: new Date(Date.now() + 60_000).toISOString() }
  const lifetime = new AbortController(), input = 'fixture exact input'
  t.after(async () => { lifetime.abort(); await rm(directory, { recursive: true, force: true }) })
  const { controlFile } = await openSdkControlChannel({ receiptDirectory: directory, temporaryDirectory: directory }, registration, {
    async read() { return registration },
    async issue() { return identity },
    async verify() { return identity },
    async authorizeMessage() {},
    authorizeTool, listTools, lifetime: lifetime.signal,
  }, input)
  const { socketPath, capabilityFile } = JSON.parse(await readFile(controlFile, 'utf8'))
  const token = await readFile(capabilityFile, 'utf8')
  const releaseToken = await readFile(join(dirname(capabilityFile), 'release'), 'utf8')
  const wire = (type, extra) => ({ version: 1, token, operationId: scope.operationId, type, ...extra })
  const call = (type, extra = {}) => sendControlRequest(socketPath, wire(type, extra))
  const connect = (type, extra) => {
    const socket = connectSdkFixtureSocket(socketPath)
    socket.on('error', () => socket.destroy())
    socket.once('connect', () => socket.write(JSON.stringify(wire(type, extra)) + '\n'))
    return socket
  }
  const bindingDigest = 'sha256:' + 'd'.repeat(64)
  const inputDigest = 'sha256:' + createHash('sha256').update(input).digest('hex')
  async function acknowledge() {
    assert.equal((await call('bootstrap')).ok, true)
    assert.equal((await call('ack', { scope: evidence.scope, bindingDigest })).ok, true)
    const { textSessionId: sessionId } = await call('status')
    return { sessionId, bindingDigest }
  }
  async function activate(session) {
    assert.equal((await call('authorize-input', { ...session, inputDigest })).ok, true)
  }
  return { call, connect, acknowledge, activate, registration, evidence, releaseToken, directory }
}

test('SDK 工具只从当前目录签发，定义或端点换代时旧目录零派发', async t => {
  const denied = { ok: false, error: 'sdk_control_denied' }
  const operation = { serverId: 'mock-assets', operationId: 'find_assets', target: 'https://fixture.invalid/mcp',
    kind: 'read', method: 'TOOLS/CALL', schemaDigest: 'a'.repeat(64), args: { assetId: 9106 } }
  const original = { groupId: 'inventory', toolName: 'find_assets', targetDigest: 'b'.repeat(64),
    endpointDigest: 'c'.repeat(64), definitionDigest: 'd'.repeat(64), operation }
  const selected = { groupId: original.groupId, toolName: original.toolName, description: 'fixture read', inputSchema: { type: 'object' },
    revision: sdkPublishedToolRevision({ ...original, schemaDigest: operation.schemaDigest }) }
  let current = original, dispatches = 0
  const publication = { async dispatch() { dispatches++; return { content: [] } } }
  const control = { async authorizeSdkTool() { return { publication: current, expiresAt: Date.now() + 20_000 } },
    async recheckSdkToolAuthorization() {}, async authorizeSdkToolResult() {} }
  const authorize = sdkToolAuthority(() => publication, () => control)
  const fixture = await openSdkToolFixture(t, authorize, async () => [{ ...selected, ...operation, endpoint: operation.target }])
  const session = await fixture.acknowledge()
  assert.deepEqual(await fixture.call('list-tools', session), denied)
  await fixture.activate(session)
  const action = () => ({ ...session, actionId: randomUUID(), groupId: selected.groupId, toolName: selected.toolName,
    revision: selected.revision, arguments: operation.args })
  assert.deepEqual(await fixture.call('authorize-tool', action()), denied)
  assert.deepEqual(await fixture.call('list-tools', session), { ok: true, sessionId: session.sessionId, tools: [selected] })
  assert.deepEqual(await fixture.call('list-tools', session), denied)
  assert.deepEqual(await fixture.call('authorize-tool', { ...action(), revision: undefined }), denied)
  const valid = action()
  const grant = await fixture.call('authorize-tool', valid)
  const result = await fixture.call('dispatch-tool', { ...session, actionId: valid.actionId, permit: grant.permit })
  assert.deepEqual(result, { ok: true, sessionId: session.sessionId, result: { content: [] } })
  assert.equal(dispatches, 1)
  for (const drift of [{ endpointDigest: 'e'.repeat(64) }, { definitionDigest: 'f'.repeat(64) }]) {
    current = { ...original, ...drift }
    assert.deepEqual(await fixture.call('authorize-tool', action()), denied)
  }
  assert.equal(dispatches, 1)
})

test('SDK 签发组逐叶使用父许可，第二叶被拒时没有部分结果且许可已消费', async t => {
  const deny = { ok: false, error: 'sdk_control_denied' }
  const proofDigest = 'a'.repeat(64)
  const approved = { readProofDigest: proofDigest, groupId: 'inventory', toolName: 'query_asset',
    operation: { serverId: 'platform-compositions', operationId: 'query_asset', kind: 'read', method: 'TOOLS/CALL' } }
  const authorization = { publication: approved, expiresAt: Date.now() + 20_000 }
  const leaves = [], outbounds = []
  let rootChecks = 0
  const service = {
    async authorizeSdkTool() { return authorization },
    async recheckSdkToolAuthorization() { rootChecks++ },
    async authorizeSdkCompositionLeaf(evidence, request, ticket, leaf, digest) {
      assert.equal(evidence.scope.instanceId, 'fixture-sdk')
      assert.equal(request.toolName, approved.toolName)
      assert.equal(ticket, authorization)
      assert.equal(digest, proofDigest)
      leaves.push(leaf.operationId)
      if (leaf.operationId === 'list_alerts') throw new Error('fixture leaf denied')
    },
    async authorizeSdkToolResult() { assert.fail('部分结果不能申请发布') },
  }
  const publication = { async dispatch(tool, signal, recheck, access) {
    assert.equal(tool, approved)
    assert.deepEqual(access.scope, { agentId: 'fixture-agent', instanceId: 'fixture-sdk' })
    const read = operationId => ({ kind: 'read', method: 'GET', serverId: 'fixture-source', operationId })
    for (const operationId of ['get_asset', 'list_alerts']) {
      await recheck()
      await access.authorizeLeaf(read(operationId), proofDigest, signal)
      outbounds.push(operationId)
    }
    return { content: [{ type: 'text', text: 'protected partial fixture' }] }
  } }
  const fixture = await openSdkToolFixture(t, sdkToolAuthority(() => publication, () => service))
  const session = await fixture.acknowledge()
  await fixture.activate(session)
  const actionId = randomUUID()
  const grant = await fixture.call('authorize-tool', { ...session, actionId, arguments: { asset: 'fixture' },
    groupId: approved.groupId, toolName: approved.toolName })
  const dispatch = { ...session, actionId, permit: grant.permit }
  assert.deepEqual(await fixture.call('dispatch-tool', dispatch), deny)
  assert.deepEqual(await fixture.call('dispatch-tool', dispatch), deny)
  assert.deepEqual(leaves, ['get_asset', 'list_alerts'])
  assert.deepEqual(outbounds, ['get_asset'])
  assert.equal(rootChecks, 2)
})

test('SDK Unix 工具许可只认当前正运行会话和已选组', { timeout: 10000 }, async t => {
  const decisions = []
  const { call, acknowledge, activate, evidence, releaseToken, directory } = await openSdkToolFixture(t, async (identity, request) => {
    assert.deepEqual(identity, evidence)
    decisions.push(request)
    if (request.toolName === 'unpublished') throw new Error('fixture: no current publication')
    return { expiresAt: Date.now() + 30_000, dispatch: assert.fail }
  })
  const denied = { ok: false, error: 'sdk_control_denied' }
  const selector = { groupId: 'inventory', toolName: 'find_assets', arguments: { assetId: 'fixture-asset' } }
  assert.deepEqual(await call('authorize-tool', { ...selector, sessionId: 'prior-session', bindingDigest: 'sha256:' + 'd'.repeat(64) }), denied)
  const session = await acknowledge()
  const authorize = (extra = {}) => call('authorize-tool', { ...session, ...selector, actionId: randomUUID(), ...extra })
  assert.deepEqual(await authorize(), denied)
  await activate(session)
  const allowed = await authorize()
  assert.equal(allowed.ok, true)
  assert.equal(allowed.sessionId, session.sessionId)
  assert.match(allowed.permit, /^[A-Za-z0-9_-]{32}$/)
  const other = await openSdkToolFixture(t)
  const otherSession = await other.acknowledge()
  await other.activate(otherSession)
  for (const extra of [{ token: 'wrong' }, { token: releaseToken }, { operationId: 'prior-operation' }, { sessionId: otherSession.sessionId },
    { bindingDigest: 'sha256:' + 'e'.repeat(64) }, { groupId: 'elsewhere' }, { toolName: '' }, { arguments: null }, { arguments: [] },
    { arguments: { value: '你'.repeat(12_000) } }, { method: 'GET' }, { endpoint: 'fixture-only' }, { schema: {} }, { proof: {} }]) {
    assert.deepEqual(await authorize(extra), denied)
  }
  assert.deepEqual(decisions, [{ sessionId: session.sessionId, ...selector }])
  assert.deepEqual(await authorize({ toolName: 'unpublished' }), denied)
  await assert.rejects(stat(join(directory, 'control-result.json')), { code: 'ENOENT' })
  assert.equal((await call('stage-output', { ...session, text: 'fixture held output' })).ok, true)
  assert.deepEqual(await authorize(), denied)
})

test('SDK Unix 工具许可拒绝缺失服务和授权等待期间原地换组', { timeout: 10000 }, async t => {
  const denied = { ok: false, error: 'sdk_control_denied' }
  const selector = { groupId: 'inventory', toolName: 'find_assets', arguments: {} }
  const absent = await openSdkToolFixture(t)
  const absentSession = await absent.acknowledge()
  await absent.activate(absentSession)
  assert.deepEqual(await absent.call('authorize-tool', { ...absentSession, ...selector, actionId: randomUUID() }), denied)
  const entered = Promise.withResolvers(), resume = Promise.withResolvers()
  const changing = await openSdkToolFixture(t, async () => {
    entered.resolve()
    await resume.promise
    return { expiresAt: Date.now() + 30_000, dispatch: assert.fail }
  })
  t.after(() => resume.resolve())
  const session = await changing.acknowledge()
  await changing.activate(session)
  const pending = changing.call('authorize-tool', { ...session, ...selector, actionId: randomUUID() })
  await Promise.race([entered.promise, pending.then(() => assert.fail('工具授权尚未进入等待阶段'))])
  changing.registration.nativeMcpGroupIds.splice(0, 1, 'elsewhere')
  resume.resolve()
  assert.deepEqual(await pending, denied)
})

test('SDK 一次性许可绑定动作，并发重放或结果拒绝无法再派发', { timeout: 10000 }, async t => {
  const denied = { ok: false, error: 'sdk_control_denied' }
  const calls = []
  const fixture = await openSdkToolFixture(t, async (_identity, action) => ({
    expiresAt: Date.now() + 30_000,
    async dispatch(_signal, recheck) {
      await recheck()
      calls.push(action.arguments)
      if (action.arguments.blocked) throw new Error('private-result')
      return { selected: action.arguments.id }
    },
  }))
  const session = await fixture.acknowledge()
  await fixture.activate(session)
  const selector = { ...session, actionId: randomUUID(), groupId: 'inventory', toolName: 'find_assets', arguments: { id: 'sample' } }
  const allowed = await fixture.call('authorize-tool', selector)
  assert.equal(allowed.ok, true)
  const dispatch = { ...session, actionId: selector.actionId, permit: allowed.permit }
  assert.deepEqual(await fixture.call('dispatch-tool', { ...dispatch, actionId: randomUUID() }), denied)
  assert.deepEqual(await fixture.call('dispatch-tool', { ...dispatch, arguments: { id: 'other' } }), denied)
  const replies = await Promise.all([fixture.call('dispatch-tool', dispatch), fixture.call('dispatch-tool', dispatch)])
  assert.deepEqual(replies.filter(value => value.ok), [{ ok: true, sessionId: session.sessionId, result: { selected: 'sample' } }])
  assert.equal(replies.filter(value => !value.ok).length, 1)
  assert.deepEqual(await fixture.call('authorize-tool', selector), denied)

  const blocked = { ...selector, actionId: randomUUID(), arguments: { blocked: true } }
  const granted = await fixture.call('authorize-tool', blocked)
  assert.equal(granted.ok, true)
  const rejected = { ...session, actionId: blocked.actionId, permit: granted.permit }
  assert.deepEqual(await fixture.call('dispatch-tool', rejected), denied)
  assert.deepEqual(await fixture.call('dispatch-tool', rejected), denied)
  assert.deepEqual(calls, [{ id: 'sample' }, { blocked: true }])
})

test('SDK 已出站请求的 Unix 客户端断开后无法重放', { timeout: 10000 }, async t => {
  const denied = { ok: false, error: 'sdk_control_denied' }
  const sent = Promise.withResolvers(), canceled = Promise.withResolvers()
  let calls = 0
  const fixture = await openSdkToolFixture(t, async () => ({
    expiresAt: Date.now() + 30_000,
    async dispatch(signal, recheck) {
      await recheck()
      calls++
      signal.addEventListener('abort', () => canceled.resolve(), { once: true })
      sent.resolve()
      await canceled.promise
      signal.throwIfAborted()
    },
  }))
  const session = await fixture.acknowledge()
  await fixture.activate(session)
  const actionId = randomUUID()
  const action = { ...session, actionId, groupId: 'inventory', toolName: 'find_assets', arguments: {} }
  const { permit } = await fixture.call('authorize-tool', action)
  const dispatch = { ...session, actionId, permit }
  const socket = fixture.connect('dispatch-tool', dispatch)
  t.after(() => socket.destroy())
  await sent.promise
  socket.destroy()
  await canceled.promise
  assert.deepEqual(await fixture.call('dispatch-tool', dispatch), denied)
  assert.deepEqual(await fixture.call('authorize-tool', action), denied)
  assert.equal(calls, 1)
})

test('SDK 派发等待期间改绑时隐藏结果并拒绝放行最终文本', { timeout: 10000 }, async t => {
  const denied = { ok: false, error: 'sdk_control_denied' }
  const entered = Promise.withResolvers(), resume = Promise.withResolvers()
  const fixture = await openSdkToolFixture(t, async () => ({
    expiresAt: Date.now() + 30_000,
    async dispatch(_signal, recheck) {
      await recheck()
      entered.resolve()
      await resume.promise
      return { internal: 'unpublished-result' }
    },
  }))
  t.after(() => resume.resolve())
  const session = await fixture.acknowledge()
  await fixture.activate(session)
  const actionId = randomUUID()
  const granted = await fixture.call('authorize-tool', { ...session, actionId, groupId: 'inventory', toolName: 'find_assets', arguments: {} })
  assert.equal(granted.ok, true)
  const pending = fixture.call('dispatch-tool', { ...session, actionId, permit: granted.permit })
  await Promise.race([entered.promise, pending.then(() => assert.fail('尚未派发'))])
  assert.deepEqual(await fixture.call('stage-output', { ...session, text: 'premature output' }), denied)
  fixture.registration.nativeMcpGroupIds.splice(0, 1, 'elsewhere')
  resume.resolve()
  assert.deepEqual(await pending, denied)
})
