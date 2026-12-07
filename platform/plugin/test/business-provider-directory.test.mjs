import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import * as controller from '../lib/business-control.js'
import { validateProviderRegistrations, businessProviderBindingDigest } from '../src/business-control/configuration.ts'

const providerNames = ['identity-local', 'assessment-local', 'policy-local', 'identity-http', 'assessment-http', 'policy-http']
const modules = await Promise.all(providerNames.map(name => import('../lib/' + name + '.js')))
const identity = { providerPluginId:'hep-identity-local', implementationVersion:'1.0.0', settings:{audience:'demo/demo-dev',subjects:[{id:'demo-user',credentialRef:'HEP_CONTROL_IDENTITY_DEMO',credentialVersion:'v1'}]} }
const assessment = {providerPluginId:'hep-assessment-local',implementationVersion:'1.0.0',settings:{stages:['operation'], highRiskOperations:['remove'], lowRiskOperations:['list']}}
const policy = {providerPluginId:'hep-policy-local',implementationVersion:'1.0.0',settings:{defaultDecision:'deny',rules:[{serverId:'assets',operationId:'list',decision:'allow'}]}}
const scope = {workspaceId:'workspace-fixture',agentId:'demo',instanceId:'demo-dev',runtimeGeneration:'generation',sessionId:'session'}
const context = {subject:{id:'demo-user',kind:'human',identitySource:'business'},scope,sourceDigest:'sha256:'+'1'.repeat(64)}
const operation = {args:{},serverId:'assets',operationId:'list',method:'GET',kind:'read',target:'/inventory'}
test('真实 Cordis 装配 H04 及六个可分别卸载的控制实现，按所选版本执行本地身份、评估和策略', async t=>{
  const root=new Context(), dir=mkdtempSync(join(tmpdir(),'hep-control-directory-')), signal=AbortSignal.timeout(9000)
  t.after(async()=>{await root.fiber.dispose();rmSync(dir,{recursive:true,force:true})})
  mkdirSync(join(dir,'config'))
  writeFileSync(join(dir,'workspace.json'),JSON.stringify({schemaVersion:1,id:scope.workspaceId}))
  let credential='local-test-credential-00001'
  await root.plugin({name:'scoped-control-input', apply(ctx){
    ctx.provide('platformContext',{dataRoot:dir})
    ctx.provide('credentials',{resolve:async ref=>ref==='HEP_CONTROL_IDENTITY_DEMO'?{value:credential}:undefined})
  }})
  const host=root.plugin(controller);await host
  assert.equal(root.get('platformBusinessControl').listProviders().length,0)
  const handles=[]
  for(const [i,module] of modules.entries()){
    assert.equal(module.name,'hep-'+providerNames[i])
    const handle=root.plugin(module);await handle;handles.push(handle)
  }
  const service=root.get('platformBusinessControl')
  assert.equal(service.listProviders().length,8)
  for(const [kind,config] of [['authentication',identity],['identityTrust',identity],['riskAssessment',assessment],['accessAuthorization',policy]]){
    validateProviderRegistrations([{...config,kind,id:'demo'}]);assert.ok(service.resolve(kind,config))
  }
  const input={transport:'http',method:'GET',path:'/agents/demo/instances/demo-dev/',headers:{authorization:'Bearer '+credential}}
  const auth=service.resolve('authentication',identity), trust=service.resolve('identityTrust',identity)
  assert.equal((await auth.authenticate({...input,path:'/agents/demo/instances/other/'},signal)).kind,'invalid')
  const result=await auth.authenticate(input,signal);assert.equal(result.kind,'authenticated')
  assert.equal((await trust.resolve(result.evidence,signal)).kind,'trusted')
  assert.equal((await trust.resolve({...result.evidence,externalSubject:'other'},signal)).kind,'untrusted')
  credential='replacement-credential-00002'
  assert.equal((await trust.resolve(result.evidence,signal)).kind,'untrusted')
  const access={context,action:'operation',resources:[],validatedArgs:{},operationBinding:operation}
  const risk=service.resolve('riskAssessment',assessment), decisions=service.resolve('accessAuthorization',policy)
  const low=await risk.assess(access,signal)
  assert.equal(low.level,'low')
  assert.equal((await risk.assess({...access,action:'input'},signal)).status,'unknown')
  const high=await risk.assess({...access,operationBinding:{...operation,operationId:'remove'}},signal)
  assert.equal(high.level,'high')
  const decide=facts=>decisions.decide({context,operation,risk:{enabled:true,status:'assessed',facts}},signal)
  assert.equal((await decide([low])).decision,'allow')
  assert.equal((await decide([high])).decision,'deny')
  assert.equal((await decide([{...low,scope:{...low.scope,subjectId:'another'}}])).decision,'deny')
  assert.equal((await decide([{...low,expiresAt:'invalid'}])).decision,'deny')
  assert.equal((await risk.assess({...access,operationBinding:{...operation,operationId:'unknown'}},signal)).status,'unknown')
  const content = service.resolve('riskAssessment',{...assessment,settings:{stages:['input','report'],highRiskOperations:[],contentSignals:[{stage:'input',contains:'private fixture',level:'high'}]}})
  assert.equal((await content.assess({...access,action:'input',validatedArgs:'private fixture'},signal)).level,'high')
  assert.equal((await decide([])).decision,'deny')
  assert.throws(()=>service.resolve('accessAuthorization',{...policy,implementationVersion:'2.0.0'}),/尚未装载/)
  const old=service.resolve('riskAssessment',assessment)
  await handles[1].dispose()
  await assert.rejects(old.assess(access,signal), /提供方已卸载/)
  assert.throws(()=>service.resolve('riskAssessment',assessment),/尚未装载/)
  assert.ok(service.resolve('accessAuthorization',policy))
  await root.plugin(modules[1]);assert.equal((await service.resolve('riskAssessment',assessment).assess(access,signal)).level,'low')
  await assert.rejects(old.assess(access,signal), /提供方已卸载/)
  assert.throws(() => service.resolve('riskAssessment', {
    ...assessment, settings: { ...assessment.settings, stages: ['output'] },
  }), /无效/)
  let complete
  const pending = new Promise(resolve => { complete = resolve })
  const received = []
  const independent = root.plugin({ name: 'scoped-assessment-lifecycle', apply(owner) {
    service.registerAssessmentProvider(owner, {
      providerId: 'hep-test-assessment', version: '1.0.0', stages: ['operation'], modes: ['web'],
      configuration() {}, create: () => ({ async assess(request) { received.push(request); return pending } }),
    })
  } })
  await independent
  const delayed = service.resolve('riskAssessment', { providerPluginId: 'hep-test-assessment', implementationVersion: '1.0.0' })
  const inFlight = delayed.assess(access, signal)
  await independent.dispose()
  await assert.rejects(delayed.assess(access, signal), /提供方已卸载/)
  assert.equal(received.length, 1)
  complete(low)
  assert.equal(await inFlight, low)
  assert.equal((await service.resolve('riskAssessment', assessment).assess(access, signal)).level, 'low')

  const reg={id:'assessment',kind:'riskAssessment',...assessment}, bindings={riskAssessment:'assessment'}
  assert.notEqual(businessProviderBindingDigest(bindings,[reg]),businessProviderBindingDigest(bindings,[{...reg,settings:{...reg.settings, highRiskOperations:[]}}]))
  assert.throws(()=>validateProviderRegistrations([{...identity,id:'identity',kind:'authentication',settings:{...identity.settings,subjects:[{...identity.settings.subjects[0],credentialRef:'DEEPSEEK_API_KEY'}]}}]),/凭据引用无效/)
  await host.dispose()
  assert.equal(root.get('platformBusinessControl'),undefined)
})

