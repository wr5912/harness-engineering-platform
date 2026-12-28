import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { preflightGatewayRegistration, updateGatewayRegistration } from '../src/business-control/registration.ts'

for (const accessMode of ['anonymous', 'authenticated']) for (const identityMode of ['development', 'published']) test(`CLI 与平台更新${accessMode}/${identityMode}同Agent版本，保留其它实例与访问方式`, async t => {
  const root = mkdtempSync(join(tmpdir(), 'business-registration-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const digest = 'sha256:' + 'a'.repeat(64), next = 'sha256:' + 'b'.repeat(64)
  const registration = { agentId: 'example', instanceId: 'probe', sourceId: 'business:example@' + 'a'.repeat(40),
    sourceDigest: digest, accessMode, identityMode }
  const config = { schemaVersion: 1, enabled: accessMode === 'authenticated', gateway: { host: '127.0.0.1', port: 53105,
    publicOrigin: 'http://business.example:53105', instances: [{ ...registration, instanceId: 'other' }] } }
  const directory = join(root, '.local/instances/probe'), access = join(root, 'config/business-access.json')
  mkdirSync(directory, { recursive: true }); mkdirSync(join(root, 'config'))
  writeFileSync(join(root, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: 'workspace-fixture' }))
  writeFileSync(access, JSON.stringify(config))
  const manifest = { workspace_id: 'workspace-fixture', asset_root: root, agent_id: 'example', source_id: registration.sourceId,
    web_base_path: '/agents/example/instances/probe/', business_control: { runtime_generation: 'generation-fixture',
      source_digest: digest, identity_mode: identityMode, access_mode: accessMode, origin: 'http://127.0.0.1:18500' } }
  const save = () => writeFileSync(join(directory, 'instance.json'), JSON.stringify(manifest))
  save()
  const cli = (...args) => JSON.parse(execFileSync(process.execPath, ['--experimental-strip-types',
    '../runtime/adapters/dsh-container/business.ts', '--register', root, 'probe', ...args], { cwd: new URL('../../', import.meta.url), encoding: 'utf8' }))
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

test('CLI 注销前复核来源，重复注销不会重建登记或影响其他实例', async t => {
  const root = mkdtempSync(join(tmpdir(), 'business-delete-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const directory = join(root, '.local/instances/probe'), access = join(root, 'config/business-access.json')
  const digest = 'sha256:' + 'a'.repeat(64)
  const registration = { agentId: 'example', instanceId: 'probe', sourceId: 'experiment:EXP-example-001', sourceDigest: digest }
  mkdirSync(directory, { recursive: true })
  mkdirSync(join(root, 'config'))
  const manifest = { agent_id: 'example', source_id: registration.sourceId, business_control: { source_digest: digest } }
  writeFileSync(join(directory, 'instance.json'), JSON.stringify(manifest))
  const other = { ...registration, instanceId: 'other' }
  const config = { schemaVersion: 1, enabled: false, gateway: { host: '127.0.0.1', port: 53105,
    publicOrigin: 'http://business.example:53105', instances: [registration, other] } }
  writeFileSync(access, JSON.stringify(config))
  const cli = (operation, input = manifest) => execFileSync(process.execPath, ['--experimental-strip-types',
    '../runtime/adapters/dsh-container/business.ts', operation, root, 'probe'], {
    cwd: new URL('../../', import.meta.url), encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], input: JSON.stringify({ manifest: input }),
  })
  assert.throws(() => cli('--preflight-unregister', { ...manifest, business_control: { source_digest: 'sha256:' + 'b'.repeat(64) } }), /同名实例的来源/)
  cli('--preflight-unregister')
  assert.deepEqual(JSON.parse(readFileSync(access, 'utf8')), config)
  cli('--unregister')
  cli('--unregister')
  assert.deepEqual(JSON.parse(readFileSync(access, 'utf8')).gateway.instances, [other])
  assert.deepEqual(JSON.parse(readFileSync(join(directory, 'instance.json'), 'utf8')), manifest)

  const sourceId = 'business:example'
  const stale = { ...registration, sourceId, accessMode: 'anonymous', identityMode: 'development' }
  const current = { ...manifest, source_id: sourceId, business_control: {
    source_digest: 'sha256:' + 'b'.repeat(64), access_mode: 'anonymous', identity_mode: 'development',
  } }
  const withStale = { ...config, gateway: { ...config.gateway, instances: [stale, other] } }
  writeFileSync(access, JSON.stringify(withStale))
  await assert.rejects(preflightGatewayRegistration(root, { ...stale, sourceDigest: current.business_control.source_digest }), /拒绝覆盖/)
  assert.throws(() => cli('--preflight-unregister', { ...current, agent_id: 'other' }), /拒绝覆盖/)
  assert.throws(() => cli('--preflight-unregister', { ...current, source_id: sourceId + '@' + 'a'.repeat(40) }), /拒绝覆盖/)
  assert.throws(() => cli('--preflight-unregister', { ...current, business_control: { ...current.business_control, access_mode: 'authenticated' } }), /拒绝覆盖/)
  assert.throws(() => cli('--preflight-unregister', { ...current, business_control: { ...current.business_control, identity_mode: 'published' } }), /拒绝覆盖/)
  cli('--preflight-unregister', current)
  assert.deepEqual(JSON.parse(readFileSync(access, 'utf8')), withStale)
  cli('--unregister', current)
  assert.deepEqual(JSON.parse(readFileSync(access, 'utf8')).gateway.instances, [other])
})
