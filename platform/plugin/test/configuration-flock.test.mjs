import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { closeSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { once } from 'node:events'
import { openConfigLock, tryConfigLock } from '../../env/file-lock.mts'
import { build } from 'esbuild'

const buildRoot = mkdtempSync(join(tmpdir(), 'hep-configuration-lock-build-'))
test.after(() => rmSync(buildRoot, { recursive: true, force: true }))
const bundled = join(buildRoot, 'writers.mjs')
await build({ stdin: { contents: [
  "export { readConfiguration, updateConfiguration } from './src/agent-access/store.ts'",
  "export { createBusinessControlHandler } from './src/business-control/management.ts'",
  "export { updateGatewayRegistration } from './src/business-control/registration.ts'",
  "export { mutateExternal, readExternalRegistry } from './src/instances/external/registry.ts'",
].join('\n'), resolveDir: new URL('..', import.meta.url).pathname, loader: 'ts' },
  outfile: bundled, bundle: true, platform: 'node', format: 'esm', logLevel: 'silent' })
const { readConfiguration, updateConfiguration, createBusinessControlHandler, updateGatewayRegistration,
  mutateExternal, readExternalRegistry } = await import(new URL('file://' + bundled))

const owner = { principal: { kind: 'owner' } }

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'hep-configuration-lock-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const path = join(root, 'config/business-access.json')
  mkdirSync(join(root, 'config'))
  mkdirSync(join(root, '.hep/state/config-locks'), { recursive: true })
  writeFileSync(join(root, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: 'workspace-lock-test' }))
  writeFileSync(path, JSON.stringify({ schemaVersion: 1, enabled: true, agents: [], preserved: '现有持久配置',
    gateway: { host: '127.0.0.1', port: 53105, publicOrigin: 'http://gateway.example:53105', instances: [] } }))
  return { root, path, before: readFileSync(path, 'utf8') }
}

function hold(root, file) {
  const descriptor = openConfigLock(join(root, '.hep/state/config-locks', file + '.lock'))
  assert.equal(tryConfigLock(descriptor), true)
  return () => closeSync(descriptor)
}

function externalSave(root) {
  return mutateExternal(root, 'save', { revision: readExternalRegistry(root).revision, requestId: 'save-external-fixture',
    agent: { name: '平台接入' }, instance: { framework: 'dsh' } })
}

test('外接登记文件锁阻止保存，释放后原修订仍可保存', t => {
  const { root, path, before } = fixture(t)
  const release = hold(root, 'external-instances.json')
  try {
    assert.throws(() => externalSave(root), { code: 'conflict' })
    assert.equal(readFileSync(path, 'utf8'), before)
  } finally { release() }
  const saved = externalSave(root)
  assert.deepEqual(saved.policy.subjects, ['platform-owner'])
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).preserved, '现有持久配置')
  assert.deepEqual(readdirSync(join(root, 'config')).sort(), ['business-access.json', 'external-instances.json'])
  assert.deepEqual(readdirSync(join(root, '.tmp/work')), [])
})

test('首次登记保留初始化配置目录的行为', t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-initial-external-registration-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  writeFileSync(join(root, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: 'workspace-first-registration' }))
  const saved = externalSave(root)
  assert.deepEqual(saved.policy.subjects, ['platform-owner'])
  assert.equal(saved.instance.state, 'draft')
})

test('外接、网关、机器授权与网关登记竞争同一访问配置锁', async t => {
  const { root, path, before } = fixture(t)
  const handler = createBusinessControlHandler(root)
  const signal = new AbortController().signal
  const status = await handler('status', {}, signal, owner)
  assert.equal(status.ok, true)
  const registration = { agentId: 'fixture', instanceId: 'runtime', sourceId: 'business:fixture',
    sourceDigest: 'sha256:' + 'a'.repeat(64), accessMode: 'anonymous' }
  const release = hold(root, 'business-access.json')
  try {
    assert.throws(() => externalSave(root), { code: 'conflict' })
    assert.throws(() => updateConfiguration(root, readConfiguration(root).revision, () => {}), { code: 'conflict' })
    const saved = await handler('saveConfiguration', { revision: status.value.revision, enabled: true, agents: [] }, signal, owner)
    assert.equal(saved.error?.code, 'conflict')
    await assert.rejects(updateGatewayRegistration(root, registration, false, undefined,
      () => assert.fail('等待锁期间不能提交'), AbortSignal.timeout(100)), { name: 'TimeoutError' })
    assert.equal(readFileSync(path, 'utf8'), before)
  } finally { release() }
  await assert.rejects(updateGatewayRegistration(root, registration, false, undefined, async () => {
    const scratch = join(root, '.tmp/work')
    const [staged] = readdirSync(scratch)
    assert.match(staged, /^operation-business-access-/)
    assert.equal(JSON.parse(readFileSync(join(scratch, staged, 'business-access.json'), 'utf8')).gateway.instances[0].instanceId, 'runtime')
    assert.deepEqual(readdirSync(join(root, 'config')), ['business-access.json'])
    assert.equal(readFileSync(path, 'utf8'), before)
    throw new Error('模拟事务取消')
  }), /模拟事务取消/)
  assert.equal(readFileSync(path, 'utf8'), before)
  assert.deepEqual(readdirSync(join(root, '.tmp/work')), [])
  await updateGatewayRegistration(root, registration)
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).gateway.instances[0].instanceId, 'runtime')
  assert.deepEqual(readdirSync(join(root, '.tmp/work')), [])
})

test('进程退出后保留锁文件且能重新取得锁', async t => {
  const { root } = fixture(t)
  const path = join(root, '.hep/state/config-locks/business-access.json.lock')
  const entry = new URL('../../env/file-lock.mts', import.meta.url).href
  const worker = spawn(process.execPath, ['--input-type=module', '-e',
    `import { openConfigLock, tryConfigLock } from ${JSON.stringify(entry)}; if (!tryConfigLock(openConfigLock(process.argv[1]))) process.exit(2); process.stdout.write('ready'); setInterval(() => {}, 1000)`, path], { stdio: ['ignore', 'pipe', 'inherit'] })
  const exited = once(worker, 'exit')
  t.after(async () => { worker.kill('SIGKILL'); await exited })
  const ready = await Promise.race([once(worker.stdout, 'data').then(([chunk]) => chunk.toString()), exited.then(() => '')])
  assert.equal(ready, 'ready')
  const descriptor = openConfigLock(path)
  try {
    assert.equal(tryConfigLock(descriptor), false)
    worker.kill('SIGKILL')
    await exited
    assert.equal(tryConfigLock(descriptor), true)
  } finally { closeSync(descriptor) }
})