test('管理登记进入真实网关和签名实例通道，原生凭据轮换及提供方卸载使当前绑定失效', async t => {
  const { randomBytes } = await import('node:crypto')
  const { createServer } = await import('node:http')
  const { readFileSync } = await import('node:fs')
  const { temporaryDirectory, overrideProgramRoot } = await import('../../testkit/index.mts')
  const { setEnvironment } = await import('../../env/config.mts')
  const { runtimeModule } = await import('../../../runtime/adapters/dsh-web/src/resolve-runtime.ts')
  const { default: Credentials } = await runtimeModule('@deepseek-ai/dsh-credentials-local')
  const { startBusinessGateway } = await import('../lib/business-gateway.js')
  const instancesPlugin = await import('../lib/instances.js')
  const { createRuntimeLocalProviders } = await import('../src/business-control/provider-transport.ts')
  const root = new Context(), directory = temporaryDirectory(t, 'hep-control-host-'), program = temporaryDirectory(t, 'hep-controller-program-')
  t.after(overrideProgramRoot(program))
  t.after(() => root.fiber.dispose())
  setEnvironment({root:program, entries:['HEP_INSTANCE_PG_ENABLED=false','HEP_MCP_PG_ENABLED=false']})
  const folder = join(directory, '.local/instances'), oldState = process.env.HARNESS_INSTANCE_STATE_ROOT
  process.env.HARNESS_INSTANCE_STATE_ROOT = folder
  t.after(() => { if (oldState === undefined) delete process.env.HARNESS_INSTANCE_STATE_ROOT; else process.env.HARNESS_INSTANCE_STATE_ROOT = oldState })
  const binding = { workspaceId:scope.workspaceId, agentId:scope.agentId, instanceId:scope.instanceId, runtimeGeneration:scope.runtimeGeneration, sourceDigest:context.sourceDigest }
  const secret = join(directory, 'instance.key'), configFile = join(directory, 'config/business-access.json')
  writeFileSync(secret, randomBytes(48))
  mkdirSync(join(directory, 'config'))
  mkdirSync(join(folder, binding.instanceId), {recursive:true})
  writeFileSync(join(directory, 'workspace.json'), JSON.stringify({schemaVersion:1,id:binding.workspaceId}))
  writeFileSync(join(folder, binding.instanceId, 'instance.json'), JSON.stringify({asset_root:directory, agent_id:binding.agentId, source_id:'business:demo', web_base_path:'/agents/demo/instances/demo-dev/',
    business_control:{runtime_generation:binding.runtimeGeneration, source_digest:binding.sourceDigest, origin:'http://127.0.0.1:43001'}}))
  const listener = createServer()
  await new Promise(resolve => listener.listen(0,'127.0.0.1',resolve))
  const port = listener.address().port
  await new Promise(resolve=>listener.close(resolve))
  const origin = 'http://127.0.0.1:' + port
  const gateway = {host:'127.0.0.1', port, publicOrigin:origin, sharedSecretFile:secret, instances:[]}
  const agent = {agentId:binding.agentId, enabled:true, subjects:['demo-user'], actions:['*'], sourceDigest:binding.sourceDigest}
  writeFileSync(configFile, JSON.stringify({schemaVersion:1,enabled:true,agents:[agent],gateway}))
  await root.plugin({ name:'workspace-input', apply(ctx) {ctx.provide('platformContext', {dataRoot:directory}); ctx.provide('platformPersistence', {instances: { async check() {} }})} })
  await root.plugin(Credentials, {path:join(directory,'credentials.yaml'), dshHome:directory, watch:false})
  const credential = randomBytes(32).toString('hex')
  await root.get('credentials').set('HEP_CONTROL_IDENTITY_DEMO',credential)
  await root.plugin(controller)
  await root.plugin(instancesPlugin)
  const handles = []
  for (const module of modules) { const handle = root.plugin(module); await handle; handles.push(handle) }
  const service = root.get('platformBusinessControl'), signal = AbortSignal.timeout(12000)
  const manager = (endpoint, payload={}) => service.management(endpoint,payload,signal,{principal:{kind:'owner'}})
  let status = await manager('status')
  assert.equal(status.ok,true, JSON.stringify(status.error))
  const choices = {authentication:identity, identityTrust:identity, riskAssessment:assessment, accessAuthorization:policy}
  const ids = {authentication:'login',identityTrust:'trust',riskAssessment:'risk',accessAuthorization:'policy'}
  for (const [kind, selected] of Object.entries(choices)) {
    status = await manager('saveProviderRegistration',{revision:status.value.revision,registration:{id:ids[kind],kind,...selected}})
    assert.equal(status.ok,true, JSON.stringify(status.error))
    assert.equal(status.value.configuration.providerRegistrations.at(-1).providerPluginId,selected.providerPluginId)
  }
  const unavailable = await manager('saveProviderRegistration',{revision:status.value.revision,registration:{id:'missing',kind:'riskAssessment',...assessment,implementationVersion:'2.0.0'}})
  assert.equal(unavailable.ok,false)
  assert.equal(service.listServices().length,4)
  assert.ok(service.listServices().every(item => item.available && item.modes.includes('web')))
  assert.match(service.resolveBindings(ids,'web'),/^sha256:/)
  const saved = JSON.parse(readFileSync(configFile,'utf8'))
  saved.gateway.instances.push({agentId:binding.agentId,instanceId:binding.instanceId,sourceDigest:binding.sourceDigest,identityMode:'published',accessMode:'authenticated',providerBindings:ids})
  writeFileSync(configFile,JSON.stringify(saved))
  const authority = service.authority
  authority.configurationChanged()
  const host = await startBusinessGateway(directory,saved.gateway,undefined,undefined,authority)
  t.after(()=>host.close())
  const url = origin + '/agents/demo/instances/demo-dev/session'
  const login = await fetch(url, {method:'POST',headers:{origin,authorization:'Bearer '+credential}})
  assert.equal(login.status,200,await login.clone().text())
  assert.equal((await login.json()).subject.id,'demo-user')
  const identityResult = await authority.authenticate({transport:'http',method:'POST',path:new URL(url).pathname,headers:{authorization:'Bearer '+credential}},signal,binding)
  authority.registerInstance(binding)
  const current = authority.createContext(identityResult,binding)
  const heartbeat = () => {
    authority.recordAgentAuthentication(binding)
    const snapshot = authority.issueSnapshot(binding.instanceId)
    assert.equal(authority.acknowledge(binding.instanceId,snapshot.restrictionVersion,snapshot.leaseId),true)
  }
  heartbeat()
  const transport = createRuntimeLocalProviders({binding,coordinatorOrigin:origin,sharedSecretFile:secret,assetRoot:directory},()=>false,signal)
  const trust = transport.resolve('identityTrust',identity)
  assert.equal((await trust.resolve(identityResult.evidence,signal)).kind,'trusted')
  const risk = await transport.resolve('riskAssessment',assessment).assess({context:current,action:'read',resources:[],validatedArgs:operation.args,operationBinding:operation},signal)
  assert.equal(risk.level,'low')
  heartbeat()
  const decisions = transport.resolve('accessAuthorization',policy)
  const decide = facts => decisions.decide({context:current,operation,risk:{enabled:true,status:'assessed',facts}},signal)
  assert.equal((await decide([risk])).decision,'allow')
  assert.equal((await decide([{...risk,id:'unverified'}])).decision,'deny')
  await handles[1].dispose()
  assert.equal(service.listServices().find(item=>item.id==='risk').available,false)
  assert.throws(()=>service.resolveBindings(ids,'web'),/未装载/)
  const preview = await root.get('platformInstances').request('preview', {
    operation:'create', name:'zz-test-control-loaded', source_id:'business:demo', provider_bindings:ids
  },signal,{principal:{kind:'owner'}})
  assert.equal(preview.ok,false)
  assert.match(preview.error.message,/所选提供方未装载/)
  await assert.rejects(transport.resolve('riskAssessment',assessment).assess({context:current,action:'read',resources:[],operationBinding:operation},signal),/503/)
  await root.get('credentials').set('HEP_CONTROL_IDENTITY_DEMO',randomBytes(32).toString('hex'))
  assert.equal((await trust.resolve(identityResult.evidence,signal)).kind,'untrusted')
  const rejected = await fetch(url,{method:'POST',headers:{origin,authorization:'Bearer '+credential}})
  assert.equal(rejected.status,401)
})
