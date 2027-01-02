import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { closeSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { Loader } from '@deepseek-ai/cordis-plugin-loader'
import { registerAuthenticatedUser } from '@harness-engineering-platform/hep-context/authenticated-peer'
import { createInstancesHandler, loadInstancesPlugin, parseJsonObjects } from '../../../../../host/hep-instances/tests/fixtures/entrypoints.mjs'
import { openWorkspaceConfigLock, tryConfigLock } from '../../../../../host/hep-context/contracts/config-lock.ts'
import { linkPlatformFixtureModules, overrideProgramRoot, temporaryDirectory } from '../../../../../../tests/support/testkit.mts'
import { setEnvironment } from '../../../../../host/hep-context/contracts/environment.ts'
import { createBusinessRepository, workspaceSnapshot, writeNativeHarnessFixture } from '../../../../../../tests/support/business-workspace.mjs'

function assertGatewayLock(root, expected) {
  const descriptor = openWorkspaceConfigLock(root, 'business-access.json')
  try { assert.equal(tryConfigLock(descriptor), expected) }
  finally { closeSync(descriptor) }
}

test('存量提供方改绑要求管理身份及有效确认摘要', async t => {
  const fx = fixture()
  t.after(fx.cleanup)
  const handler = createInstancesHandler(fx.root)
  const signal = new AbortController().signal
  const request = { name: 'running-one', providerBindings: { authentication: 'mock-auth' } }
  const forbidden = await handler('provider-rebind/apply', request, signal, { principal: { kind: 'bearer' } })
  assert.equal(forbidden.error.code, 'forbidden')
  const invalidDigest = await handler('provider-rebind/apply', request, signal, { principal: { kind: 'owner' } })
  assert.match(invalidDigest.error.message, /提供方绑定预览无效/)
})

function fixture({ legacyInstance } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'harness-platform-instances-'))
  const restoreProgram = overrideProgramRoot(root)
  const state = join(root, 'state')
  const adapter = join(root, 'packages/runtime/hep-business-runtime/adapter')
  const business = join(root, 'business-agents'), candidate = join(business, 'agents/real-agent')
  const priorBusinessRoot = process.env.HARNESS_BUSINESS_AGENTS_ROOT
  const priorInstanceRoot = process.env.HARNESS_INSTANCE_STATE_ROOT
  process.env.HARNESS_BUSINESS_AGENTS_ROOT = business
  process.env.HARNESS_INSTANCE_STATE_ROOT = join(state, 'dsh-dev')
  const git = args => {
    const result = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=验收', '-c', 'user.email=audit@example.test', ...args], { cwd: business, encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
    return result.stdout.trim()
  }
  mkdirSync(join(root, 'config'), { recursive: true })
  writeFileSync(join(root, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: 'workspace-fixture', legacyRoots: [] }))
  writeFileSync(join(root, 'config/repositories.json'), JSON.stringify({ repositories: [{ id: 'business-agents', path: 'business-agents' }] }))
  writeFileSync(join(root, 'config/business-access.json'), JSON.stringify({ schemaVersion: 1, enabled: true, agents: [], gateway: {
    host: '127.0.0.1', port: 53105, publicOrigin: 'http://business.example:53105',
    sharedSecretFile: '.hep/state/credentials/business-shared.key', instances: [],
  } }))
  mkdirSync(adapter, { recursive: true })
  mkdirSync(join(state, 'dsh-dev/running-one'), { recursive: true })
  mkdirSync(join(state, 'dsh-dev/unknown-one'), { recursive: true })
  writeNativeHarnessFixture(business, candidate, 'real-agent', { credentialEnvironmentKeys: [] })
  writeFileSync(join(business, 'manifest.yaml'), 'agents:\n  - agent_id: real-agent\n    path: agents/real-agent\n    status: active\n')
  writeFileSync(join(candidate, 'evaluation.md'), '# 业务验收\n')
  git(['init', '-q']); git(['add', '.']); git(['commit', '-qm', '初始化业务来源'])
  writeFileSync(join(state, 'dsh-dev/running-one/instance.json'), JSON.stringify({
    name: 'running-one',
    source_id: 'business:real-agent',
    asset_root: root,
    workspace_id: 'workspace-fixture',
    image_tag: 'dsh:locked',
    port: 3181,
  }))
  writeFileSync(join(state, 'dsh-dev/unknown-one/instance.json'), JSON.stringify({
    name: 'unknown-one',
    source_id: 'business:real-agent',
    asset_root: root,
    workspace_id: 'workspace-fixture',
    image_tag: 'dsh:locked',
    port: 3182,
  }))
  writeFileSync(join(adapter, 'dsh-dev-fixture.cjs'), `#!/usr/bin/env node
const args = process.argv[2] === '--repo' ? process.argv.slice(4) : process.argv.slice(2)
require('node:fs').appendFileSync(require('node:path').join(__dirname, 'dsh-dev.calls'), JSON.stringify(args) + '\\n')
const out = value => process.stdout.write(JSON.stringify(value, null, 2) + '\\n')
if (args[0] === 'ps') {
  const statesFile = require('node:path').join(__dirname,'observed-states.json')
  const observedStates = require('node:fs').existsSync(statesFile) ? JSON.parse(require('node:fs').readFileSync(statesFile)) : {}
  const stateRoot = process.env.HARNESS_INSTANCE_STATE_ROOT || (process.env.XDG_STATE_HOME ? require('node:path').join(process.env.XDG_STATE_HOME, 'dsh-dev') : require('node:path').join(process.env.HARNESS_ASSET_ROOT, '.hep/state/instances'))
  const newBusinessFile = require('node:path').join(stateRoot, 'new-business', 'instance.json')
  const newManifest = require('node:fs').existsSync(newBusinessFile) ? JSON.parse(require('node:fs').readFileSync(newBusinessFile)) : null
  const newBusiness = require('node:fs').existsSync(newBusinessFile)
    ? [{name:'new-business', state:require('node:fs').existsSync(require('node:path').join(__dirname,'startup-failed'))?'absent':'running', source_id:'business:real-agent', agent_id:'real-agent', port:3199, business_gateway:true,access_mode:newManifest.business_control.access_mode,identity_mode:newManifest.business_control.identity_mode}]
    : []
  out({schema_version:'1.0', instances:[
    {name:'running-one', state:observedStates['running-one']??'running', source_id:'business:real-agent', source_kind:'business', image_tag:'dsh:locked', agent_id:'real-agent', port:3181, home_volume:'home-running', home_preserved:true, container_name:'running-one', observed_at:'2026-10-13T00:00:00.000Z', mounts:{workspace:'/x'}, mount_modes:{workspace:'ro'}},
    {name:'unknown-one', state:'unknown', source_id:'business:real-agent', image_tag:'dsh:locked', agent_id:'real-agent', port:3182, home_volume:null, home_preserved:null, container_name:'unknown-one', observed_at:'2026-10-13T00:00:00.000Z'},
    {name:'absent-one', state:'absent', source_id:'business:real-agent', home_volume:'home-absent', home_preserved:true},
    ...newBusiness,
    ...${JSON.stringify(legacyInstance ? [legacyInstance] : [])}
  ]})
} else if (args[0] === 'reload') {
  const fs = require('node:fs'), path = require('node:path'), name = args[1]
  const states = path.join(__dirname, 'observed-states.json')
  if (fs.existsSync(states) && JSON.parse(fs.readFileSync(states))[name] === 'stopped') {
    process.stderr.write('已停止的实例不能重载'); process.exit(1)
  }
  const source_id = 'business:real-agent'
  const asset = 'sha256:' + (fs.existsSync(path.join(__dirname, 'next-source-digest')) ? 'c' : 'a').repeat(64)
  const generation = 'sha256:' + (fs.existsSync(path.join(__dirname, 'next-generation')) ? 'd' : 'b').repeat(64)
  if (args.includes('--dry-run')) out({name, source_id, current_asset_digest:asset, generation_digest:generation, port:3181})
  else {
    if (args[args.indexOf('--expected-asset-digest')+1] !== asset || args[args.indexOf('--expected-generation-digest')+1] !== generation) {
      process.stderr.write('资产来源或运行代次已变化，请重新预览'); process.exit(1)
    }
    if (name === 'fail-one') { process.stderr.write('实际加载尚未核验'); process.exit(1) }
    out({name, asset_status:{status:fs.existsSync(path.join(__dirname, 'bad-load-receipt'))?'unknown':fs.existsSync(path.join(__dirname, 'source-changed-after-load'))?'pending_reload':'current', current_digest:fs.existsSync(path.join(__dirname, 'source-changed-after-load'))?'sha256:'+'e'.repeat(64):asset,
      loaded:{digest:asset, verification:'runtime-observer', container_id:'container-current', started_at:'new-process', loaded_at:'2026-11-04T00:00:00Z'}}})
  }
} else if (args[0] === 'up') {
  const dry = args.includes('--dry-run')
  const modelScratchTrace = require('node:path').join(__dirname, 'model-scratch.calls')
  if (require('node:fs').existsSync(modelScratchTrace) && args.includes('--model-policy')) {
    const policy = args[args.indexOf('--model-policy') + 1]
    const stage = require('node:path').dirname(policy)
    require('node:fs').appendFileSync(modelScratchTrace, JSON.stringify({
      bound: ['TMPDIR', 'TMP', 'TEMP'].every(name => process.env[name] === stage),
      mode: require('node:fs').statSync(policy).mode & 0o777, stage,
    }) + '\\n')
  }
  const modelEnvTrace = require('node:path').join(__dirname, 'model-environment.calls')
  if (require('node:fs').existsSync(modelEnvTrace)) {
    const key = process.env.XIAOMI_TOKEN_PLAN_CN_API_KEY
    require('node:fs').appendFileSync(modelEnvTrace, JSON.stringify({
      inherited: key === 'fixture-platform-key',
      explicit: key === 'fixture-explicit-key',
      projected: key === 'fixture-instance-key',
      marker: Object.hasOwn(process.env, 'HEP_PLATFORM_INJECTED_LLM_API_KEY_REF'),
      nativeEntry: process.argv[1].endsWith('managed-instance-up.mts'),
      boundRoot: process.argv[2] === '--repo' && process.argv[3] === process.env.HARNESS_ASSET_ROOT,
    }) + '\\n')
  }
  const sourceDigest = require('node:fs').existsSync(require('node:path').join(__dirname, 'next-source-digest')) ? 'sha256:' + 'c'.repeat(64) : 'sha256:' + 'a'.repeat(64)
  const business = args.includes('--business-control')
  const name = args[args.indexOf('--name') + 1]
  const source = args[args.indexOf('--source') + 1]
  if (name === 'invalid-assets') { process.stderr.write('dsh-dev failed: ' + JSON.stringify({code:'candidate_assets_invalid',message:'Candidate 装载资产不完整或不安全',stage:'candidate-assets',path:'dsh-home/.env',reason:'文件缺失',next_action:'修复来源 Candidate 后重新预览；不会自动重试创建实例'})); process.exit(1) }
  if (dry) out({args, name, source_id:source, image_tag:'dsh:locked', port:3199, mounts:[{container:'/work/harness/workspace', mode:'ro'}], state_dir:'state', ...(business ? { business_control: { source_digest: sourceDigest } } : {})})
  else {
    const delay = require('node:path').join(__dirname, 'delay-start')
    if (require('node:fs').existsSync(delay)) {
      require('node:fs').writeFileSync(delay + '.started', 'started')
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500)
    }
    if (business) {
      const stateRoot = process.env.HARNESS_INSTANCE_STATE_ROOT || (process.env.XDG_STATE_HOME ? require('node:path').join(process.env.XDG_STATE_HOME, 'dsh-dev') : require('node:path').join(process.env.HARNESS_ASSET_ROOT, '.hep/state/instances'))
      const file = require('node:path').join(stateRoot, name, 'instance.json')
      const prior = require('node:fs').existsSync(file) ? JSON.parse(require('node:fs').readFileSync(file)).business_control : {}
      const accessMode = args.includes('--business-access-mode') ? args[args.indexOf('--business-access-mode')+1] : prior.access_mode || 'authenticated'
      const identityMode = args.includes('--business-identity-mode') ? args[args.indexOf('--business-identity-mode')+1] : prior.identity_mode || 'published'
      require('node:fs').mkdirSync(require('node:path').dirname(file), {recursive:true})
      require('node:fs').writeFileSync(file, JSON.stringify({name, source_id:source, agent_id:'real-agent', asset_root:process.env.HARNESS_ASSET_ROOT, port:3199, web_base_path:'/agents/real-agent/instances/' + name + '/', business_control:{source_digest:sourceDigest, runtime_generation:'generation-new', origin:'http://127.0.0.1:3199',access_mode:accessMode,identity_mode:identityMode,launch_config_file:args[args.indexOf('--business-control')+1]}}))
      const accessFile = require('node:path').join(process.env.HARNESS_ASSET_ROOT, 'config/business-access.json')
      const registered = JSON.parse(require('node:fs').readFileSync(accessFile)).gateway.instances.find(item => item.instanceId === name)
      const register = () => require('node:child_process').execFileSync(process.execPath, ['--experimental-strip-types', ${JSON.stringify(new URL('../../../../../runtime/hep-business-runtime/adapter/business.ts', import.meta.url).pathname)}, '--register', process.env.HARNESS_ASSET_ROOT, name, registered?.sourceDigest || prior.source_digest || ''], {stdio:['ignore','pipe','pipe']})
      const failure = require('node:path').join(__dirname,'fail-next-start'), failed = require('node:path').join(__dirname,'startup-failed')
      if(require('node:fs').existsSync(failure)){require('node:fs').unlinkSync(failure);require('node:fs').writeFileSync(failed,'network unavailable');if(prior.source_digest) register();process.stderr.write('network unavailable');process.exit(1)}
      register()
      require('node:fs').rmSync(failed,{force:true})
    }
    process.stdout.write(JSON.stringify({warning:'first'}) + '\\n' + JSON.stringify({name, dsh_running:true, token:'receipt-secret'}) + '\\n'); process.stderr.write(JSON.stringify({hint:'not a receipt'}) + '\\n') }
} else if (args[0] === 'stop') {
  const name = args[1]
  if (name === 'fail-one') { process.stderr.write('stop failed token=secret-token\\n'); process.exit(1) }
  out({name, stopped:true, home_preserved:true})
} else if (args[0] === 'delete') {
  if (['fail-one', 'batch-083'].includes(args[1])) { process.stderr.write('停止实例失败，未执行删除\\n'); process.exit(1) }
  if (args[1] === 'unknown-one') {
    process.stderr.write('实例当前状态无法确认，拒绝停止和删除\\n'); process.exit(1)
  }
  const fs = require('node:fs'), path = require('node:path')
  if (fs.existsSync(path.join(__dirname, 'delay-delete'))) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100)
  const stateRoot = process.env.HARNESS_INSTANCE_STATE_ROOT || (process.env.XDG_STATE_HOME ? path.join(process.env.XDG_STATE_HOME, 'dsh-dev') : path.join(process.env.HARNESS_ASSET_ROOT, '.hep/state/instances'))
  const directory = path.join(stateRoot, args[1])
  const file = path.join(directory, 'instance.json')
  if (fs.existsSync(file)) {
    const raw = fs.readFileSync(file)
    const identity = JSON.parse(raw).instance_id ?? 'legacy:' + require('node:crypto').createHash('sha256').update(raw).digest('hex')
    if (args[args.indexOf('--expected-instance-id') + 1] !== identity) {
      process.stderr.write('实例已变化，请重新预览后删除')
      process.exit(1)
    }
  }
  fs.rmSync(file, {force:true})
  if (fs.existsSync(path.join(__dirname, 'fail-gateway-commit'))) {
    const access = path.join(process.env.HARNESS_ASSET_ROOT, 'config/business-access.json')
    fs.renameSync(access, access + '.saved')
    fs.mkdirSync(access)
  }
  out({name:args[1], deleted:true, home_preserved:true})
} else if (args[0] === 'url') {
  if (!['running-one', 'new-business'].includes(args[1])) { process.stderr.write('实例没有运行中的容器'); process.exit(1) }
  const manifest = JSON.parse(require('node:fs').readFileSync(require('node:path').join(process.env.HARNESS_INSTANCE_STATE_ROOT, args[1], 'instance.json')))
  const entry = manifest.business_control ? JSON.parse(require('node:fs').readFileSync(require('node:path').join(process.env.HARNESS_ASSET_ROOT, 'config/business-access.json'))).gateway.publicOrigin + '/agents/' + manifest.agent_id + '/instances/' + args[1] + '/' : ''
  process.stdout.write(manifest.url_override || entry || ('http://127.0.0.1:' + manifest.port + (manifest.unsafe_no_auth ? '/' : '/?token=transient-test-token')))
} else {
  process.stderr.write('unknown command ' + args.join(' '))
  process.exit(2)
}
`)
  symlinkSync('dsh-dev-fixture.cjs', join(adapter, 'managed-instance-ps.mts'))
  symlinkSync('dsh-dev-fixture.cjs', join(adapter, 'managed-instance-url.mts'))
  symlinkSync('dsh-dev-fixture.cjs', join(adapter, 'managed-instance-stop.mts'))
  symlinkSync('dsh-dev-fixture.cjs', join(adapter, 'managed-instance-reload.mts'))
  symlinkSync('dsh-dev-fixture.cjs', join(adapter, 'managed-instance-up.mts'))
  writeFileSync(join(adapter, 'managed-instance-delete.mts'), `
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { deleteBusinessInstance } from ${JSON.stringify(import.meta.resolve('@harness-engineering-platform/hep-instances/gateway-registration'))}
const args = process.argv.slice(2), name = args[3], root = args[1];
const state = process.env.HARNESS_INSTANCE_STATE_ROOT || (process.env.XDG_STATE_HOME ? join(process.env.XDG_STATE_HOME, 'dsh-dev') : join(root, '.hep/state/instances'));
const file = join(state, name, 'instance.json');
const raw = existsSync(file) ? readFileSync(file) : undefined;
const before = raw && JSON.parse(raw);
const identity = before && (before.instance_id ?? 'legacy:' + createHash('sha256').update(raw).digest('hex'));
const command = !identity || args.includes('--expected-instance-id') ? args : [...args, '--expected-instance-id', identity];
const apply = async () => execFileSync(process.execPath, [join(import.meta.dirname, 'dsh-dev-fixture.cjs'), ...command], { encoding: 'utf8', stdio: 'pipe' });
try {
  const result = before?.business_control
    ? await deleteBusinessInstance(root, { instanceId: name, agentId: before.agent_id, sourceId: before.source_id, sourceDigest: before.business_control.source_digest },
      { apply, restore: () => writeFileSync(file, raw, {mode:0o600,flag:'wx'}) })
    : await apply();
  process.stdout.write(result);
} catch (error) {
  console.error(error.stderr || error.message); process.exitCode=1;
}
`)
  return { root, state, business, candidate, git, cleanup: () => {
    restoreProgram()
    if (priorBusinessRoot === undefined) delete process.env.HARNESS_BUSINESS_AGENTS_ROOT
    else process.env.HARNESS_BUSINESS_AGENTS_ROOT = priorBusinessRoot
    if (priorInstanceRoot === undefined) delete process.env.HARNESS_INSTANCE_STATE_ROOT
    else process.env.HARNESS_INSTANCE_STATE_ROOT = priorInstanceRoot
    rmSync(root, { recursive: true, force: true })
  } }
}

