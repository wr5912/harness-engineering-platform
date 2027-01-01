import { nativeAssistantReply, resilienceFixture } from '../../../../../tests/support/resilience-trace.mts'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type ServerResponse } from 'node:http'
import { createServer as createListener } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { workspaceLocalPath } from '../../../../host/hep-context/contracts/paths.ts'
import { corePostgresImage, corePostgresPaths, corePostgresResources, initializeCorePostgres, purgeCorePostgres, stopCorePostgres } from '@harness-engineering-platform/hep-deploy/postgres-core'
import { createPostgresRegistry } from '@harness-engineering-platform/hep-instances/postgres-registry'
import { activateFreshDatabase } from '../../fresh-database.mts'
import { readUpdateActivity } from '../../update-activity.mts'
import { loadBusinessAuthority } from '../store/business-control.mts'
import { cancelPendingResiliencePlatform, initialPlatformReadyTimeoutMs, offlinePrepareTimeoutMs, postgresResilienceScenarioTimeoutMs, prepareResilienceWorkspace, resilienceControlCommandTimeoutMs, resilienceWorkspacePaths } from '../../../../../tests/support/resilience-program.mts'
import { remainingReadyTime } from '../../platform-readiness.mts'

const source = fileURLToPath(new URL('../../../../../', import.meta.url))
const { saveInstance } = createPostgresRegistry(source)
const account = { username: 'postgres-fixture', password: 'local-fixture-password' }
const agent = 'fixture-agent'
const instance = 'fixture-instance'
const businessPath = `/agents/${agent}/instances/${instance}/`
const businessAnswer = 'PostgreSQL 隔离验收固定响应'
const model = 'postgres-local-fixture'
const conversationAnswer = '数据库离线会话固定答复'

async function randomPort() {
  const listener = createListener().listen(0, '127.0.0.1')
  await once(listener, 'listening')
  const address = listener.address()
  assert.ok(address && typeof address !== 'string')
  await new Promise<void>(resolve => listener.close(() => resolve()))
  return address.port
}

function tcpAddress(server: ReturnType<typeof createServer>) {
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  return `http://127.0.0.1:${address.port}`
}

function writeJson(file: string, value: unknown) {
  writeFileSync(file, JSON.stringify(value) + '\n', { mode: 0o600 })
}

function prepareWorkspace(data: string, home: string, id: string, gateway: string, modelOrigin: string) {
  const profile = join(home, 'profiles/harness-platform')
  for (const directory of [profile, join(home, 'skills'), join(data, 'config'), workspaceLocalPath(data, 'credentials')]) {
    mkdirSync(directory, { recursive: true, mode: 0o700 })
  }
  copyFileSync(join(source, 'packages/tooling/hep-deploy/platform-support/profile/package.json'), join(profile, 'package.json'))
  writeFileSync(join(profile, 'cordis.yml'), '[]\n')
  writeFileSync(join(profile, 'cordis.patch.yml'), `- id: llm-pi-ai
  name: "@deepseek-ai/dsh-llm-pi-ai"
  config:
    providers:
      postgres-fixture:
        displayName: PostgreSQL 隔离测试模型
        api: openai-completions
        baseURL: ${modelOrigin}/v1
        apiKeyEnv: HEP_RESILIENCE_MODEL_KEY
        models:
          - id: ${model}
            name: PostgreSQL 隔离测试模型
            contextWindow: 8192
            maxTokens: 1024
            reasoningEfforts: false
- id: agent-default-model
  name: "@deepseek-ai/dsh-agent-default-model"
  config:
    provider: postgres-fixture
    model: ${model}
`)
  writeJson(join(data, 'workspace.json'), { schemaVersion: 1, id })
  writeJson(join(data, 'config/sites.json'), { platform: '/hep/', business: '/assistant/' })
  writeJson(workspaceLocalPath(data, 'credentials', 'admin.json'), account)
  writeJson(join(data, 'config/business-access.json'), {
    schemaVersion: 1, enabled: true, agents: [{ agentId: agent, enabled: true, subjects: ['local-reviewer'], actions: ['read'] }],
    gateway: { host: '127.0.0.1', port: Number(new URL(gateway).port),
      publicOrigin: gateway, instances: [{ agentId: agent, instanceId: instance, accessMode: 'anonymous', identityMode: 'development' }] },
  })
}

