import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const program = fileURLToPath(new URL('../../../../', import.meta.url))

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'hep-managed-logs-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const state = join(root, 'shared-state', 'example')
  const config = join(state, 'compose.yaml')
  const calls = join(root, 'docker.jsonl')
  const manifest = join(state, 'instance.json')
  mkdirSync(state, { recursive: true })
  writeFileSync(join(root, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: 'workspace-fixture' }))
  writeFileSync(config, 'services: {}\n')
  const save = values => writeFileSync(manifest, JSON.stringify({
    name: 'example', source_id: 'business:fixture', asset_root: root, workspace_id: 'workspace-fixture',
    image_tag: 'dsh:fixture', mounts: { workspace: '/fixture/work' }, ...values,
  }))
  save({})
  writeFileSync(join(root, 'docker'), `#!${process.execPath}
const fs = require('node:fs')
const argv = process.argv.slice(2)
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ argv, variables: {
  DSH_WORKSPACE_HOST: process.env.DSH_WORKSPACE_HOST,
  DSH_WORKSPACE_PATH: process.env.DSH_WORKSPACE_PATH,
  DSH_IMAGE_TAG: process.env.DSH_IMAGE_TAG,
  DSH_FALLBACK_VOLUME: process.env.DSH_FALLBACK_VOLUME,
  DEEPSEEK_API_KEY: process.env.DEEPSEEK_API_KEY,
} }) + '\\n')
if (argv[0] === 'ps') {
  const state = ${JSON.stringify(state)}
  const override = ${JSON.stringify(join(root, 'foreign'))}
  const path = fs.existsSync(override) ? fs.readFileSync(override, 'utf8') || state + '-foreign' : state
  console.log(JSON.stringify({ ConfigFiles: path + '/compose.yaml', WorkingDir: path }))
} else if (argv.includes('logs')) {
  if (fs.existsSync(${JSON.stringify(join(root, 'fail'))})) {
    console.error('x'.repeat(450) + ' password=fixture-error-token')
    process.exitCode = 17
  } else {
    console.log('ready http://127.0.0.1:3081/?token=fixture-url-token&view=logs')
    console.log('Authorization: Bearer fixture-bearer')
    console.log('{"apiKey":"fixture-json-key","password":"fixture-json-password"} TOKEN=fixture-plain-key')
  }
} else {
  process.exitCode = 70
}
`, { mode: 0o700 })
  const env = {
    ...process.env, PATH: root + ':' + process.env.PATH, HOME: root, HEP_NODE: process.execPath,
    HARNESS_PLATFORM_SERVICE_ROOT: '', HARNESS_PROGRAM_ROOT: program, HEP_DATA_ROOT: '',
    HARNESS_ASSET_ROOT: root, HARNESS_INSTANCE_STATE_ROOT: join(root, 'shared-state'),
    HEP_TEST_INSTANCE_REGISTRY: 'file', DEEPSEEK_API_KEY: 'fixture-ambient-key',
    HEP_PYTHON: join(root, 'unavailable-python'), HARNESS_PYTHON: join(root, 'unavailable-python'),
  }
  const run = (argv, entry = 'apps/cli/hep', extraEnv = {}) => spawnSync(join(program, entry), ['instance', ...argv],
    { cwd: tmpdir(), encoding: 'utf8', timeout: 15_000, env: { ...env, ...extraEnv } })
  return { root, state, config, calls, manifest, save, run, commandTrace: () => readFileSync(calls, 'utf8').trim().split('\n').map(line => JSON.parse(line)) }
}

test('托管日志从两条真实 CLI 入口使用相同登记和脱敏规则，独立于 Python', t => {
  const fx = fixture(t)
  for (const [position, entry] of [[[], 'apps/cli/hep'], [['--repo', fx.root], 'packages/tooling/hep-deploy/platform-support/hep'], [['--repo=' + fx.root], 'apps/cli/hep'], [['--repo=~/'], 'apps/cli/hep']]) {
    const result = fx.run([...position, 'logs', 'example', '--tail=5'], entry)
    assert.equal(result.status, 0, result.error?.message ?? result.stderr)
    assert.equal(result.stdout, 'ready http://127.0.0.1:3081/?token=<redacted>&view=logs\n'
      + 'Authorization: Bearer <redacted>\n{"apiKey":"<redacted>","password":"<redacted>"} TOKEN=<redacted>\n')
  }
  const records = fx.commandTrace()
  for (const record of records.filter(row => row.argv.includes('logs'))) {
    assert.deepEqual(record.argv, ['compose', '--env-file', '/dev/null', '--project-directory', fx.state,
      '-p', 'dsh-dev-example', '-f', fx.config, 'logs', '--no-color', '--tail', '5', 'dsh'])
    assert.deepEqual(record.variables, { DSH_WORKSPACE_HOST: '/fixture/work', DSH_WORKSPACE_PATH: '/work/harness/workspace', DSH_IMAGE_TAG: 'dsh:fixture' })
  }
  assert.equal(records.filter(row => row.argv.includes('logs')).length, 4)
})

test('托管日志拒绝其他工作区登记或同名 Docker 项目，保留无 Docker 读取边界', t => {
  const fx = fixture(t)
  fx.save({ asset_root: join(fx.root, 'another-data-root') })
  const wrongRegistration = fx.run(['logs', 'example'])
  assert.equal(wrongRegistration.status, 1, wrongRegistration.stderr)
  assert.match(wrongRegistration.stderr, /不属于当前工作区/)
  assert.throws(() => readFileSync(fx.calls), { code: 'ENOENT' })
  fx.save({})
  writeFileSync(join(fx.root, 'foreign'), '')
  const wrongDocker = fx.run(['logs', 'example'])
  assert.equal(wrongDocker.status, 1, wrongDocker.stderr)
  assert.match(wrongDocker.stderr, /同名 Docker 项目.*不属于当前实例登记/)
  assert.deepEqual(fx.commandTrace().map(row => row.argv[0]), ['ps'])
})

