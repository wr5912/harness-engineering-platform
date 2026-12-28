import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { isolatedWorkspace, overrideProgramRoot } from '../../../../../../tests/support/testkit.mts'
import { deleteBusinessInstance, preflightGatewayRegistration, updateGatewayRegistration } from '@harness-engineering-platform/hep-instances/gateway-registration'

for (const accessMode of ['anonymous', 'authenticated']) for (const identityMode of ['development', 'published']) test(`CLI 与平台更新${accessMode}/${identityMode}同Agent版本，保留其它实例与访问方式`, async t => {
  const { data: root, program } = isolatedWorkspace(t, 'business-registration-')
  const state = join(root, '.hep/state/instances')
  // CLI 使用源码依赖装载，登记和平台写入使用本次夹具的程序与数据根。
  const cliEnv = { ...process.env, HEP_ROOT: program, HARNESS_PLATFORM_SERVICE_ROOT: program, HARNESS_INSTANCE_STATE_ROOT: state }
  t.after(overrideProgramRoot(program))
  const digest = 'sha256:' + 'a'.repeat(64), next = 'sha256:' + 'b'.repeat(64)
  const registration = { agentId: 'example', instanceId: 'probe', sourceId: 'business:example@' + 'a'.repeat(40),
    sourceDigest: digest, accessMode, identityMode }
  const config = { schemaVersion: 1, enabled: accessMode === 'authenticated', gateway: { host: '127.0.0.1', port: 53105,
    publicOrigin: 'http://business.example:53105', instances: [{ ...registration, instanceId: 'other' }] } }
  const directory = join(state, 'probe'), access = join(root, 'config/business-access.json')
  mkdirSync(directory, { recursive: true }); mkdirSync(join(root, 'config'))
  writeFileSync(join(root, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: 'workspace-fixture' }))
  writeFileSync(access, JSON.stringify(config))
  const manifest = { workspace_id: 'workspace-fixture', asset_root: root, agent_id: 'example', source_id: registration.sourceId,
    web_base_path: '/agents/example/instances/probe/', business_control: { runtime_generation: 'generation-fixture',
      source_digest: digest, identity_mode: identityMode, access_mode: accessMode, origin: 'http://127.0.0.1:18500' } }
  const save = () => writeFileSync(join(directory, 'instance.json'), JSON.stringify(manifest))
  save()
  const entry = fileURLToPath(new URL('../../../../../runtime/hep-business-runtime/adapter/business.ts', import.meta.url))
  const cli = (...args) => JSON.parse(execFileSync(process.execPath, ['--experimental-strip-types',
    entry, '--register', root, 'probe', ...args], { cwd: new URL('../../', import.meta.url), env: cliEnv, encoding: 'utf8' }))
  await preflightGatewayRegistration(root, registration)
  assert.equal(cli().url, 'http://business.example:53105/agents/example/instances/probe/')
  await updateGatewayRegistration(root, registration)
  const current = { ...registration, sourceId: 'business:example', sourceDigest: next }
  await preflightGatewayRegistration(root, current, false, digest)
  await assert.rejects(preflightGatewayRegistration(root, current, false, 'stale'), /拒绝覆盖/)
  await assert.rejects(preflightGatewayRegistration(root, { ...current, sourceId: 'business:other-agent' }, false, digest), /拒绝覆盖/)
  await assert.rejects(preflightGatewayRegistration(root, { ...current, agentId: 'other-agent', sourceId: 'business:other-agent' }, false, digest), /拒绝覆盖/)
  await assert.rejects(preflightGatewayRegistration(root, { ...current, accessMode: accessMode === 'anonymous' ? 'authenticated' : 'anonymous' }, false, digest), /拒绝覆盖/)
  manifest.source_id = current.sourceId; manifest.business_control.source_digest = next; save()
  assert.equal(cli(digest).url, 'http://business.example:53105/agents/example/instances/probe/')
  await updateGatewayRegistration(root, current, false, digest)
  const rows = JSON.parse(readFileSync(access, 'utf8')).gateway.instances
  assert.equal(rows.length, 2)
  assert.equal(rows.find(row => row.instanceId === 'probe').sourceDigest, next)
  assert.equal(rows.find(row => row.instanceId === 'probe').sourceId, current.sourceId)
  assert.equal(rows.find(row => row.instanceId === 'probe').accessMode, accessMode)
  assert.equal(rows.find(row => row.instanceId === 'probe').identityMode, identityMode)
  assert.equal(rows.find(row => row.instanceId === 'other').sourceDigest, digest)
  await assert.rejects(preflightGatewayRegistration(root, { ...registration, sourceDigest: 'unrelated' }), /拒绝覆盖/)
  await assert.rejects(preflightGatewayRegistration(root, { ...registration, sourceDigest: next, identityMode: identityMode === 'development' ? 'published' : 'development' }), /拒绝覆盖/)
})

