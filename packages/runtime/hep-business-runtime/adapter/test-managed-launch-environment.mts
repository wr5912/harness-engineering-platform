import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { deploymentRuntimeEnvironment } from '../../../tooling/hep-deploy/deployment-environment.mts'
import { taskTemporaryEnvironment } from './instance-compose.mts'
import { declaredLaunchEnvironment, readSavedInstanceEnvironment, resolveLaunchEnvironment,
  retainedLaunchEnvironment } from './managed-launch-environment.mts'

const entry = fileURLToPath(new URL('./managed-launch-environment.mts', import.meta.url))
const secret = 'runtime-environment.secret.json'

function repository(t: TestContext, config?: string) {
  const path = mkdtempSync(join(tmpdir(), 'hep-instance-launch-env-'))
  t.after(() => rmSync(path, { recursive: true, force: true }))
  if (config) {
    mkdirSync(join(path, 'config'))
    writeFileSync(join(path, 'config/deployment.yaml'), config)
  }
  return path
}

test('部署、显式保留、旧实例兼容值和资产路径按原来源顺序投影', t => {
  const root = repository(t, 'runtimeEnvironment: {PRIMARY: deployed, RETAINED: ignored, UNDECLARED: excluded}\n')
  const contract = { required_env_names: ['PRIMARY', 'RETAINED'], optional_env_names: ['FROZEN', 'COMPATIBLE'],
    environment_defaults: { FROZEN: 'fallback' }, asset_dependencies: { environment: { ASSET_ROOT: '/work/known' } } }
  const applied = { PRIMARY: 'old', RETAINED: 'kept', COMPATIBLE: 'kept', FROZEN: 'discarded' }
  const actual = resolveLaunchEnvironment({ repository: root, contract, applied, retained: ['RETAINED'] })
  assert.deepEqual(actual, {
    values: { PRIMARY: 'deployed', RETAINED: 'kept', FROZEN: 'fallback', COMPATIBLE: 'kept', ASSET_ROOT: '/work/known' },
    sources: { PRIMARY: 'deployment', RETAINED: 'instance-override', FROZEN: 'harness-default', COMPATIBLE: 'instance-legacy', ASSET_ROOT: 'asset' },
    changes: ['ASSET_ROOT', 'FROZEN', 'PRIMARY'],
  })
  assert.throws(() => resolveLaunchEnvironment({ repository: root, contract, applied, retained: ['UNDECLARED'] }), /仅可保留/)
  assert.throws(() => resolveLaunchEnvironment({ repository: root, contract, applied: { ASSET_ROOT: 'old' }, retained: ['ASSET_ROOT'] }), /资产装载路径/)
})

test('启动子进程只从当前来源选择变量，并移除平台注入凭据标识', t => {
  const root = repository(t, 'runtimeEnvironment: {APP_LABEL: explicit}\n')
  const contract = { optional_env_names: ['DEEPSEEK_API_KEY', 'LOCAL_LLM_API_KEY', 'APP_LABEL', 'HEP_INSTANCE_PREVIEW_KEY', 'HEP_PLATFORM_INJECTED_LLM_API_KEY_REF'] }
  const env = { ...process.env, DEEPSEEK_API_KEY: 'tagged-injection', LOCAL_LLM_API_KEY: 'retained-native', HEP_INSTANCE_PREVIEW_KEY: 'prepare-only',
    HEP_PLATFORM_INJECTED_LLM_API_KEY_REF: 'DEEPSEEK_API_KEY' }
  const result = spawnSync(process.execPath, [entry, 'declared'], { encoding: 'utf8', env, input: JSON.stringify({ repository: root, contract }), timeout: 20_000 })
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(JSON.parse(result.stdout), { LOCAL_LLM_API_KEY: 'retained-native', APP_LABEL: 'explicit' })
})

