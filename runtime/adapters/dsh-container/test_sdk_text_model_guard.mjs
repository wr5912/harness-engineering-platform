import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { createServer as httpServer } from 'node:http'
import { createServer as socketServer } from 'node:net'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { sdkControlProfilePatch } from './sdk-control-profile.mts'
import { runSdk } from './sdk-runner.mts'
import { managedBinding, standaloneBinding } from '../../../packages/runtime/hep-business-control-client/contracts/binding.ts'

const prompt = 'permit this exact UTF-8 文本'
const replyText = 'native SDK controlled response'
const instruction = 'Use only the frozen workspace text.'
const rootSession = 'session-12345678-1234-4123-8123-123456789abc'
const assetTool = { groupId: 'inventory', toolName: 'find_asset', description: 'Read one synthetic asset', revision: 'sha256:' + 'd'.repeat(64),
  inputSchema: { type: 'object', properties: { assetId: { type: 'number' } }, required: ['assetId'], additionalProperties: false } }
const nativeName = 'mcp__inventory__find_asset'
const resultText = 'fixture-only asset record'

function modelResponse(block = { type: 'text', text: replyText }, reason = 'end_turn') {
  return [
    { type: 'message_start', message: { id: 'sdk-text', model: 'deepseek-v4-flash', usage: { input_tokens: 10, output_tokens: 0 } } },
    { type: 'content_block_start', index: 0, content_block: block },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: reason }, usage: { output_tokens: 2 } },
    { type: 'message_stop' },
  ].map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('')
}

function nativeRequests(native) {
  const seen = []
  const permit = 'x'.repeat(32)
  let actionId
  function handle({ type, ...request }) {
    if (!native || !['list-tools', 'authorize-tool', 'dispatch-tool'].includes(type)) return
    seen.push(type)
    assert.equal(request.sessionId, rootSession)
    if (type === 'list-tools') return { tools: [assetTool] }
    if (type === 'authorize-tool') {
      assert.equal(actionId, undefined)
      actionId = request.actionId
      assert.equal(request.groupId, assetTool.groupId)
      assert.equal(request.toolName, assetTool.toolName)
      assert.equal(request.revision, assetTool.revision)
      assert.deepEqual(request.arguments, { assetId: 9106 })
      return { permit }
    }
    assert.equal(request.actionId, actionId)
    assert.equal(request.permit, permit)
    if (native === 'blocked') return { denied: true }
    return { result: { content: [{ type: 'text', text: resultText }] } }
  }
  return { seen, handle }
}

function localControl(root, native, runtimeKind) {
  const control = { socketPath: join(root, 'control.sock'), capabilityFile: join(root, 'capability'), operationId: 'sdk-model-guard-fixture' }
  const token = randomBytes(32).toString('base64url')
  const scope = { workspaceId: 'workspace-fixture', agentId: 'agent-fixture', instanceId: 'instance-fixture', runtimeInstanceId: 'runtime-fixture',
    runtimeGeneration: control.operationId, operationId: control.operationId, sourceRef: `git:${'a'.repeat(40)}`,
    sourceDigest: `sha256:${'b'.repeat(64)}`, providerBindingRevision: `sha256:${'c'.repeat(64)}`, ...(runtimeKind ? { runtimeKind } : {}) }
  const providers = { authentication: 'fixture-auth', identityTrust: 'fixture-trust' }
  const inputDigest = 'sha256:' + createHash('sha256').update(prompt).digest('hex')
  const staged = []
  const brokerRequests = []
  const tools = nativeRequests(native)
  let bindingDigest, inputAuthorized = false
  const server = socketServer(socket => {
    let content = ''
    socket.on('data', chunk => {
      content += chunk
      if (!content.endsWith('\n')) return
      const request = JSON.parse(content)
      brokerRequests.push(request.type)
      assert.equal(request.token, token)
      assert.equal(request.operationId, control.operationId)
      if (request.type === 'ack') {
        const factory = runtimeKind ? standaloneBinding : managedBinding
        assert.deepEqual(request.scope, scope)
        assert.equal(request.bindingDigest, factory(scope, scope.providerBindingRevision, providers, true).bindingDigest)
        bindingDigest = request.bindingDigest
      }
      const toolReply = tools.handle(request)
      if (toolReply) {
        assert.equal(inputAuthorized, true)
        assert.equal(request.bindingDigest, bindingDigest)
        socket.end(JSON.stringify(toolReply.denied ? { ok: false, error: 'sdk_control_denied' }
          : { ok: true, sessionId: rootSession, ...toolReply }) + '\n')
        return
      }
      if (request.type === 'authorize-input' || request.type === 'stage-output') {
        assert.equal(request.sessionId, rootSession)
        assert.equal(request.bindingDigest, bindingDigest)
        if (request.type === 'authorize-input') {
          assert.equal(inputAuthorized, false)
          assert.equal(request.inputDigest, inputDigest)
          inputAuthorized = true
        } else {
          assert.equal(inputAuthorized, true)
          staged.push(request.text)
        }
        socket.end(JSON.stringify({ ok: true, sessionId: rootSession }) + '\n')
        return
      }
      const value = request.type === 'bootstrap'
        ? { scope, providers, subject: 'fixture-machine', expiresAt: Date.now() + 45_000 }
        : { scope, bindingDigest, acknowledged: true, promptAllowed: false,
          ...(request.type === 'status' ? { textSessionId: rootSession, inputAuthorized, ...(inputAuthorized ? { inputDigest } : {}) } : {}) }
      socket.end(JSON.stringify({ ok: true, ...value }) + '\n')
    })
  })
  writeFileSync(control.capabilityFile, token, { mode: 0o600 })
  return { control, server, staged, brokerRequests, toolRequests: tools.seen }
}

