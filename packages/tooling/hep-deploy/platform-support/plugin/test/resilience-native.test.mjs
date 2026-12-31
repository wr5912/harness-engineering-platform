import { resilienceFixture } from '../../../../../../tests/support/resilience-trace.mts'
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, copyFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createServer as socketListener } from 'node:net'
import { once } from 'node:events'
import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { cancelPendingResiliencePlatform, initialPlatformReadyTimeoutMs, nativeRetryScenarioTimeoutMs, offlinePrepareTimeoutMs, prepareResilienceWorkspace, resilienceControlCommandTimeoutMs, resilienceWorkspacePaths } from '../../../../../../tests/support/resilience-program.mts'
import { setTimeout as delay } from 'node:timers/promises'

const program = fileURLToPath(new URL('../../../../../../', import.meta.url))
const model = 'local-fixture', provider = 'hep-fixture'
const prompt = '请给出固定模拟答复。'
const answer = '验收用固定答复'
const account = { username: 'resilience-fixture', password: 'local-test-account' }
const retryTimeoutMs = 20_000

async function port() {
  const listener = socketListener().listen(0, '127.0.0.1')
  await once(listener, 'listening')
  const selected = listener.address().port
  await new Promise(resolve => listener.close(resolve))
  return selected
}

async function observe(read, signal, diagnostic) {
  try {
    while (!signal.aborted) {
      const value = await read()
      if (value) return value
      await delay(125, undefined, { signal })
    }
    signal.throwIfAborted()
  } catch (error) {
    if (signal.aborted) throw new Error(diagnostic(), { cause: error })
    throw error
  }
}

