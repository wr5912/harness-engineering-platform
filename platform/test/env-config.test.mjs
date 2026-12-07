import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { ensurePlatformEnvironment, loadEnvironment, parseEnv, platformEnvPath } from '../env/config.mts'
import { nativeModelEnvironment, platformInjectedModelRefEnv } from '../env/model-credential.mts'
import { nativePlatformRuntimeEnvironment, platformRuntimeEnvironment, processBirth } from '../lifecycle.mts'
import { isolatedWorkspace } from '../testkit/index.mts'

const project = fileURLToPath(new URL('../../', import.meta.url))
const cli = join(project, 'platform/env/cli.mts')

test('Node 运维入口在无 Python 的工作区显示帮助、核对数据库、统计存储和预演 MCP 迁移', t => {
  const { root, data, program, env } = isolatedWorkspace(t, 'hep-native-maintenance-')
  writeFileSync(join(data, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: 'workspace-zz-test-native-maintenance' }))
  mkdirSync(join(data, 'mcp'))
  writeFileSync(join(data, 'mcp/manager.json'), JSON.stringify({ schemaVersion: 2, servers: [], groups: [], publicationAuth: { bearerToken: '' } }))
  const options = { encoding: 'utf8', env: { ...process.env, ...env, HARNESS_PROGRAM_ROOT: project,
    HARNESS_MANAGER_WORKSPACE_ROOT: '', HARNESS_BUSINESS_AGENTS_ROOT: '',
    HEP_PYTHON: '/missing-test-python', HARNESS_PYTHON: '/missing-test-python' } }
  const run = (entry, args) => {
    const child = spawnSync(join(project, 'platform', entry), args, options)
    assert.equal(child.status, 0, child.stderr || child.stdout)
    return child.stdout
  }
  for (const args of [[], ['-h'], ['--version'], ['gc', '--help']]) assert.ok(run('hep', args).trim())
  assert.ok(JSON.parse(run('hep', ['db', 'status', '--root', program, '--data-root', data])).state)
  const storage = JSON.parse(run('hep', ['doctor', 'storage', '--root', program, '--data-root', data]))
  assert.equal(storage.workspace, 'workspace-zz-test-native-maintenance')
  const dataArgs = ['--root', program, '--data-root', data]
  const evaluation = JSON.parse(run('hep', ['data', 'migrate-domain', 'evaluation', '--dry-run', ...dataArgs]))
  assert.equal(evaluation.status, 'planned')
  const taskWorkspace = join(root, 'manager-workspace')
  const taskData = join(taskWorkspace, 'harness-engineering-platform-data')
  mkdirSync(taskData, { recursive: true })
  writeFileSync(join(taskWorkspace, '.manager-workspace'), '测试管理工作区\n')
  const tasks = JSON.parse(run('hep', ['data', 'task-files', 'open', '--data-root', taskData, '--json']))
  assert.equal(tasks.task_root, join(taskWorkspace, '.local/tasks', tasks.task_id))
  assert.match(run('hep', ['eval', 'export-decision', 'fixture', '--help']), /hep eval export-decision/)
  assert.match(run('dsh-deploy', ['--help']), /dsh-deploy/)
  const migration = JSON.parse(run('dsh-deploy', ['mcp-migrate', '--dry-run', '--json', '--program-root', program, '--data-root', data]))
  assert.equal(migration.status, 'unchanged')
})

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

test('管理进程只按所属提供方的原生字符串引用注入安装凭据', t => {
  const { root } = workspace(t)
  const key = join(root, 'fixture-model-key')
  writeFileSync(key, 'fixture-model-value\n', { mode: 0o600 })
  const path = platformEnvPath(root)
  ensurePlatformEnvironment(root)
  for (const [provider, ref] of [
    ['local-qwen', 'LOCAL_LLM_API_KEY'],
    ['xiaomi-token-plan-cn', 'XIAOMI_TOKEN_PLAN_CN_API_KEY'],
    ['deepseek-official', 'DEEPSEEK_API_KEY'],
  ]) {
    // 当前选择可以与凭据所有者不同，变量仍由凭据的绑定决定。
    writeFileSync(path, `HEP_LLM_PROVIDER=another-provider\nHEP_LLM_API_KEY_PROVIDER=${provider}\nHEP_LLM_API_KEY_FILE=${key}\n`)
    const configuration = loadEnvironment({ root })
    assert.deepEqual(nativeModelEnvironment(configuration, {}), {
      [ref]: 'fixture-model-value', [platformInjectedModelRefEnv]: ref,
    })
    assert.deepEqual(nativeModelEnvironment(configuration, { [ref]: 'fixture-explicit-value' }), {})
  }
  writeFileSync(path, `HEP_LLM_API_KEY_PROVIDER=external-provider\nHEP_LLM_API_KEY_FILE=${key}\n`)
  assert.deepEqual(nativeModelEnvironment(loadEnvironment({ root }), {}), {})

  const log = t.mock.method(console, 'error', () => {})
  writeFileSync(path, `HEP_LLM_API_KEY_PROVIDER=local-qwen\nHEP_LLM_API_KEY_FILE=${key}-missing\n`)
  assert.deepEqual(nativeModelEnvironment(loadEnvironment({ root }), {}), {})
  assert.equal(log.mock.callCount(), 1)
})