function localControlRoot(root) {
  const controlRoot = join(root, 'r02')
  mkdirSync(join(controlRoot, 'lib'), { recursive: true })
  writeFileSync(join(controlRoot, 'package.json'), JSON.stringify({ type: 'module' }))
  const r02 = new URL('../../../packages/runtime/hep-business-control-client/', import.meta.url)
  for (const [name, source] of [['contracts', 'contracts/binding.ts'], ['core', 'src/core.ts'], ['dsh-adapter', 'src/dsh-adapter.ts']]) {
    writeFileSync(join(controlRoot, 'lib', name + '.js'), `export * from ${JSON.stringify(new URL(source, r02).href)}\n`)
  }
  return controlRoot
}

async function controlledSdkFixture(t, native, { registeredKind, configuredKind } = {}) {
  const arch = process.arch === 'arm64' ? 'arm64' : 'amd64'
  const anchor = fileURLToPath(new URL(`../../../.hep/state/deploy-platform-assets/${arch}/dsh/apps/cli/package.json`, import.meta.url))
  const dshBin = resolve(anchor, '../lib/bin.js')
  if (!existsSync(dshBin)) { t.skip('工作区缺少锁定 DSH'); return }
  const root = mkdtempSync(join(tmpdir(), 'hep-sdk-model-guard-'))
  const home = join(root, 'home'), cwd = join(root, 'workspace')
  const { control, server, staged, brokerRequests, toolRequests } = localControl(root, native, registeredKind)
  const captured = []
  const requestedTool = native === 'foreign' ? 'list_mcp_resources' : nativeName
  const model = httpServer(async (request, response) => {
    let raw = ''
    for await (const chunk of request) raw += chunk
    captured.push(JSON.parse(raw))
    const body = native && captured.length === 1
      ? modelResponse({ type: 'tool_use', id: 'toolu_fixture', name: requestedTool, input: { assetId: 9106 } }, 'tool_use') : modelResponse()
    response.writeHead(200, { 'content-type': 'text/event-stream' }).end(body)
  })
  t.after(async () => {
    await Promise.all([model, server].map(value => value.listening && new Promise(resolve => value.close(resolve))))
    rmSync(root, { recursive: true, force: true })
  })
  server.listen(control.socketPath)
  model.listen(0, '127.0.0.1')
  await Promise.all([once(server, 'listening'), once(model, 'listening')])
  mkdirSync(cwd)
  writeFileSync(join(cwd, 'AGENTS.md'), instruction + '\n')
  mkdirSync(join(home, 'profiles/sdk'), { recursive: true })
  copyFileSync(new URL('./verification-home-controls/sdk-profile.package.json', import.meta.url), join(home, 'profiles/sdk/package.json'))
  const patch = join(root, 'control.patch.json')
  const basePatch = fileURLToPath(new URL('./sdk-profile.patch.yml', import.meta.url))
  const presetId = 'fixture-sdk'
  writeFileSync(patch, JSON.stringify([
    { insert: [
      { id: 'preset-fixture-sdk', name: '@deepseek-ai/dsh-agent-preset', config: { id: presetId, plugins: [
        { id: 'agent-instructions', name: '@deepseek-ai/dsh-agent-instructions', config: { maxBytes: 65_536 } },
      ] } },
      { id: 'harness-sdk-preset', name: new URL('./sdk-preset.mts', import.meta.url).href, config: { presetId } },
    ] },
    { id: 'llm-deepseek', config: { baseURL: `http://127.0.0.1:${model.address().port}`, apiKeyEnv: 'DEEPSEEK_API_KEY' } },
    ...sdkControlProfilePatch({ ...control, controlRoot: localControlRoot(root), workspace: cwd, nativeTools: Boolean(native),
      ...(configuredKind ? { runtimeKind: configuredKind } : {}) },
      new URL('./sdk-control-plugin.mts', import.meta.url).href),
  ]))
  const { HarnessClient } = await import(createRequire(anchor).resolve('@deepseek-ai/dsh-sdk-client'))
  const options = { dshBin, dshHome: home, profile: 'sdk', cwd, patches: [basePatch, patch], initializeTimeoutMs: 20_000,
    env: { PATH: process.env.PATH, HOME: home, NODE_OPTIONS: '--experimental-transform-types', DSH_TELEMETRY_DISABLED: '1', DEEPSEEK_API_KEY: 'fixture-text' } }
  const selection = { provider: 'deepseek-official', model: 'deepseek-v4-flash', reasoningEffort: 'off' }
  return { options, selection, anchor, control, captured, staged, brokerRequests, toolRequests, HarnessClient }
}