test('托管日志参数错误及 Docker 失败分别保留退出码与有界脱敏回执', t => {
  const fx = fixture(t)
  for (const args of [['logs', 'example', '--tail', '1.1'], ['logs', 'example', '--follow']]) {
    const result = fx.run(args)
    assert.equal(result.status, 2, result.stderr)
  }
  writeFileSync(join(fx.root, 'fail'), '')
  const result = fx.run(['logs', '--tail', '0', 'example'])
  assert.equal(result.status, 1, result.stderr)
  assert.equal(result.stdout, '')
  assert.match(result.stderr, /docker compose logs.*password=<redacted>/)
  assert.doesNotMatch(result.stderr, /fixture-error-token/)
  assert.ok(result.stderr.length < 470)
})

test('托管日志按 PG 权威读取，只在明确未启用权威时读取历史文件', t => {
  const fx = fixture(t)
  const installed = join(fx.root, 'service')
  const control = join(fx.root, 'fixture-store-reply')
  const storeCalls = join(fx.root, 'store.jsonl')
  mkdirSync(join(installed, 'config'), { recursive: true })
  mkdirSync(join(installed, 'packages/tooling/hep-deploy/platform-support/store'), { recursive: true })
  writeFileSync(join(installed, '.hep/state/config/hep-platform.env'), '')
  writeFileSync(join(installed, 'packages/tooling/hep-deploy/platform-support/store/instance-io-cli.mts'), `
import { appendFileSync, readFileSync } from 'node:fs'
const [operation, program, data, name] = process.argv.slice(2)
appendFileSync(${JSON.stringify(storeCalls)}, JSON.stringify({ operation, program, data, name }) + '\\n')
const result = JSON.parse(readFileSync(${JSON.stringify(control)}, 'utf8'))
if (operation === 'authority') console.log(JSON.stringify({ enabled: result.enabled }))
else if (result.error) { console.error(result.error); process.exitCode = 1 }
else console.log(JSON.stringify(result.value))
`)
  const env = { HARNESS_PLATFORM_SERVICE_ROOT: installed, HEP_TEST_INSTANCE_REGISTRY: '' }
  const stored = JSON.parse(readFileSync(fx.manifest, 'utf8'))
  writeFileSync(control, JSON.stringify({ enabled: true, value: { ...stored, image_tag: 'dsh:postgres' } }))
  const pg = fx.run(['logs', 'example'], 'apps/cli/hep', env)
  assert.equal(pg.status, 0, pg.stderr)
  assert.equal(fx.commandTrace().at(-1).variables.DSH_IMAGE_TAG, 'dsh:postgres')
  const rows = () => readFileSync(storeCalls, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(rows(), [{ operation: 'authority', program: installed, data: fx.root },
    { operation: 'read', program: installed, data: fx.root, name: 'example' }])
  writeFileSync(control, JSON.stringify({ enabled: true, error: '无法访问 PostgreSQL 实例登记' }))
  const disconnected = fx.run(['logs', 'example'], 'apps/cli/hep', env)
  assert.equal(disconnected.status, 1, disconnected.stderr)
  assert.match(disconnected.stderr, /无法访问 PostgreSQL 实例登记/)
  assert.equal(fx.commandTrace().length, 2)
  writeFileSync(control, JSON.stringify({ enabled: false }))
  assert.equal(fx.run(['logs', 'example'], 'packages/tooling/hep-deploy/platform-support/hep', env).status, 0)
  assert.equal(rows().at(-1).operation, 'authority')
  assert.equal(fx.commandTrace().at(-1).variables.DSH_IMAGE_TAG, 'dsh:fixture')
})

test('旧工作区和旧镜像归属按现有固定 Compose 登记读取', t => {
  const fx = fixture(t)
  const legacyRoot = join(fx.root, 'prior-root')
  const oldDirectory = join(legacyRoot, 'shared-state/example')
  const imageId = 'sha256:' + 'a'.repeat(64)
  writeFileSync(join(fx.root, 'workspace.json'), JSON.stringify({
    schemaVersion: 1, id: 'workspace-fixture', legacyRoots: [legacyRoot],
  }))
  fx.save({ asset_root: legacyRoot, image_id: imageId, project_workspace_host: '/fixtures/project' })
  writeFileSync(fx.config, `name: dsh-dev-example
x-hep-trusted-fallback-origin:
  image_id: ${imageId}
  volume: dsh-dev-example-fallback-123456abcdef
services: {}
`)
  writeFileSync(join(fx.root, 'foreign'), oldDirectory)
  const result = fx.run(['logs', 'example', '--tail', '-1'])
  assert.equal(result.status, 0, result.stderr)
  const call = fx.commandTrace().at(-1)
  assert.ok(call.argv.includes('-1'))
  assert.equal(call.variables.DSH_WORKSPACE_PATH, '/work/project')
  assert.equal(call.variables.DSH_IMAGE_TAG, imageId)
  assert.equal(call.variables.DSH_FALLBACK_VOLUME, 'dsh-dev-example_dsh-dev-example-fallback-123456abcdef')
})