test('原生运行器使用编排挂载的 HOME、工作区与执行暂存', t => {
  const root = repository(t), file = join(root, secret)
  const temporary = '/work/project/.tmp/11111111-1111-4111-8111-111111111111'
  const launch = { HOME: '/var/lib/dsh', DSH_HOME: '/var/lib/dsh', DSH_WORKSPACE_PATH: '/work/project',
    DSH_PERMISSION_MODE: 'read-only', DSH_HEP_WEB_BASE_PATH: '/tenant/assistant/',
    HARNESS_BUSINESS_AGENT_ID: 'fixture-agent', ...taskTemporaryEnvironment(temporary) }
  const keys = Object.keys(launch)
  writeFileSync(file, JSON.stringify({ ...Object.fromEntries(keys.map(name => [name, 'fixture-override'])),
    HARNESS_BUSINESS_INSTANCE_ID: 'invalid-override', HARNESS_SITES_CONFIG: '/ignored.json', APP_LABEL: 'fixture' }))
  const loader = fileURLToPath(new URL('./runtime-environment.mts', import.meta.url))
  const selection = 'console.log(JSON.stringify(Object.fromEntries(' + JSON.stringify([...keys, 'HARNESS_BUSINESS_INSTANCE_ID', 'HARNESS_SITES_CONFIG', 'APP_LABEL'])
    + '.map(name => [name, process.env[name]]))))'
  const result = spawnSync(process.execPath, [loader, '-e', selection], {
    env: { ...launch, HEP_RUNTIME_ENVIRONMENT_FILE: file }, encoding: 'utf8', timeout: 10_000,
  })
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(JSON.parse(result.stdout), { ...launch, HARNESS_BUSINESS_INSTANCE_ID: '', HARNESS_SITES_CONFIG: '', APP_LABEL: 'fixture' })
})

test('既有实例和首次启动共用固定仓库的部署配置，排除未声明环境', t => {
  const empty = repository(t)
  assert.deepEqual(deploymentRuntimeEnvironment(empty), {})
  const root = repository(t, 'runtimeEnvironment: {ASSET_URL: "http://example.invalid/local", UNDECLARED: configured}\n')
  const env = { PATH: process.env.PATH, ASSET_URL: 'ambient-value', UNDECLARED: 'ambient-private-value' }
  const contract = { required_env_names: ['ASSET_URL'], optional_env_names: ['PREVIOUS_SETTING'] }
  const run = (applied?: Record<string, string>, retained?: string[]) => {
    const input = JSON.stringify({ repository: root, contract, applied, retained })
    const result = spawnSync(process.execPath, [entry, 'resolve'], { encoding: 'utf8', env, cwd: empty, input, timeout: 15_000 })
    assert.equal(result.status, 0, result.stderr)
    assert.doesNotMatch(result.stdout + result.stderr, /UNDECLARED|ambient-private/)
    return JSON.parse(result.stdout)
  }
  const first = run()
  assert.deepEqual(first.values, { ASSET_URL: 'http://example.invalid/local' })
  const saved = { ASSET_URL: 'old-deployment', PREVIOUS_SETTING: 'kept' }
  assert.deepEqual(run(saved), { values: { ...first.values, PREVIOUS_SETTING: 'kept' },
    sources: { ASSET_URL: 'deployment', PREVIOUS_SETTING: 'instance-legacy' }, changes: ['ASSET_URL'] })
  const selected = run(saved, ['ASSET_URL'])
  assert.equal(selected.values.ASSET_URL, saved.ASSET_URL)
  assert.equal(selected.sources.ASSET_URL, 'instance-override')
  assert.equal(env.ASSET_URL, 'ambient-value')
})

test('部署运行环境拒绝空、数组、非法名称与非字符串值', t => {
  for (const mapping of ['[]', 'null', '{BAD: 123}', "{'NOT=ENV': value}"]) {
    const root = repository(t, 'runtimeEnvironment: ' + mapping + '\n')
    assert.throws(() => deploymentRuntimeEnvironment(root), /runtimeEnvironment 必须是环境变量名到字符串的映射/)
  }
})