test('锁定原生 SDK 按受信独立角色建立 R02 绑定，角色缺失时零派发', { timeout: 45_000 }, async t => {
  for (const matched of [true, false]) await t.test(matched ? '独立角色一致' : '旧角色响应不能降级', async subtest => {
    const fixture = await controlledSdkFixture(subtest, undefined, {
      configuredKind: 'standalone-dsh', ...(matched ? { registeredKind: 'standalone-dsh' } : {}),
    })
    if (!fixture) return
    const { options, selection, anchor, control, captured, staged, brokerRequests } = fixture
    const run = () => runSdk({ ...options, ...selection, control, initializeTimeoutMs: 6000 }, { input: prompt }, () => {}, anchor)
    if (matched) {
      assert.equal((await run()).status, 'completed')
      assert.equal(captured.length, 1)
      assert.deepEqual(staged, [replyText])
      assert.ok(brokerRequests.includes('ack'))
    } else {
      await assert.rejects(run())
      assert.ok(brokerRequests.includes('bootstrap'))
      assert.equal(brokerRequests.includes('ack'), false)
      assert.equal(captured.length, 0)
      assert.deepEqual(staged, [])
    }
  })
})

test('锁定原生 SDK 只派发获准 Session 的同一文本，并将一次回复交给宿主', { timeout: 45_000 }, async t => {
  const fixture = await controlledSdkFixture(t)
  if (!fixture) return
  const { options, selection, HarnessClient, anchor, control, captured, staged } = fixture
  const { cwd } = options
  const client = new HarnessClient({ ...options, processCwd: cwd })
  try {
    await client.initialize({ cwd, ...selection })
    await client.prompt('session-sdk-text-denied', [{ type: 'text', text: prompt }])
    await client.request('session/wait', { sessionId: 'session-sdk-text-denied' }).catch(() => {})
    assert.equal(captured.length, 0)
  } finally { await client.close() }
  const published = []
  const result = await runSdk({ ...options, ...selection, control }, { input: prompt }, event => published.push(event), anchor)
  assert.equal(captured.length, 1)
  assert.deepEqual(captured[0].tools ?? [], [])
  assert.ok(JSON.stringify(captured[0].messages).includes(prompt))
  assert.ok(JSON.stringify(captured[0].messages).includes(instruction))
  assert.deepEqual(staged, [replyText])
  assert.deepEqual(published.map(event => event.type), ['sdk-control-ack'])
  assert.deepEqual(result, { type: 'result', status: 'completed', session_id: rootSession, final_response: '', events: [] })
})

for (const mode of ['allowed', 'blocked']) {
  test(`锁定原生 SDK 工具结果按宿主决定${mode === 'allowed' ? '放行' : '拒绝'}`, { timeout: 45_000 }, async t => {
    const fixture = await controlledSdkFixture(t, mode)
    if (!fixture) return
    const { options, selection, anchor, control, captured, staged, toolRequests } = fixture
    const events = []
    const result = await runSdk({ ...options, ...selection, control }, { input: prompt }, event => events.push(event), anchor)
    assert.deepEqual(toolRequests, ['list-tools', 'authorize-tool', 'dispatch-tool'])
    assert.equal(captured.length, 2)
    assert.deepEqual(captured[0].tools?.map(tools => tools.name), [nativeName])
    const followup = JSON.stringify(captured[1].messages)
    assert.equal(followup.includes(resultText), mode === 'allowed')
    if (mode === 'blocked') assert.ok(followup.includes('本次业务工具未获授权'))
    assert.deepEqual(staged, [replyText])
    assert.deepEqual(events.map(event => event.type), ['sdk-control-ack'])
    assert.equal(result.status, 'completed')
  })
}

test('锁定原生 SDK 拒绝模型在所选工具之外请求平台资源接口', { timeout: 45_000 }, async t => {
  const fixture = await controlledSdkFixture(t, 'foreign')
  if (!fixture) return
  const { options, selection, anchor, control, captured, staged, toolRequests } = fixture
  await assert.rejects(runSdk({ ...options, ...selection, control }, { input: prompt }, () => {}, anchor))
  assert.deepEqual(toolRequests, ['list-tools'])
  assert.equal(captured.length, 1)
  assert.deepEqual(captured[0].tools?.map(tool => tool.name), [nativeName])
  assert.deepEqual(staged, [])
})