async function seedDatabase(program: string, data: string, image: string) {
  const initialized = await initializeCorePostgres(program, data, image)
  assert.equal(initialized.status.state, 'ready')
  assert.equal((await activateFreshDatabase(program, data, image)).status, 'activated')
}

async function observe(check: (remainingMs: number) => Promise<boolean>, timeoutMs: number, signal: AbortSignal) {
  const deadline = performance.now() + timeoutMs
  let remaining: number
  while ((remaining = remainingReadyTime(deadline, timeoutMs)) > 0) {
    signal.throwIfAborted()
    if (await check(remaining)) return
    await delay(remainingReadyTime(deadline, 150), undefined, { signal })
  }
  signal.throwIfAborted()
  assert.fail('等待隔离测试 HTTP 入口超时')
}

async function fixtureRequest(url: string, options: RequestInit) {
  const started = performance.now()
  try { return await fetch(url, options) }
  catch (error) {
    const elapsed = Math.round(performance.now() - started)
    throw new Error(`${options.method ?? 'GET'} ${new URL(url).pathname} 等待 ${elapsed} ms：${(error as Error).message}`, { cause: error })
  }
}

function platformRequests(base: string, cookie: string, signal: AbortSignal) {
  const origin = new URL(base).origin
  return (path: string, method: string, payload: unknown, timeout = 10_000) => fixtureRequest(base + path, { method: 'POST',
    headers: { origin, cookie, 'content-type': 'application/json' }, signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]),
    body: JSON.stringify({ type: 'client-request', rpcId: randomUUID(), method, payload }) })
}

async function assertPostgresUnavailable(response: Response) {
  const body = await response.json()
  assert.equal(response.status, 200)
  assert.equal(body.result?.ok, false, JSON.stringify(body))
  assert.equal(body.result?.error?.code, 'postgres_unavailable')
}

function modelReply(response: ServerResponse) {
  const stream = (delta: object, finish_reason: string | null) => JSON.stringify({ id: 'fixture-pg', object: 'chat.completion.chunk', created: 1, model,
    choices: [{ index: 0, delta, finish_reason }] })
  response.writeHead(200, { 'content-type': 'text/event-stream' }).end(
    `data: ${stream({ role: 'assistant', content: conversationAnswer }, null)}\n\ndata: ${stream({}, 'stop')}\n\ndata: [DONE]\n\n`)
}

async function conversation(rpc: ReturnType<typeof platformRequests>, signal: AbortSignal) {
  const native = async (method: string, request: object, timeout?: number) => {
    const response = await rpc(`api/${method}`, method, { args: { request } }, timeout)
    assert.equal(response.status, 200)
    const result = (await response.json()).result
    assert.equal(result?.ok, true, JSON.stringify(result?.error))
    return result.value
  }
  const { sessionId } = await native('session/create', { agentPreset: 'standard' }, resilienceControlCommandTimeoutMs)
  assert.equal(typeof sessionId, 'string')
  const accepted = await native('session/prompt', { sessionId, requestId: randomUUID(), mode: 'queue',
    content: [{ type: 'text', text: '请给出本地固定验收答复。' }] })
  assert.equal(accepted.accepted, true)
  await observe(async () => {
    const events = await native('session/events', { address: { kind: 'session', sessionId } })
    return nativeAssistantReply(events, conversationAnswer)
  }, resilienceControlCommandTimeoutMs, signal)
}