test('实例启动子进程中仅剥离平台注入别名，保留显式原生和实例投影', async t => {
  const { runDsh } = await import('../../../../../host/hep-instances/src/commands.ts')
  const fx = fixture()
  const marker = 'HEP_PLATFORM_INJECTED_LLM_API_KEY_REF', key = 'XIAOMI_TOKEN_PLAN_CN_API_KEY'
  const provider = 'HEP_LLM_API_KEY_PROVIDER'
  const before = Object.fromEntries([marker, key, provider, 'HEP_PYTHON', 'HARNESS_PYTHON'].map(name => [name, process.env[name]]))
  t.after(() => {
    for (const [name, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    fx.cleanup()
  })
  const observed = join(fx.root, 'packages/runtime/hep-business-runtime/adapter/model-environment.calls')
  process.env.HEP_PYTHON = process.env.HARNESS_PYTHON = join(fx.root, 'unavailable-python')
  let projectedEnvironment = {}
  const model = { provider: 'deepseek-official', model: 'fixture-model' }
  const handler = createInstancesHandler(fx.root, async agentId => ({
    policy: { agent_id: agentId, allowed: [model], default: model },
    environment: projectedEnvironment,
  }))
  const request = { operation: 'create', name: 'model-isolation', source: 'business:real-agent' }
  const previews = {
    async '已构建管理入口'() {
      const result = await handler('preview', request, new AbortController().signal)
      assert.equal(result.ok, true, JSON.stringify(result))
    },
    async 'H07 源码'() {
      await runDsh(fx.root, ['up', '--dry-run', '--name', request.name, '--source', request.source],
        new AbortController().signal, projectedEnvironment)
    },
  }
  for (const [entrypoint, preview] of Object.entries(previews)) {
    writeFileSync(observed, '')
    projectedEnvironment = {}
    process.env[provider] = 'xiaomi-token-plan-cn'
    process.env[marker] = key
    process.env[key] = 'fixture-platform-key'
    await preview()
    delete process.env[marker]
    process.env[key] = 'fixture-explicit-key'
    await preview()
    process.env[marker] = key
    process.env[key] = 'fixture-platform-key'
    projectedEnvironment = { [key]: 'fixture-instance-key' }
    await preview()
    assert.deepEqual(readFileSync(observed, 'utf8').trim().split('\n').map(JSON.parse), [
      { inherited: false, explicit: false, projected: false, marker: false, nativeEntry: true, boundRoot: true },
      { inherited: false, explicit: true, projected: false, marker: false, nativeEntry: true, boundRoot: true },
      { inherited: false, explicit: false, projected: true, marker: false, nativeEntry: true, boundRoot: true },
    ], entrypoint)
  }
})

test('生命周期短受理返回后断线不取消操作，原 ID 跨 handler 查询且并发去重', async t => {
  const fx = fixture()
  t.after(fx.cleanup)
  const adapter = join(fx.root, 'packages/runtime/hep-business-runtime/adapter')
  writeFileSync(join(adapter, 'delay-delete'), 'delay')
  const handler = createInstancesHandler(fx.root), other = createInstancesHandler(fx.root)
  const signal = new AbortController(), request = { operation_id: randomUUID(), operation: 'delete', name: 'operation-target', expected_instance_id: 'a'.repeat(32) }
  const [first, second] = await Promise.all([
    handler('start-operation', request, signal.signal), other('start-operation', request, new AbortController().signal),
  ])
  assert.equal(first.ok, true)
  assert.equal(first.value.state, 'queued')
  assert.equal(second.value.operation_id, first.value.operation_id)
  signal.abort()
  let queried
  for (let index = 0; index < 80; index++) {
    queried = await other('operation', request, new AbortController().signal)
    if (!['queued', 'running'].includes(queried.value?.state)) break
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  assert.equal(queried.ok, true)
  assert.equal(queried.value.state, 'responded')
  assert.equal(queried.value.result.ok, true)
  assert.equal(queried.value.result.name, request.name)
  const calls = readFileSync(join(adapter, 'dsh-dev.calls'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.equal(calls.filter(args => args[0] === 'delete').length, 1)
  assert.equal((await other('start-operation', request, new AbortController().signal)).value.state, 'responded')
  const conflict = await other('start-operation', { ...request, name: 'another-target' }, new AbortController().signal)
  assert.equal(conflict.error.code, 'operation_conflict')
  const path = join(fx.root, '.hep/state/instance-operations', `${request.operation_id}.json`)
  const { result: _lost, ...saved } = JSON.parse(readFileSync(path, 'utf8'))
  writeFileSync(path, JSON.stringify(saved))
  const sameOperation = await other('operation', request, new AbortController().signal)
  assert.equal(sameOperation.ok, true)
  assert.equal(sameOperation.value.state, 'unknown')
  assert.deepEqual((await other('start-operation', request, new AbortController().signal)).value, sameOperation.value)
  assert.equal(readFileSync(join(adapter, 'dsh-dev.calls'), 'utf8').trim().split('\n').filter(line => JSON.parse(line)[0] === 'delete').length, 1)
})

test('PG 模式回执服务不可用时，正式 RPC 不写文件也不派发', async t => {
  const fx = fixture()
  t.after(fx.cleanup)
  mkdirSync(join(fx.root, 'packages/tooling/hep-deploy/platform-support'), { recursive: true })
  symlinkSync(new URL('../', import.meta.url), join(fx.root, 'packages/tooling/hep-deploy/platform-support/plugin'), 'dir')
  setEnvironment({ root: fx.root, entries: ['HEP_INSTANCE_PG_ENABLED=true'] })
  const handler = createInstancesHandler(fx.root, undefined, { async check() {}, async list() { return [] } })
  const request = { operation_id: randomUUID(), operation: 'delete', name: 'operation-target', expected_instance_id: 'a'.repeat(32) }
  const call = endpoint => handler(endpoint, request, new AbortController().signal)
  const refused = await call('start-operation')
  assert.equal(refused.error?.code, 'postgres_unavailable', JSON.stringify(refused))
  assert.equal((await call('operation')).error?.code, 'postgres_unavailable')
  assert.equal(existsSync(join(fx.root, '.hep/state/instance-operations')), false)
  assert.equal(existsSync(join(fx.root, 'packages/runtime/hep-business-runtime/adapter/dsh-dev.calls')), false)
})

test('权威登记为空时三种列表不启动观察进程，读取失败与取消各自返回错误', async t => {
  const fx = fixture()
  t.after(fx.cleanup)
  setEnvironment({ root: fx.root, entries: ['HEP_INSTANCE_PG_ENABLED=true'] })
  let hasInstances = false
  let unavailable = false
  const reader = {
    async list() { assert.fail('判断是否有登记时不得读取实例载荷') },
    async hasInstances() {
      if (unavailable) throw new Error('连接超时')
      return hasInstances
    },
    async check() {},
  }
  const handler = createInstancesHandler(fx.root, undefined, reader)
  const call = (endpoint, signal = new AbortController().signal) => handler(endpoint, {}, signal)
  for (const endpoint of ['list', 'overview', 'registrations']) {
    const reply = await call(endpoint)
    assert.equal(reply.ok, true, JSON.stringify(reply))
    assert.deepEqual(reply.value.instances, [])
    if (endpoint === 'list') {
      assert.equal(reply.value.schema_version, '1.0')
      assert.equal(reply.value.workspace_id, 'workspace-fixture')
      assert.ok(reply.value.state_root)
    }
    if (endpoint !== 'overview') assert.ok(Number.isFinite(Date.parse(reply.value.observed_at)))
  }
  const commandLog = join(fx.root, 'packages/runtime/hep-business-runtime/adapter/dsh-dev.calls')
  assert.equal(existsSync(commandLog), false)
  unavailable = true
  for (const endpoint of ['list', 'overview', 'registrations']) {
    const reply = await call(endpoint)
    assert.equal(reply.error?.code, 'postgres_unavailable')
  }
  assert.equal(existsSync(commandLog), false)
  unavailable = false
  const controller = new AbortController()
  const canceled = call('list', controller.signal)
  controller.abort()
  assert.equal((await canceled).error?.code, 'aborted')
  hasInstances = true
  assert.ok((await call('list')).value.instances.some(row => row.name === 'running-one' && row.state === 'running'))
  assert.ok((await call('registrations')).ok)
  assert.deepEqual(readFileSync(commandLog, 'utf8').trim().split('\n').map(JSON.parse),
    [['ps', '--all'], ['ps', '--all', '--lifecycle-only']])
})

test('生命周期回执区分未受理、真实失败和查询目标不符，敏感输出不落盘', async t => {
  const fx = fixture()
  t.after(fx.cleanup)
  const handler = createInstancesHandler(fx.root), request = { operation_id: randomUUID(), operation: 'delete', name: 'fail-one', expected_instance_id: 'a'.repeat(32) }
  assert.equal((await handler('operation', request, new AbortController().signal)).error.code, 'not_found')
  assert.equal((await handler('start-operation', request, new AbortController().signal)).ok, true)
  let queried
  for (let index = 0; index < 80; index++) {
    queried = await handler('operation', request, new AbortController().signal)
    if (!['queued', 'running'].includes(queried.value?.state)) break
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  assert.equal(queried.value.state, 'responded')
  assert.equal(queried.value.result.ok, false)
  assert.match(queried.value.result.error.message, /停止实例失败/)
  assert.equal((await handler('operation', { ...request, name: 'another-target' }, new AbortController().signal)).error.code, 'invalid_request')
  const saved = readFileSync(join(fx.root, '.hep/state/instance-operations', `${request.operation_id}.json`), 'utf8')
  assert.equal(saved.includes('secret-token'), false)
})

test('已有无容器或运行实例的登记在创建预览前明确提示启动或详情，不改写实例', async t => {
  const fx = fixture(), previous = process.env.XDG_STATE_HOME
  process.env.XDG_STATE_HOME = fx.state
  t.after(() => { if (previous === undefined) delete process.env.XDG_STATE_HOME; else process.env.XDG_STATE_HOME = previous; fx.cleanup() })
  const file = join(fx.state, 'dsh-dev/running-one/instance.json')
  const saved = JSON.stringify({ name: 'running-one', source_id: 'business:real-agent', asset_root: fx.root, mode: 'verification', port: 3181 })
  writeFileSync(file, saved)
  const handler = createInstancesHandler(fx.root)
  const result = await handler('preview', { operation: 'create', name: 'running-one', source: 'business:real-agent' }, new AbortController().signal)
  assert.equal(result.ok, false)
  assert.match(result.error.message, /已有登记.*详情.*启动/)
  assert.equal(readFileSync(file, 'utf8'), saved)
  assert.equal(existsSync(join(fx.root, 'packages/runtime/hep-business-runtime/adapter/dsh-dev.calls')), false)
})

test('实例查询接受已有大型装载回执，进程失败不把 stdout 文件清单当错误说明', async t => {
  const fx = fixture()
  t.after(fx.cleanup)
  const script = join(fx.root, 'packages/runtime/hep-business-runtime/adapter/dsh-dev-fixture.cjs')
  writeFileSync(script, `process.stdout.write(JSON.stringify({instances:[{name:'large-instance',state:'running',asset_status:{loaded:{source_files:Array(20000).fill({path:'dependency.js',sha256:'a'.repeat(64)})}}}]}))`)
  const handler = createInstancesHandler(fx.root), signal = new AbortController().signal
  const listed = await handler('list', {}, signal)
  assert.equal(listed.ok, true, JSON.stringify(listed.error))
  assert.equal(listed.value.instances[0].asset_status.loaded.source_files.length, 20000)
  writeFileSync(script, `process.stdout.write('FILE_LIST_SHOULD_NOT_BE_AN_ERROR'.repeat(50000));process.exitCode=2`)
  const failed = await handler('list', {}, signal)
  assert.equal(failed.ok, false)
  assert.doesNotMatch(failed.error.message, /FILE_LIST_SHOULD_NOT_BE_AN_ERROR/)
})

test('重载由同一 CLI 执行并冻结来源与代次；停止、冲突、未知回执和批量失败如实返回', async t => {
  const fx = fixture(), previous = process.env.XDG_STATE_HOME
  process.env.XDG_STATE_HOME = fx.state
  t.after(() => { fx.cleanup(); previous === undefined ? delete process.env.XDG_STATE_HOME : process.env.XDG_STATE_HOME = previous })
  const handler = createInstancesHandler(fx.root), signal = new AbortController().signal
  const adapter = join(fx.root, 'packages/runtime/hep-business-runtime/adapter')
  const preview = await handler('preview', { operation: 'reload', name: 'running-one' }, signal)
  assert.equal(preview.ok, true, JSON.stringify(preview))
  const request = { operation: 'reload', name: 'running-one', expected_source_id: preview.value.plan.source_id,
    expected_asset_digest: preview.value.plan.current_asset_digest, expected_generation_digest: preview.value.plan.generation_digest }
  const missing = await handler('run', { operation: 'reload', name: 'running-one' }, signal)
  assert.equal(missing.value.ok, false)
  for (const field of ['port', 'model_selection', 'source', 'business_control', 'access_mode', 'identity_mode']) {
    const override = await handler('run', { ...request, [field]: { port: 33000, model_selection: { provider: 'p', model: 'm' }, source: 'business:real-agent', business_control: false, access_mode: 'anonymous', identity_mode: 'development' }[field] }, signal)
    assert.equal(override.ok, false, field)
  }
  for (const marker of ['next-source-digest', 'next-generation']) {
    writeFileSync(join(adapter, marker), 'changed')
    const result = await handler('run', request, signal)
    assert.equal(result.value.ok, false)
    assert.match(result.value.error.message, /变化/)
    rmSync(join(adapter, marker))
  }
  writeFileSync(join(adapter, 'observed-states.json'), JSON.stringify({ 'running-one': 'stopped' }))
  const stopped = await handler('run', request, signal)
  assert.equal(stopped.value.ok, false)
  assert.match(stopped.value.error.message, /已停止/)
  rmSync(join(adapter, 'observed-states.json'))
  writeFileSync(join(adapter, 'bad-load-receipt'), 'unknown')
  assert.equal((await handler('run', request, signal)).value.ok, false)
  rmSync(join(adapter, 'bad-load-receipt'))
  const succeeded = await handler('run', { ...request, apply_source_mcp: true }, signal)
  assert.equal(succeeded.value.ok, true, JSON.stringify(succeeded))
  assert.equal(succeeded.value.value.value.asset_status.loaded.verification, 'runtime-observer')
  mkdirSync(join(fx.state, 'dsh-dev/fail-one'))
  writeFileSync(join(fx.state, 'dsh-dev/fail-one/instance.json'), readFileSync(join(fx.state, 'dsh-dev/running-one/instance.json')))
  const batch = await handler('batch', { items: [request, { ...request, name: 'fail-one' }] }, signal)
  assert.equal(batch.value.partial_success, true)
  assert.deepEqual(batch.value.receipts.map(item => item.ok), [true, false])
  const calls = readFileSync(join(adapter, 'dsh-dev.calls'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  const writes = calls.filter(args => args[0] === 'reload' && !args.includes('--dry-run'))
  assert.equal(writes.length, 7)
  assert.ok(writes.some(args => args.includes('--apply-source-mcp')))
  const invalidSync = await handler('preview', { operation: 'start', name: 'running-one', apply_source_mcp: true }, signal)
  assert.equal(invalidSync.ok, false)
  assert.ok(writes.every(args => !args.includes('--port') && !args.includes('--source') && args.includes('--expected-generation-digest')))
  assert.equal(calls.some(args => args[0] === 'up' || args[0] === 'stop'), false)
})

test('实例列表保留真实状态，业务实例详情不混入旧 Experiment Run 并说明独立 HOME', async () => {
  const fx = fixture()
  const previous = process.env.XDG_STATE_HOME
  process.env.XDG_STATE_HOME = fx.state
  try {
    const handler = createInstancesHandler(fx.root)
    const listed = await handler('list', {}, new AbortController().signal)
    assert.equal(listed.ok, true)
    assert.equal(listed.value.instances[0].state, 'running')
    assert.equal(listed.value.instances[1].state, 'unknown')
    assert.equal(listed.value.instances[2].state, 'absent')
    assert.equal(listed.value.instances[2].home_preserved, true)
    assert.equal(listed.value.instances[0].home_volume, 'home-running')
    const detail = await handler('detail', { name: 'running-one' }, new AbortController().signal)
    assert.equal(detail.ok, true)
    assert.equal(detail.value.runs.length, 0)
    assert.equal(listed.value.workspace_id, 'workspace-fixture')
    assert.equal(detail.value.session_scope.note.includes('不读取会话内容'), true)
    const manifest = join(fx.state, 'dsh-dev/running-one/instance.json')
    const scoped = () => handler('detail', { name: 'running-one', expected_runtime_generation: 'generation-fixture' }, new AbortController().signal)
    const current = JSON.parse(readFileSync(manifest, 'utf8'))
    writeFileSync(manifest, JSON.stringify({ ...current, business_control: { runtime_generation: 'generation-fixture' } }))
    assert.equal((await scoped()).ok, true)
    writeFileSync(manifest, JSON.stringify({ ...current, business_control: { runtime_generation: 'generation-replacement' } }))
    assert.match((await scoped()).error.message, /运行代次与反馈记录不一致/)
    rmSync(manifest)
    assert.match((await scoped()).error.message, /未找到实例/)
  } finally {
    if (previous === undefined) delete process.env.XDG_STATE_HOME
    else process.env.XDG_STATE_HOME = previous
    fx.cleanup()
  }
})

test('实例详情沿用 runs 响应字段，旧来源的本地 Run 留在历史目录', async t => {
  const experiment = 'EXP-real-agent-001'
  const name = 'legacy-one'
  const fx = fixture({ legacyInstance: { name, state: 'stopped', source_id: `experiment:${experiment}` } })
  t.after(fx.cleanup)
  const run = join(fx.root, 'evolution/experiments', experiment, 'runs/run-12345678-abcd-4123-8123-123456789abc')
  mkdirSync(run, { recursive: true })
  const observations = join(run, 'observations.md')
  writeFileSync(observations, '历史观察\n')

  const detail = await createInstancesHandler(fx.root)('detail', { name }, new AbortController().signal)
  assert.equal(detail.ok, true)
  assert.equal(detail.value.instance.source_id, `experiment:${experiment}`)
  assert.deepEqual(detail.value.runs, [])
  assert.equal(readFileSync(observations, 'utf8'), '历史观察\n')
})

test('直接地址和操作预览在调用 CLI 前拒绝其它工作区的实例登记', async t => {
  const fx = fixture()
  const previous = process.env.XDG_STATE_HOME
  process.env.XDG_STATE_HOME = fx.state
  t.after(() => {
    if (previous === undefined) delete process.env.XDG_STATE_HOME
    else process.env.XDG_STATE_HOME = previous
    fx.cleanup()
  })
  writeFileSync(join(fx.root, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: 'workspace-selected' }))
  writeFileSync(join(fx.state, 'dsh-dev/running-one/instance.json'), JSON.stringify({ name: 'running-one', workspace_id: 'workspace-other', asset_root: fx.root, port: 3181 }))
  const handler = createInstancesHandler(fx.root)
  for (const [endpoint, payload] of [['url', { name: 'running-one' }], ['preview', { operation: 'stop', name: 'running-one' }]]) {
    const result = await handler(endpoint, payload, new AbortController().signal)
    assert.equal(result.ok, false)
    assert.match(result.error.message, /不属于当前工作区/)
  }
  assert.throws(() => readFileSync(join(fx.root, 'packages/runtime/hep-business-runtime/adapter/dsh-dev.calls')), /ENOENT/)
})

test('读取与停止共用平台状态词表，SDK完成态可原样确认，未知和原始Docker状态不被误认', async t => {
  const fx = fixture(), previous = process.env.XDG_STATE_HOME
  process.env.XDG_STATE_HOME = fx.state
  t.after(() => { fx.cleanup(); previous === undefined ? delete process.env.XDG_STATE_HOME : process.env.XDG_STATE_HOME = previous })
  const handler = createInstancesHandler(fx.root), signal = new AbortController().signal
  const statesFile = join(fx.root, 'packages/runtime/hep-business-runtime/adapter/observed-states.json')
  for (const state of ['running', 'stopped', 'completed', 'failed', 'absent']) {
    writeFileSync(statesFile, JSON.stringify({ 'running-one': state }))
    const preview = await handler('preview', { operation: 'stop', name: 'running-one' }, signal)
    assert.equal(preview.value.observed_state, state)
    const stopped = await handler('run', { operation: 'stop', name: 'running-one', expected_source_id: preview.value.source_id, expected_state: preview.value.observed_state }, signal)
    assert.equal(stopped.value.ok, true, `${state}: ${JSON.stringify(stopped)}`)
  }
  const callsFile = join(fx.root, 'packages/runtime/hep-business-runtime/adapter/dsh-dev.calls')
  const stopCount = () => readFileSync(callsFile, 'utf8').split('\n').filter(line => line.includes('"stop"')).length
  for (const state of ['created', 'exited', 'restarting', 'paused', 'dead', 'removing', 'unknown', 'unexpected', '', null]) {
    writeFileSync(statesFile, JSON.stringify({ 'running-one': state ?? 'unknown' }))
    const listed = await handler('list', {}, signal)
    assert.equal(listed.value.instances.find(row => row.name === 'running-one').state, 'unknown')
    const preview = await handler('preview', { operation: 'stop', name: 'running-one' }, signal)
    assert.equal(preview.ok, false)
    assert.match(preview.error.message, /状态.*(?:未知|无法确认)/)
    const before = stopCount()
    const rejected = await handler('run', { operation: 'stop', name: 'running-one', expected_state: state }, signal)
    assert.equal(rejected.ok, false, `${state}: ${JSON.stringify(rejected)}`)
    assert.equal(stopCount(), before)
  }
})

test('确认实例操作沿用预览来源，来源被替换时在任何CLI调用前拒绝', async t => {
  const fx = fixture()
  const previous = process.env.XDG_STATE_HOME
  process.env.XDG_STATE_HOME = fx.state
  t.after(() => { fx.cleanup(); if (previous === undefined) delete process.env.XDG_STATE_HOME; else process.env.XDG_STATE_HOME = previous })
  const handler = createInstancesHandler(fx.root)
  const signal = new AbortController().signal
  const preview = await handler('preview', { operation: 'stop', name: 'running-one' }, signal)
  assert.equal(preview.ok, true)
  assert.equal(preview.value.observed_state, 'running')
  assert.match(preview.value.observed_at, /^\d{4}-\d\d-\d\dT/)
  const callsFile = join(fx.root, 'packages/runtime/hep-business-runtime/adapter/dsh-dev.calls')
  const beforeStateChange = readFileSync(callsFile, 'utf8')
  const stateChanged = await handler('run', { operation: 'stop', name: 'running-one', expected_source_id: 'business:real-agent', expected_state: 'stopped' }, signal)
  assert.equal(stateChanged.value.ok, false)
  assert.match(stateChanged.value.error.message, /实例状态已变化/)
  assert.equal(readFileSync(callsFile, 'utf8').split('\n').filter(line => line.includes('"stop"')).length, beforeStateChange.split('\n').filter(line => line.includes('"stop"')).length)
  const same = await handler('run', { operation: 'stop', name: 'running-one', expected_source_id: 'business:real-agent' }, signal)
  assert.equal(same.ok, true)
  assert.equal(same.value.ok, true)
  const before = readFileSync(callsFile, 'utf8')
  const manifest = join(fx.state, 'dsh-dev/running-one/instance.json')
  writeFileSync(manifest, JSON.stringify({ name: 'running-one', source_id: 'business:another-agent', asset_root: fx.root, port: 3181 }))
  const changed = await handler('run', { operation: 'restart', name: 'running-one', expected_source_id: 'business:real-agent' }, signal)
  assert.equal(changed.value.ok, false)
  assert.match(changed.value.error.message, /实例来源已变化/)
  assert.equal(readFileSync(callsFile, 'utf8'), before, '拒绝后不得停止或重新创建其他来源的实例')
})

test('Web 入口按需读取 CLI 当前链接，保留认证并拒绝非实例地址', async t => {
  const fx = fixture()
  const previous = process.env.XDG_STATE_HOME
  process.env.XDG_STATE_HOME = fx.state
  t.after(() => { fx.cleanup(); if (previous === undefined) delete process.env.XDG_STATE_HOME; else process.env.XDG_STATE_HOME = previous })
  const handler = createInstancesHandler(fx.root)
  const path = join(fx.state, 'dsh-dev/running-one/instance.json')
  const manifest = JSON.parse(readFileSync(path, 'utf8'))
  const request = () => handler('url', { name: 'running-one' }, new AbortController().signal)
  const local = await request()
  assert.equal(local.ok, true)
  assert.equal(new URL(local.value.url).searchParams.get('token'), 'transient-test-token')
  assert.equal(local.value.lan_access, false)
  writeFileSync(path, JSON.stringify({ ...manifest, lan_access: true, unsafe_no_auth: true }))
  const entry = 'http://127.0.0.1:3181/'
  assert.deepEqual((await request()).value, { url: entry, access_url: entry, lan_access: true })
  for (const url_override of ['http://example.org:3181/', 'javascript:alert(1)', 'http://127.0.0.1:3182/', 'http://user:password@127.0.0.1:3181/']) {
    writeFileSync(path, JSON.stringify({ ...manifest, url_override }))
    assert.equal((await request()).ok, false)
  }
  for (const name of ['unknown-one', 'missing-one', '../running-one']) assert.equal((await handler('url', { name }, new AbortController().signal)).ok, false)
  const calls = readFileSync(join(fx.root, 'packages/runtime/hep-business-runtime/adapter/dsh-dev.calls'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.ok(calls.every(args => args[0] === 'url' && args[2] === '--non-interactive'))
})

test('业务实例 Web 入口使用已登记网关地址并拒绝地址漂移', async t => {
  const fx = fixture()
  const previous = process.env.XDG_STATE_HOME
  process.env.XDG_STATE_HOME = fx.state
  t.after(() => { fx.cleanup(); if (previous === undefined) delete process.env.XDG_STATE_HOME; else process.env.XDG_STATE_HOME = previous })
  const manifestPath = join(fx.state, 'dsh-dev/running-one/instance.json')
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  const accessPath = join(fx.root, 'config/business-access.json')
  mkdirSync(join(fx.root, 'config'), { recursive: true })
  const access = { enabled: true, gateway: { publicOrigin: 'http://business.example:53105', instances: [{ agentId: 'real-agent', instanceId: 'running-one' }] } }
  const entry = 'http://business.example:53105/agents/real-agent/instances/running-one/'
  writeFileSync(accessPath, JSON.stringify(access))
  const businessManifest = { ...manifest, agent_id: 'real-agent', web_base_path: '/agents/real-agent/instances/running-one/', business_control: { runtime_generation: 'current', source_digest: 'sha256:' + 'a'.repeat(64), origin: 'http://127.0.0.1:3181' }, url_override: entry }
  writeFileSync(manifestPath, JSON.stringify(businessManifest))
  const request = () => createInstancesHandler(fx.root)('url', { name: 'running-one' }, new AbortController().signal)
  assert.deepEqual((await request()).value, { url: entry, access_url: entry, lan_access: false })
  for (const url_override of [
    'http://127.0.0.1:3181/',
    'http://other.example:53105/agents/real-agent/instances/running-one/',
    'http://business.example:53106/agents/real-agent/instances/running-one/',
    'http://business.example:53105/agents/real-agent/',
    'http://business.example:53105/agents/other-agent/',
    `${entry}?token=unexpected`,
  ]) {
    writeFileSync(manifestPath, JSON.stringify({ ...businessManifest, url_override }))
    const result = await request()
    assert.equal(result.ok, false, url_override)
    assert.match(result.error.message, /业务网关地址与登记入口不一致/)
  }
  writeFileSync(manifestPath, JSON.stringify(businessManifest))
  writeFileSync(accessPath, JSON.stringify({ ...access, gateway: { ...access.gateway, instances: [{ agentId: 'real-agent', instanceId: 'running-one', sourceId: 'business:real-agent', sourceDigest: 'sha256:' + 'b'.repeat(64) }] } }))
  assert.match((await request()).error.message, /来源与网关登记不一致/)
  writeFileSync(accessPath, JSON.stringify({ ...access, gateway: { ...access.gateway, instances: [] } }))
  assert.match((await request()).error.message, /实例未向业务网关开放/)
})

test('实例写入开始后连接中断仍完成启动及网关登记，已取消请求不再写入', async t => {
  const fx = fixture(), previous = process.env.XDG_STATE_HOME
  process.env.XDG_STATE_HOME = fx.state
  t.after(() => { previous === undefined ? delete process.env.XDG_STATE_HOME : process.env.XDG_STATE_HOME = previous; fx.cleanup() })
  const handler = createInstancesHandler(fx.root), controller = new AbortController()
  const item = { operation: 'create', name: 'new-business', source: 'business:real-agent' }
  const preview = await handler('preview', item, controller.signal)
  assert.equal(preview.ok, true)
  const delay = join(fx.root, 'packages/runtime/hep-business-runtime/adapter/delay-start')
  writeFileSync(delay, 'delay until the client disconnects')
  const action = handler('run', { ...item, expected_source_digest: preview.value.plan.business_control.source_digest }, controller.signal)
  const deadline = Date.now() + 10000
  while (!existsSync(delay + '.started') && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(existsSync(delay + '.started'), true)
  controller.abort()
  const result = await action
  assert.equal(result.value.ok, true, JSON.stringify(result))
  assert.equal(JSON.parse(readFileSync(join(fx.root, 'config/business-access.json'))).gateway.instances[0].instanceId, item.name)
  const calls = readFileSync(join(fx.root, 'packages/runtime/hep-business-runtime/adapter/dsh-dev.calls'), 'utf8')
  assert.equal((await handler('run', item, controller.signal)).ok, false)
  assert.equal(readFileSync(join(fx.root, 'packages/runtime/hep-business-runtime/adapter/dsh-dev.calls'), 'utf8'), calls)
})

for (const [access_mode, identity_mode] of [['anonymous', 'development'], ['authenticated', 'published']]) test(`首次启动失败后沿原模式恢复并保留HOME：${access_mode}/${identity_mode}`, async t => {
  const fx = fixture(), previous = process.env.XDG_STATE_HOME
  process.env.XDG_STATE_HOME = fx.state
  t.after(() => { previous === undefined ? delete process.env.XDG_STATE_HOME : process.env.XDG_STATE_HOME = previous; fx.cleanup() })
  const handler = createInstancesHandler(fx.root), signal = new AbortController().signal
  const item = { operation: 'create', name: 'new-business', source: 'business:real-agent', access_mode, identity_mode }
  const marker = join(fx.root, 'packages/runtime/hep-business-runtime/adapter/fail-next-start')
  writeFileSync(marker, 'simulate Docker failure after state persistence')
  const preview = await handler('preview', item, signal)
  assert.equal(preview.ok, true, JSON.stringify(preview))
  const failed = await handler('run', { ...item, expected_source_id: item.source, expected_source_digest: preview.value.plan.business_control.source_digest }, signal)
  assert.equal(failed.value.ok, false)
  const accessFile = join(fx.root, 'config/business-access.json')
  assert.equal(JSON.parse(readFileSync(accessFile)).gateway.instances.length, 0, '失败不冒充已登记')
  const manifest = JSON.parse(readFileSync(join(fx.state, 'dsh-dev/new-business/instance.json')))
  assert.equal(manifest.business_control.access_mode, access_mode)
  assert.equal(manifest.business_control.identity_mode, identity_mode)
  const listed = await handler('list', {}, signal), pending = listed.value.instances.find(row => row.name === item.name)
  assert.equal(pending.state, 'absent')
  assert.equal(pending.access_mode, access_mode)
  assert.equal(pending.identity_mode, identity_mode)
  const home = join(fx.state, 'dsh-dev/new-business/dsh-home')
  mkdirSync(home); writeFileSync(join(home, 'session.v4.jsonl'), 'retained-session')
  const next = { operation: 'start', name: item.name }, retry = await handler('preview', next, signal)
  assert.equal(retry.value.access_mode, access_mode)
  assert.equal(retry.value.identity_mode, identity_mode)
  const resumed = await handler('run', { ...next, expected_source_id: item.source, expected_source_digest: retry.value.plan.business_control.source_digest }, signal)
  assert.equal(resumed.value.ok, true, JSON.stringify(resumed))
  const registered = JSON.parse(readFileSync(accessFile)).gateway.instances[0]
  assert.equal(registered.accessMode, access_mode)
  assert.equal(registered.identityMode, identity_mode)
  assert.equal(readFileSync(join(home, 'session.v4.jsonl'), 'utf8'), 'retained-session')
})

test('平台省略网关参数仍创建匿名开发网关实例，原子登记来源并沿用入口', async t => {
  const fx = fixture()
  const previous = process.env.XDG_STATE_HOME
  process.env.XDG_STATE_HOME = fx.state
  t.after(() => { fx.cleanup(); if (previous === undefined) delete process.env.XDG_STATE_HOME; else process.env.XDG_STATE_HOME = previous })
  mkdirSync(join(fx.root, 'config'), { recursive: true })
  const accessPath = join(fx.root, 'config/business-access.json')
  const handler = createInstancesHandler(fx.root)
  const source = 'business:real-agent', name = 'new-business'
  const item = { operation: 'create', name, source }
  const signal = new AbortController().signal
  const preview = await handler('preview', item, signal)
  assert.equal(preview.ok, true)
  assert.equal(preview.value.plan.business_control.source_digest, 'sha256:' + 'a'.repeat(64))
  assert.equal(preview.value.access_mode, 'anonymous')
  assert.equal(preview.value.identity_mode, 'development')
  const result = await handler('run', { ...item, expected_source_id: source, expected_source_digest: preview.value.plan.business_control.source_digest }, signal)
  assert.equal(result.value.ok, true, JSON.stringify(result))
  const access = JSON.parse(readFileSync(accessPath, 'utf8'))
  assert.equal(access.gateway.publicOrigin, 'http://business.example:53105')
  assert.deepEqual(access.gateway.instances, [{ agentId: 'real-agent', instanceId: name, sourceId: source, sourceDigest: 'sha256:' + 'a'.repeat(64), accessMode: 'anonymous', identityMode: 'development' }])
  const entryResult = await handler('url', { name }, signal)
  assert.equal(entryResult.ok, true, JSON.stringify(entryResult))
  const entry = 'http://business.example:53105/agents/real-agent/instances/new-business/'
  assert.deepEqual(entryResult.value, { url: entry, access_url: entry, lan_access: false })
  const listed = await handler('list', {}, signal)
  assert.equal(listed.ok, true)
  assert.equal(listed.value.instances.find(row => row.name === name)?.access_url, entryResult.value.url)
  assert.equal(listed.value.instances.find(row => row.name === name)?.access_mode, 'anonymous')
  assert.equal(listed.value.instances.find(row => row.name === name)?.identity_mode, 'development')
  assert.equal(listed.value.instances.find(row => row.name === name)?.access_protocol, 'http')
  const protocolConflict = structuredClone(access)
  protocolConflict.gateway.instances[0].accessProtocol = 'https-only'
  writeFileSync(accessPath, JSON.stringify(protocolConflict))
  const mismatch = (await handler('list', {}, signal)).value.instances.find(row => row.name === name)
  assert.equal(mismatch.access_url, undefined)
  assert.match(mismatch.access_protocol_error, /访问协议不一致/)
  assert.match((await handler('preview', { operation: 'restart', name }, signal)).error.message, /访问协议不一致/)
  writeFileSync(accessPath, JSON.stringify(access))
  const restart = { operation: 'restart', name }
  const restartPreview = await handler('preview', restart, signal)
  assert.equal(restartPreview.ok, true)
  assert.equal(restartPreview.value.access_mode, 'anonymous')
  assert.equal(restartPreview.value.identity_mode, 'development')
  assert.equal((await handler('run', { ...restart, expected_source_id: source, expected_source_digest: restartPreview.value.plan.business_control.source_digest }, signal)).value.ok, true)
  assert.equal(JSON.parse(readFileSync(accessPath, 'utf8')).gateway.instances.length, 1)
  assert.equal(JSON.parse(readFileSync(accessPath, 'utf8')).gateway.instances[0].accessMode, 'anonymous', '同名实例重启保留无需认证方式')
  assert.equal(JSON.parse(readFileSync(accessPath, 'utf8')).gateway.instances[0].identityMode, 'development', '同名实例重启保留开发阶段')
  const staleAccess = JSON.parse(readFileSync(accessPath, 'utf8'))
  staleAccess.gateway.instances[0].sourceDigest = 'sha256:' + 'a'.repeat(64)
  writeFileSync(accessPath, JSON.stringify(staleAccess))
  writeFileSync(join(fx.root, 'packages/runtime/hep-business-runtime/adapter/next-source-digest'), 'changed')
  const refreshed = await handler('preview', restart, signal)
  assert.equal(refreshed.value.plan.business_control.source_digest, 'sha256:' + 'c'.repeat(64))
  const manifestPath = join(fx.state, 'dsh-dev', name, 'instance.json')
  const interrupted = JSON.parse(readFileSync(manifestPath, 'utf8'))
  interrupted.business_control.source_digest = refreshed.value.plan.business_control.source_digest
  interrupted.asset_reload_attempt = { status: 'unknown' }
  writeFileSync(manifestPath, JSON.stringify(interrupted))
  const recovered = await handler('run', { operation: 'start', name, expected_source_id: source,
    expected_source_digest: refreshed.value.plan.business_control.source_digest }, signal)
  assert.equal(recovered.value.ok, true, JSON.stringify(recovered))
  assert.equal(JSON.parse(readFileSync(accessPath, 'utf8')).gateway.instances[0].sourceDigest,
    refreshed.value.plan.business_control.source_digest, '中断重载后的实例清单摘要变化可沿网关旧登记恢复')
  const settled = JSON.parse(readFileSync(manifestPath, 'utf8'))
  settled.asset_reload_attempt = { status: 'verified' }
  writeFileSync(manifestPath, JSON.stringify(settled))
  writeFileSync(join(fx.root, 'packages/runtime/hep-business-runtime/adapter/fail-next-start'), 'network unavailable')
  const failedRestart = await handler('run', { ...restart, expected_source_digest: refreshed.value.plan.business_control.source_digest }, signal)
  assert.equal(failedRestart.value.ok, false)
  assert.match(failedRestart.value.error.message, /network unavailable/)
  assert.equal(JSON.parse(readFileSync(accessPath, 'utf8')).gateway.instances[0].sourceDigest, 'sha256:' + 'c'.repeat(64), '启动失败后来源登记与已保存的实例一致，允许修复后重试')
  assert.equal((await handler('run', { ...restart, expected_source_digest: refreshed.value.plan.business_control.source_digest }, signal)).value.ok, true)
  assert.equal(JSON.parse(readFileSync(accessPath, 'utf8')).gateway.instances[0].sourceDigest, 'sha256:' + 'c'.repeat(64))
  const conflicting = JSON.parse(readFileSync(accessPath, 'utf8'))
  conflicting.gateway.instances[0].sourceDigest = 'sha256:' + 'b'.repeat(64)
  writeFileSync(accessPath, JSON.stringify(conflicting))
  const callsBeforeConflict = readFileSync(join(fx.root, 'packages/runtime/hep-business-runtime/adapter/dsh-dev.calls'), 'utf8')
  const rejected = await handler('run', { ...restart, expected_source_id: source, expected_source_digest: refreshed.value.plan.business_control.source_digest }, signal)
  assert.equal(rejected.value.ok, false)
  assert.match(rejected.value.error.message, /业务网关中同名实例的来源、访问方式或实例阶段不一致/)
  const mutatingCalls = value => value.trim().split('\n').map(line => JSON.parse(line))
    .filter(args => args[0] === 'stop' || args[0] === 'up' && !args.includes('--dry-run'))
  assert.deepEqual(mutatingCalls(readFileSync(join(fx.root, 'packages/runtime/hep-business-runtime/adapter/dsh-dev.calls'), 'utf8')),
    mutatingCalls(callsBeforeConflict), '已知来源冲突不得执行 --replace 或 stop')
  assert.equal(JSON.parse(readFileSync(accessPath, 'utf8')).gateway.instances[0].sourceDigest, 'sha256:' + 'b'.repeat(64))
  const calls = readFileSync(join(fx.root, 'packages/runtime/hep-business-runtime/adapter/dsh-dev.calls'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.ok(calls.filter(args => args[0] === 'up').every(args => args[args.indexOf('--business-control') + 1] === accessPath))
  assert.ok(calls.filter(args => args[0] === 'up' && args.includes('--business-access-mode')).every(args =>
    args[args.indexOf('--business-access-mode') + 1] === 'anonymous' && args[args.indexOf('--business-identity-mode') + 1] === 'development'))
  assert.ok(calls.filter(args => args.includes('--replace')).every(args => !args.includes('--business-access-mode') && !args.includes('--business-identity-mode')))
  assert.ok(calls.some(args => args[0] === 'up' && args.includes('--replace') && args.includes('--port') && args[args.indexOf('--port') + 1] === '3199'))
  assert.ok(!calls.some(args => args[0] === 'stop' && args[1] === name))
})

test('批量删除保留已确认的网关和运行回执语义', async t => {
  const fx = fixture()
  const previous = process.env.XDG_STATE_HOME
  process.env.XDG_STATE_HOME = fx.state
  t.after(() => { fx.cleanup(); previous === undefined ? delete process.env.XDG_STATE_HOME : process.env.XDG_STATE_HOME = previous })
  const accessPath = join(fx.root, 'config/business-access.json'), callsPath = join(fx.root, 'packages/runtime/hep-business-runtime/adapter/dsh-dev.calls')
  const sourceId = 'business:real-agent', sourceDigest = 'sha256:' + 'a'.repeat(64)
  const names = Array.from({ length: 5 }, (_, index) => `delete-${index}`)
  const config = JSON.parse(readFileSync(accessPath, 'utf8'))
  const other = { agentId: 'other-agent', instanceId: 'keep-business', sourceId: 'business:other-agent', sourceDigest }
  config.gateway.instances = [...names.map(instanceId => ({ agentId: 'real-agent', instanceId, sourceId, sourceDigest })), other]
  config.gateway.externalInstances = [{ instanceId: 'keep-external' }]
  for (const name of names) {
    const directory = join(fx.state, 'dsh-dev', name)
    mkdirSync(directory, { recursive: true })
    writeFileSync(join(directory, 'instance.json'), JSON.stringify({ name, agent_id: 'real-agent', source_id: sourceId, asset_root: fx.root, business_control: { source_digest: sourceDigest } }))
    writeFileSync(join(directory, 'home-marker'), 'retained')
  }
  writeFileSync(accessPath, JSON.stringify(config))
  writeFileSync(join(fx.root, 'packages/runtime/hep-business-runtime/adapter/delay-delete'), '')
  const handler = createInstancesHandler(fx.root), signal = new AbortController().signal
  const descriptor = openWorkspaceConfigLock(fx.root, 'business-access.json')
  assert.equal(tryConfigLock(descriptor), true)
  const pending = Promise.all(names.map(name => handler('run', { operation: 'delete', name, expected_source_id: sourceId }, signal)))
  try {
    await new Promise(resolve => setTimeout(resolve, 100))
    assert.equal(existsSync(callsPath), false, '拿到配置锁前不得调用 DSH 删除')
    assert.ok(names.every(name => existsSync(join(fx.state, 'dsh-dev', name, 'instance.json'))))
  } finally { closeSync(descriptor) }
  const results = await pending
  assert.ok(results.every(result => result.value.ok), JSON.stringify(results))
  assert.deepEqual(JSON.parse(readFileSync(accessPath, 'utf8')), { ...config, gateway: { ...config.gateway, instances: [other] } })
  for (const name of names) {
    assert.equal(existsSync(join(fx.state, 'dsh-dev', name, 'instance.json')), false)
    assert.equal(readFileSync(join(fx.state, 'dsh-dev', name, 'home-marker'), 'utf8'), 'retained')
  }
  assertGatewayLock(fx.root, true)
})

test('等待网关锁时可取消，锁内重新读取来源，非锁冲突错误不误报为忙碌', async t => {
  const fx = fixture(), previous = process.env.XDG_STATE_HOME
  process.env.XDG_STATE_HOME = fx.state
  t.after(() => { fx.cleanup(); previous === undefined ? delete process.env.XDG_STATE_HOME : process.env.XDG_STATE_HOME = previous })
  const name = 'stopped-business', sourceId = 'business:real-agent', sourceDigest = 'sha256:' + 'a'.repeat(64)
  const directory = join(fx.state, 'dsh-dev', name), accessPath = join(fx.root, 'config/business-access.json')
  const callsPath = join(fx.root, 'packages/runtime/hep-business-runtime/adapter/dsh-dev.calls')
  mkdirSync(directory, { recursive: true })
  writeFileSync(join(directory, 'instance.json'), JSON.stringify({ name, agent_id: 'real-agent', source_id: sourceId, asset_root: fx.root, business_control: { source_digest: sourceDigest } }))
  const config = JSON.parse(readFileSync(accessPath, 'utf8'))
  config.gateway.instances = [{ agentId: 'real-agent', instanceId: name, sourceId, sourceDigest }]
  writeFileSync(accessPath, JSON.stringify(config))
  const handler = createInstancesHandler(fx.root), controller = new AbortController()
  const descriptor = openWorkspaceConfigLock(fx.root, 'business-access.json')
  let waiting
  try {
    assert.equal(tryConfigLock(descriptor), true)
    const canceled = handler('run', { operation: 'delete', name }, controller.signal)
    setTimeout(() => controller.abort(), 75)
    assert.equal((await canceled).value.ok, false)
    assertGatewayLock(fx.root, false)
    waiting = handler('run', { operation: 'delete', name }, new AbortController().signal)
    await new Promise(resolve => setTimeout(resolve, 75))
    config.gateway.instances[0].sourceDigest = 'sha256:' + 'b'.repeat(64)
    writeFileSync(accessPath, JSON.stringify(config))
  } finally { closeSync(descriptor) }
  const conflict = await waiting
  assert.match(conflict.value.error.message, /同名实例的来源/)
  rmSync(join(fx.root, 'config'), { recursive: true })
  const missing = await handler('run', { operation: 'delete', name }, new AbortController().signal)
  assert.match(missing.value.error.message, /ENOENT/)
  assert.doesNotMatch(missing.value.error.message, /正在更新|持续被占用/)
  assert.equal(existsSync(callsPath), false)
  assert.equal(existsSync(join(directory, 'instance.json')), true)
})

test('DSH 删除失败不提交网关配置，网关提交失败则保留实例登记供重试', async t => {
  const fx = fixture(), previous = process.env.XDG_STATE_HOME
  process.env.XDG_STATE_HOME = fx.state
  t.after(() => { fx.cleanup(); previous === undefined ? delete process.env.XDG_STATE_HOME : process.env.XDG_STATE_HOME = previous })
  const sourceId = 'business:real-agent', sourceDigest = 'sha256:' + 'a'.repeat(64)
  const accessPath = join(fx.root, 'config/business-access.json'), adapter = join(fx.root, 'packages/runtime/hep-business-runtime/adapter')
  const config = JSON.parse(readFileSync(accessPath, 'utf8'))
  config.gateway.instances = ['fail-one', 'stopped-business'].map(instanceId => ({ agentId: 'real-agent', instanceId, sourceId, sourceDigest }))
  for (const row of config.gateway.instances) {
    const directory = join(fx.state, 'dsh-dev', row.instanceId)
    mkdirSync(directory, { recursive: true })
    writeFileSync(join(directory, 'instance.json'), JSON.stringify({ name: row.instanceId, agent_id: 'real-agent', source_id: sourceId, asset_root: fx.root, business_control: { source_digest: sourceDigest } }))
  }
  writeFileSync(accessPath, JSON.stringify(config))
  const handler = createInstancesHandler(fx.root), signal = new AbortController().signal
  const rejected = await handler('run', { operation: 'delete', name: 'fail-one' }, signal)
  assert.equal(rejected.value.ok, false)
  assert.deepEqual(JSON.parse(readFileSync(accessPath, 'utf8')), config)
  const manifestPath = join(fx.state, 'dsh-dev/stopped-business/instance.json'), manifest = readFileSync(manifestPath, 'utf8')
  writeFileSync(join(adapter, 'fail-gateway-commit'), '')
  const failed = await handler('run', { operation: 'delete', name: 'stopped-business' }, signal)
  assert.equal(failed.value.ok, false)
  assert.match(failed.value.error.message, /实例登记已保留.*重试删除/)
  assert.deepEqual(JSON.parse(readFileSync(manifestPath, 'utf8')), JSON.parse(manifest))
  rmSync(accessPath, { recursive: true })
  renameSync(`${accessPath}.saved`, accessPath)
  rmSync(join(adapter, 'fail-gateway-commit'))
  const retried = await handler('run', { operation: 'delete', name: 'stopped-business', expected_source_id: sourceId }, signal)
  assert.equal(retried.value.ok, true, JSON.stringify(retried))
  assert.deepEqual(JSON.parse(readFileSync(accessPath, 'utf8')).gateway.instances.map(row => row.instanceId), ['fail-one'])
  assert.equal(existsSync(manifestPath), false)
  assertGatewayLock(fx.root, true)
})

test('preview uses real sources and rejects invented sources', async () => {
  const fx = fixture()
  try {
    const handler = createInstancesHandler(fx.root)
    const retired = await handler('preview', {
      operation: 'create', name: 'retired-source', source: 'experiment:EXP-real-agent-001',
    }, new AbortController().signal)
    assert.equal(retired.ok, false)
    assert.match(retired.error.message, /研究版本已停用/)
    const bad = await handler('preview', {
      operation: 'create',
      name: 'stage1-new',
      source: 'business:missing',
    }, new AbortController().signal)
    assert.equal(bad.ok, false)
    const listed = await handler('sources', {}, new AbortController().signal)
    const currentSource = listed.value.sources.find(item => item.agent_id === 'real-agent').source_id
    assert.equal(currentSource, 'business:real-agent')
    const good = await handler('preview', {
      operation: 'create',
      name: 'stage1-new',
      source: currentSource,
      expected_source_digest: 'sha256:' + 'a'.repeat(64),
    }, new AbortController().signal)
    assert.equal(good.ok, true)
    assert.equal(good.value.plan.source_id, currentSource)
    assert.equal(good.value.retention.home, '保留')
  } finally {
    fx.cleanup()
  }
})

test('托管开发和发布实例默认有可写任务目录，归因实例保持只读', async t => {
  const fx = fixture()
  const previous = process.env.XDG_STATE_HOME
  process.env.XDG_STATE_HOME = fx.state
  t.after(() => { fx.cleanup(); previous === undefined ? delete process.env.XDG_STATE_HOME : process.env.XDG_STATE_HOME = previous })
  const handler = createInstancesHandler(fx.root), signal = new AbortController().signal
  const manifestPath = join(fx.state, 'dsh-dev/running-one/instance.json')
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  writeFileSync(manifestPath, JSON.stringify({ ...manifest, mounts: { analysis_workspace: join(fx.root, 'analysis-run') } }))
  const denied = await handler('preview', {
    operation: 'start', name: 'running-one', workspace_mode: 'workspace-write',
  }, signal)
  assert.equal(denied.ok, false)
  assert.equal(denied.error.code, 'workspace_write_unavailable')
  assert.equal(denied.error.details?.workspace_mode, 'read-only')

  const create = { operation: 'create', source: 'business:real-agent' }
  const empty = await handler('preview', { ...create, name: 'empty-workspace' }, signal)
  assert.equal(empty.ok, true, JSON.stringify(empty))
  assert.deepEqual(empty.value.workspace_capability, {
    workspace_mode: 'workspace-write', permission_mode: 'workspace-write', project_workspace_path: null,
  })

  const candidate = join(fx.business, 'agents/real-agent/harness.yaml')
  const seed = join(fx.business, 'agents/real-agent/project')
  mkdirSync(seed)
  writeFileSync(join(seed, 'README.md'), '# 固定任务种子\n')
  writeFileSync(candidate, readFileSync(candidate, 'utf8') + '\nproject_workspace:\n  path: project\n')
  const preview = await handler('preview', {
    operation: 'create', name: 'new-one', source: 'business:real-agent', workspace_mode: 'workspace-write',
  }, signal)
  assert.equal(preview.ok, true, JSON.stringify(preview))
  assert.deepEqual(preview.value.workspace_capability, {
    workspace_mode: 'workspace-write', permission_mode: 'workspace-write', project_workspace_path: 'project',
  })
  const published = await handler('preview', { ...create, name: 'published-workspace', identity_mode: 'published', workspace_mode: 'workspace-write' }, signal)
  assert.equal(published.ok, true, JSON.stringify(published))
  assert.deepEqual(published.value.workspace_capability, {
    workspace_mode: 'workspace-write', permission_mode: 'workspace-write', project_workspace_path: 'project',
  })
})

test('创建预览冻结所选提供方配置，其他提供方变化不影响摘要', async t => {
  const fx = fixture()
  t.after(fx.cleanup)
  const handler = createInstancesHandler(fx.root)
  const signal = new AbortController().signal
  const file = join(fx.root, 'config/business-access.json')
  const config = JSON.parse(readFileSync(file, 'utf8'))
  config.gateway.providerRegistrations = [
    { id: 'risk-local', kind: 'riskAssessment', endpoint: 'http://127.0.0.1:52010/risk' },
    { id: 'risk-other', kind: 'riskAssessment', endpoint: 'http://127.0.0.1:52011/risk' },
  ]
  const save = () => writeFileSync(file, JSON.stringify(config))
  save()
  const request = { operation: 'create', name: 'provider-frozen', source: 'business:real-agent', provider_bindings: { riskAssessment: 'risk-local' } }
  const preview = await handler('preview', request, signal)
  assert.equal(preview.ok, true, JSON.stringify(preview))
  const digest = preview.value.provider_config_sha256
  assert.match(digest, /^sha256:[0-9a-f]{64}$/)
  config.gateway.providerRegistrations[1].timeoutMs = 200
  save()
  assert.equal((await handler('preview', request, signal)).value.provider_config_sha256, digest)
  config.gateway.providerRegistrations[0].timeoutMs = 300
  save()
  const trace = join(fx.root, 'packages/runtime/hep-business-runtime/adapter/dsh-dev.calls')
  const before = readFileSync(trace, 'utf8')
  const rejected = await handler('run', { ...request, expected_provider_config_sha256: digest, expected_source_digest: preview.value.plan.business_control.source_digest }, signal)
  assert.equal(rejected.value.ok, false)
  assert.match(rejected.value.error.message, /提供方绑定或配置与预览不一致/)
  assert.equal(readFileSync(trace, 'utf8'), before)
})

test('来源候选逐版本解析，个别声明缺失不阻塞其他条目', async t => {
  const fx = fixture()
  t.after(fx.cleanup)
  const handler = createInstancesHandler(fx.root)
  const harness = join(fx.business, 'agents/real-agent/harness.yaml')
  const original = readFileSync(harness, 'utf8')
  writeFileSync(harness, 'name: incomplete\n')
  const missing = await handler('sources', {}, new AbortController().signal)
  assert.equal(missing.ok, true)
  assert.equal(missing.value.sources[0].selectable, false)
  writeFileSync(harness, original)
  const ready = await handler('sources', {}, new AbortController().signal)
  assert.equal(ready.value.sources[0].selectable, true)
  assert.equal(ready.value.sources[0].agent_id, 'real-agent')
})

test('原生 Loader 的实例来源按 H16 装卸保留普通来源并隔离工作区', async t => {
  const root = temporaryDirectory(t, 'hep-instance-variant-sources-')
  const program = join(root, 'program'), foreign = join(root, 'foreign')
  mkdirSync(program)
  mkdirSync(foreign)
  t.after(overrideProgramRoot(program))
  const workspaceKeys = ['HARNESS_ASSET_ROOT', 'HARNESS_BUSINESS_AGENTS_ROOT', 'HARNESS_MANAGER_DSH_HOME']
  const previous = workspaceKeys.map(key => process.env[key])
  t.after(() => workspaceKeys.forEach((key, index) => {
    if (previous[index] === undefined) delete process.env[key]
    else process.env[key] = previous[index]
  }))
  const fx = createBusinessRepository(root, { tag: 'ordinary-fixture' })
  const copy = join(root, 'variant-assets')
  const goodId = 'VAR-ready', missingId = 'VAR-missing'
  const target = join(fx.agent, 'variants', goodId)
  cpSync(fx.agent, copy, { recursive: true })
  mkdirSync(join(fx.agent, 'variants'))
  cpSync(copy, target, { recursive: true })
  writeFileSync(join(target, 'dsh-home/AGENTS.md'), '# 已固定的文档读取资产\n')
  fx.git(['add', 'agents'])
  fx.git(['commit', '-m', '固定来源选择测试变体'])
  const fixed = fx.git(['rev-parse', 'HEAD'])
  const missingCommit = 'f'.repeat(40)
  const ids = [[goodId, fixed], [missingId, missingCommit]]
  for (const [id, revision] of ids) {
    const directory = join(fx.agent, 'variants', id)
    mkdirSync(directory, { recursive: true })
    writeFileSync(join(directory, 'variant.json'), JSON.stringify({
      schema_version: 1, id, agent_id: 'alpha', variant_name: id, compute_tier: 'low',
      source_commit: revision, parent_commit: fx.commit,
    }))
  }
  fx.git(['add', 'agents'])
  fx.git(['commit', '-m', '登记固定和已失效的测试来源'])
  const assetsBefore = workspaceSnapshot(fx.agent)
  const gitBefore = fx.git(['rev-parse', 'HEAD'])
  await linkPlatformFixtureModules(root)

  const context = new Context()
  t.after(() => context.fiber.dispose())
  context.baseUrl = pathToFileURL(root).href + '/'
  let dataRoot = root
  const routes = new Map()
  context.provide('platformContext', { get dataRoot() { return dataRoot }, describe: () => ({ dataRoot, programRoot: program }) })
  context.provide('platformPersistence', { instances: {} })
  context.provide('platformAssets', { forManagement: () => ({}) })
  context.provide('platformWeb', { notify() {}, register(owner, id, request) {
    owner.effect(() => { routes.set(id, request); return () => routes.delete(id) })
  } })
  await context.plugin(Loader)
  const instanceEntry = await context.loader.create({ id: 'hep-instances', name: '@harness-engineering-platform/hep-instances' })
  await context.loader.await()
  assert.equal(context.loader.resolve(instanceEntry).fiber.state, 2)
  const owner = { principal: { kind: 'owner' }, signal: new AbortController().signal }
  registerAuthenticatedUser(owner, () => 'fixture-owner')
  const request = routes.get('instances')
  assert.equal(request, context.get('platformInstances').request)
  const list = (signal = AbortSignal.timeout(5000), peer = owner) => request('sources', {}, signal, peer)
  const readSources = async () => {
    const result = await list()
    assert.equal(result.ok, true, JSON.stringify(result))
    return result.value.sources
  }
  const ordinary = ['business:alpha', 'business:alpha@ordinary-fixture']
  const head = await readSources()
  assert.deepEqual(head.map(row => row.source_id).sort(), ordinary)
  assert.equal(head.find(row => row.source_id === ordinary[1]).source_ref, 'git:' + fx.commit)
  assert.equal((await list(AbortSignal.timeout(5000), { principal: { kind: 'business' } })).error.code, 'forbidden')

  const loadVariants = async () => {
    const entry = await context.loader.create({ id: 'hep-compute-variants', name: '@harness-engineering-platform/hep-compute-variants' })
    await context.loader.await()
    assert.equal(context.loader.resolve(entry).fiber.state, 2)
    return entry
  }
  const mounted = await loadVariants()
  const available = await readSources()
  assert.deepEqual(available.filter(row => !row.variant_name), head)
  const byName = new Map(available.filter(row => row.variant_name).map(row => [row.variant_name, row]))
  assert.deepEqual([...byName.keys()], [goodId])
  const ready = byName.get(goodId)
  assert.deepEqual([ready.source_id, ready.source_ref, ready.selectable, ready.profile], [
    `business:alpha/variants/${goodId}@${fixed}`, 'git:' + fixed, true, 'web',
  ])
  const unavailable = await request('preview', {
    operation: 'create', name: 'zz-test-missing-variant',
    source: `business:alpha/variants/${missingId}@${missingCommit}`,
  }, AbortSignal.timeout(5000), owner)
  assert.equal(unavailable.ok, false)
  assert.ok(unavailable.error.message.length > 0)
  assert.ok(!unavailable.error.message.includes(root))
  const active = context.get('platformInstanceVariantSources')
  const signal = AbortSignal.abort(new Error('测试来源读取已取消'))
  assert.throws(() => active.list(signal), /测试来源读取已取消/)
  assert.equal((await list(signal)).ok, false)
  dataRoot = foreign
  assert.throws(() => active.list(), /算力变体来源的工作区已变化/)
  await context.loader.remove(mounted)
  await context.loader.await()
  assert.throws(() => active.list(), /算力变体服务已卸载/)
  const foreignMount = await loadVariants()
  assert.equal(context.get('platformInstanceVariantSources').dataRoot, foreign)
  assert.deepEqual(await readSources(), head)
  await context.loader.remove(foreignMount)
  await context.loader.await()
  assert.deepEqual(await readSources(), head)
  assert.deepEqual(workspaceSnapshot(fx.agent), assetsBefore)
  assert.equal(fx.git(['rev-parse', 'HEAD']), gitBefore)
})

test('创建请求必须沿用预览来源，否则在调用 CLI 前拒绝', async t => {
  const fx = fixture()
  t.after(fx.cleanup)
  const handler = createInstancesHandler(fx.root)
  const result = await handler('run', {
    operation: 'create', name: 'new-one', source: 'business:real-agent', expected_source_id: 'business:other-agent',
  }, new AbortController().signal)
  assert.equal(result.ok, true)
  assert.equal(result.value.ok, false)
  assert.match(result.value.error.message, /预览来源不一致/)
  assert.throws(() => readFileSync(join(fx.root, 'packages/runtime/hep-business-runtime/adapter/dsh-dev.calls')), /ENOENT/)
})

test('确认创建时把预览端口作为显式端口交给 CLI', async t => {
  const fx = fixture()
  t.after(fx.cleanup)
  const handler = createInstancesHandler(fx.root)
  const result = await handler('run', {
    operation: 'create', name: 'port-frozen', source: 'business:real-agent', expected_source_id: 'business:real-agent', port: 3265, expected_source_digest: 'sha256:' + 'a'.repeat(64),
  }, new AbortController().signal)
  assert.equal(result.value.ok, true)
  const calls = readFileSync(join(fx.root, 'packages/runtime/hep-business-runtime/adapter/dsh-dev.calls'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(calls[0].slice(calls[0].indexOf('--port'), calls[0].indexOf('--port') + 2), ['--port', '3265'])
})

test('来源资产预检错误保留结构化阶段、路径和恢复动作，不编造执行端口', async t => {
  const fx = fixture()
  t.after(fx.cleanup)
  const result = await createInstancesHandler(fx.root)('run', {
    operation: 'create', name: 'invalid-assets', source: 'business:real-agent',
    expected_source_id: 'business:real-agent', port: 3265, expected_source_digest: 'sha256:' + 'a'.repeat(64),
  }, new AbortController().signal)
  assert.equal(result.value.ok, false)
  assert.equal(result.value.error.code, 'candidate_assets_invalid')
  assert.equal(result.value.error.details.stage, 'candidate-assets')
  assert.equal(result.value.error.details.path, 'dsh-home/.env')
  assert.match(result.value.error.details.next_action, /修复来源 Candidate/)
  assert.equal(result.value.value, undefined)
  const preview = await createInstancesHandler(fx.root)('preview', {
    operation: 'create', name: 'invalid-assets', source: 'business:real-agent',
  }, new AbortController().signal)
  assert.equal(preview.ok, false)
  assert.equal(preview.error.code, 'candidate_assets_invalid')
  assert.equal(preview.error.details.path, 'dsh-home/.env')
})

test('run parses stdout and managed Node routes ps, URL, logs and stop through registered instances', async t => {
  const fx = fixture()
  const inherited = { PATH: process.env.PATH, XDG_STATE_HOME: process.env.XDG_STATE_HOME, NODE_OPTIONS: process.env.NODE_OPTIONS,
    HARNESS_PLATFORM_SERVICE_ROOT: process.env.HARNESS_PLATFORM_SERVICE_ROOT }
  try {
    const handler = createInstancesHandler(fx.root)
    const receipt = await handler('run', {
      operation: 'create',
      name: 'stage1-new',
      source: 'business:real-agent',
      expected_source_digest: 'sha256:' + 'a'.repeat(64),
      allow_missing_env: true,
    }, new AbortController().signal)
    assert.equal(receipt.ok, true)
    assert.equal(receipt.value.ok, true, JSON.stringify(receipt))
    assert.equal(receipt.value.value.json_objects.length, 3)
    assert.deepEqual(receipt.value.value.value, { name: 'stage1-new', dsh_running: true, token: '<redacted>' })
    assert.equal(JSON.stringify(receipt).includes('receipt-secret'), false)
    symlinkSync(new URL('../../../../../runtime/hep-business-runtime/adapter/managed-instance-logs.mts', import.meta.url),
      join(fx.root, 'packages/runtime/hep-business-runtime/adapter/managed-instance-logs.mts'))
    for (const name of ['ps', 'url', 'stop']) {
      const file = `packages/runtime/hep-business-runtime/adapter/managed-instance-${name}.mts`
      unlinkSync(join(fx.root, file))
      symlinkSync(new URL('../../../../../../' + file, import.meta.url), join(fx.root, file))
    }
    const directory = join(fx.state, 'dsh-dev/running-one')
    const started = join(fx.root, 'fixture-docker-started')
    const stopped = join(fx.root, 'fixture-docker-stopped')
    const exited = join(fx.root, 'fixture-instance-exited')
    const shim = join(fx.root, 'lock-shim.mjs')
    const hook = join(fx.root, 'lock-hook.mjs')
    writeFileSync(shim, `import { acquireManagedInstanceMutationLock as acquire } from ${JSON.stringify(new URL('../../../../../runtime/hep-business-runtime/adapter/managed-instance-host-lock.mts', import.meta.url).href)}
export function acquireManagedInstanceMutationLock(dataRoot, directory, wait, signal) {
  return acquire(dataRoot, directory, wait, signal, ${JSON.stringify(join(fx.root, 'fixture-host.lock'))})
}
`)
    writeFileSync(hook, `import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
registerHooks({ resolve(specifier, context, next) {
  return next(specifier === './managed-instance-host-lock.mts' && context.parentURL?.endsWith('/managed-instance-stop.mts')
    ? pathToFileURL(${JSON.stringify(shim)}).href : specifier, context)
} })
`)
    writeFileSync(join(fx.root, 'docker'), `#!${process.execPath}
const fs = require('node:fs')
const args = process.argv.slice(2)
if (args[0] === 'ps') {
  const exited = fs.existsSync(${JSON.stringify(exited)})
  console.log(JSON.stringify({ ConfigFiles: ${JSON.stringify(join(directory, 'compose.yaml'))}, WorkingDir: ${JSON.stringify(directory)},
    ID: 'aaaaaaaaaaaa', Name: 'running-one', Service: 'dsh', Project: 'dsh-dev-running-one', State: exited ? 'exited' : 'running',
    Status: exited ? 'Exited (0)' : 'Up' }))
} else if (args[0] === 'compose' && args.at(-1) === 'stop') {
  if (!fs.existsSync(${JSON.stringify(join(fx.root, 'fixture-host.lock'))})) process.exit(88)
  fs.writeFileSync(${JSON.stringify(exited)}, '')
} else if (args[0] === 'volume' || args[0] === 'inspect') {
} else if (args.includes('logs') && args[args.indexOf('--tail') + 1] === '5') {
  console.log('hello token=secret-token Authorization: Bearer bearer-secret {"password":"json-secret"} API_KEY=abc123')
} else if (args.includes('logs')) {
  process.on('SIGTERM', () => { fs.writeFileSync(${JSON.stringify(stopped)}, ''); process.exit(0) })
  fs.writeFileSync(${JSON.stringify(started)}, '')
  setInterval(() => {}, 1000)
} else process.exit(87)
`, { mode: 0o700 })
    process.env.PATH = fx.root + ':' + inherited.PATH
    process.env.XDG_STATE_HOME = fx.state
    process.env.HARNESS_PLATFORM_SERVICE_ROOT = fx.root
    process.env.NODE_OPTIONS = '--import=' + hook
    const overview = await handler('overview', {}, new AbortController().signal)
    assert.equal(overview.ok, true, JSON.stringify(overview))
    assert.deepEqual(overview.value.instances, [{ state: 'running' }, { state: 'absent' }, { state: 'absent' }])
    const list = await handler('list', {}, new AbortController().signal)
    assert.equal(list.ok, true, JSON.stringify(list))
    assert.equal(list.value.instances[0].asset_status.status, 'unknown')
    const browser = createServer((_request, response) => response.end('window.__DSH_BOOT__ = {}'))
    browser.listen(0, '127.0.0.1')
    await once(browser, 'listening')
    t.after(() => new Promise(resolve => browser.close(resolve)))
    const manifestPath = join(directory, 'instance.json')
    const port = browser.address().port
    writeFileSync(manifestPath, JSON.stringify({ ...JSON.parse(readFileSync(manifestPath, 'utf8')), port, unsafe_no_auth: true }))
    const url = await handler('url', { name: 'running-one' }, new AbortController().signal)
    const entry = `http://127.0.0.1:${port}/`
    assert.deepEqual(url.value, { url: entry, access_url: entry, lan_access: false })
    const logs = await handler('logs', { name: 'running-one', tail: 5 }, new AbortController().signal)
    assert.equal(logs.ok, true, JSON.stringify(logs))
    assert.match(logs.value.logs, /hello token=<redacted>/)
    assert.equal(logs.value.logs.includes('secret-token'), false)
    assert.equal(logs.value.logs.includes('bearer-secret'), false)
    assert.equal(logs.value.logs.includes('json-secret'), false)
    assert.equal(logs.value.logs.includes('abc123'), false)
    const cancellation = new AbortController()
    const operation = handler('logs', { name: 'running-one', tail: 6 }, cancellation.signal)
    try {
      for (let attempt = 0; attempt < 80 && !existsSync(started); attempt++) await new Promise(resolve => setTimeout(resolve, 30))
      assert.ok(existsSync(started), '管理 RPC 已进入实际 Docker 读取')
    } finally { cancellation.abort() }
    const canceled = await operation
    assert.equal(canceled.error.code, 'aborted')
    for (let attempt = 0; attempt < 80 && !existsSync(stopped); attempt++) await new Promise(resolve => setTimeout(resolve, 30))
    assert.ok(existsSync(stopped), '取消从管理 RPC 传递到底层 Docker')
    const stopRequest = { operation: 'stop', name: 'running-one', expected_source_id: 'business:real-agent' }
    const stale = await handler('run', { ...stopRequest, expected_state: 'absent' }, new AbortController().signal)
    assert.equal(stale.value.ok, false)
    assert.match(stale.value.error.message, /实例状态已变化/)
    assert.equal(existsSync(exited), false)
    const stoppedInstance = await handler('run', { ...stopRequest, expected_state: 'running' }, new AbortController().signal)
    assert.equal(stoppedInstance.value.ok, true, JSON.stringify(stoppedInstance))
    assert.equal(stoppedInstance.value.value.value.stopped, true)
    assert.equal(stoppedInstance.value.value.value.containers_removed, false)
  } finally {
    for (const [name, value] of Object.entries(inherited)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    fx.cleanup()
  }
})

test('request boundary rejects invalid port, source and booleans', async () => {
  const fx = fixture()
  try {
    const handler = createInstancesHandler(fx.root)
    for (const payload of [
      { operation: 'create', name: 'stage1-new', source: 'business:real-agent', port: 65536 },
      { operation: 'create', name: 'stage1-new', source: 7 },
      { operation: 'create', name: 'stage1-new', source: 'business:real-agent', allow_missing_env: 'yes' },
      { operation: 'create', name: 'stage1-new', source: 'business:real-agent', access_mode: 'open' },
      { operation: 'create', name: 'stage1-new', source: 'business:real-agent', identity_mode: 'unknown' },
      { operation: 'create', name: 'stage1-new', source: 'business:real-agent', access_mode: 'anonymous', business_control: false },
    ]) {
      const result = await handler('preview', payload, new AbortController().signal)
      assert.equal(result.ok, false)
    }
    const logs = await handler('logs', { name: 'running-one', tail: 0 }, new AbortController().signal)
    assert.equal(logs.ok, false)
  } finally {
    fx.cleanup()
  }
})

test('batch returns per-item partial success and unknown mutation fails closed', async () => {
  const fx = fixture()
  const previous = process.env.XDG_STATE_HOME
  process.env.XDG_STATE_HOME = fx.state
  try {
    const handler = createInstancesHandler(fx.root)
    const unknown = await handler('run', {
      operation: 'stop',
      name: 'unknown-one',
    }, new AbortController().signal)
    assert.equal(unknown.ok, true)
    assert.equal(unknown.value.ok, false)
    assert.match(unknown.value.error.message, /状态未知/)
    const preview = await handler('batch-preview', {
      items: [
        { operation: 'stop', name: 'running-one' },
        { operation: 'stop', name: 'missing-one' },
      ],
    }, new AbortController().signal)
    assert.equal(preview.ok, true)
    assert.equal(preview.value.partial_success, true)
    assert.deepEqual(preview.value.previews.map(item => item.ok), [true, false])
    const batch = await handler('batch', {
      items: [
        { operation: 'stop', name: 'running-one' },
        { operation: 'stop', name: 'fail-one' },
      ],
    }, new AbortController().signal)
    assert.equal(batch.ok, true)
    assert.equal(batch.value.ok, false)
    assert.equal(batch.value.partial_success, true)
    assert.deepEqual(batch.value.receipts.map(item => item.ok), [true, false])
    const callsFile = join(fx.root, 'packages/runtime/hep-business-runtime/adapter/dsh-dev.calls')
    const before = readFileSync(callsFile, 'utf8')
    const paused = await handler('batch', { items: [
      { operation: 'stop', name: 'unknown-one' },
      { operation: 'stop', name: 'running-one' },
      { operation: 'stop', name: 'fail-one' },
    ] }, new AbortController().signal)
    assert.deepEqual(paused.value.receipts.map(item => item.status), ['unknown', 'not_dispatched', 'not_dispatched'])
    const dispatched = readFileSync(callsFile, 'utf8').slice(before.length).trim().split('\n').map(line => JSON.parse(line))
    assert.ok(dispatched.every(args => !['stop', 'up', 'delete', 'reload'].includes(args[0])))
  } finally {
    if (previous === undefined) delete process.env.XDG_STATE_HOME
    else process.env.XDG_STATE_HOME = previous
    fx.cleanup()
  }
})

test('json object parser handles adjacent command reports', () => {
  assert.deepEqual(parseJsonObjects('x {"a":1}\\n{"b":[2]} tail'), [{ a: 1 }, { b: [2] }])
})

test('165 项删除委托 CLI 逐项核验，保留失败回执且不扫描全局实例', async t => {
  const fx = fixture()
  t.after(fx.cleanup)
  const handler = createInstancesHandler(fx.root)
  const instanceId = 'a'.repeat(32)
  const manifestPath = join(fx.state, 'dsh-dev/running-one/instance.json')
  writeFileSync(manifestPath, JSON.stringify({ ...JSON.parse(readFileSync(manifestPath, 'utf8')), instance_id: instanceId }))
  const items = Array.from({ length: 165 }, (_, index) => ({ operation: 'delete', name: `batch-${String(index).padStart(3, '0')}`, expected_instance_id: instanceId }))
  const result = await handler('batch', { items }, new AbortController().signal)
  assert.equal(result.ok, true)
  assert.equal(result.value.partial_success, true)
  assert.equal(result.value.receipts.length, 165)
  assert.equal(result.value.receipts.filter(item => item.ok).length, 164)
  assert.equal(result.value.receipts[83].ok, false)
  assert.equal(result.value.receipts[164].value.value.home_preserved, true)
  const running = await handler('run', { operation: 'delete', name: 'running-one', expected_instance_id: instanceId }, new AbortController().signal)
  assert.equal(running.value.ok, true, JSON.stringify(running))
  const rejected = await handler('run', { operation: 'delete', name: 'unknown-one', expected_instance_id: instanceId }, new AbortController().signal)
  assert.equal(rejected.value.status, 'unknown')
  assert.match(rejected.value.error.message, /状态无法确认/)
  const calls = readFileSync(join(fx.root, 'packages/runtime/hep-business-runtime/adapter/dsh-dev.calls'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.equal(calls.length, 167)
  assert.ok(calls.every(args => args[0] === 'delete'))
})

test('创建、启动与重启由 CLI 统一访问设置，旧实例保留端口和装载目录', async t => {
  const fx = fixture()
  const previous = process.env.XDG_STATE_HOME
  process.env.XDG_STATE_HOME = fx.state
  t.after(() => { fx.cleanup(); if (previous === undefined) delete process.env.XDG_STATE_HOME; else process.env.XDG_STATE_HOME = previous })
  writeFileSync(join(fx.state, 'dsh-dev/running-one/instance.json'), JSON.stringify({ name: 'running-one', source_id: 'business:real-agent', asset_root: fx.root, port: 3181,
    lan_access: false, unsafe_no_auth: false, skip_testing_notice: false, trusted_host: 'example.local:3181', mounts: { plugin_node_modules: '/opt/shared-dependencies' } }))
  const handler = createInstancesHandler(fx.root)
  for (const operation of ['start', 'restart']) {
    const result = await handler('preview', { name: 'running-one', operation, lan_access: false, unsafe_no_auth: false, skip_testing_notice: false }, new AbortController().signal)
    assert.equal(result.ok, true)
    const args = result.value.plan.args
    for (const flag of ['--lan-access', '--unsafe-no-auth', '--skip-testing-notice']) assert.equal(args.includes(flag), false)
    for (const [flag, value] of [['--port', '3181'], ['--trusted-host', 'example.local:3181'], ['--plugin-node-modules', '/opt/shared-dependencies']]) assert.equal(args[args.indexOf(flag) + 1], value)
    assert.equal(args.includes('--replace'), operation === 'restart')
  }
  const created = await handler('preview', { name: 'new-one', operation: 'create', source: 'business:real-agent' }, new AbortController().signal)
  assert.equal(created.ok, true)
  for (const flag of ['--lan-access', '--unsafe-no-auth', '--skip-testing-notice']) assert.equal(created.value.plan.args.includes(flag), false)
})

test('H07 在原生 Cordis 中按实例读取当前模型服务并执行预览', async t => {
  const { Context } = await import('@deepseek-ai/cordis')
  const instances = await loadInstancesPlugin()
  const { ensurePlatformEnvironment } = await import('../../../../../host/hep-context/contracts/environment.ts')
  const fx = fixture()
  t.after(fx.cleanup)
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const model = { provider: 'deepseek-official', model: 'sample-model' }
  const key = join(fx.root, 'fixture-model-key')
  writeFileSync(key, 'local-test-value', { mode: 0o600 })
  ensurePlatformEnvironment(fx.root, { HEP_LLM_PROVIDER: model.provider, HEP_LLM_MODEL: model.model,
    HEP_LLM_API_KEY_FILE: key, HEP_LLM_API_KEY_PROVIDER: model.provider })
  await ctx.plugin({ name: 'instance-preview-fixture', apply(child) {
    child.provide('platformContext', { dataRoot: fx.root })
    child.provide('platformPersistence', { instances: { list: async () => [], check: async () => {} } })
    child.provide('modelController', { catalog: async () => ({ default: model, routableProviders: [model.provider],
      failures: [], groups: [{ id: model.provider, models: [{ id: model.model }] }] }) })
    child.provide('settingsController', { describe: () => ({ namespaces: [] }) })
    child.provide('credentials', { resolve: async () => undefined })
    child.provide('llm', { listConfigurableProviders: () => [] })
  } })
  await ctx.plugin(instances)
  const request = { operation: 'create', name: 'model-native', source: 'business:real-agent', model_selection: model }
  const signal = AbortSignal.timeout(10000)
  const owner = { principal: { kind: 'owner' }, signal }
  registerAuthenticatedUser(owner, () => 'fixture-owner')
  const result = await ctx.get('platformInstances').request('preview', request, signal, owner)
  assert.equal(result.ok, true, JSON.stringify(result.error))
  assert.deepEqual(result.value.model_selection, model)
  assert.match(result.value.model_policy_hash, /^[0-9a-f]{64}$/)
})

test('实例创建预览固定模型投影，执行前拒绝缺失或过期的摘要', async t => {
  const fx = fixture()
  t.after(fx.cleanup)
  let revision = 'current'
  let credential = 'credential-first'
  const defaultModel = { provider: 'deepseek-official', model: 'deepseek-chat' }
  const provider = async (agentId, selected) => {
    if (selected && (selected.provider !== defaultModel.provider || selected.model !== defaultModel.model)) {
      throw new Error('该业务智能体未标记此模型为可使用')
    }
    return { policy: { agent_id: agentId, allowed: [defaultModel], default: selected ?? defaultModel, revision },
      environment: { DEEPSEEK_API_KEY: credential } }
  }
  const handler = createInstancesHandler(fx.root, provider)
  const signal = new AbortController().signal
  const item = { operation: 'create', name: 'model-new', source: 'business:real-agent', model_selection: defaultModel, expected_source_digest: 'sha256:' + 'a'.repeat(64) }
  const trace = join(fx.root, 'packages/runtime/hep-business-runtime/adapter/model-scratch.calls')
  writeFileSync(trace, '')
  const preview = await handler('preview', item, signal)
  assert.equal(preview.ok, true)
  assert.deepEqual(preview.value.model_selection, defaultModel)
  assert.match(preview.value.model_policy_hash, /^[0-9a-f]{64}$/)
  const callsPath = join(fx.root, 'packages/runtime/hep-business-runtime/adapter/dsh-dev.calls')
  const callsBefore = readFileSync(callsPath, 'utf8')
  const denied = await handler('preview', { ...item, model_selection: { provider: 'openai', model: 'gpt-5' } }, signal)
  assert.equal(denied.ok, false)
  assert.match(denied.error.message, /未标记此模型/)
  assert.equal(readFileSync(callsPath, 'utf8'), callsBefore)
  const withoutHash = await handler('run', item, signal)
  assert.equal(withoutHash.value.ok, false)
  assert.match(withoutHash.value.error.message, /先预览当前模型设置/)
  assert.equal(readFileSync(callsPath, 'utf8'), callsBefore)
  revision = 'changed'
  const stale = await handler('run', { ...item, expected_model_policy_hash: preview.value.model_policy_hash }, signal)
  assert.equal(stale.value.ok, false)
  assert.match(stale.value.error.message, /模型设置或实例默认模型已变化/)
  assert.equal(readFileSync(callsPath, 'utf8'), callsBefore, '模型投影变化后不得派发创建')
  revision = 'current'
  credential = 'credential-changed'
  const changedCredential = await handler('run', { ...item, expected_model_policy_hash: preview.value.model_policy_hash }, signal)
  assert.equal(changedCredential.value.ok, false)
  assert.match(changedCredential.value.error.message, /模型设置或实例默认模型已变化/)
  assert.equal(readFileSync(callsPath, 'utf8'), callsBefore, '同名凭据的值变化后不得派发创建')
  assert.equal(JSON.stringify(changedCredential).includes(credential), false)
  credential = 'credential-first'
  const current = await handler('run', { ...item, expected_model_policy_hash: preview.value.model_policy_hash }, signal)
  assert.equal(current.value.ok, true)
  const calls = readFileSync(callsPath, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.equal(calls.filter(args => args[0] === 'up' && !args.includes('--dry-run')).length, 1)
  const observed = readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.equal(observed.length, calls.filter(args => args.includes('--model-policy')).length)
  for (const { bound, mode, stage } of observed) {
    assert.equal(bound, true)
    assert.equal(mode, 0o600)
    assert.ok(stage.startsWith(join(fx.root, '.tmp/work') + '/'))
    assert.equal(existsSync(stage), false)
  }
})

test('已有实例继续使用登记的默认模型，显式选择只影响该实例操作', async t => {
  const fx = fixture()
  t.after(fx.cleanup)
  const oldModel = { provider: 'deepseek-official', model: 'deepseek-chat' }
  const globalModel = { provider: 'openai', model: 'gpt-5' }
  const manifestPath = join(fx.state, 'dsh-dev/running-one/instance.json')
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  writeFileSync(manifestPath, JSON.stringify({ ...manifest, model_policy: { default: oldModel } }))
  const selections = []
  const provider = async (_agentId, selected) => {
    selections.push(selected)
    const effective = selected ?? globalModel
    return { policy: { agent_id: 'real-agent', allowed: [oldModel, globalModel], default: effective }, environment: {} }
  }
  const handler = createInstancesHandler(fx.root, provider)
  const signal = new AbortController().signal
  const start = await handler('preview', { operation: 'start', name: 'running-one' }, signal)
  assert.equal(start.ok, true, JSON.stringify(start))
  assert.deepEqual(start.value.model_selection, oldModel)
  assert.deepEqual(selections[0], oldModel)
  const started = await handler('run', {
    operation: 'start', name: 'running-one', expected_source_id: 'business:real-agent',
    expected_model_policy_hash: start.value.model_policy_hash,
  }, signal)
  assert.equal(started.value.ok, true, JSON.stringify(started))
  assert.deepEqual(selections[1], oldModel)
  const restart = await handler('preview', { operation: 'restart', name: 'running-one', model_selection: globalModel }, signal)
  assert.equal(restart.ok, true)
  assert.deepEqual(restart.value.model_selection, globalModel)
  assert.deepEqual(selections[2], globalModel)
  const callsPath = join(fx.root, 'packages/runtime/hep-business-runtime/adapter/dsh-dev.calls')
  const upCount = () => readFileSync(callsPath, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    .filter(args => args[0] === 'up' && !args.includes('--dry-run')).length
  const before = upCount()
  writeFileSync(manifestPath, JSON.stringify({ ...manifest, model_policy: { default: globalModel } }))
  const stale = await handler('run', {
    operation: 'restart', name: 'running-one', model_selection: globalModel,
    expected_model_policy_hash: restart.value.model_policy_hash,
  }, signal)
  assert.equal(stale.value.ok, false)
  assert.match(stale.value.error.message, /模型设置或实例默认模型已变化/)
  assert.equal(upCount(), before, '登记的实例默认模型变化后不得按过期预览重启')
})

test('重载沿用业务 Harness 模型绑定，固定业务 Git 提交不混入工作树', async t => {
  const fx = fixture(), previous = process.env.XDG_STATE_HOME
  process.env.XDG_STATE_HOME = fx.state
  t.after(() => { fx.cleanup(); if (previous === undefined) delete process.env.XDG_STATE_HOME; else process.env.XDG_STATE_HOME = previous })
  const candidate = fx.candidate
  const manifestPath = join(fx.state, 'dsh-dev/running-one/instance.json')
  const model = { provider: 'fixture-provider', model: 'fixture-model' }
  const manifest = { ...JSON.parse(readFileSync(manifestPath, 'utf8')), model_policy: { default: model } }
  writeFileSync(manifestPath, JSON.stringify(manifest))
  writeFileSync(join(candidate, 'binding.txt'), '固定角色绑定')
  const paths = []
  const provider = async (_agent, _selected, path) => {
    paths.push(path)
    assert.equal(readFileSync(join(path, 'binding.txt'), 'utf8'), '固定角色绑定')
    return { policy: { default: model }, environment: {} }
  }
  const handler = createInstancesHandler(fx.root, provider), signal = new AbortController().signal
  const request = { operation: 'reload', name: 'running-one' }
  const current = await handler('preview', request, signal)
  assert.equal(current.ok, true, JSON.stringify(current))
  assert.equal(paths[0], candidate)
  fx.git(['add', '.']); fx.git(['commit', '-qm', '固定业务角色绑定'])
  const commit = fx.git(['rev-parse', 'HEAD'])
  writeFileSync(manifestPath, JSON.stringify({ ...manifest, source_id: `business:real-agent@${commit}`, source_ref: `git:${commit}` }))
  writeFileSync(join(candidate, 'binding.txt'), '工作树已修改的角色绑定')
  const fixed = await handler('preview', request, signal)
  assert.equal(fixed.ok, true, JSON.stringify(fixed))
  assert.equal(paths[1], join(fx.root, '.hep/state/artifacts/business-sources', commit, 'real-agent/agents/real-agent'))
  const run = await handler('run', { ...request, expected_model_policy_hash: fixed.value.model_policy_hash,
    expected_asset_digest: fixed.value.plan.current_asset_digest, expected_generation_digest: fixed.value.plan.generation_digest }, signal)
  assert.equal(run.value.ok, true, JSON.stringify(run))
  assert.equal(paths[2], paths[1])
  assert.equal(readFileSync(join(candidate, 'binding.txt'), 'utf8'), '工作树已修改的角色绑定')
})

test('显式同智能体 current/fixed/current 选择重新解析来源，未选择时保留固定版本', async t => {
  const fx = fixture(), previous = process.env.XDG_STATE_HOME
  process.env.XDG_STATE_HOME = fx.state
  t.after(() => { fx.cleanup(); previous === undefined ? delete process.env.XDG_STATE_HOME : process.env.XDG_STATE_HOME = previous })
  const path = join(fx.candidate, 'binding.txt'), manifestPath = join(fx.state, 'dsh-dev/running-one/instance.json')
  fx.git(['tag', 'release/v1'])
  const previousCommit = fx.git(['rev-parse', 'HEAD'])
  writeFileSync(path, 'fixed')
  fx.git(['add', '.']); fx.git(['commit', '-qm', '固定来源验收'])
  const commit = fx.git(['rev-parse', 'HEAD']), model = { provider: 'fixture', model: 'unchanged' }
  fx.git(['tag', 'release/v2'])
  const variantDir = join(fx.candidate, 'variants/VAR-fixture')
  mkdirSync(variantDir, { recursive: true })
  cpSync(join(fx.candidate, 'harness.yaml'), join(variantDir, 'harness.yaml'))
  cpSync(join(fx.candidate, 'dsh-home'), join(variantDir, 'dsh-home'), { recursive: true })
  writeFileSync(join(variantDir, 'binding.txt'), 'variant runtime')
  fx.git(['add', '.']); fx.git(['commit', '-qm', '固定算力变体来源'])
  const variantCommit = fx.git(['rev-parse', 'HEAD']), variantSource = `business:real-agent/variants/VAR-fixture@${variantCommit}`
  writeFileSync(join(variantDir, 'variant.json'), JSON.stringify({ schema_version: 1, id: 'VAR-fixture', agent_id: 'real-agent',
    variant_name: '低算力验收版', compute_tier: 'low', source_commit: variantCommit, parent_commit: commit }))
  fx.git(['add', 'agents/real-agent/variants/VAR-fixture/variant.json']); fx.git(['commit', '-qm', '登记固定算力变体'])
  const manifest = { ...JSON.parse(readFileSync(manifestPath, 'utf8')), agent_id: 'real-agent', model_policy: { default: model },
    source_id: 'business:real-agent', source_ref: `git:${commit}`, home_directory: '/preserved/home',
    harness_runtime: { project_workspace: { path: 'old-workspace' } } }
  writeFileSync(manifestPath, JSON.stringify(manifest))
  writeFileSync(path, 'current dirty worktree')
  const context = new Context()
  t.after(() => context.fiber.dispose())
  context.provide('platformContext', { describe: () => ({ dataRoot: fx.root, programRoot: fx.root }) })
  context.provide('platformAssets', {})
  await context.plugin(await import('@harness-engineering-platform/hep-compute-variants')).await()
  const seen = [], handler = createInstancesHandler(fx.root, async (_id, _selected, candidate) => {
    seen.push({ candidate, value: readFileSync(join(candidate, 'binding.txt'), 'utf8') })
    return { policy: { default: model }, environment: {} }
  }, undefined, undefined, () => context.get('platformInstanceVariantSources')), signal = new AbortController().signal
  const list = await handler('sources', {}, signal)
  const sources = new Map(list.value.sources.map(item => [item.source_id, item.source_ref]))
  assert.equal(sources.has('business:real-agent'), true)
  assert.equal(sources.get('business:real-agent'), undefined)
  assert.equal(sources.get('business:real-agent@release%2Fv1'), `git:${previousCommit}`)
  assert.equal(sources.get('business:real-agent@release%2Fv2'), `git:${commit}`)
  const variant = list.value.sources.find(item => item.source_id === variantSource)
  assert.equal(variant.source_ref, `git:${variantCommit}`)
  assert.equal(variant.variant_name, '低算力验收版')
  assert.equal(variant.selectable, true)
  assert.equal(sources.has(`business:real-agent@${previousCommit}`), false, '未登记为变体的提交不单独列出')
  for (const source of [undefined, 'business:real-agent', `business:real-agent@${commit}`, 'business:real-agent']) {
    const result = await handler('preview', { operation: 'restart', name: 'running-one', ...(source === undefined ? {} : { source }) }, signal)
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(seen.at(-1).value, source === undefined || source.includes('@') ? 'fixed' : 'current dirty worktree')
    assert.equal(result.value.plan.args.includes('--source-ref'), source === undefined)
    assert.equal(result.value.plan.args[result.value.plan.args.indexOf('--port') + 1], '3181')
    assert.deepEqual(result.value.model_selection, model)
  }
  assert.deepEqual(JSON.parse(readFileSync(manifestPath, 'utf8')), manifest, '预览不改登记、HOME或模型')
  const invalid = await handler('preview', { operation: 'restart', name: 'running-one', source: 'business:other-agent' }, signal)
  assert.equal(invalid.ok, false)
  const blank = await handler('preview', { operation: 'restart', name: 'running-one', source: '' }, signal)
  assert.equal(blank.ok, false, '空来源不能隐式切换当前工作树')
  const registeredVariant = { ...manifest, source_id: variantSource, source_ref: `git:${variantCommit}` }
  writeFileSync(manifestPath, JSON.stringify(registeredVariant))
  writeFileSync(join(variantDir, 'binding.txt'), 'dirty variant working tree')
  const reload = await handler('preview', { operation: 'reload', name: 'running-one' }, signal)
  assert.equal(reload.ok, true, JSON.stringify(reload))
  assert.equal(seen.at(-1).value, 'variant runtime')
  const restart = await handler('preview', { operation: 'restart', name: 'running-one' }, signal)
  assert.equal(restart.ok, true, JSON.stringify(restart))
  assert.equal(restart.value.plan.args[restart.value.plan.args.indexOf('--source') + 1], variantSource)
  assert.equal(seen.at(-1).value, 'variant runtime')
  const parent = { operation: 'restart', name: 'running-one', source: `business:real-agent@${commit}` }
  assert.equal((await handler('preview', parent, signal)).ok, false, '回退需要核对原变体身份')
  assert.equal((await handler('preview', { ...parent, expected_source_id: parent.source }, signal)).ok, false, '过期原来源不能切换')
  const rollback = await handler('preview', { ...parent, expected_source_id: variantSource }, signal)
  assert.equal(rollback.ok, true, JSON.stringify(rollback))
  assert.equal(seen.at(-1).value, 'fixed')
  assert.equal(rollback.value.plan.args[rollback.value.plan.args.indexOf('--expected-source-switch-from') + 1], variantSource)
  writeFileSync(manifestPath, JSON.stringify({ ...registeredVariant, source_ref: `git:${commit}` }))
  assert.equal((await handler('preview', { operation: 'reload', name: 'running-one' }, signal)).ok, false)
})

test('已有tag移动或删除后未选择来源仍沿登记提交，显式同名tag按最新选择解析', async t => {
  const fx = fixture(), previous = process.env.XDG_STATE_HOME
  process.env.XDG_STATE_HOME = fx.state
  t.after(() => { fx.cleanup(); previous === undefined ? delete process.env.XDG_STATE_HOME : process.env.XDG_STATE_HOME = previous })
  const path = join(fx.candidate, 'binding.txt'), manifestPath = join(fx.state, 'dsh-dev/running-one/instance.json')
  writeFileSync(path, 'registered A'); fx.git(['add', '.']); fx.git(['commit', '-qm', 'tag来源A'])
  const commit = fx.git(['rev-parse', 'HEAD']); fx.git(['tag', 'v1'])
  const model = { provider: 'fixture', model: 'same' }, manifest = { ...JSON.parse(readFileSync(manifestPath)),
    agent_id: 'real-agent', model_policy: { default: model }, source_id: 'business:real-agent@v1', source_ref: `git:${commit}` }
  writeFileSync(manifestPath, JSON.stringify(manifest))
  writeFileSync(path, 'moved tag B'); fx.git(['add', '.']); fx.git(['commit', '-qm', 'tag来源B']); fx.git(['tag', '-f', 'v1'])
  const seen = [], handler = createInstancesHandler(fx.root, async (_id, _selected, candidate) => {
    seen.push(readFileSync(join(candidate, 'binding.txt'), 'utf8'))
    return { policy: { default: model }, environment: {} }
  }), signal = new AbortController().signal
  const request = { operation: 'restart', name: 'running-one' }
  for (const source of [undefined, 'business:real-agent@v1']) {
    const result = await handler('preview', { ...request, ...(source ? { source } : {}) }, signal)
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(seen.at(-1), source ? 'moved tag B' : 'registered A')
  }
  fx.git(['tag', '-d', 'v1'])
  assert.equal((await handler('preview', request, signal)).ok, true)
  assert.equal(seen.at(-1), 'registered A')
  assert.deepEqual(JSON.parse(readFileSync(manifestPath)), manifest)
})

test('已核验装载快照后来源变化返回待重载，保留实际成功回执', async t => {
  const fx = fixture(), previous = process.env.XDG_STATE_HOME
  process.env.XDG_STATE_HOME = fx.state
  t.after(() => { fx.cleanup(); previous === undefined ? delete process.env.XDG_STATE_HOME : process.env.XDG_STATE_HOME = previous })
  const handler = createInstancesHandler(fx.root), signal = new AbortController().signal
  const request = { operation: 'reload', name: 'running-one' }, preview = await handler('preview', request, signal)
  writeFileSync(join(fx.root, 'packages/runtime/hep-business-runtime/adapter/source-changed-after-load'), 'source changed after verified load')
  const result = await handler('run', { ...request, expected_asset_digest: preview.value.plan.current_asset_digest,
    expected_generation_digest: preview.value.plan.generation_digest }, signal)
  assert.equal(result.value.ok, true, JSON.stringify(result))
  const status = result.value.value.value.asset_status
  assert.equal(status.status, 'pending_reload')
  assert.notEqual(status.current_digest, status.loaded.digest)
  assert.equal(status.loaded.verification, 'runtime-observer')
})

test('历史实例未记录默认模型时必须显式选择，不能套用新的统一默认', async t => {
  const fx = fixture()
  const previous = process.env.XDG_STATE_HOME
  process.env.XDG_STATE_HOME = fx.state
  t.after(() => { fx.cleanup(); if (previous === undefined) delete process.env.XDG_STATE_HOME; else process.env.XDG_STATE_HOME = previous })
  const unified = { provider: 'deepseek-official', model: 'deepseek-chat' }
  const selected = { provider: 'openai', model: 'gpt-5' }
  const provider = async (agentId, requested) => ({
    policy: { agent_id: agentId, allowed: [unified, selected], default: requested ?? unified }, environment: {},
  })
  const handler = createInstancesHandler(fx.root, provider)
  const signal = new AbortController().signal
  const request = { operation: 'start', name: 'running-one' }
  const preview = await handler('preview', request, signal)
  assert.equal(preview.ok, false)
  assert.match(preview.error.message, /未记录默认模型/)
  const callsPath = join(fx.root, 'packages/runtime/hep-business-runtime/adapter/dsh-dev.calls')
  assert.throws(() => readFileSync(callsPath), /ENOENT/)
  const explicit = await handler('preview', { ...request, model_selection: selected }, signal)
  assert.equal(explicit.ok, true)
  assert.deepEqual(explicit.value.model_selection, selected)
  const run = await handler('run', { ...request, model_selection: selected,
    expected_model_policy_hash: explicit.value.model_policy_hash }, signal)
  assert.equal(run.value.ok, true)
})

for (const identity_mode of ['development', 'published']) test(`原则：业务控制关闭时无需登录的 ${identity_mode} 实例仍可创建并更新来源`, async t => {
  const fx = fixture(), previous = process.env.XDG_STATE_HOME
  process.env.XDG_STATE_HOME = fx.state
  t.after(() => { fx.cleanup(); if (previous === undefined) delete process.env.XDG_STATE_HOME; else process.env.XDG_STATE_HOME = previous })
  const file = join(fx.root, 'config/business-access.json')
  const access = JSON.parse(readFileSync(file, 'utf8'))
  access.enabled = false
  writeFileSync(file, JSON.stringify(access))
  const handler = createInstancesHandler(fx.root), signal = new AbortController().signal
  const item = { operation: 'create', name: 'new-business', source: 'business:real-agent', access_mode: 'anonymous', identity_mode }
  const preview = await handler('preview', item, signal)
  assert.equal(preview.ok, true)
  const created = await handler('run', { ...item, expected_source_digest: preview.value.plan.business_control.source_digest }, signal)
  assert.equal(created.value.ok, true, JSON.stringify(created))
  writeFileSync(join(fx.root, 'packages/runtime/hep-business-runtime/adapter/next-source-digest'), 'changed')
  const restart = { operation: 'restart', name: item.name }
  const updated = await handler('preview', restart, signal)
  const restarted = await handler('run', { ...restart, expected_source_digest: updated.value.plan.business_control.source_digest }, signal)
  assert.equal(restarted.value.ok, true, JSON.stringify(restarted))
  const registered = JSON.parse(readFileSync(file, 'utf8')).gateway.instances[0]
  assert.equal(registered.accessMode, 'anonymous')
  assert.equal(registered.identityMode, identity_mode)
  assert.equal(registered.sourceDigest, 'sha256:' + 'c'.repeat(64))
})

test('新建需要登录的实例拒绝关闭、缺失或不完整的网关，省略参数与批量操作都不能降级直连', async t => {
  const fx = fixture()
  t.after(fx.cleanup)
  const handler = createInstancesHandler(fx.root)
  const signal = new AbortController().signal
  const file = join(fx.root, 'config/business-access.json')
  const original = JSON.parse(readFileSync(file, 'utf8'))
  const item = { operation: 'create', name: 'no-fallback', source: 'business:real-agent', access_mode: 'authenticated' }
  const falsePreview = await handler('preview', { ...item, business_control: false }, signal)
  assert.equal(falsePreview.ok, false)
  assert.match(falsePreview.error.message, /必须经过统一网关/)
  for (const access of [{ ...original, enabled: false }, { schemaVersion: 1, enabled: true, agents: [] },
    { ...original, gateway: { instances: [] } }]) {
    writeFileSync(file, JSON.stringify(access))
    for (const business of [{}, { business_control: true }]) {
      const preview = await handler('preview', { ...item, ...business }, signal)
      assert.equal(preview.ok, false)
      const run = await handler('run', { ...item, ...business }, signal)
      assert.equal(run.value.ok, false)
    }
    const batch = await handler('batch', { items: [item, { ...item, name: 'no-fallback-false', business_control: false }] }, signal)
    assert.equal(batch.ok, true)
    assert.equal(batch.value.receipts.every(result => result.ok === false), true)
    assert.equal(readFileSync(file, 'utf8'), JSON.stringify(access))
  }
  assert.throws(() => readFileSync(join(fx.root, 'packages/runtime/hep-business-runtime/adapter/dsh-dev.calls')), /ENOENT/)
})
