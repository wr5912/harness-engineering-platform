import assert from 'node:assert/strict'
import test from 'node:test'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { realpathSync } from 'node:fs'
import { Loader } from '@deepseek-ai/cordis-plugin-loader'
import { McpServer, createMcpHandler } from '@modelcontextprotocol/server'
import { toNodeHandler } from '@modelcontextprotocol/node'
import { createControlClient } from '../../../../../runtime/hep-business-control-client/lib/core.js'
import { digest, managedBinding } from '../../../../../runtime/hep-business-control-client/contracts/binding.ts'
import { installDispatchControl } from '../../../../../runtime/hep-business-control-client/lib/dsh-adapter.js'
import { createNativeMcpSessions, loadNativeMcpClient } from '../../../../../runtime/hep-business-runtime/src/native-mcp.ts'
import { registerBusinessToolPolicy } from '../../../../../runtime/hep-business-runtime/src/tool-policy.ts'

const require = createRequire(createRequire(import.meta.url).resolve('@deepseek-ai/dsh-api-session-controller'))
const sdk = name => import(pathToFileURL(require.resolve(name)).href)
const [{ Context }, { ToolRuntime }, { ToolExecutionPipeline }, { apply: native }, { SystemPrompt }, { createScope }] = await Promise.all([
  sdk('@deepseek-ai/cordis'), sdk('@deepseek-ai/dsh-tools'), sdk('@deepseek-ai/dsh-tools/pipeline'),
  import('@deepseek-ai/dsh-tool-registry-native'), sdk('@deepseek-ai/dsh-system-prompt'), sdk('@deepseek-ai/dsh-scope'),
])
const identity = {workspaceId:'workspace-a',instanceId:'instance-a',agentId:'notes',runtimeGeneration:'run-1',sourceDigest:'sha256:'+'1'.repeat(64)}
const binding = managedBinding(identity,'rev-1',{},true)
async function fixture(t, businessContext) {
  const ctx = new Context()
  await ctx.plugin(Loader)
  new SystemPrompt(ctx, SystemPrompt.Config({}))
  new ToolRuntime(ctx)
  native(ctx)
  const agent = {id:'notes',session:{id:'session-a'}}, scope = createScope(ctx,agent)
  agent.ctx = scope.ctx
  t.after(async () => { await scope.dispose(); await ctx.fiber.dispose() })
  const calls = [], rejectedPrechecks = []
  const state = {subject:'member-a',scope:'session-a',restrictionVersion:1,expiresAt:Date.now()+30000}
  const tool = () => ctx.tools.register({name:'note_count',description:'计算示例条数',parameters:{type:'object'},
    output:{schema:{type:'object',additionalProperties:true},render:()=>[{type:'text',text:'已计算'}]},
    execute(args) { calls.push(args); return {count:1} }})
  const releaseTool = tool()
  const mount = async () => {
    const id = await ctx.loader.create({id:'hep-business-control-client',name:new URL('../../../../../runtime/hep-business-control-client/lib/index.js',import.meta.url).pathname,config:binding})
    await ctx.loader.await()
    return id
  }
  const id = await mount()
  let clockBarrier
  ctx.on('tools/execute', async (_exec,next) => { if (clockBarrier) await clockBarrier(); return next() })
  const install = () => installDispatchControl(ctx,{binding,currentClient:()=>ctx.get('businessControlClient'),subject:()=>state,
    reportRejectedPrecheck:stage=>rejectedPrechecks.push(stage),
    inspect:async(_exec,signal)=>signal.throwIfAborted()})
  if (businessContext) {
    registerBusinessToolPolicy(ctx, { binding: identity }, {
      contextForSession: id => id === agent.session.id ? businessContext : undefined,
      isUnrestrictedInstance: () => false, isUnrestrictedContext: () => false,
      assert() {}, config: () => ({}), currentRestrictionVersion: () => state.restrictionVersion,
      async revalidateIdentity(_context, signal) { signal.throwIfAborted() },
    }, binding, () => ctx.get('businessControlClient'), new Set(['note_count']), new Set(), new Set(), () => false)
  } else t.after(install())
  const pipeline = new ToolExecutionPipeline(ctx.tools.ctx, { get: (name, scope) => ctx.tools.get(name, scope) })
  const input = (signal = new AbortController().signal) => ({name:'note_count',callId:'same-visible-id',arguments:{rows:[1]},agent,signal})
  return {ctx,agent,calls,state,releaseTool,tool,mount,id,pipeline,input,rejectedPrechecks,
    block(handler) { clockBarrier = handler },
    execute:async() => (await ctx.tools.execute({calls:[{id:'real',name:'note_count',arguments:'{"rows":[1]}'}],agent,signal:new AbortController().signal})).results[0].result}
}

