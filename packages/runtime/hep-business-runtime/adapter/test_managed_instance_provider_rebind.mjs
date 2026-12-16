import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { sdkOperationSettled, sdkProviderBindingStatus } from '../../../host/hep-instances/contracts/sdk-control-receipt.ts'
import { workspaceLocalPath } from '../../../host/hep-context/contracts/paths.ts'
import { runProviderRebindTransaction } from './managed-instance-provider-rebind.mts'
import { runSdkProviderRebind } from './managed-sdk-provider-rebind.mts'
import { switchHomeSnapshot, verifySwitchHome } from './managed-instance-switch-runtime.mts'
import { buildNativeRuntimeFixture } from './fixtures/business-startup.mjs'

const name = 'zz-test-rebind', image = 'sha256:' + 'a'.repeat(64)
const bindings = { riskAssessment: 'mock-risk' }, configDigest = 'fixture-config'
const starting = { compose: 'first compose\n', patch: '# 原配置\n' }
const next = { compose: 'next compose\n', patch: 'next patch\n' }
const home = { uid: 1000, gid: 1000, mode: 0o755, path: '/fixture/home' }
const observed = { id: 'b'.repeat(64), image, running: true, startedAt: '2026-12-08T00:00:00Z' }

function fixture(t) {
  const dataRoot = mkdtempSync(join(tmpdir(), 'zz-test-provider-rebind-'))
  t.after(() => rmSync(dataRoot, { recursive: true, force: true }))
  const directory = join(dataRoot, name)
  mkdirSync(directory)
  writeFileSync(join(dataRoot, 'workspace.json'), '{"schemaVersion":1,"id":"workspace-fixture"}')
  const file = join(directory, 'compose.yaml'), patch = join(directory, 'business.patch.yml')
  const rollback = join(directory, '.provider-rebind-rollback.json')
  const state = join(directory, 'provider-rebind.json')
  const manifest = { name, profile: 'web', source_id: 'business:fixture', instance_id: 'steady', workspace_id: 'workspace-fixture', asset_root: dataRoot,
    agent_id: 'fixture', port: 19382, status: 'running', route_ready: true, image_id: image, business_control: {
      runtime_generation: 'original', source_digest: 'sha256:source', access_mode: 'anonymous', identity_mode: 'development',
    } }
  const target = { name, directory, file, project: name, dataRoot, legacyRoots: [], manifest }
  const writeFiles = ({ compose, patch: body }) => { writeFileSync(file, compose); writeFileSync(patch, body) }
  const readFiles = () => ({ compose: readFileSync(file, 'utf8'), patch: readFileSync(patch, 'utf8') })
  const receipt = () => JSON.parse(readFileSync(state, 'utf8'))
  const calls = [], rejected = new Set()
  writeFiles(starting)
  const services = {
    async observe() { return observed },
    checkImage(id) { assert.equal(id, image) },
    async checkIdle() {},
    async snapshotHome() { return home },
    render(original, generation, pendingBindings) {
      assert.equal(original.compose, starting.compose)
      assert.match(generation, /^[a-f0-9]{32}$/)
      assert.deepEqual(pendingBindings, bindings)
      return { ...next, previousRevision: 'original', providerConfigSha256: 'sha256:provider', configurationDigest: configDigest }
    },
    async boot(value, artifacts, revision, originalHome) {
      assert.equal(value.image_id, image)
      assert.deepEqual(originalHome, home)
      assert.deepEqual(JSON.parse(readFileSync(rollback, 'utf8')).artifacts, starting)
      calls.push(['hide', revision])
      writeFiles(artifacts)
      calls.push(['verify', revision])
      if (rejected.has(revision === 'original' ? 'original' : 'updated')) throw Error('fixture rejected Runtime')
      calls.push(['publish', revision])
      return { gatewayStatus: 200, assetDigest: 'sha256:assets' }
    },
  }
  const run = (request, signal = new AbortController().signal) => runProviderRebindTransaction(target, request, services, signal)
  const preview = () => run({ kind: 'preview', bindings })
  const apply = expected => run({ kind: 'apply', bindings, expected })
  return { target, file, patch, state, rollback, calls, rejected, apply, preview, receipt, readFiles, run, services }
}