test('原生管理子进程按 PATH 运行 DSH 锁定的 pnpm，父级构建工具保持原版本', async t => {
  const { root } = workspace(t)
  const wrappers = join(root, 'platform/bin')
  const runtime = join(root, 'runtime/pnpm/lib/node_modules/pnpm')
  const lockDir = join(root, 'runtime/adapters/dsh-container')
  const version = '11.28.5'
  const native = join(runtime, 'bin/pnpm.mjs')
  const old = join(root, 'old-pnpm')
  for (const directory of [wrappers, lockDir, join(runtime, 'bin')]) mkdirSync(directory, { recursive: true })
  writeFileSync(join(lockDir, 'source.lock.json'), JSON.stringify({ package_manager: `pnpm@${version}` }))
  writeFileSync(join(runtime, 'package.json'), JSON.stringify({ name: 'pnpm', version, bin: { pnpm: 'bin/pnpm.mjs' } }))
  writeFileSync(native, `#!/bin/sh\nprintf '%s\\n' '${version}'\n`, { mode: 0o755 })
  writeFileSync(old, '#!/bin/sh\nprintf "%s\\n" "10.30.3"\n', { mode: 0o755 })
  writeFileSync(join(wrappers, 'pnpm'), readFileSync(new URL('../bin/pnpm', import.meta.url)), { mode: 0o755 })
  const parent = { PATH: '/usr/bin:/bin', HEP_PNPM: old }
  const environment = await nativePlatformRuntimeEnvironment(root, parent)
  const selected = spawnSync('pnpm', ['--version'], { env: environment, encoding: 'utf8' })
  assert.equal(selected.status, 0, selected.stderr)
  assert.equal(selected.stdout.trim(), version)
  assert.equal(environment.HEP_PNPM, native)
  assert.equal(parent.HEP_PNPM, old)
})

