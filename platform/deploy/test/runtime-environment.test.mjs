import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { spawnSync } from 'node:child_process'
import { parseEnv } from 'node:util'
import test from 'node:test'
import { deploymentRuntimeEnvironment } from '../release-config.mts'
import { agentSeed, packAgent } from '../agent/pack.mts'
import { inspectAgentSnapshot } from '../agent/snapshot.mts'
import { zipExtract } from '../fsutil.mts'
import { fixture, write, command } from './agent-fixture.mjs'

function declare(f) {
  const path = join(f.candidate, 'harness.yaml')
  const yaml = createRequire(new URL('../../plugin/package.json', import.meta.url))('js-yaml')
  const harness = yaml.load(readFileSync(path, 'utf8'))
  harness.credential_environment_keys = [...new Set([...(harness.credential_environment_keys ?? []), 'INSPECTION_ASSET_URL'])]
  write(path, yaml.dump(harness))
  write(join(f.candidate, 'dsh/workspace/deployment.env.example'), '# 现场台账入口\nINSPECTION_ASSET_URL=\n')
}

test('持久runtimeEnvironment按数据根读取，独立seed只承接来源声明参数', t => {
  const f = fixture(t); declare(f)
  write(join(f.data, 'config/deployment.yaml'), 'schemaVersion: 1\nruntimeEnvironment:\n  INSPECTION_ASSET_URL: http://host.docker.internal:53001/api/v1/assets\n  UNRELATED: excluded\n')
  const expected = 'http://host.docker.internal:53001/api/v1/assets'
  assert.equal(deploymentRuntimeEnvironment(f.data).INSPECTION_ASSET_URL, expected)
  const seed = agentSeed(inspectAgentSnapshot(f.input), {}, deploymentRuntimeEnvironment(f.data))
  assert.equal(seed.environment.INSPECTION_ASSET_URL, expected)
  assert.equal(seed.environment.UNRELATED, undefined)
  assert.equal(agentSeed(inspectAgentSnapshot(f.input), { environment: { INSPECTION_ASSET_URL: 'https://onsite.test/assets' } }, deploymentRuntimeEnvironment(f.data)).environment.INSPECTION_ASSET_URL, 'https://onsite.test/assets')
})

test('独立包公开入口落deployment.env且不被credential seed固化，现场修改保留同一参数', async t => {
  const f = fixture(t); declare(f)
  write(join(f.data, 'config/deployment.yaml'), 'runtimeEnvironment:\n  INSPECTION_ASSET_URL: http://host.docker.internal:53001/api/v1/assets\n')
  const result = await packAgent(f.input), root = join(f.root, 'extracted'); zipExtract(result.archive, root)
  const path = join(root, 'config/deployment.env'), original = readFileSync(path, 'utf8')
  assert.equal(parseEnv(original).INSPECTION_ASSET_URL, 'http://host.docker.internal:53001/api/v1/assets')
  assert.equal((original.match(/^INSPECTION_ASSET_URL=/gm) ?? []).length, 1)
  const secrets = JSON.parse(readFileSync(join(root, 'config/seed/environment.llm-api-key'), 'utf8'))
  assert.equal(secrets.INSPECTION_ASSET_URL, undefined)
  const onsite = 'https://onsite.test/api/assets?scope=all&limit=5'
  write(path, original.replace(/^INSPECTION_ASSET_URL=.*$/m, `INSPECTION_ASSET_URL='${onsite}'`))
  assert.equal(parseEnv(readFileSync(path, 'utf8')).INSPECTION_ASSET_URL, onsite)
  const bash = command('bash', ['-c', '. "$1"; printf "%s" "$INSPECTION_ASSET_URL"', 'fixture', path])
  assert.equal(bash, onsite)
  const compose = JSON.parse(readFileSync(join(root, 'config/compose.yaml'), 'utf8'))
  assert.equal(compose.services.dsh.env_file[0].path, './config/deployment.env')
})


test('原生Docker Compose实际把现场公开参数送入DSH环境，不启动容器', async t => {
  const probe = spawnSync('docker', ['compose', 'version'], { encoding: 'utf8' })
  if (probe.status !== 0) { t.skip('本机无Docker Compose，配置解析集成需在具备产品依赖的主机执行'); return }
  const f = fixture(t); declare(f)
  write(join(f.data, 'config/deployment.yaml'), 'runtimeEnvironment:\n  INSPECTION_ASSET_URL: http://host.docker.internal:53001/api/v1/assets\n')
  const result = await packAgent(f.input), root = join(f.root, 'compose-onsite'); zipExtract(result.archive, root)
  const path = join(root, 'config/deployment.env'), onsite = 'https://onsite.test/api/assets?scope=all&limit=5'
  write(path, readFileSync(path, 'utf8').replace(/^INSPECTION_ASSET_URL=.*$/m, `INSPECTION_ASSET_URL='${onsite}'`))
  const config = JSON.parse(command('docker', ['compose', '--project-directory', root, '--env-file', path, '-f', join(root, 'config/compose.yaml'), 'config', '--format', 'json']))
  assert.equal(config.services.dsh.environment.INSPECTION_ASSET_URL, onsite)
  assert.equal(config.services.dsh.pull_policy, 'never')
})