test('SDK 改绑状态仅核对当前完成握手的私有宿主回执', t => {
  const { target: { dataRoot } } = fixture(t)
  const revision = 'sha256:' + 'a'.repeat(64), sourceDigest = 'sha256:' + 'b'.repeat(64)
  const providerBindings = { authentication: 'fixture-auth', identityTrust: 'fixture-trust' }
  const manifest = { name, profile: 'sdk', agent_id: 'fixture', workspace_id: 'workspace-fixture', instance_id: 'fixture-id', source_id: 'business:fixture',
    source_ref: 'git:' + 'e'.repeat(40), sdk_operation_id: 'first-op', business_control: {
      runtime_generation: 'first-op', access_mode: 'authenticated', identity_mode: 'published', sdk_machine_subject_id: 'fixture-machine',
      source_digest: sourceDigest, sdk_provider_binding_revision: revision, provider_bindings: providerBindings,
    } }
  const directory = workspaceLocalPath(dataRoot, 'sdk-operations', 'first-op')
  mkdirSync(directory, { recursive: true })
  const file = join(directory, 'control-ack.json')
  const receipt = { acknowledged: true, promptAllowed: false, bindingDigest: 'sha256:' + 'c'.repeat(64), scope: {
    instanceId: name, agentId: manifest.agent_id, workspaceId: manifest.workspace_id, runtimeInstanceId: manifest.instance_id,
    runtimeGeneration: 'first-op', operationId: 'first-op', sourceRef: manifest.source_ref, sourceDigest, providerBindingRevision: revision,
  } }
  const current = () => sdkProviderBindingStatus(dataRoot, manifest)
  writeFileSync(file, JSON.stringify(receipt), { mode: 0o600 })
  assert.deepEqual(current(), { bindings: providerBindings, configuration_revision: revision, status: 'acknowledged', operation_id: 'first-op' })
  const operationFile = join(directory, 'operation.json')
  const operation = { id: 'first-op', workspace_id: manifest.workspace_id, instance_id: name, source: manifest.source_id }
  writeFileSync(operationFile, JSON.stringify({ ...operation, status: 'unknown' }), { mode: 0o600 })
  assert.equal(sdkOperationSettled(dataRoot, manifest), false)
  writeFileSync(operationFile, JSON.stringify({ ...operation, status: 'failed' }))
  assert.equal(sdkOperationSettled(dataRoot, manifest), true)
  chmodSync(file, 0o644)
  assert.equal(current().status, 'pending')
  chmodSync(file, 0o600)
  manifest.business_control.sdk_provider_binding_revision = 'sha256:' + 'd'.repeat(64)
  assert.equal(current().status, 'pending')
  manifest.business_control.sdk_provider_binding_revision = revision
  delete manifest.sdk_operation_id
  delete manifest.business_control.runtime_generation
  assert.equal(current().status, 'pending')
})

test('SDK 已登记发布组时不能通过改绑移除防护策略', async t => {
  const f = fixture(t)
  const providerBindings = { authentication: 'fixture-auth', identityTrust: 'fixture-trust', accessAuthorization: 'fixture-policy' }
  const revision = 'sha256:' + 'a'.repeat(64)
  const target = { ...f.target, manifest: { ...f.target.manifest, profile: 'sdk', status: 'stopped',
    business_control: { access_mode: 'authenticated', identity_mode: 'published', sdk_machine_subject_id: 'fixture-machine',
      sdk_provider_binding_revision: revision, native_mcp_group_ids: ['inventory'], provider_bindings: providerBindings } } }
  const registry = { replaceSdk() { assert.fail('非法改绑不可覆盖登记') } }
  await assert.rejects(runSdkProviderRebind(target, registry, { kind: 'preview', sdkRevision: revision,
    bindings: { ...providerBindings, accessAuthorization: null } }, new AbortController().signal), /发布组需要绑定防护策略/)
  assert.deepEqual(target.manifest.business_control.provider_bindings, providerBindings)
  assert.deepEqual(target.manifest.business_control.native_mcp_group_ids, ['inventory'])
})

test('provider-rebind 预览保持旧摘要协议，拒绝过期确认且不写盘', async t => {
  const f = fixture(t), preview = await f.preview()
  const expected = 'sha256:' + createHash('sha256').update(
    '[{"agent_id": "fixture", "asset_root": ' + JSON.stringify(f.target.dataRoot) + ', "business_control": {"access_mode": "anonymous", "identity_mode": "development", "runtime_generation": "original", "source_digest": "sha256:source"}, "image_id": "' +
    image + '", "instance_id": "steady", "name": "zz-test-rebind", "port": 19382, "profile": "web", "route_ready": true, "source_id": "business:fixture", "status": "running", "workspace_id": "workspace-fixture"}, {"id": "' +
    observed.id + '", "running": true, "started_at": "2026-12-08T00:00:00Z"}, {"riskAssessment": "mock-risk"}, "fixture-config", {"compose": "first compose\\n", "patch": "# \\u539f\\u914d\\u7f6e\\n"}]',
  ).digest('hex')
  assert.equal(preview.digest, expected)
  assert.equal(preview.status, 'preview')
  assert.deepEqual(f.readFiles(), starting)
  assert.equal(existsSync(f.state), false)
  writeFileSync(f.patch, starting.patch.replaceAll('\n', '\r\n'))
  assert.equal((await f.preview()).digest, preview.digest)
  await assert.rejects(f.apply('sha256:' + '0'.repeat(64)), /预览已失效/)
  assert.deepEqual(f.calls, [])
  assert.equal(existsSync(f.rollback), false)
})

