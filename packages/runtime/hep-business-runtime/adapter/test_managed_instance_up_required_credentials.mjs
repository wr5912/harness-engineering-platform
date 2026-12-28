import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { publicFixture } from './fixtures/managed-public-up.mjs'

const credential = 'CONFIRMATION_FIXTURE_TOKEN'
const digest = value => createHash('sha256').update(value).digest('hex')

for (const value of [undefined, '']) {
  test(`替换前拒绝未提供的必填运行凭据，${value === '' ? '显式空值' : '缺少变量'}，保留原登记`, t => {
    const f = publicFixture(t, { apply: true })
    f.setEnvironment(value)
    const nonSecret = join(f.root, 'model-policy.json')
    const defaultFile = readFileSync(join(f.data, 'config/business-model-default.json'))
    const { default: selected } = JSON.parse(defaultFile)
    f.json(nonSecret, { agent_id: f.id, allowed: [selected], default: selected,
      patch: [{ id: 'agent-default-model', config: selected }], manifest_sha256: digest(readFileSync(join(f.agent, 'harness.yaml'))),
      business_model_revision: digest(defaultFile), credential_refs: [credential] })
    const observed = f.call('--dry-run', '--model-policy', nonSecret)
    assert.equal(observed.status, 0, observed.stderr)
    const preview = JSON.parse(observed.stdout)
    assert.deepEqual(preview.missing_env_names, [credential])
    const workspace = JSON.parse(readFileSync(join(f.data, 'workspace.json'), 'utf8'))
    f.json(f.instance, { name: f.id, project: preview.project, workspace_id: workspace.id, asset_root: f.data,
      profile: 'web', mode: 'verification', port: preview.port, source_id: preview.source_id, agent_id: f.id,
      model_policy: { source: 'business-config', default: preview.model_policy.default } })
    const before = readFileSync(f.instance)
    const missing = f.call('--replace', '--model-policy', nonSecret)
    assert.equal(missing.status, 1, missing.stderr)
    assert.equal(missing.stdout, '')
    assert.match(missing.stderr, /运行时环境变量未注入.*CONFIRMATION_FIXTURE_TOKEN/)
    assert.deepEqual(readFileSync(f.instance), before)
    assert.ok(!f.dockerCalls().some(([command]) => command === 'compose'))
  })
}