test('已初始化平台检查锁定 pnpm 后再重启，引导和纯平台构建仍可运行', async t => {
  const { program, data, home, env } = isolatedWorkspace(t, 'hep-env-lifecycle-pnpm-')
  const lockDir = join(program, 'runtime/adapters/dsh-container')
  const service = join(data, '.local/platform-service')
  for (const directory of [lockDir, service, join(data, 'config')]) mkdirSync(directory, { recursive: true })
  writeFileSync(join(data, 'workspace.json'), '{"schemaVersion":1,"id":"workspace-pnpm-lifecycle-test"}')
  writeFileSync(join(data, 'config/sites.json'), '{"platform":"/hep/"}')
  writeFileSync(join(lockDir, 'source.lock.json'), '{"package_manager":"pnpm@11.28.5"}')
  const old = join(program, 'old-pnpm'), privateLauncher = join(program, 'private-launcher')
  const buildTrace = join(program, 'build-args.txt')
  mkdirSync(join(program, 'platform/plugin'), { recursive: true })
  writeFileSync(old, '#!/bin/sh\nif [ "$1" = --version ]; then printf "10.30.3\\n"; else printf "%s\\n" "$*" > "$FIXTURE_BUILD_TRACE"; fi\n', { mode: 0o755 })
  writeFileSync(privateLauncher, `#!${process.execPath}
const command = process.argv[3]
console.log(JSON.stringify(command === 'prepare' ? { args: process.argv.slice(4) } : { mode: process.env.FIXTURE_PREFLIGHT_MODE }))
`, { mode: 0o755 })
  const run = (args, extra = {}) => spawnSync(process.execPath, [join(project, 'platform/lifecycle.mts'), ...args], {
    env: { ...env, PATH: '/usr/bin:/bin', COREPACK_HOME: join(home, 'corepack'), HEP_PNPM: old, HEP_PYTHON: privateLauncher, ...extra },
    encoding: 'utf8', timeout: 10_000,
  })
  const blocked = run(['start', '--dry-run'])
  assert.equal(blocked.status, 78, blocked.stdout + blocked.stderr)
  assert.match(blocked.stderr, /pnpm@11\.28\.5.*dsh-platform prepare/)

  const live = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
  await once(live, 'spawn')
  t.after(() => live.kill())
  const birth = processBirth(live.pid)
  assert.ok(birth)
  const prior = JSON.stringify({ pid: live.pid, birth, programRoot: program, dataRoot: data, detached: false })
  const state = join(service, 'state.json')
  writeFileSync(state, prior)
  const restart = run(['restart'])
  assert.equal(restart.status, 1, restart.stdout + restart.stderr)
  assert.match(restart.stderr, /pnpm@11\.28\.5.*原平台进程已保留/)
  assert.equal(readFileSync(state, 'utf8'), prior)
  assert.equal(processBirth(live.pid), birth)
  assert.doesNotThrow(() => process.kill(live.pid, 0))

  const initializing = run(['start', '--dry-run'], { FIXTURE_PREFLIGHT_MODE: 'initialization' })
  assert.equal(initializing.status, 0, initializing.stdout + initializing.stderr)
  assert.equal(JSON.parse(initializing.stdout).mode, 'initialization')
  const build = run(['prepare', '--build-only', '--offline'], { HEP_PYTHON: '/missing-python', FIXTURE_BUILD_TRACE: buildTrace })
  assert.equal(build.status, 0, build.stdout + build.stderr)
  assert.equal(readFileSync(buildTrace, 'utf8').trim(), 'run build')
  const missing = run(['prepare', '--offline', '--use-prebuilt'])
  assert.equal(missing.status, 1, missing.stdout + missing.stderr)
  assert.match(missing.stderr, /离线环境缺少锁定的 pnpm@11\.28\.5/)
  const wrappers = join(program, 'platform/bin'), hostTools = join(home, 'tools')
  for (const dir of [wrappers, hostTools]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(wrappers, 'pnpm'), readFileSync(new URL('../bin/pnpm', import.meta.url)), { mode: 0o755 })
  writeFileSync(join(hostTools, 'pnpm'), '#!/bin/sh\nprintf "11.28.5\\n"\n', { mode: 0o755 })
  const pathOnly = run(['start', '--dry-run'], { HEP_PNPM: '', PATH: `${wrappers}:${hostTools}:/usr/bin:/bin` })
  assert.equal(pathOnly.status, 0, pathOnly.stdout + pathOnly.stderr)
  const runtime = join(program, 'runtime/pnpm/lib/node_modules/pnpm')
  mkdirSync(join(runtime, 'bin'), { recursive: true })
  writeFileSync(join(runtime, 'package.json'), '{"name":"pnpm","version":"11.28.5","bin":"bin/pnpm"}')
  writeFileSync(join(runtime, 'bin/pnpm'), '#!/bin/sh\nprintf "11.28.5\\n"\n', { mode: 0o755 })
  const ready = run(['start', '--dry-run'])
  assert.equal(ready.status, 0, ready.stdout + ready.stderr)
  const prebuilt = run(['prepare', '--offline', '--use-prebuilt'])
  assert.equal(prebuilt.status, 0, prebuilt.stdout + prebuilt.stderr)
  assert.deepEqual(JSON.parse(prebuilt.stdout).args, ['--offline', '--use-prebuilt', '--native-pnpm', join(runtime, 'bin/pnpm')])
})

test('管理进程再启动会重新解析受管凭据并保留显式原生环境', () => {
  const ref = 'XIAOMI_TOKEN_PLAN_CN_API_KEY'
  const explicit = { HEP_LLM_API_KEY_PROVIDER: 'xiaomi-token-plan-cn', [ref]: 'fixture-explicit-key' }
  const previouslyManaged = { ...explicit, [ref]: 'fixture-previous-key', [platformInjectedModelRefEnv]: ref }
  assert.deepEqual(platformRuntimeEnvironment(explicit), explicit)
  assert.deepEqual(platformRuntimeEnvironment(previouslyManaged), { HEP_LLM_API_KEY_PROVIDER: 'xiaomi-token-plan-cn' })
  assert.deepEqual(platformRuntimeEnvironment({ ...previouslyManaged, HEP_LLM_API_KEY_PROVIDER: 'local-qwen' }),
    { HEP_LLM_API_KEY_PROVIDER: 'local-qwen' })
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
