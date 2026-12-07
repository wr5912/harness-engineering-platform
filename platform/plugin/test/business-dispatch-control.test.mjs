import assert from 'node:assert/strict'
import test from 'node:test'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { Loader } from '@deepseek-ai/cordis-plugin-loader'
import { createControlClient } from '../../../packages/business-control/src/core.ts'
import { digest, managedBinding } from '../../../packages/business-control/src/contracts.ts'
import { installDispatchControl } from '../../../packages/business-control/src/dsh-adapter.ts'

const require = createRequire(createRequire(import.meta.url).resolve('@deepseek-ai/dsh-api-session-controller'))
const sdk = name => import(pathToFileURL(require.resolve(name)).href)
const [{Context},{ToolRuntime},{ToolExecutionPipeline},{apply: native},{SystemPrompt},{createScope}] = await Promise.all(
  ['@deepseek-ai/cordis','@deepseek-ai/dsh-tools','@deepseek-ai/dsh-tools/pipeline','@deepseek-ai/dsh-tool-executor-native','@deepseek-ai/dsh-system-prompt','@deepseek-ai/dsh-scope'].map(sdk))
const identity = {workspaceId:'workspace-a',instanceId:'instance-a',agentId:'notes',runtimeGeneration:'run-1',sourceDigest:'sha256:'+'1'.repeat(64)}
const binding = managedBinding(identity,'rev-1',{},true)
async function fixture(t) {
  const ctx = new Context()
  await ctx.plugin(Loader)
  new SystemPrompt(ctx,{})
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
    const id = await ctx.loader.create({id:'hep-business-control-client',name:new URL('../../../packages/business-control/src/runtime.ts',import.meta.url).pathname,config:binding})
    await ctx.loader.await()
    return id
  }
  const id = await mount()
  let clockBarrier
  ctx.on('tools/execute', async (_exec,next) => { if (clockBarrier) await clockBarrier(); return next() })
  const install = () => installDispatchControl(ctx,{binding,currentClient:()=>ctx.get('businessControlClient'),subject:()=>state,
    reportRejectedPrecheck:stage=>rejectedPrechecks.push(stage),
    inspect:async(_exec,signal)=>signal.throwIfAborted()})
  const releaseHost = install()
  t.after(releaseHost)
  const pipeline = new ToolExecutionPipeline(ctx.tools.ctx)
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