test('429 后 DSH 原生重试，管理会话显示运行状态并呈现固定回复',
  { skip: process.env.HEP_RESILIENCE_NATIVE !== '1', timeout: nativeRetryScenarioTimeoutMs }, async t => {
  const { registerCleanup, mark, signal, trace } = resilienceFixture(t)
  mark('fixture')
  const bufferedReply = Promise.withResolvers()
  const observedRequests = []
  const chunk = (delta, finish_reason) => JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', created: 1, model,
    choices: [{ index: 0, delta, finish_reason }] })
  const upstream = createServer((request, response) => {
    if (request.method === 'GET' && request.url === '/v1/models') {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ data: [{ id: model, object: 'model' }] }))
      return
    }
    if (request.method !== 'POST' || request.url !== '/v1/chat/completions') { response.writeHead(404).end(); return }
    request.resume()
    if (observedRequests.length === 0) {
      response.writeHead(429, { 'content-type': 'application/json', 'retry-after': '0' })
      observedRequests.push({ status: 429, at: performance.now() })
      trace('upstream-429')
      response.end(JSON.stringify({ error: { message: '模拟速率限制', code: 'rate_limit_exceeded' } }))
      return
    }
    const received = performance.now()
    observedRequests.push({ status: 200, at: received })
    trace('upstream-retry', Math.round(received - observedRequests[0].at))
    // 控制第二次响应直到原生会话 RPC 确认仍处于运行中。
    bufferedReply.promise.then(approved => {
      if (!approved || response.destroyed) return response.destroy()
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.end(`data: ${chunk({ role: 'assistant', content: answer }, null)}\n\ndata: ${chunk({}, 'stop')}\n\ndata: [DONE]\n\n`, () => trace('upstream-200'))
    }).catch(() => response.destroy())
  }).listen(0, '127.0.0.1')
  const root = mkdtempSync(join(tmpdir(), 'hep-resilience-native-'))
  const { data: dataRoot, home, program: privateProgram, business, managerWorkspace } = resilienceWorkspacePaths(root, dirname(resolve(program)))
  const launcher = join(privateProgram, 'packages/tooling/hep-deploy/platform-support/dsh-platform')
  const profile = join(home, 'profiles/harness-platform')
  const env = { ...process.env, HEP_ROOT: privateProgram, HARNESS_PROGRAM_ROOT: privateProgram, HEP_DATA_ROOT: dataRoot,
    HARNESS_ASSET_ROOT: dataRoot, HARNESS_BUSINESS_AGENTS_ROOT: business, HARNESS_MANAGER_WORKSPACE_ROOT: managerWorkspace,
    HARNESS_MANAGER_DSH_HOME: home, HEP_RESILIENCE_MODEL_KEY: 'fixture-local-only' }
  let child
  registerCleanup(async () => {
    bufferedReply.resolve(false)
    try {
      if (child) {
        await cancelPendingResiliencePlatform(child, privateProgram, dataRoot)
        const stopped = spawnSync(launcher, ['stop'], { env, timeout: resilienceControlCommandTimeoutMs, encoding: 'utf8' })
        assert.ifError(stopped.error)
        assert.equal(stopped.status, 0, `停止隔离平台：${stopped.stderr}`)
        if (child.exitCode === null && child.signalCode === null) {
          await once(child, 'exit', { signal: AbortSignal.timeout(resilienceControlCommandTimeoutMs) })
        }
      }
    } finally {
      upstream.closeAllConnections()
      await new Promise(resolve => upstream.close(resolve))
    }
    rmSync(root, { force: true, recursive: true })
  })
  await once(upstream, 'listening', { signal })
  prepareResilienceWorkspace(root)

  for (const directory of [profile, join(home, 'skills'), join(dataRoot, 'config'), join(dataRoot, '.hep/state/credentials'), join(business, 'agents')]) {
    mkdirSync(directory, { recursive: true, mode: 0o700 })
  }
  copyFileSync(join(program, 'packages/tooling/hep-deploy/platform-support/profile/package.json'), join(profile, 'package.json'))
  writeFileSync(join(profile, 'cordis.yml'), '[]\n')
  writeFileSync(join(dataRoot, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: 'workspace-resilience-native' }))
  writeFileSync(join(dataRoot, 'config/sites.json'), JSON.stringify({ platform: '/hep/', business: '/assistant/' }))
  writeFileSync(join(dataRoot, '.hep/state/credentials/admin.json'), JSON.stringify(account), { mode: 0o600 })
  const platformPort = await port(), gatewayPort = await port()
  const origin = `http://127.0.0.1:${platformPort}`, base = origin + '/hep/'
  writeFileSync(join(dataRoot, 'config/business-access.json'), JSON.stringify({
    schemaVersion: 1, enabled: false, agents: [], gateway: { host: '127.0.0.1', port: gatewayPort },
  }))
  writeFileSync(join(profile, 'cordis.patch.yml'), `- id: llm-pi-ai
  name: "@deepseek-ai/dsh-llm-pi-ai"
  config:
    providers:
      ${provider}:
        displayName: 隔离测试模型
        api: openai-completions
        baseURL: http://127.0.0.1:${upstream.address().port}/v1
        apiKeyEnv: HEP_RESILIENCE_MODEL_KEY
        models:
          - id: ${model}
            name: 隔离测试模型
            contextWindow: 8192
            maxTokens: 1024
            reasoningEfforts: false
- id: agent-default-model
  name: "@deepseek-ai/dsh-agent-default-model"
  config:
    provider: ${provider}
    model: ${model}
`)
  mark('prepare-offline')
  const prepare = spawnSync(launcher, ['prepare', '--offline', '--use-prebuilt'], { cwd: privateProgram, env, encoding: 'utf8', timeout: offlinePrepareTimeoutMs })
  assert.ifError(prepare.error)
  assert.equal(prepare.status, 0, prepare.stderr)
  mark('platform-start')
  child = spawn(launcher, ['start', '--foreground', '--host', '127.0.0.1', '--port', String(platformPort), '--public-url', base],
    { env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
  let errorLog = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { errorLog = (errorLog + chunk).slice(-4000) })
  await observe(async () => {
    signal.throwIfAborted()
    assert.equal(child.exitCode ?? child.signalCode, null, errorLog)
    try { return (await fetch(base + 'healthz', { signal: AbortSignal.any([signal, AbortSignal.timeout(1500)]) })).ok }
    catch { return false }
  }, AbortSignal.timeout(initialPlatformReadyTimeoutMs), () => `管理平台健康入口超时：${errorLog}`)

  mark('login')
  const login = await fetch(base + 'login', { method: 'POST', redirect: 'manual', headers: { origin },
    signal, body: new URLSearchParams(account) })
  assert.equal(login.status, 303)
  const cookie = login.headers.getSetCookie().map(value => value.split(';')[0]).join('; ')
  async function native(endpoint, payload, timeout = 4000) {
    const began = performance.now()
    const result = await fetch(base + 'api/' + endpoint, { method: 'POST',
      headers: { origin, cookie, 'content-type': 'application/json' }, signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]),
      body: JSON.stringify({ type: 'client-request', rpcId: randomUUID(), method: endpoint, payload }) })
      .catch(error => {
        throw new Error(`原生 ${endpoint} 等待 ${Math.round(performance.now() - began)} ms：${error.message}`, { cause: error })
      })
    assert.equal(result.status, 200)
    const envelope = (await result.json()).result
    if (!envelope.ok) t.diagnostic('隔离平台 RPC 失败日志尾部\n' + errorLog.slice(-2800))
    assert.equal(envelope.ok, true, `${endpoint}: ${envelope.error?.code}`)
    return envelope.value
  }
  mark('session-create')
  const opening = performance.now()
  const { sessionId } = await native('session/create', { args: { request: { agentPreset: 'standard' } } }, resilienceControlCommandTimeoutMs)
  t.diagnostic(`原生会话冷建耗时 ${Math.round(performance.now() - opening)} ms`)
  mark('prompt-submit')
  const accepted = await native('session/prompt', { args: { request: {
    sessionId, requestId: randomUUID(), mode: 'queue', content: [{ type: 'text', text: prompt }],
  } } })
  assert.equal(accepted.accepted, true)
  mark('queue-accepted')
  const session = async () => (await native('session/list', { args: { _request: {} } })).items.find(item => item.sessionId === sessionId)
  try {
    const limited = await observe(() => observedRequests[0], AbortSignal.any([signal, AbortSignal.timeout(resilienceControlCommandTimeoutMs)]),
      () => '原生队列接收提示后，首次模型请求未到达模拟上游')
    assert.equal(limited.status, 429)
    const remaining = Math.max(0, Math.ceil(limited.at + retryTimeoutMs - performance.now()))
    const retried = observedRequests[1] ?? await observe(() => observedRequests[1], AbortSignal.any([signal, AbortSignal.timeout(remaining)]),
      () => '模拟上游返回 429 后，原生重试未在验收时限内到达')
    assert.equal(retried.status, 200)
    assert.ok(retried.at - limited.at <= retryTimeoutMs, '429 后原生重试超过验收时限')
    await observe(async () => (await session())?.running, AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
      () => '原生重试已到达，管理会话未在响应释放前显示运行中')
  } catch (error) {
    const running = await session().then(item => item?.running, () => undefined)
    t.diagnostic(`原生会话运行状态 ${running ?? '无法读回'}\n隔离平台日志尾部\n${errorLog.slice(-1400)}`)
    throw error
  }
  bufferedReply.resolve(true)
  mark('session-projection')
  const view = join(home, 'storages/session_projcache/sessions', sessionId + '.json')
  await observe(async () => {
    try { return readFileSync(view, 'utf8').includes(answer) && (await session())?.running === false }
    catch (error) { if (error.code !== 'ENOENT') throw error; return false }
  }, AbortSignal.any([signal, AbortSignal.timeout(15_000)]), () => '会话投影未呈现本机固定答复或未结束运行')
  assert.equal((await fetch(base + 'healthz', { signal })).status, 200)
  mark('verified')
})