for (const scenario of ['success', 'rollback', 'recover']) {
  test(`provider-rebind 复启事务 ${scenario}`, async t => {
    const f = fixture(t), { digest } = await f.preview()
    if (scenario !== 'success') f.rejected.add('updated')
    if (scenario === 'recover') f.rejected.add('original')
    if (scenario === 'success') assert.equal((await f.apply(digest)).status, 'updated')
    else await assert.rejects(f.apply(digest), /provider_binding_(rolled_back|recovery_required)/)

    const revision = f.calls[0][1]
    assert.deepEqual(f.calls.slice(0, 2), [['hide', revision], ['verify', revision]])
    if (scenario === 'recover') {
      assert.equal(f.receipt().status, 'recovery_required')
      assert.equal(existsSync(f.rollback), true)
      await assert.rejects(f.preview(), /provider_binding_recovery_required/)
      f.rejected.clear()
      assert.equal((await f.run({ kind: 'recover' })).status, 'rolled_back')
    }
    const current = f.receipt()
    assert.equal(current.status, scenario === 'success' ? 'updated' : 'rolled_back')
    assert.equal(current.revision, scenario === 'success' ? revision : 'original')
    assert.deepEqual(f.calls.at(-1), ['publish', current.revision])
    assert.equal(current.assetDigest, 'sha256:assets')
    assert.deepEqual(f.readFiles(), scenario === 'success' ? next : starting)
    assert.equal(existsSync(f.rollback), false)
  })
}

test('provider-rebind 无变化和损坏状态拒绝时不重建', async t => {
  const f = fixture(t)
  f.target.manifest.business_control.provider_bindings = bindings
  f.target.manifest.business_control.provider_config_sha256 = 'sha256:provider'
  const { digest } = await f.preview()
  assert.equal((await f.apply(digest)).status, 'unchanged')
  assert.deepEqual(f.calls, [])
  rmSync(f.patch)
  symlinkSync(f.file, f.patch)
  await assert.rejects(f.preview(), /必须是普通文件/)
  assert.equal(existsSync(f.state), false)
})

test('provider-rebind 等待原生会话时 Compose 草稿改变则保留现场', async t => {
  const f = fixture(t)
  const { digest } = await f.preview()
  f.services.checkIdle = async () => { writeFileSync(f.patch, '用户更新\n') }
  await assert.rejects(f.apply(digest), /启动文件已变化/)
  assert.equal(readFileSync(f.patch, 'utf8'), '用户更新\n')
  assert.deepEqual(f.calls, [])
  assert.equal(existsSync(f.rollback), false)
})

test('实例换代保留原生可写 HOME，只核对挂载身份、属主及权限', t => {
  const { target } = fixture(t), path = join(target.directory, 'dsh-home')
  mkdirSync(path, { mode: 0o700 })
  const manifest = { ...target.manifest, home_directory: path }
  const container = { mounts: [{ Destination: '/var/lib/dsh', Source: path }] }
  const before = switchHomeSnapshot(manifest, container)
  assert.deepEqual(Object.keys(before).sort(), ['gid', 'mode', 'path', 'uid'])
  const file = join(path, '原生会话.json')
  writeFileSync(file, '{"event":"原生追加记录"}\n')
  assert.equal(verifySwitchHome(manifest, before, container).retention, 'same-home-binding')
  assert.match(readFileSync(file, 'utf8'), /原生追加记录/)
  assert.throws(() => verifySwitchHome(manifest, { ...before, uid: before.uid + 1 }, container), /HOME/)
  const elsewhere = join(target.directory, 'another-home')
  mkdirSync(elsewhere)
  assert.throws(() => verifySwitchHome({ ...manifest, home_directory: elsewhere }, before, container), /HOME/)
  chmodSync(path, 0o750)
  assert.throws(() => verifySwitchHome(manifest, before, container), /HOME/)
})

