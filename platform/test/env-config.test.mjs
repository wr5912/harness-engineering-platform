import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { ensurePlatformEnvironment, parseEnv, platformEnvPath } from '../env/config.mts'
import { isolatedWorkspace } from '../testkit/index.mts'

const project = fileURLToPath(new URL('../../', import.meta.url))
const cli = join(project, 'platform/env/cli.mts')

function workspace(t) {
  const { program: root, data: dataRoot, env } = isolatedWorkspace(t, 'hep-env-config-')
  const stateRoot = env.HARNESS_INSTANCE_STATE_ROOT
  const run = (...args) => spawnSync(process.execPath, [
    cli, ...args, '--program-root', root, '--data-root', dataRoot, '--json',
  ], { encoding: 'utf8', env: { ...process.env, ...env, HARNESS_PROGRAM_ROOT: project } })
  return { root, dataRoot, stateRoot, run }
}

test('单行 env 拒绝非法、越权和重复项，诊断只含字段及来源', () => {
  const secret = 'synthetic-value-keep-out'
  const input = [
    'HEP_INSTANCE_PORT=19992', 'HEP_INSTANCE_PORT=19993', 'NODE_OPTIONS=debug',
    'HEP_LLM_MODEL=a model', 'HEP_MCP_GROUP_URL=https://example.invalid/?token=' + secret,
    'HEP_LLM_API_KEY=' + secret, 'HEP_DATABASE_URL_FILE=/run/secrets/database', 'UNDECLARED_SETTING=true',
  ].join('\n')
  const parsed = parseEnv(input, 'instance', 'hep-instance.env')
  assert.deepEqual(parsed.values, { HEP_INSTANCE_PORT: 19992 })
  assert.deepEqual(parsed.issues.map(issue => [issue.line, issue.id]), [
    [2, 'C-CFG-01'], [3, 'C-CFG-01'], [4, 'C-CFG-01'], [5, 'C-CFG-01'],
    [6, 'C-CFG-05'], [7, 'C-CFG-05'], [8, 'C-CFG-01'],
  ])
  assert.doesNotMatch(JSON.stringify(parsed), new RegExp(secret))
})

test('安装默认环境保留已有配置与注释，CLI 修改验证后原子持久化', t => {
  const { root, run } = workspace(t)
  assert.equal(ensurePlatformEnvironment(root, { HEP_PLATFORM_PORT: 19992 }), true)
  const path = platformEnvPath(root)
  writeFileSync(path, '# 现场记录\nHEP_PLATFORM_PORT=19992\n')
  assert.equal(ensurePlatformEnvironment(root, { HEP_PLATFORM_PORT: 19995 }), false)
  const invalid = run('set', 'HEP_PLATFORM_PORT=0')
  assert.equal(invalid.status, 1)
  assert.match(readFileSync(path, 'utf8'), /^# 现场记录\nHEP_PLATFORM_PORT=19992/)
  const changed = run('set', 'HEP_PLATFORM_PORT=19993')
  assert.equal(changed.status, 0, changed.stdout + changed.stderr)
  assert.deepEqual(JSON.parse(changed.stdout).keys, ['HEP_PLATFORM_PORT'])
  assert.equal(statSync(path).mode & 0o777, 0o600)
  assert.match(readFileSync(path, 'utf8'), /^# 现场记录\nHEP_PLATFORM_PORT=19993/)
  assert.equal(run('set', 'HEP_INSTANCE_PORT_RANGE=19210-19220').status, 0)
  const defaults = run('defaults')
  assert.equal(defaults.status, 0, defaults.stderr)
  assert.deepEqual(JSON.parse(defaults.stdout), { platformPort: 19993, instancePortRange: [19210, 19220] })
})

test('explain 按 schema、安装、实例和单次命令给出来源，实例只持久化不同项', t => {
  const { root, stateRoot, run } = workspace(t)
  assert.equal(ensurePlatformEnvironment(root, {
    HEP_LLM_MODEL: 'installed-model', HEP_LLM_API_KEY_FILE: '/run/secrets/model', HEP_LLM_API_KEY_PROVIDER: 'sample-provider', HEP_DATABASE_URL_FILE: '/run/secrets/db',
  }), true)
  const defaults = run('explain', '--instance', 'sample')
  assert.equal(defaults.status, 0, defaults.stderr)
  const inherited = Object.fromEntries(JSON.parse(defaults.stdout).keys.map(item => [item.key, item]))
  assert.equal(inherited.HEP_INSTANCE_BIND.source.layer, 'schema')
  assert.equal(inherited.HEP_LLM_MODEL.source.layer, 'platform')
  assert.equal(inherited.HEP_LLM_API_KEY_FILE.value, '[已脱敏]')
  assert.ok(!inherited.HEP_DATABASE_URL_FILE)
  assert.doesNotMatch(defaults.stdout, /\/run\/secrets\//)

  assert.equal(run('set', 'HEP_LLM_MODEL=instance-model', 'HEP_INSTANCE_BIND=127.0.0.1', '--instance', 'sample').status, 0)
  const path = join(stateRoot, 'sample', 'hep-instance.env'), previous = readFileSync(path, 'utf8')
  assert.doesNotMatch(previous, /HEP_INSTANCE_BIND/)
  const temporary = run('explain', '--instance', 'sample', '--set', 'HEP_LLM_MODEL=one-time')
  assert.equal(temporary.status, 0, temporary.stderr)
  const model = JSON.parse(temporary.stdout).keys.find(item => item.key === 'HEP_LLM_MODEL')
  assert.deepEqual([model.value, model.source.layer], ['one-time', 'command'])
  assert.equal(readFileSync(path, 'utf8'), previous)
  assert.equal(run('explain', '--instance', 'sample', '--set', 'HEP_LLM_MODEL=installed-model', '--save').status, 0)
  assert.doesNotMatch(readFileSync(path, 'utf8'), /HEP_LLM_MODEL/)
})

test('C-CFG-01 与 C-CFG-05 使用 Git 暂存区文本执行同一解析规则', t => {
  const { root } = workspace(t)
  const git = (...args) => {
    const result = spawnSync('git', ['-C', root, '-c', 'core.hooksPath=/dev/null', ...args], { encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
  }
  git('init', '-q')
  mkdirSync(join(root, '.hep'))
  writeFileSync(join(root, '.hep/checks.json'), JSON.stringify({ checks: ['C-CFG-01', 'C-CFG-05'] }))
  writeFileSync(join(root, '.hep/check-exemptions.yaml'), '[]\n')
  const instance = join(root, 'hep-instance.env')
  writeFileSync(instance, 'DSH_TEST_VALUE=fixture\nHEP_DATABASE_URL_FILE=/run/secrets/db\n')
  git('add', '.')
  writeFileSync(instance, 'HEP_LLM_MODEL=safe-model\n')
  const result = spawnSync(process.execPath, [join(project, 'platform/check/runner.mts'), '--root', root, '--point', 'H', '--json'], { encoding: 'utf8' })
  assert.equal(result.status, 1, result.stderr)
  assert.deepEqual(JSON.parse(result.stdout).repositories[0].checks.map(rule => [rule.id, rule.status]), [
    ['C-CFG-01', 'fail'], ['C-CFG-05', 'fail'],
  ])
})