test('R02 与独立宿主接入原生执行器，拒绝重复消费、热替换及卸载后的原调用',async t => {
  const f = await fixture(t)
  assert.equal((await f.execute()).isError,false)
  assert.equal(f.calls.length,1)
  const prepared = await f.pipeline.prepare(f.input())
  assert.equal(prepared.kind,'dispatch')
  assert.equal((await f.pipeline.dispatch(prepared.exec)).result.value.count,1)
  assert.equal((await f.pipeline.dispatch(prepared.exec)).result.isError,true)
  assert.equal(f.calls.length,2)
  const beforeUnload = await f.pipeline.prepare(f.input())
  await f.ctx.loader.remove(f.id); await f.ctx.loader.await()
  assert.equal((await f.execute()).isError,true)
  assert.deepEqual(f.rejectedPrechecks,['binding'])
  await f.mount()
  assert.equal((await f.pipeline.dispatch(beforeUnload.exec)).result.isError,true)
  assert.equal(f.calls.length,2)
  assert.equal((await f.execute()).value.count,1)
  const replaced = await f.pipeline.prepare(f.input())
  f.releaseTool(); f.tool()
  assert.equal((await f.pipeline.dispatch(replaced.exec)).result.isError,true)
  assert.equal(f.calls.length,3)
})
test('原生 guard 后等待期间撤权、取消、主体变化和后装派发包装均不会进入工具正文',async t => {
  const f = await fixture(t)
  const waiting = Promise.withResolvers(), release = Promise.withResolvers()
  f.block(async () => { waiting.resolve(); await release.promise })
  const dispatch = f.execute(); await waiting.promise
  f.state.restrictionVersion++; release.resolve()
  assert.equal((await dispatch).isError,true)
  f.block(undefined)
  const cancel = new AbortController(), prepared = await f.pipeline.prepare(f.input(cancel.signal))
  cancel.abort()
  assert.equal((await f.pipeline.dispatch(prepared.exec)).result.isError,true)
  const moved = await f.pipeline.prepare(f.input())
  f.state.subject = 'member-b'
  assert.equal((await f.pipeline.dispatch(moved.exec)).result.isError,true)
  const queued = await f.pipeline.prepare(f.input())
  f.ctx.on('tools/execute', (_exec,next)=>next())
  assert.equal((await f.pipeline.dispatch(queued.exec)).result.isError,true)
  const rejected = await f.execute()
  assert.equal(rejected.error.message,'业务工具本次检查未满足')
  assert.deepEqual(f.rejectedPrechecks,['listener-order'])
  assert.deepEqual(f.calls,[])
})