test('实际停止 PostgreSQL 后核心和已投影路由继续服务，管理写入返回明确错误', { timeout: postgresResilienceScenarioTimeoutMs }, async t => {
  const { registerCleanup, mark, signal } = resilienceFixture(t)
  mark('fixture')
  const root = mkdtempSync(join(tmpdir(), 'hep-resilience-postgres-'))
  const sourceProgram = resolve(process.env.HARNESS_PROGRAM_ROOT || source)
  const { program, data, home, business, managerWorkspace } = resilienceWorkspacePaths(root, dirname(sourceProgram))
  const id = `workspace-resilience-pg-${randomUUID()}`
  const postgres = corePostgresPaths(data, id)
  const image = corePostgresImage(postgres, process.env.HEP_TEST_POSTGRES_IMAGE)
  const platformPort = await randomPort()
  let gatewayPort = await randomPort()
  while (gatewayPort === platformPort) gatewayPort = await randomPort()
  t.diagnostic(`隔离项目 ${postgres.project}，平台 ${platformPort}，网关 ${gatewayPort}`)
  const origin = `http://127.0.0.1:${platformPort}`, base = origin + '/hep/'
  const gateway = `http://127.0.0.1:${gatewayPort}`
  const launcher = join(program, 'packages/tooling/hep-deploy/platform-support/dsh-platform')
  const env: NodeJS.ProcessEnv = { ...process.env, HEP_ROOT: program, HARNESS_PROGRAM_ROOT: program, HEP_DATA_ROOT: data,
    HARNESS_ASSET_ROOT: data, HARNESS_BUSINESS_AGENTS_ROOT: business, HARNESS_MANAGER_WORKSPACE_ROOT: managerWorkspace,
    HARNESS_MANAGER_DSH_HOME: home, DSH_HOME: home, XDG_CONFIG_HOME: join(root, 'xdg'), HEP_RESILIENCE_MODEL_KEY: 'local-fixture-only' }
  delete env.HEP_DATABASE_URL_FILE
  let platform: ReturnType<typeof spawn> | undefined
  let initialized = false
  let observed = 0
  const upstream = createServer((request, response) => {
    if (request.method === 'POST' && request.url === '/v1/chat/completions') {
      request.resume()
      modelReply(response)
      return
    }
    if (request.method === 'GET' && request.url === '/v1/models') {
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: [{ id: model, object: 'model' }] }))
      return
    }
    if (request.method !== 'GET' || request.url !== businessPath) { response.writeHead(404).end(); return }
    observed++
    response.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' }).end(businessAnswer)
  }).listen(0, '127.0.0.1')
  const stopPlatform = async () => {
    if (!platform) return
    const stopped = spawnSync(launcher, ['stop'], { env, encoding: 'utf8', timeout: resilienceControlCommandTimeoutMs })
    assert.ifError(stopped.error)
    assert.equal(stopped.status, 0, stopped.stderr)
    if (platform.exitCode === null && platform.signalCode === null) {
      await once(platform, 'exit', { signal: AbortSignal.timeout(resilienceControlCommandTimeoutMs) })
    }
    platform = undefined
  }
  registerCleanup(async () => {
    try {
      if (platform) await cancelPendingResiliencePlatform(platform, program, data)
      await stopPlatform()
      if (initialized) {
        purgeCorePostgres(postgres, image)
        assert.deepEqual(corePostgresResources(postgres), { containers: [], volumes: [] })
      }
    } finally {
      upstream.closeAllConnections()
      await new Promise<void>(resolve => upstream.close(() => resolve()))
    }
    rmSync(root, { recursive: true, force: true })
  })
  await once(upstream, 'listening', { signal })
  prepareResilienceWorkspace(root, sourceProgram)
  prepareWorkspace(data, home, id, gateway, tcpAddress(upstream))
  mark('prepare-offline')
  const prepare = spawnSync(launcher, ['prepare', '--offline', '--use-prebuilt'], { env, encoding: 'utf8', timeout: offlinePrepareTimeoutMs })
  assert.ifError(prepare.error)
  assert.equal(prepare.status, 0, prepare.stderr)
  initialized = true
  mark('database-seed')
  await seedDatabase(program, data, image)
  const front = (url: string) => fixtureRequest(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(2_000)]) })
  const startPlatform = async () => {
    const launchedAt = performance.now()
    const child = spawn(launcher, ['start', '--foreground', '--host', '127.0.0.1', '--port', String(platformPort), '--public-url', base],
      { env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
    platform = child
    let runtimeLog = '', healthProbe = '尚未返回响应'
    for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { runtimeLog = (runtimeLog + chunk).slice(-4000) })
    mark('platform-pending')
    await observe(() => {
      assert.equal(child.exitCode ?? child.signalCode, null, runtimeLog)
      return front(base + 'healthz').then(response => {
        healthProbe = `HTTP ${response.status}`
        return response.ok
      }, error => {
        healthProbe = String((error as Error).cause ?? error)
        return false
      })
    }, initialPlatformReadyTimeoutMs, signal).catch(error => {
      const path = workspaceLocalPath(data, 'platform-service', 'platform.log')
      const serverLog = existsSync(path) ? readFileSync(path, 'utf8').slice(-3000) : ''
      throw new Error(`${error.message}（${Math.round(performance.now() - launchedAt)} ms，${healthProbe}）\n${runtimeLog}\n${serverLog}`, { cause: error })
    })
    t.diagnostic(`私有平台 HTTP 就绪 ${Math.round(performance.now() - launchedAt)} ms`)
    return child
  }
  const authenticate = async () => {
    const login = await fixtureRequest(base + 'login', { method: 'POST', headers: { origin }, redirect: 'manual',
      body: new URLSearchParams(account), signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]) })
    assert.equal(login.status, 303)
    const cookie = login.headers.getSetCookie().map(value => value.split(';')[0]).join('; ')
    assert.ok(cookie)
    return platformRequests(base, cookie, signal)
  }
  mark('platform-start')
  const child = await startPlatform()
  // HTTP 夹具模拟业务 Runtime，首启后再登记，免去冷启动时对不存在的业务容器执行镜像审计。
  const businessOrigin = tcpAddress(upstream)
  mark('instance-registration')
  await saveInstance(data, postgres.appUrlFile, { name: instance, agent_id: agent, asset_root: data, workspace_id: id,
    source_id: `business:${agent}`, port: Number(new URL(businessOrigin).port), status: 'running', web_base_path: businessPath,
    business_control: { runtime_generation: 'fixture-generation', source_digest: `sha256:${'a'.repeat(64)}`, access_mode: 'anonymous',
      identity_mode: 'development', origin: businessOrigin } })
  mark('login')
  const rpc = await authenticate()
  const management = (action: string, payload: unknown = {}) => rpc(`harness-platform/instances/${action}`, `instances/${action}`, payload)
  const control = (action: string, payload: unknown = {}) => rpc(`harness-platform/mcp/control/${action}`, `mcp/control/${action}`, payload)
  mark('instance-list-before-outage')
  const listingStarted = performance.now()
  await observe(async remaining => {
    const online = await rpc('harness-platform/instances/list', 'instances/list', {}, remaining)
    assert.equal(online.status, 200)
    const { result } = await online.json()
    if (result?.error?.code === 'unavailable') return false
    assert.equal(result?.ok, true, JSON.stringify(result?.error))
    assert.ok(result.value.instances.some((row: { name: string }) => row.name === instance))
    return true
  }, 20_000, signal)
  mark('instance-list-ready', Math.round(performance.now() - listingStarted))
  const activity = () => readUpdateActivity({ programRoot: program, dataRoot: data }, { url: base }, id)
  assert.deepEqual(await activity(), [])
  await observe(() => front(gateway + businessPath).then(response => response.ok, () => false), 20_000, signal)
  const before = observed
  assert.ok(before > 0)
  const projection = workspaceLocalPath(data, 'platform-service', 'gateway-routes.json')
  const projected = readFileSync(projection, 'utf8')
  const cache = JSON.parse(projected)
  assert.equal(cache.cache, true)
  assert.ok(Number.isFinite(Date.parse(cache.generatedAt)))
  assert.ok(cache.routes.some((entry: { name: string }) => entry.name === instance))
  const controlProjection = workspaceLocalPath(data, 'platform-service', 'business-control.cache.json')
  await observe(async () => existsSync(controlProjection), 15_000, signal)
  mark('control-projection')
  const onlineControl = await control('status')
  assert.equal(onlineControl.status, 200)
  assert.equal((await onlineControl.json()).result?.ok, true)
  const applied = await control('restrict', { scope: { workspaceId: id, agentId: agent, instanceId: instance,
    runtimeGeneration: 'fixture-generation', subjectId: 'local-reviewer' }, deniedActions: ['read'], reason: '本机隔离验收' })
  const application = await applied.json()
  assert.equal(application.result?.ok, true, application.result?.error?.message)
  assert.equal((await loadBusinessAuthority(data, postgres.appUrlFile)).restrictions[0]?.active, true)
  const projectedControl = readFileSync(controlProjection, 'utf8')
  assert.equal(JSON.parse(projectedControl).cache, true)
  assert.equal(JSON.parse(projectedControl).value.restrictions[0]?.active, true)

  mark('database-stop')
  stopCorePostgres(postgres, image)
  assert.ok(corePostgresResources(postgres).containers.some(row => row.endsWith(' exited')))
  t.diagnostic('已确认本次隔离 PostgreSQL 容器停止')
  mark('offline-reads')
  assert.equal((await front(base + 'healthz')).status, 200)
  const route = await front(gateway + businessPath)
  assert.equal(route.status, 200)
  assert.equal(await route.text(), businessAnswer)
  assert.equal(observed, before + 1)
  assert.equal(child.exitCode, null)
  mark('offline-rejections')
  await assertPostgresUnavailable(await management('list'))
  await assertPostgresUnavailable(await management('start-operation', { operation_id: randomUUID(), operation: 'delete', name: instance }))
  await assertPostgresUnavailable(await control('saveConfiguration'))
  await stopPlatform()
  mark('offline-restart')
  const restarted = await startPlatform()
  assert.notEqual(restarted.pid, child.pid)
  await observe(() => front(gateway + businessPath).then(response => response.ok, () => false), 20_000, signal)
  assert.equal(readFileSync(projection, 'utf8'), projected, '停库期间使用原有路由投影')
  assert.equal(readFileSync(controlProjection, 'utf8'), projectedControl, '停库期间使用原有业务控制投影')
  mark('offline-session')
  await conversation(await authenticate(), signal)
  t.diagnostic('实际停止 PG17 容器后平台仍能冷启动，网关沿用原投影，原生会话收到本地固定答复')

  mark('database-restart')
  const recovered = await initializeCorePostgres(program, data, image)
  assert.equal(recovered.status.state, 'ready')
  mark('database-readback')
  const recoveredRpc = await authenticate()
  const recoveredList = await recoveredRpc('harness-platform/instances/list', 'instances/list', {})
  assert.equal(recoveredList.status, 200)
  assert.ok((await recoveredList.json()).result?.value?.instances?.some((row: { name: string }) => row.name === instance))
  assert.equal((await loadBusinessAuthority(data, postgres.appUrlFile)).restrictions[0]?.active, true)
  assert.equal(await (await front(gateway + businessPath)).text(), businessAnswer)
  t.diagnostic('PostgreSQL 恢复后，平台回读原实例，业务控制记录与网关响应均保留')
  mark('verified')
})
