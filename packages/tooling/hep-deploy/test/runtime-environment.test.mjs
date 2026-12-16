import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { parseEnv } from 'node:util'
import test from 'node:test'
import { deploymentRuntimeEnvironment } from '../deployment-environment.mts'
import { deploymentRuntimeEnvironment as releaseRuntimeEnvironment } from '../release-config.mts'
import { agentSeed, packAgent } from '../agent/pack.mts'
import { inspectAgentSnapshot } from '../agent/snapshot.mts'
import { zipExtract } from '../fsutil.mts'
import { fixture, write, command, exportedCompose } from './agent-fixture.mjs'

function declare(f) {
  write(join(f.candidate, 'dsh/workspace/deployment.env.example'), '# 现场台账入口\nINSPECTION_ASSET_URL=\n')
}

test('公开模板单独声明参数和默认值，删除声明后不再从持久配置导出', t => {
  const f = fixture(t)
  const path = join(f.candidate, 'dsh/workspace/deployment.env.example')
  write(path, 'NOTIFICATIONS_URL=nats://notifications.test:4222\nOPTIONAL_MODEL=\n')
  let snapshot = inspectAgentSnapshot(f.input)
  assert.ok(snapshot.source.optional_env_names.includes('NOTIFICATIONS_URL'))
  assert.equal(agentSeed(snapshot).environment.NOTIFICATIONS_URL, 'nats://notifications.test:4222')
  assert.equal(agentSeed(snapshot).environment.OPTIONAL_MODEL, '')
  write(path, 'REPLACEMENT_URL=https://replacement.test\n')
  snapshot = inspectAgentSnapshot(f.input)
  const seed = agentSeed(snapshot, {}, { NOTIFICATIONS_URL: 'nats://stale.test:4222' })
  assert.equal(snapshot.source.optional_env_names.includes('NOTIFICATIONS_URL'), false)
  assert.equal(seed.environment.NOTIFICATIONS_URL, undefined)
  assert.equal(seed.environment.REPLACEMENT_URL, 'https://replacement.test')
})

test('持久runtimeEnvironment按数据根读取，独立seed只承接来源声明参数', t => {
  const f = fixture(t); declare(f)
  write(join(f.data, 'config/deployment.yaml'), 'schemaVersion: 1\nruntimeEnvironment:\n  INSPECTION_ASSET_URL: http://host.docker.internal:53001/api/v1/assets\n  UNRELATED: excluded\n')
  const expected = 'http://host.docker.internal:53001/api/v1/assets'
  assert.equal(releaseRuntimeEnvironment, deploymentRuntimeEnvironment)
  const environment = deploymentRuntimeEnvironment(f.data)
  assert.equal(environment.INSPECTION_ASSET_URL, expected)
  const snapshot = inspectAgentSnapshot(f.input)
  const seed = agentSeed(snapshot, {}, environment)
  assert.equal(seed.environment.INSPECTION_ASSET_URL, expected)
  assert.equal(seed.environment.UNRELATED, undefined)
  const override = { environment: { INSPECTION_ASSET_URL: 'https://onsite.test/assets' } }
  assert.equal(agentSeed(snapshot, override, environment).environment.INSPECTION_ASSET_URL, 'https://onsite.test/assets')
})

test('部署环境读取对缺失配置使用空值并拒绝非法映射，保留原文件', t => {
  const f = fixture(t)
  const path = join(f.data, 'config/deployment.yaml')
  assert.deepEqual(deploymentRuntimeEnvironment(f.data), {})
  const invalidMapping = 'runtimeEnvironment 必须是环境变量名到字符串的映射'
  for (const [source, message] of [
    ['runtimeEnvironment: [\n', '部署配置无法读取'],
    ['- value\n', '部署配置须为映射'],
    ['runtimeEnvironment:\n  ENABLED: true\n', invalidMapping],
    ['runtimeEnvironment:\n  invalid-name: value\n', invalidMapping],
    ['runtimeEnvironment:\n  SAFE_KEY: "\\0"\n', invalidMapping],
  ]) {
    write(path, source)
    assert.throws(() => deploymentRuntimeEnvironment(f.data), { message: `${message}：${path}` })
    assert.equal(readFileSync(path, 'utf8'), source)
  }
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
  const compose = exportedCompose(root)
  assert.equal(compose.services.dsh.env_file[0].path, join(root, 'config/deployment.env'))
})


test('原生Docker Compose实际把现场公开参数送入DSH环境，不启动容器', async t => {
  const env = { ...process.env }
  const probe = spawnSync('docker', ['compose', 'version'], { encoding: 'utf8' })
  if (probe.status !== 0) { t.skip('本机无Docker Compose，配置解析集成需在具备产品依赖的主机执行'); return }
  const f = fixture(t); declare(f)
  write(join(f.data, 'config/deployment.yaml'), 'runtimeEnvironment:\n  INSPECTION_ASSET_URL: http://host.docker.internal:53001/api/v1/assets\n')
  const result = await packAgent(f.input), root = join(f.root, 'compose-onsite'); zipExtract(result.archive, root)
  const path = join(root, 'config/deployment.env'), onsite = 'https://onsite.test/api/assets?scope=all&limit=5'
  write(path, readFileSync(path, 'utf8').replace(/^INSPECTION_ASSET_URL=.*$/m, `INSPECTION_ASSET_URL='${onsite}'`))
  const compose = join(root, 'state/compose.yaml')
  write(compose, JSON.stringify(exportedCompose(root)))
  const resultConfig = spawnSync('docker', ['compose', '--project-directory', root, '--env-file', '/dev/null', '-f', compose, 'config', '--format', 'json'], { env, encoding: 'utf8' })
  assert.equal(resultConfig.status, 0, resultConfig.stderr)
  const config = JSON.parse(resultConfig.stdout)
  assert.equal(config.services.dsh.environment.INSPECTION_ASSET_URL, onsite)
  assert.equal(config.services.dsh.pull_policy, 'never')
})
