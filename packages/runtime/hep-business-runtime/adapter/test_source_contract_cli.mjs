import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createBusinessRepository, isolateBusinessEnvironment } from '../../../../tests/support/business-workspace.mjs'

isolateBusinessEnvironment(test)
const sourceTool = new URL('./source-contract.mts', import.meta.url).pathname
const identityTool = new URL('./image-identity.mts', import.meta.url).pathname
const lock = JSON.parse(readFileSync(new URL('./source.lock.json', import.meta.url), 'utf8'))

function directory(t) {
  const root = mkdtempSync(join(tmpdir(), 'zz-test-source-contract-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

function invoke(tool, args, environment = {}) {
  const result = spawnSync(process.execPath, [tool, ...args], { encoding: 'utf8', timeout: 15_000,
    env: { ...process.env, HEP_PYTHON: '/unused-python', HARNESS_PYTHON: '/unused-python', ...environment } })
  assert.equal(result.status, 0, result.stderr)
  return result.stdout
}

test('来源 CLI 解析默认 Harness 和公开环境模板，排除宿主凭据值', t => {
  const root = directory(t), id = 'security-operations-expert'
  const { agent, source } = createBusinessRepository(root, { id })
  const manifest = join(agent, 'harness.yaml'), original = readFileSync(manifest, 'utf8')
  writeFileSync(manifest, original + 'credential_environment_keys: [SAMPLE_API_KEY]\n')
  writeFileSync(join(agent, 'evaluation.md'), '# 固定评测\n')
  writeFileSync(join(agent, 'deployment.env.example'), 'NOTIFICATIONS_URL=nats://notifications.test:4222\nOPTIONAL_MODEL=\n')
  delete process.env.HARNESS_BUSINESS_AGENTS_ROOT
  const options = ['--repo', root, '--source', source], env = { SAMPLE_API_KEY: 'source-cli-example-secret' }
  const text = invoke(sourceTool, options, env)
  assert.doesNotMatch(text, /source-cli-example-secret|SAMPLE_API_KEY=/)
  const contract = JSON.parse(text)
  assert.equal(contract.source_kind, 'business')
  assert.equal(contract.source_id, source)
  assert.equal(contract.agent_id, id)
  assert.equal(contract.candidate_root, join(agent, 'dsh-home'))
  assert.equal(contract.patch, '/var/lib/dsh/profiles/web/harness-bundle/cordis.patch.yml')
  assert.equal(contract.preset, `/var/lib/dsh/profiles/web/harness-bundle/presets/${id}/agent.cordis.yml`)
  assert.deepEqual(contract.required_env_names, [])
  assert.deepEqual(contract.optional_env_names, ['SAMPLE_API_KEY', 'NOTIFICATIONS_URL', 'OPTIONAL_MODEL'])
  assert.deepEqual(contract.environment_defaults, { NOTIFICATIONS_URL: 'nats://notifications.test:4222', OPTIONAL_MODEL: '' })
  assert.deepEqual(JSON.parse(invoke(sourceTool, ['--repo', root], env)), contract)
  assert.deepEqual(invoke(sourceTool, [...options, '--env-names'], env).trim().split('\n').filter(Boolean), contract.required_env_names)
})

test('未配置业务来源时仍可读取共享镜像身份、完整元数据及构建输入摘要', t => {
  const root = directory(t), env = { HARNESS_BUSINESS_AGENTS_ROOT: join(root, 'absent-business') }
  const source = args => JSON.parse(invoke(sourceTool, ['--repo', root, ...args], env))
  const identity = args => JSON.parse(invoke(identityTool, args, env))
  const expected = identity(['--image-identity-for', 'linux/amd64'])
  const digests = identity(['--image-input-digests'])
  for (const selected of [[], ['--source', 'business:absent']]) {
    assert.deepEqual(source(['--image-identity-for', 'linux/amd64', ...selected]), expected)
    assert.deepEqual(source(['--image-metadata', '--image-identity-for', 'linux/amd64', ...selected]), {
      ...lock, platform: 'linux/amd64', local_image_tag: expected.tag, build_fingerprint: expected.fingerprint, image_input_digests: digests,
    })
    assert.deepEqual(source(['--image-input-digests', ...selected]), digests)
  }
})