test('注销前复核来源，重复注销不会重建登记或影响其他实例', async t => {
  const { data: root, program } = isolatedWorkspace(t, 'business-delete-')
  t.after(overrideProgramRoot(program))
  const directory = join(root, '.hep/state/instances/probe'), access = join(root, 'config/business-access.json')
  const digest = 'sha256:' + 'a'.repeat(64)
  const registration = { agentId: 'example', instanceId: 'probe', sourceId: 'business:example', sourceDigest: digest }
  mkdirSync(directory, { recursive: true }); mkdirSync(join(root, 'config'))
  const instance = join(directory, 'instance.json')
  const initial = JSON.stringify({ agent_id: 'example', source_id: registration.sourceId, business_control: { source_digest: digest } })
  writeFileSync(instance, initial)
  writeFileSync(join(directory, 'home-marker'), 'retained')
  writeFileSync(access, JSON.stringify({ schemaVersion: 1, enabled: false, gateway: { instances: [registration, { ...registration, instanceId: 'other' }] } }))
  let count = 0
  const operation = {
    apply: async () => { count++; rmSync(instance, { force: true }); return { deleted: true } },
    restore: () => writeFileSync(instance, initial, { flag: 'wx' }),
  }
  await assert.rejects(deleteBusinessInstance(root, { ...registration, sourceId: 'business:foreign' }, operation), /拒绝覆盖/)
  assert.equal(count, 0)
  for (let attempt = 0; attempt < 2; attempt += 1) assert.equal((await deleteBusinessInstance(root, registration, operation)).deleted, true)
  assert.equal(readFileSync(join(directory, 'home-marker'), 'utf8'), 'retained')
  assert.deepEqual(JSON.parse(readFileSync(access, 'utf8')).gateway.instances.map(row => row.instanceId), ['other'])
})

test('无返回值的删除操作完成后，网关写入失败仍恢复原登记', async t => {
  const { data: root, program } = isolatedWorkspace(t, 'business-delete-restore-')
  t.after(overrideProgramRoot(program))
  const input = { agentId: 'example', instanceId: 'probe', sourceId: 'business:example', sourceDigest: 'sha256:' + 'a'.repeat(64) }
  const access = join(root, 'config/business-access.json'), registration = join(root, 'original-registration')
  mkdirSync(join(root, 'config'))
  writeFileSync(access, JSON.stringify({ schemaVersion: 1, enabled: false, gateway: { instances: [input] } }))
  writeFileSync(registration, 'original')
  await assert.rejects(deleteBusinessInstance(root, input, {
    apply: async () => {
      rmSync(registration)
      renameSync(access, access + '.saved')
      mkdirSync(access)
    },
    restore: () => writeFileSync(registration, 'original', { flag: 'wx' }),
  }), /实例登记已保留.*重试删除/)
  assert.equal(readFileSync(registration, 'utf8'), 'original')
})
