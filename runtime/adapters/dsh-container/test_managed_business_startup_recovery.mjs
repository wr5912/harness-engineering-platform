import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

const name = 'zz-test-managed-recovery', agent = 'neutral-fixture'
const source = 'business:' + agent, newDigest = 'sha256:' + 'a'.repeat(64), previousDigest = 'sha256:' + 'b'.repeat(64)
const oldRoute = { agentId: agent, instanceId: name, sourceId: source, sourceDigest: previousDigest, accessMode: 'anonymous', identityMode: 'development' }
const newControl = { source_digest: newDigest, runtime_generation: 'new-generation', origin: 'http://127.0.0.1:18500',
  access_mode: oldRoute.accessMode, identity_mode: oldRoute.identityMode }
const url = module => JSON.stringify(new URL(module, import.meta.url).href)

function fixture(t, { actualSource = source, actualDigest = newDigest, hasPrevious = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'hep-managed-business-recovery-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const config = join(root, 'config'), program = join(root, 'program'), bin = join(root, 'bin')
  const directory = join(root, '.hep/state/instances', name), file = join(config, 'business-access.json')
  const record = join(directory, 'instance.json')
  for (const path of [directory, config, program, bin]) mkdirSync(path, { recursive: true })
  writeFileSync(join(bin, 'docker'), '#!/bin/sh\nexit 91\n', { mode: 0o755 })
  writeFileSync(join(root, 'workspace.json'), '{"schemaVersion":1,"id":"workspace-business-recovery","legacyRoots":[]}')
  const manifest = { name, workspace_id: 'workspace-business-recovery', asset_root: root, agent_id: agent, source_id: actualSource,
    mode: 'verification', profile: 'web', web_base_path: `/agents/${agent}/instances/${name}/`,
    business_control: { ...newControl, source_digest: actualDigest } }
  writeFileSync(record, JSON.stringify(manifest))
  writeFileSync(file, JSON.stringify({ schemaVersion: 1, enabled: true, gateway: {
    host: '127.0.0.1', port: 18510, publicOrigin: 'http://127.0.0.1:18510', instances: [oldRoute],
  } }))
  const code = `
    import { readFileSync } from 'node:fs'
    import { InstanceRegistry } from ${url('./evaluation-workspace.mts')}
    import { executeManagedUp } from ${url('./managed-instance-up-execution.mts')}
    const { program, root, launch } = JSON.parse(readFileSync(0, 'utf8'))
    launch.registry = new InstanceRegistry(program, root)
    try {
      await executeManagedUp(program, root, launch, -1, new AbortController().signal, () => {})
      process.exitCode = 2
    } catch (error) {
      process.exitCode = 1
      console.error(error.message)
    }
  `
  const launch = { name, directory, authority: program, options: { requested_port: 18500 }, port: 18500,
    contract: { agent_id: agent, source_id: source, business_control: newControl },
    current: hasPrevious ? { directory, manifest: { ...manifest, source_id: source,
      business_control: { ...newControl, source_digest: previousDigest } } } : null }
  const run = () => spawnSync(process.execPath, ['--input-type=module', '-e', code], {
    encoding: 'utf8', timeout: 20_000, input: JSON.stringify({ program, root, launch }),
    env: { PATH: bin + ':' + process.env.PATH, HOME: root, HEP_ROOT: program, HARNESS_PLATFORM_SERVICE_ROOT: program,
      HEP_TEST_INSTANCE_REGISTRY: 'file', DOCKER_HOST: 'unix://' + join(root, 'blocked.sock') },
  })
  return { file, record, manifest, run }
}

for (const [description, options, expected] of [
  ['登记记录确属本次失败的业务来源', {}, newDigest],
  ['已变成另一来源', { actualSource: 'business:other-fixture' }, previousDigest],
  ['仍是启动前的来源摘要', { actualDigest: previousDigest }, previousDigest],
  ['启动前没有登记', { hasPrevious: false }, previousDigest],
]) {
  test(`失败后的网关补偿只处理本次已有登记，${description}`, t => {
    const f = fixture(t, options)
    const result = f.run()
    assert.equal(result.status, 1, result.error?.message ?? result.stderr)
    assert.match(result.stderr, /Docker/)
    assert.doesNotMatch(result.stderr, /启动失败后的网关登记未同步/)
    assert.deepEqual(JSON.parse(readFileSync(f.record, 'utf8')), f.manifest)
    const { gateway } = JSON.parse(readFileSync(f.file, 'utf8'))
    assert.deepEqual(gateway.instances, [{ ...oldRoute, sourceDigest: expected }])
  })
}