test('同一凭据复验可继续派发，更换凭据或初次检查过期须拒绝', async t => {
  t.mock.timers.enable({ apis: ['Date'] })
  const expiresAt = new Date(Date.now() + 60_000).toISOString()
  const context = { subject: { id: 'member-a', kind: 'human', identitySource: 'issuer-a' },
    scope: { ...identity, sessionId: 'session-a' }, sourceDigest: identity.sourceDigest,
    identity: { evidence: { issuer: 'issuer-a', externalSubject: 'member-a', method: 'bearer', credentialRef: 'first',
      verifiedAt: new Date().toISOString(), expiresAt }, expiresAt } }
  const f = await fixture(t, context)
  const refresh = () => {
    context.identity.evidence.verifiedAt = new Date().toISOString()
    context.identity.evidence.expiresAt = context.identity.expiresAt = new Date(Date.now() + 60_000).toISOString()
  }

  const ready = await f.pipeline.prepare(f.input())
  assert.equal(ready.kind, 'dispatch')
  t.mock.timers.tick(1)
  refresh()
  assert.equal((await f.pipeline.dispatch(ready.exec)).result.value.count, 1)

  const replaced = await f.pipeline.prepare(f.input())
  assert.equal(replaced.kind, 'dispatch')
  context.identity.evidence.credentialRef = 'second'
  assert.equal((await f.pipeline.dispatch(replaced.exec)).result.isError, true)

  const expired = await f.pipeline.prepare(f.input())
  assert.equal(expired.kind, 'dispatch')
  t.mock.timers.tick(binding.requestTimeoutMs)
  refresh()
  assert.equal((await f.pipeline.dispatch(expired.exec)).result.isError, true)
  assert.equal(f.calls.length, 1)
})

test('启动期原生派发包装在 R02 宿主之后装载时仍受实际派发检查', async t => {
  const f = await fixture(t)
  const waiting = Promise.withResolvers(), release = Promise.withResolvers()
  let wait = false
  f.ctx.on('tools/execute', async (_exec, next) => {
    if (wait) { waiting.resolve(); await release.promise }
    return next()
  })
  const initial = await f.execute()
  assert.equal(initial.isError, false, JSON.stringify(initial))
  assert.equal(initial.value.count, 1)
  wait = true
  const queued = f.execute()
  await Promise.race([waiting.promise, queued.then(result => assert.fail(JSON.stringify(result)))])
  f.state.restrictionVersion++
  release.resolve()
  assert.equal((await queued).isError, true)
  assert.equal(f.calls.length, 1)
})

test('派发监听注册未生效时后续调用也无法进入工具正文', async t => {
  const f = await fixture(t)
  const removeBlock = f.ctx.on('internal/listener', event => event === 'tools/execute' ? true : undefined)
  assert.equal((await f.execute()).isError, true)
  removeBlock()
  assert.equal((await f.execute()).isError, true)
  assert.deepEqual(f.rejectedPrechecks, ['listener-order', 'listener-order'])
  assert.deepEqual(f.calls, [])
})

test('独立核心拒绝篡改配置、不可无损参数和过期检查，能取消未响应的检查',async () => {
  assert.equal(digest({z:1,a:2}),digest({a:2,z:1}))
  assert.throws(()=>digest({n:Infinity}))
  assert.throws(()=>digest(new Array(2)))
  assert.throws(()=>createControlClient({...binding,toolControl:false}))
  const client = createControlClient(binding), controller = new AbortController()
  const action = {bindingDigest:binding.bindingDigest,subject:'member',scope:'scope',tool:'note_count',inputDigest:digest({}),restrictionVersion:1,expiresAt:Date.now()+1000}
  const handle = await client.checkAction(action, controller.signal, async()=>{})
  assert.equal(client.verifyCurrent({...handle},action),false)
  assert.equal(client.verifyCurrent(handle,{...action}),false)
  const pending = client.checkAction(action,controller.signal,()=>new Promise(()=>{}))
  client.dispose()
  await assert.rejects(pending)
  assert.equal(client.verifyCurrent(handle,action),false)
})