test('公开 provider-rebind 入口无需通用 Python，拒绝重复键及不明确模式', () => {
  const entry = fileURLToPath(new URL('../../../tooling/hep-deploy/platform-support/hep', import.meta.url))
  const env = { ...process.env, HEP_PYTHON: '/must-not-execute/python', HARNESS_PYTHON: '/must-not-execute/python' }
  for (const args of [['--help'], ['--repo=/unused-data', '--help']]) {
    const commandArgs = args[0].startsWith('--repo') ? [args[0], 'provider-rebind', ...args.slice(1)] : ['provider-rebind', ...args]
    const result = spawnSync(entry, ['instance', ...commandArgs], { env, encoding: 'utf8', timeout: 15_000 })
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /provider-rebind/)
  }
  const duplicate = spawnSync(entry, ['instance', 'provider-rebind', name, '--preview', '--bindings', '{"riskAssessment":"one","riskAssessment":"two"}'], { env, encoding: 'utf8', timeout: 15_000 })
  assert.equal(duplicate.status, 2, duplicate.stderr)
  assert.match(duplicate.stderr, /duplicate key/)
})

test('公开 provider-rebind 使用当前 PostgreSQL 登记与实际启动合同产生只读预览', t => {
  const f = fixture(t), { dataRoot, directory, manifest } = f.target
  const program = join(dataRoot, 'service'), pluginRoot = join(dataRoot, 'plugin')
  const calls = join(dataRoot, 'postgres-calls')
  const config = join(dataRoot, 'config')
  buildNativeRuntimeFixture(pluginRoot)
  mkdirSync(config)
  writeFileSync(join(config, 'business-access.json'), JSON.stringify({
    schemaVersion: 1, enabled: true, assetRoot: dataRoot, pluginRoot, coordinatorOrigin: 'http://host.docker.internal:53190',
  }))
  writeFileSync(f.file, JSON.stringify({ services: { dsh: { volumes: [{ target: '/opt/harness-business/business.patch.yml' }] } } }))
  writeFileSync(f.patch, JSON.stringify([{ insert: [{
    id: 'hep-business-runtime', config: { binding: { agentId: manifest.agent_id, instanceId: name, workspaceId: manifest.workspace_id,
      runtimeGeneration: manifest.business_control.runtime_generation, sourceDigest: manifest.business_control.source_digest } },
  }] }]))
  mkdirSync(join(program, 'packages/tooling/hep-deploy/platform-support/store'), { recursive: true })
  mkdirSync(join(program, 'config'))
  writeFileSync(join(program, '.hep/state/config/hep-platform.env'), '')
  writeFileSync(join(program, 'packages/tooling/hep-deploy/platform-support/store/instance-io-cli.mts'), `import { appendFileSync } from 'node:fs'
const [action, program, root, instance] = process.argv.slice(2)
if (program !== ${JSON.stringify(program)} || root !== ${JSON.stringify(dataRoot)}) process.exit(80)
appendFileSync(${JSON.stringify(calls)}, action + '\\n')
if (action === 'authority') console.log('{"enabled":true}')
else if (action === 'read' && instance === ${JSON.stringify(name)}) console.log(${JSON.stringify(JSON.stringify(manifest))})
else process.exit(81)
`)
  writeFileSync(join(dataRoot, 'docker'), `#!${process.execPath}
const args = process.argv.slice(2)
if (args[0] === 'ps') console.log(${JSON.stringify(JSON.stringify({
    ID: observed.id, ConfigFiles: f.file, WorkingDir: directory,
  }))})
else if (args[0] === 'inspect' && args[1] === ${JSON.stringify(observed.id)}) console.log(${JSON.stringify(JSON.stringify([{
    Id: observed.id, Image: image, State: { Running: true, StartedAt: observed.startedAt },
  }]))})
else process.exit(82)
`, { mode: 0o700 })

  const entry = fileURLToPath(new URL('../../../tooling/hep-deploy/platform-support/hep', import.meta.url))
  const env = { ...process.env, PATH: dataRoot + ':' + process.env.PATH, HEP_NODE: process.execPath,
    HOME: dataRoot, HARNESS_PLATFORM_SERVICE_ROOT: program, HARNESS_INSTANCE_STATE_ROOT: dataRoot,
    HEP_TEST_INSTANCE_REGISTRY: '', HEP_PYTHON: '/must-not-execute/python', HARNESS_PYTHON: '/must-not-execute/python' }
  const result = spawnSync(entry, ['instance', '--repo', dataRoot, 'provider-rebind', name, '--preview', '--bindings', '{}'],
    { env, encoding: 'utf8', timeout: 15_000 })
  assert.equal(result.status, 0, result.stderr)
  const value = JSON.parse(result.stdout)
  assert.equal(value.status, 'preview')
  assert.equal(value.previousRevision, 'original')
  assert.match(value.digest, /^sha256:[a-f0-9]{64}$/)
  assert.deepEqual(new Set(readFileSync(calls, 'utf8').trim().split('\n')), new Set(['authority', 'read']))
  assert.equal(existsSync(f.state), false)
})