test('普通文件恢复已有环境，符号链接和外部硬链接都不能冒充实例私有文件', t => {
  const root = repository(t), saved = join(root, 'saved'), other = join(root, 'other'), privateFile = join(root, 'external.json')
  mkdirSync(saved); mkdirSync(other)
  writeFileSync(join(saved, secret), '{"APP":"old-value"}\n', { mode: 0o600 })
  writeFileSync(privateFile, '{"APP":"secret-canary"}\n', { mode: 0o600 })
  symlinkSync(privateFile, join(other, secret))
  assert.deepEqual(readSavedInstanceEnvironment(saved, 'fixture'), { APP: 'old-value' })
  assert.throws(() => readSavedInstanceEnvironment(other, 'fixture'), /^Error: 实例 fixture 的运行环境 secret 缺失或不可读取，原实例未停止$/)
  rmSync(join(other, secret))
  linkSync(privateFile, join(other, secret))
  assert.throws(() => readSavedInstanceEnvironment(other, 'fixture'), /^Error: 实例 fixture 的运行环境 secret 缺失或不可读取，原实例未停止$/)
})

test('已保存的环境按同来源声明筛选，保留值和当前默认的空串语义', t => {
  const root = repository(t), saved = join(root, 'saved')
  mkdirSync(saved)
  writeFileSync(join(saved, secret), JSON.stringify({ MODEL: 'saved-model', ENDPOINT: 'http://saved.example.invalid', OTHER: 'ignored' }), { mode: 0o600 })
  const contract = { required_env_names: ['MODEL'], optional_env_names: ['ENDPOINT', 'OPTION'],
    environment_defaults: { ENDPOINT: 'http://default.example.invalid', OPTION: '' } }
  const previous = retainedLaunchEnvironment(contract, null, readSavedInstanceEnvironment(saved, 'fixture'))
  assert.deepEqual(previous, { MODEL: 'saved-model', ENDPOINT: 'http://saved.example.invalid' })
  const launch = { repository: root, contract }
  assert.deepEqual(declaredLaunchEnvironment(launch, { MODEL: '', ENDPOINT: '', OTHER: 'ignored' }), { MODEL: '', ENDPOINT: '', OPTION: '' })
  assert.deepEqual(declaredLaunchEnvironment(launch, {}), { ENDPOINT: 'http://default.example.invalid', OPTION: '' })
})

test('打开权限过宽、缺失或不是秘密映射的私有环境文件时不展开原内容', t => {
  const root = repository(t), file = join(root, secret)
  const rejection = /^Error: 实例 fixture 的运行环境 secret 缺失或不可读取，原实例未停止$/
  assert.throws(() => readSavedInstanceEnvironment(root, 'fixture'), rejection)
  writeFileSync(file, '{"APP":"secret-canary"}', { mode: 0o644 })
  assert.throws(() => readSavedInstanceEnvironment(root, 'fixture'), rejection)
  rmSync(file)
  writeFileSync(file, '{"APP":secret-canary}', { mode: 0o600 })
  assert.throws(() => readSavedInstanceEnvironment(root, 'fixture'), rejection)
})

test('已登记环境保持原来源，错误配置的诊断不带原文件内容', t => {
  const root = repository(t, 'runtimeEnvironment: [yaml-secret-canary\n')
  const date = repository(t, 'runtimeEnvironment: 2026-12-09\n')
  const result = resolveLaunchEnvironment({ repository: root, contract: {}, applied: { APP: 'old' },
    previous: { APP: 'deployment' }, preserveApplied: true })
  assert.deepEqual(result, { values: { APP: 'old' }, sources: { APP: 'deployment' }, changes: [] })
  const failed = spawnSync(process.execPath, [entry, 'deployment'], { encoding: 'utf8', input: JSON.stringify({ repository: root }), timeout: 20_000 })
  assert.equal(failed.status, 1)
  assert.match(failed.stderr, /部署配置无法读取/)
  assert.doesNotMatch(failed.stderr, /yaml-secret-canary/)
  assert.equal(failed.stdout, '')
  assert.throws(() => deploymentRuntimeEnvironment(date), /runtimeEnvironment 必须是环境变量名到字符串的映射/)
})