test('两个 Session 通过原生 MCP 客户端各自使用宿主绑定的身份', async t => {
  const dshEntry = process.env.HEP_DSH ?? process.env.HARNESS_DSH_ENTRY
  assert.ok(dshEntry, '通过统一环境选择锁定的 DSH Runtime')
  const requireHost = createRequire(realpathSync(dshEntry))
  const requireClient = createRequire(requireHost.resolve('@deepseek-ai/dsh-mcp-client'))
  const [{ Context: HostContext }, { SystemPrompt: HostPrompt }, { ToolRuntime: HostTools }, { createScope: hostScope },
    { default: HostResources }, { ToolStep }, { apply: hostExecutor }] = await Promise.all([
    ...['@deepseek-ai/cordis', '@deepseek-ai/dsh-system-prompt', '@deepseek-ai/dsh-tools', '@deepseek-ai/dsh-scope', '@deepseek-ai/dsh-mcp-resources']
      .map(name => import(pathToFileURL(requireClient.resolve(name)).href)),
    import(pathToFileURL(requireClient.resolve('@deepseek-ai/dsh-tools/pipeline')).href),
    import(pathToFileURL(requireHost.resolve('@deepseek-ai/dsh-tool-registry-native')).href),
  ])
  const ctx = new HostContext()
  let ambientLookups = 0
  ctx.provide('credentials', { async resolve() { ambientLookups++; return undefined } })
  new HostPrompt(ctx, HostPrompt.Config({}))
  new HostTools(ctx)
  hostExecutor(ctx)
  await ctx.plugin(HostResources)
  ctx.mcpResources.register('legacy-notes', { async request() { return { resources: [] } } })
  const legacyResourceTool = ctx.tools.get('list_mcp_resources')
  assert.ok(legacyResourceTool)
  const seen = []
  let delayedReady = false
  const server = createServer(async (req, res) => {
    const subject = { 'Bearer fixture-a': 'member-a', 'Bearer fixture-a-renewed': 'member-a-renewed',
      'Bearer fixture-b': 'member-b', 'Bearer fixture-c': 'member-c' }[req.headers.authorization]
    if (!subject) { res.writeHead(401).end(); return }
    if (subject === 'member-c' && !delayedReady) { res.writeHead(503).end(); return }
    const handler = createMcpHandler(() => {
      const mcp = new McpServer({ name: 'notes-fixture', version: '1.0.0' }, { capabilities: { tools: {} } })
      mcp.server.setRequestHandler('tools/list', () => ({ tools: [{ name: 'count', inputSchema: { type: 'object' } }] }))
      mcp.server.setRequestHandler('tools/call', () => {
        seen.push(subject)
        return { content: [{ type: 'text', text: subject }] }
      })
      return mcp
    })
    try { await toNodeHandler(handler)(req, res) } finally { await handler.close() }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => { await ctx.fiber.dispose(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) })
  let now = Date.now()
  const client = createNativeMcpSessions(() => loadNativeMcpClient(dshEntry), () => now)
  const scoped = id => {
    const agent = { session: { id } }
    const scope = hostScope(ctx, agent)
    agent.ctx = scope.ctx
    return { agent, scope }
  }
  const a = scoped('session-a'), b = scoped('session-b')
  const signal = new AbortController().signal
  const url = `http://127.0.0.1:${server.address().port}/mcp/business/groups/notes/v2`
  const settings = { serverName: 'notes', url, expiresAt: now + 10_000 }
  assert.deepEqual(await Promise.all([[a, 'fixture-a'], [b, 'fixture-b']].map(([row, credential]) =>
    client.mount(row.agent, [{ ...settings, credential, ...(row === b ? { expiresAt: now + 60_000 } : {}) }], signal))), [[], []])
  const name = 'mcp__notes__count'
  const definitionA = ctx.tools.get(name, a.agent), definitionB = ctx.tools.get(name, b.agent)
  assert.notEqual(definitionA, definitionB)
  assert.equal(ctx.tools.get(name), undefined)
  assert.equal(client.owns(a.agent, name, definitionA), true)
  assert.equal(client.owns(b.agent, name, definitionB), true)
  assert.equal(client.owns(a.agent, name, definitionB), false)
  for (const row of [a, b]) {
    assert.equal(ctx.tools.get('list_mcp_resources', row.agent), legacyResourceTool,
      '业务原生连接不应为当前 Session 重复注册资源工具')
    const run = await ctx.tools.execute({ agent: row.agent, signal, calls: [{ id: 'fixture-count', name, arguments: '{}' }] })
    assert.equal(run.results[0].result.isError, false)
  }
  assert.deepEqual(seen, ['member-a', 'member-b'])
  const originalStep = ToolStep.capture(ctx.tools, a.agent)
  assert.equal(originalStep.declares(definitionA), true)
  let issues = 0
  const renew = async () => {
    issues++
    assert.equal(ctx.tools.get(name, a.agent), undefined, '签发新凭据前须退出旧连接')
    return [{ ...settings, credential: 'fixture-a-renewed', expiresAt: now + 30_000 }]
  }
  assert.deepEqual(await client.refresh(a.agent, renew, signal), [])
  assert.equal(issues, 0, '每步骤应复用仍受信的原生连接')
  now = settings.expiresAt
  assert.equal(client.owns(a.agent, name, definitionA), false)
  assert.deepEqual(await Promise.all([client.refresh(a.agent, renew, signal), client.refresh(a.agent, renew, signal)]), [[], []])
  assert.equal(issues, 1, '同一会话并发换发只签发一次')
  const renewed = ctx.tools.get(name, a.agent)
  assert.ok(renewed && renewed !== definitionA && client.owns(a.agent, name, renewed))
  const stale = await ctx.tools.execute({ agent: a.agent, signal, toolStep: originalStep,
    calls: [{ id: 'fixture-stale-step', name, arguments: '{}' }] })
  assert.equal(stale.results[0].result.isError, true, '已有步骤的旧准入不能执行新连接')
  const newStep = ToolStep.capture(ctx.tools, a.agent)
  assert.equal(newStep.declares(renewed), true)
  assert.equal(client.owns(b.agent, name, definitionB), true)
  const refreshedCall = await ctx.tools.execute({ agent: a.agent, signal, toolStep: newStep,
    calls: [{ id: 'fixture-renewed', name, arguments: '{}' }] })
  assert.equal(refreshedCall.results[0].result.isError, false)
  assert.deepEqual(seen, ['member-a', 'member-b', 'member-a-renewed'])
  await client.refresh(a.agent, undefined, signal)
  assert.equal(ctx.tools.get(name, a.agent), undefined, '信任撤除后移除原生工具目录')
  assert.equal(client.owns(a.agent, name, renewed), false)
  assert.equal(client.owns(b.agent, name, definitionB), true)
  const issued = Promise.withResolvers(), refreshing = Promise.withResolvers()
  const obsolete = client.refresh(a.agent, async () => {
    refreshing.resolve()
    return issued.promise
  }, signal)
  const cancelled = assert.rejects(obsolete, { name: 'AbortError' })
  await refreshing.promise
  await client.refresh(a.agent, undefined, signal)
  issued.resolve([{ ...settings, credential: 'fixture-a-renewed', expiresAt: now + 30_000 }])
  await cancelled
  assert.equal(ctx.tools.get(name, a.agent), undefined, '迟到的换发回执不能恢复已撤除的工具')
  const delayed = scoped('session-delayed')
  assert.deepEqual(await client.mount(delayed.agent, [{ ...settings, credential: 'fixture-c', expiresAt: now + 60_000 }], signal), ['notes'])
  assert.equal(ctx.tools.get(name, delayed.agent), undefined)
  delayedReady = true
  const retryDeadline = Date.now() + 5000
  while (!ctx.tools.get(name, delayed.agent) && Date.now() < retryDeadline) await new Promise(resolve => setTimeout(resolve, 30))
  const recovered = ctx.tools.get(name, delayed.agent)
  assert.ok(client.owns(delayed.agent, name, recovered), '原生客户端应在同一 Session 首次短暂连接失败后恢复')
  assert.equal(client.owns(a.agent, name, recovered), false)
  const recoveredCall = await ctx.tools.execute({ agent: delayed.agent, signal, calls: [{ id: 'fixture-recovered', name, arguments: '{}' }] })
  assert.equal(recoveredCall.results[0].result.isError, false)
  assert.deepEqual(seen, ['member-a', 'member-b', 'member-a-renewed', 'member-c'])
  assert.equal(ambientLookups, 0)
  await client.dispose()
  assert.equal(ctx.tools.get(name, a.agent), undefined)
  assert.equal(ctx.tools.get(name, b.agent), undefined)
  assert.equal(ctx.tools.get(name, delayed.agent), undefined)
  assert.equal(ctx.tools.get('list_mcp_resources'), legacyResourceTool)
})
