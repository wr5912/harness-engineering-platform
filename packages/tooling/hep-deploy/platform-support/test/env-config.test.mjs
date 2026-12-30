import assert from 'node:assert/strict'
import { execFile, spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { closeSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { ensurePlatformEnvironment, loadEnvironment, parseEnv, platformEnvPath } from '../../../../host/hep-context/contracts/environment.ts'
import { nativeModelEnvironment, platformInjectedModelRefEnv } from '../../../../host/hep-context/contracts/model-credential.ts'
import { contract } from '../../../../host/hep-context/contracts/directory-layout.ts'
import { platformInstallationGeneration } from '../../../../host/hep-context/contracts/installed-workspace-identity.ts'
import { workspaceLocalPath } from '../../../../host/hep-context/contracts/paths.ts'
import { nativePlatformRuntimeEnvironment, platformRuntimeEnvironment, processBirth } from '../../platform-lifecycle.mts'
import { isolatedWorkspace } from '../../../../../tests/support/testkit.mts'
import { resilienceWorkspacePaths } from '../../../../../tests/support/resilience-program.mts'

const project = fileURLToPath(new URL('../../../../../', import.meta.url))
const cli = join(project, 'apps/cli/config.mts')

test('H01 公开配置合同支撑冷安装 CLI 的解释、写锁和拒绝行为', async t => {
  const { root, program, home } = isolatedWorkspace(t, 'hep-cold-environment-')
  const relative = 'packages/host/hep-context'
  const probe = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { loadEnvironment } from '@harness-engineering-platform/hep-context/environment'
    import { DEFAULT_PLATFORM_PORT } from '@harness-engineering-platform/hep-context/environment-schema'
    console.log(loadEnvironment({ root: process.cwd() }).HEP_PLATFORM_PORT.value === DEFAULT_PLATFORM_PORT)
  `], { cwd: join(project, relative), env: { HOME: home }, encoding: 'utf8' })
  assert.equal(probe.status, 0, probe.stderr)
  assert.equal(probe.stdout.trim(), 'true')

  const files = ['apps/cli/hep.mts', 'apps/cli/retired-instance.mts', 'apps/cli/config.mts',
    'packages/tooling/hep-deploy/workspace-layout-lock.mts',
    ...['package.json', 'contracts/paths.ts', 'contracts/environment.ts', 'contracts/environment-schema.ts', 'contracts/config-lock.ts',
      'contracts/migration-file.ts', 'contracts/directory-layout.ts', 'contracts/directory-layout-contract.ts',
      'contracts/directory-layout-error.ts', 'contracts/temporary-gc.ts', 'contracts/temporary-gc-tree.ts',
      'contracts/business-plugin-source.ts',
      'contracts/installed-workspace-identity.ts', 'contracts/strict-json.ts', 'resources/directory-layout.json', 'resources/plugin-catalog.json']
      .map(file => relative + '/' + file)]
  for (const file of files) {
    const target = join(program, file)
    mkdirSync(dirname(target), { recursive: true })
    copyFileSync(join(project, file), target)
  }
  const dependencies = join(program, 'packages/tooling/hep-deploy/platform-support/plugin/node_modules')
  mkdirSync(dependencies, { recursive: true })
  symlinkSync(realpathSync(join(project, 'packages/tooling/hep-deploy/platform-support/plugin/node_modules/zod')), join(dependencies, 'zod'), 'dir')
  const run = (...args) => spawnSync(process.execPath, [join(program, 'apps/cli/hep.mts'), 'config', ...args, '--json'],
    { cwd: root, env: { HOME: home, PATH: '/usr/bin:/bin' }, encoding: 'utf8' })
  const setting = join(program, '.hep/state/config/hep-platform.env')
  const applied = run('set', 'HEP_PLATFORM_PORT=19993', 'HEP_GATEWAY_SHARED_TOKEN_FILE=/fixture/opaque-reference')
  assert.equal(applied.status, 0, applied.stderr || applied.stdout)
  assert.equal(JSON.parse(applied.stdout).path, setting)
  assert.equal(statSync(setting).mode & 0o777, 0o600)
  const before = readFileSync(setting)
  const explained = run('explain')
  assert.equal(explained.status, 0, explained.stderr || explained.stdout)
  const { keys } = JSON.parse(explained.stdout)
  assert.equal(keys.find(item => item.key === 'HEP_PLATFORM_PORT').value, 19993)
  assert.equal(keys.find(item => item.key === 'HEP_GATEWAY_SHARED_TOKEN_FILE').value, '[已脱敏]')
  assert.doesNotMatch(explained.stdout, /opaque-reference/u)

  const { openConfigLock, tryConfigLock } = await import(new URL('../../../../../' + relative + '/contracts/config-lock.ts', import.meta.url).href)
  const lock = openConfigLock(setting + '.lock')
  try {
    assert.equal(tryConfigLock(lock), true)
    const busy = run('set', 'HEP_PLATFORM_PORT=19994')
    assert.equal(busy.status, 1, busy.stderr || busy.stdout)
    assert.match(JSON.parse(busy.stdout).error, /正在被另一个配置操作编辑/u)
  } finally { closeSync(lock) }
  const bad = run('set', 'HEP_INSTANCE_PORT=19994')
  assert.equal(bad.status, 1, bad.stderr || bad.stdout)
  assert.equal(JSON.parse(bad.stdout).issues[0].id, 'C-CFG-01')
  assert.deepEqual(readFileSync(setting), before)
})

test('Node 运维入口在无 Python 时核对当前配置并拒绝已退役的部署命令', t => {
  const { root, env } = isolatedWorkspace(t, 'hep-native-maintenance-')
  const { program, data, home, business, managerWorkspace } = resilienceWorkspacePaths(root)
  for (const directory of [root, program, data, home, business]) {
    mkdirSync(directory, { recursive: true })
    const initialized = spawnSync('git', ['-C', directory, 'init', '-q'], { encoding: 'utf8' })
    assert.equal(initialized.status, 0, initialized.stderr)
  }
  writeFileSync(join(managerWorkspace, '.manager-workspace'), '测试管理工作区\n')
  writeFileSync(join(data, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: 'workspace-zz-test-native-maintenance' }))
  mkdirSync(join(data, 'mcp'))
  writeFileSync(join(data, 'mcp/manager.json'), JSON.stringify({ schemaVersion: 2, servers: [], groups: [], publicationAuth: { bearerToken: '' } }))
  const options = { encoding: 'utf8', env: { ...process.env, ...env, HARNESS_PROGRAM_ROOT: project,
    HEP_DATA_ROOT: data, HARNESS_ASSET_ROOT: data, HARNESS_MANAGER_DSH_HOME: home,
    HARNESS_MANAGER_WORKSPACE_ROOT: '', HARNESS_BUSINESS_AGENTS_ROOT: '',
    HEP_PYTHON: '/missing-test-python', HARNESS_PYTHON: '/missing-test-python' } }
  const run = (entry, args) => {
    const path = entry === 'hep' ? 'apps/cli/hep' : 'packages/tooling/hep-deploy/platform-support/dsh-deploy'
    const child = spawnSync(join(project, path), args, options)
    assert.equal(child.status, 0, child.stderr || child.stdout || child.error?.message)
    return child.stdout
  }
  for (const args of [[], ['-h'], ['--version'], ['gc', '--help']]) assert.ok(run('hep', args).trim())
  assert.ok(JSON.parse(run('hep', ['db', 'status', '--root', program, '--data-root', data])).state)
  const storage = JSON.parse(run('hep', ['doctor', 'storage', '--root', program, '--data-root', data]))
  assert.equal(storage.workspace, 'workspace-zz-test-native-maintenance')
  const dataArgs = ['--root', program, '--data-root', data]
  assert.match(run('hep', ['data', 'reconcile', 'evaluation', '--help', ...dataArgs]), /hep data reconcile evaluation/)
  const legacyEvaluation = spawnSync(join(project, 'apps/cli/hep'),
    ['data', 'migrate-domain', 'evaluation', '--dry-run', ...dataArgs, '--json'], options)
  assert.equal(legacyEvaluation.status, 2, legacyEvaluation.error?.message)
  assert.equal(JSON.parse(legacyEvaluation.stdout).error.code, 'unknown_command')
  const tasks = JSON.parse(run('hep', ['data', 'task-files', 'open', '--data-root', data, '--json']))
  assert.equal(tasks.task_root, join(managerWorkspace, '.tmp', tasks.task_id))
  assert.match(run('hep', ['eval', 'export-decision', 'fixture', '--help']), /hep eval export-decision/)
  assert.match(run('dsh-deploy', ['--help']), /dsh-deploy/)
  for (const args of [['mcp-migrate'], ['relocate'], ['update', '--remote-data-root', data]]) {
    const deprecated = spawnSync(join(project, 'packages/tooling/hep-deploy/platform-support/dsh-deploy'), args, options)
    assert.notEqual(deprecated.status, 0)
    assert.match(deprecated.stderr, /未知命令|不支持的选项/)
  }
})

function workspace(t) {
  const { program: root, data: dataRoot, env } = isolatedWorkspace(t, 'hep-env-config-')
  const stateRoot = env.HARNESS_INSTANCE_STATE_ROOT
  const run = (...args) => spawnSync(process.execPath, [
    cli, ...args, '--program-root', root, '--data-root', dataRoot, '--json',
  ], { encoding: 'utf8', env: { ...process.env, ...env, HARNESS_PROGRAM_ROOT: project } })
  return { root, dataRoot, stateRoot, run }
}

test('公开平台启动预检在无 Python 时报告未初始化工作区且保留 Git 失败状态', t => {
  const { root, program, home, env } = isolatedWorkspace(t, 'hep-bootstrap-preflight-')
  const bin = join(root, 'fixture-tools'), cwd = join(root, 'unrelated cwd'), missing = join(root, 'missing data')
  const lockDirectory = join(program, 'packages/runtime/hep-business-runtime/adapter')
  const managerStart = join(program, 'apps/cli/manager-start.mts')
  for (const directory of [bin, cwd, lockDirectory, dirname(managerStart), join(program, 'packages/tooling/hep-deploy')]) mkdirSync(directory, { recursive: true })
  symlinkSync(join(project, 'packages/tooling/hep-deploy/platform-support'), join(program, 'packages/tooling/hep-deploy/platform-support'), 'dir')
  symlinkSync(join(project, 'apps/cli/manager-start.mts'), managerStart)
  for (const file of ['apps/cli/package.json', 'apps/cli/paths.mts']) {
    copyFileSync(join(project, file), join(program, file))
  }
  const context = 'packages/host/hep-context'
  mkdirSync(dirname(join(program, context)), { recursive: true })
  symlinkSync(join(project, context), join(program, context), 'dir')
  const lockBytes = readFileSync(join(project, 'packages/runtime/hep-business-runtime/adapter/source.lock.json'))
  const lock = JSON.parse(lockBytes)
  writeFileSync(join(lockDirectory, 'source.lock.json'), lockBytes)
  for (const tool of ['bash', 'dirname', 'uname', 'readlink', 'realpath', 'mkdir', 'mktemp', 'flock']) {
    symlinkSync('/usr/bin/' + tool, join(bin, tool))
  }
  const trace = join(root, 'unexpected-tool-call')
  for (const [tool, version] of [
    ['git', 'git version 2.40.0'], ['dsh', lock.cli_version], ['pnpm', lock.package_manager.split('@').at(-1)],
  ]) {
    const versionArgs = tool === 'git'
      ? '[ "$#" -eq 3 ] && [ "$1" = -c ] && [ "$2" = core.hooksPath=/dev/null ] && [ "$3" = --version ]'
      : '[ "$#" -eq 1 ] && [ "$1" = --version ]'
    const gitIdentity = tool === 'git' ? 'if [ "${1:-}" = -C ]; then exec /usr/bin/git "$@"; fi\n' : ''
    writeFileSync(join(bin, tool), `#!/bin/sh
${gitIdentity}if ${versionArgs}; then
  printf '%s\\n' '${version}'
  exit 0
fi
printf '%s\\n' '${tool}' >> "$FIXTURE_UNEXPECTED"
exit 91
`, { mode: 0o755 })
  }
  const options = { cwd, timeout: 20_000, encoding: 'utf8', env: {
    ...env, PATH: bin, HEP_NODE: process.execPath, HEP_DSH: join(bin, 'dsh'), HEP_PNPM: join(bin, 'pnpm'),
    HEP_PYTHON: join(bin, 'no-python'), HARNESS_PYTHON: join(bin, 'no-python'),
    HEP_DATA_ROOT: missing, HARNESS_ASSET_ROOT: missing, HEP_OFFLINE: '1', FIXTURE_UNEXPECTED: trace,
  } }
  const url = 'https://platform.example.invalid/hep/'
  const args = ['--host', '127.0.0.1', '--port', '18731', '--public-url', url, '--dry-run']
  const direct = spawnSync(process.execPath, [managerStart, ...args], options)
  assert.equal(direct.status, 0, direct.stderr || direct.stdout)
  const expected = JSON.parse(direct.stdout)
  assert.equal(expected.mode, 'initialization')
  assert.equal(expected.asset_root, missing)
  assert.equal(expected.base_url, 'http://127.0.0.1:18731/hep/')
  assert.equal(expected.public_url, url)
  const run = (entry, command) => {
    const path = entry === 'hep' ? 'apps/cli/hep' : 'packages/tooling/hep-deploy/platform-support/dsh-platform'
    return spawnSync(join(project, path), [...command, 'start', ...args], options)
  }
  for (const [entry, command] of [['hep', ['platform']], ['dsh-platform', []]]) {
    const preview = run(entry, command)
    assert.equal(preview.status, 0, preview.stderr || preview.stdout)
    assert.deepEqual(JSON.parse(preview.stdout), { ...expected, node_heap_mb: 8192 })
  }

  writeFileSync(join(bin, 'git'), '#!/bin/sh\nif [ "${1:-}" = -C ]; then exec /usr/bin/git "$@"; fi\nexit 1\n', { mode: 0o755 })
  const rejected = run('hep', ['platform'])
  assert.equal(rejected.status, 78, rejected.stderr || rejected.stdout)
  assert.match(rejected.stderr, /启动依赖不可用：git/u)
  assert.equal(rejected.stdout, '')
  assert.equal(existsSync(missing), false)
  assert.equal(existsSync(trace), false)
  assert.deepEqual(readdirSync(home), [])
  assert.deepEqual(readdirSync(env.HARNESS_MANAGER_DSH_HOME), [])
})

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
  assert.deepEqual(readdirSync(join(root, '.tmp/work')), [])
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
  const wrappers = join(root, 'packages/tooling/hep-deploy/platform-support/bin')
  const runtime = join(root, '.hep/toolchain/installed/pnpm/lib/node_modules/pnpm')
  const lockDir = join(root, 'packages/runtime/hep-business-runtime/adapter')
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

test('源码自启动交接已准备的原生 pnpm 入口', async t => {
  const { program, data, home, env } = isolatedWorkspace(t, 'hep-source-autostart-pnpm-')
  const lock = join(program, 'packages/runtime/hep-business-runtime/adapter')
  const userTools = join(home, 'bin')
  const runtime = join(home, 'native tools')
  for (const directory of [lock, userTools, runtime]) mkdirSync(directory, { recursive: true })
  const pnpm = join(runtime, 'pnpm.mjs')
  writeFileSync(pnpm, '#!/bin/sh\nprintf "11.28.5\\n"\n', { mode: 0o700 })
  writeFileSync(join(userTools, 'loginctl'), '#!/bin/sh\nprintf "Linger=yes\\n"\n', { mode: 0o700 })
  writeFileSync(join(userTools, 'systemctl'), '#!/bin/sh\nexit 0\n', { mode: 0o700 })
  writeFileSync(join(lock, 'source.lock.json'), '{"package_manager":"pnpm@11.28.5"}')
  const id = 'workspace-zz-test-autostart-pnpm'
  writeFileSync(join(data, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id }))
  const ready = await nativePlatformRuntimeEnvironment(program, { ...env, PATH: '/usr/bin:/bin', HEP_PNPM: pnpm })
  assert.equal(ready.HEP_PNPM, pnpm)
  const result = spawnSync(process.execPath, [join(project, 'apps/cli/platform.mts'), 'autostart', 'enable'], {
    env: { ...env, HEP_PNPM: pnpm, PATH: [userTools, '/usr/bin', '/bin'].join(':') },
    encoding: 'utf8', timeout: 10_000,
  })
  assert.equal(result.status, 0, result.stdout + result.stderr)
  const unit = readFileSync(join(home, '.config/systemd/user', 'hep-platform-' + id + '.service'), 'utf8')
  const assignment = unit.split('\n').find(line => line.startsWith('Environment="HEP_PNPM='))
  assert.ok(assignment, '源码服务必须记录已准备的包管理器入口')
  const selected = JSON.parse(assignment.slice('Environment='.length)).slice('HEP_PNPM='.length)
  const restored = await nativePlatformRuntimeEnvironment(program, { ...env, PATH: '/usr/bin:/bin', HEP_PNPM: selected })
  assert.equal(restored.HEP_PNPM, pnpm)

  const local = workspaceLocalPath(program, 'toolchain/pnpm', '11.28.5', 'node_modules/pnpm')
  const localPnpm = join(local, 'bin/pnpm.mjs')
  mkdirSync(dirname(localPnpm), { recursive: true })
  copyFileSync(pnpm, localPnpm)
  writeFileSync(join(local, 'package.json'), '{"name":"pnpm","version":"11.28.5","bin":{"pnpm":"bin/pnpm.mjs"}}')
  unlinkSync(pnpm)
  const recovered = spawnSync('/bin/sh', ['-ec', `
    load() { . "$(dirname -- "$0")/tool-env.sh"; }
    load --platform-recovery
    "$HEP_NODE" --input-type=module -e '
      const { preparedNativePnpmAsync } = await import(process.argv[1])
      console.log(JSON.stringify({ pnpm: await preparedNativePnpmAsync(process.argv[2], process.env),
        state: process.env.HEP_PROGRAM_LOCAL }))
    ' "$1" "$2"
  `, join(project, 'packages/tooling/hep-deploy/platform-support/dsh-platform'),
  join(project, 'packages/tooling/hep-deploy/build/build-env.mts'), program], {
    env: { ...env, HARNESS_PROGRAM_ROOT: project, HEP_NODE: process.execPath, HEP_PNPM: selected, PATH: '/usr/bin:/bin',
      HEP_PROGRAM_LOCAL: workspaceLocalPath(program), HEP_AUTOSTART_STATE_ROOT: '' },
    encoding: 'utf8', timeout: 10_000,
  })
  assert.equal(recovered.status, 0, recovered.stdout + recovered.stderr)
  assert.deepEqual(JSON.parse(recovered.stdout), { pnpm: localPnpm, state: workspaceLocalPath(project) })
})

test('已初始化平台检查锁定 pnpm 后再重启，引导和纯平台构建仍可运行', async t => {
  const { root, home, env } = isolatedWorkspace(t, 'hep-env-lifecycle-pnpm-')
  const program = join(root, contract.repositories.program), data = join(root, contract.splitWorkspace.data)
  Object.assign(env, { HARNESS_PROGRAM_ROOT: program, HEP_ROOT: program, HARNESS_ASSET_ROOT: data, HEP_DATA_ROOT: data })
  const lockDir = join(program, 'packages/runtime/hep-business-runtime/adapter')
  const service = join(data, '.hep/state/platform-service')
  for (const directory of [lockDir, service, join(data, 'config')]) mkdirSync(directory, { recursive: true })
  writeFileSync(join(data, 'workspace.json'), '{"schemaVersion":1,"id":"workspace-pnpm-lifecycle-test"}')
  writeFileSync(join(data, 'config/sites.json'), '{"platform":"/hep/"}')
  writeFileSync(join(lockDir, 'source.lock.json'), '{"package_manager":"pnpm@11.28.5"}')
  const old = join(program, 'old-pnpm'), unavailablePython = join(program, 'missing-python')
  const buildTrace = join(program, 'build-args.txt')
  for (const directory of ['apps/cli', 'packages/tooling/hep-deploy/platform-support/plugin', 'packages/tooling/hep-deploy/platform-support/profile', 'packages/tooling/hep-deploy/profile']) mkdirSync(join(program, directory), { recursive: true })
  writeFileSync(old, '#!/bin/sh\nif [ "$1" = --version ]; then printf "10.30.3\\n"; else printf "%s\\n" "$*" > "$FIXTURE_BUILD_TRACE"; fi\n', { mode: 0o755 })
  writeFileSync(join(program, 'apps/cli/manager-start.mts'),
    'console.log(JSON.stringify({ mode: process.env.FIXTURE_PREFLIGHT_MODE }))\n')
  writeFileSync(join(program, 'packages/tooling/hep-deploy/profile/prepare.mts'),
    'console.log(JSON.stringify({ args: process.argv.slice(2) }))\n')
  const run = (args, extra = {}) => spawnSync(process.execPath, [join(project, 'apps/cli/platform.mts'), ...args], {
    env: { ...env, PATH: '/usr/bin:/bin', COREPACK_HOME: join(home, 'corepack'), HEP_PNPM: old,
      HEP_PYTHON: unavailablePython, HARNESS_PYTHON: unavailablePython, ...extra },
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
  const wrappers = join(program, 'packages/tooling/hep-deploy/platform-support/bin'), hostTools = join(home, 'tools')
  for (const dir of [wrappers, hostTools]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(wrappers, 'pnpm'), readFileSync(new URL('../bin/pnpm', import.meta.url)), { mode: 0o755 })
  writeFileSync(join(hostTools, 'pnpm'), '#!/bin/sh\nprintf "11.28.5\\n"\n', { mode: 0o755 })
  const pathOnly = run(['start', '--dry-run'], { HEP_PNPM: '', PATH: `${wrappers}:${hostTools}:/usr/bin:/bin` })
  assert.equal(pathOnly.status, 0, pathOnly.stdout + pathOnly.stderr)
  const runtime = join(program, '.hep/toolchain/installed/pnpm/lib/node_modules/pnpm')
  mkdirSync(join(runtime, 'bin'), { recursive: true })
  writeFileSync(join(runtime, 'package.json'), '{"name":"pnpm","version":"11.28.5","bin":"bin/pnpm"}')
  writeFileSync(join(runtime, 'bin/pnpm'), '#!/bin/sh\nprintf "11.28.5\\n"\n', { mode: 0o755 })
  const installedTools = join(program, '.hep/toolchain/installed/bin')
  mkdirSync(installedTools, { recursive: true })
  writeFileSync(join(installedTools, 'hep-env.sh'), '#!/bin/sh\n')
  const missingReceipt = run(['start', '--dry-run'])
  assert.notEqual(missingReceipt.status, 0)
  assert.match(missingReceipt.stderr, /缺少安装回执/)
  const stateRoot = join(program, '.hep/state')
  mkdirSync(stateRoot, { recursive: true })
  const dependencies = 'packages/tooling/hep-deploy/platform-support/plugin/node_modules'
  mkdirSync(join(program, dependencies))
  symlinkSync(realpathSync(join(project, dependencies, 'zod')), join(program, dependencies, 'zod'), 'dir')
  const commit = 'a'.repeat(40), origin = 'https://example.invalid/platform-fixture.git'
  writeFileSync(join(stateRoot, 'installation.json'), JSON.stringify({
    schemaVersion: 1,
    installationGeneration: platformInstallationGeneration,
    package: { commit },
    data: { workspaceId: 'workspace-pnpm-lifecycle-test' },
    source: { programOrigin: origin, dataOrigin: origin },
    workspace: { directoryLayoutVersion: contract.splitWorkspace.version,
      repositories: [['control', '.'], ['manager-home', contract.repositories.managerHome], ['business', contract.repositories.business]]
        .map(([name, path]) => ({ name, path, commit, origin })) },
  }))
  const config = join(stateRoot, 'config')
  mkdirSync(config, { recursive: true })
  writeFileSync(join(config, 'hep-platform.env'), [
    'HEP_INSTANCE_PG_ENABLED=true', 'HEP_BUSINESS_CONTROL_PG_ENABLED=true', 'HEP_EVALUATION_PG_ENABLED=true',
    'HEP_DATABASE_URL_FILE=' + join(config, 'fixture.url'),
  ].join('\n') + '\n')
  const ready = run(['start', '--dry-run'])
  assert.equal(ready.status, 0, ready.stdout + ready.stderr)
  const prebuilt = run(['prepare', '--offline', '--use-prebuilt'])
  assert.equal(prebuilt.status, 0, prebuilt.stdout + prebuilt.stderr)
  assert.deepEqual(JSON.parse(prebuilt.stdout).args, ['prepare', '--offline', '--use-prebuilt', '--native-pnpm', join(runtime, 'bin/pnpm')])
})

function directRestartFixture(t) {
  const { root, program, data, env } = isolatedWorkspace(t, 'hep-direct-restart-')
  const lock = join(program, 'packages/runtime/hep-business-runtime/adapter')
  const service = join(data, '.hep/state/platform-service')
  const dependencies = 'packages/tooling/hep-deploy/platform-support/plugin/node_modules'
  for (const path of [lock, service, join(program, dependencies), join(program, 'apps/cli'), join(data, 'config')]) {
    mkdirSync(path, { recursive: true })
  }
  symlinkSync(realpathSync(join(project, dependencies, 'zod')), join(program, dependencies, 'zod'), 'dir')
  writeFileSync(join(data, 'workspace.json'), '{"schemaVersion":1,"id":"workspace-zz-test-direct-restart"}')
  writeFileSync(join(data, 'config/sites.json'), '{"platform":"/hep/"}')
  writeFileSync(join(lock, 'source.lock.json'), '{"package_manager":"pnpm@11.28.5"}')
  const pnpm = join(root, 'fixture-pnpm')
  writeFileSync(pnpm, '#!/bin/sh\nprintf "11.28.5\\n"\n', { mode: 0o700 })
  const listenAddress = new URL('../../../../host/hep-context/contracts/listen-address.ts', import.meta.url)
  writeFileSync(join(program, 'apps/cli/manager-start.mts'), `
    import { createServer } from 'node:http'
    import { parseArgs } from 'node:util'
    import { checkListenPort } from ${JSON.stringify(listenAddress.href)}
    const { values } = parseArgs({ options: {
      host: { type: 'string' }, port: { type: 'string' }, 'public-url': { type: 'string' }, 'dry-run': { type: 'boolean' }
    } })
    if (values['dry-run']) console.log('{}')
    else {
      const port = Number(values.port)
      try { await checkListenPort(values.host, port) }
      catch (error) { console.error('dsh-platform: ' + error.message); process.exit(78) }
      const server = createServer((_, response) => response.end('new platform'))
      process.on('SIGTERM', () => server.close())
      server.listen(port, values.host)
    }
  `)
  const run = (...args) => promisify(execFile)(process.execPath, [join(project, 'apps/cli/platform.mts'), ...args],
    { env: { ...env, PATH: '/usr/bin:/bin', HEP_PNPM: pnpm }, encoding: 'utf8', timeout: 10_000 })
  const state = join(service, 'state.json')
  const record = (pid, port) => writeFileSync(state, JSON.stringify({
    pid, birth: processBirth(pid), programRoot: program, dataRoot: data, detached: true,
    host: '127.0.0.1', port, url: 'http://127.0.0.1:' + port + '/hep/', phase: 'running', log: join(service, 'platform.log'),
  }))
  const readState = () => JSON.parse(readFileSync(state, 'utf8'))
  return { root, run, record, readState }
}

async function oldPlatformListener(t, root) {
  const entry = join(root, 'old-platform.mjs')
  writeFileSync(entry, `
    import { fork } from 'node:child_process'
    import { createServer } from 'node:net'
    import { fileURLToPath } from 'node:url'
    if (process.argv.includes('--listener')) {
      const server = createServer()
      process.on('SIGTERM', () => {})
      process.on('SIGUSR1', () => server.close(() => process.exit(0)))
      server.listen(0, '127.0.0.1', () => process.send({ pid: process.pid, port: server.address().port }))
    } else {
      process.on('SIGTERM', () => process.exit(0))
      fork(fileURLToPath(import.meta.url), ['--listener']).once('message', listener => process.send(listener))
    }
  `)
  const leader = spawn(process.execPath, [entry], { detached: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] })
  t.after(() => leader.kill('SIGTERM'))
  const exited = once(leader, 'exit')
  const [listener] = await once(leader, 'message', { signal: AbortSignal.timeout(5000) })
  const birth = processBirth(listener.pid)
  assert.ok(birth)
  const release = () => { if (processBirth(listener.pid) === birth) process.kill(listener.pid, 'SIGUSR1') }
  t.after(release)
  return { leader, exited, listener, release }
}

test('直接重启在组首先退出时等待旧监听释放', async t => {
  const { root, run, record, readState } = directRestartFixture(t)
  const { leader, exited, listener, release } = await oldPlatformListener(t, root)
  record(leader.pid, listener.port)
  const started = run('restart', '--host', '127.0.0.1', '--port', String(listener.port))
    .then(result => ({ result }), error => ({ error }))
  try {
    const stopped = await Promise.race([exited.then(() => true), started])
    assert.equal(stopped, true, stopped?.error?.stderr)
    assert.ok(processBirth(listener.pid), '同组监听子进程仍在运行')
    const early = await Promise.race([started, delay(1500)])
    assert.equal(early, undefined, early?.error?.stderr || early?.result?.stdout)
    assert.equal(readState().pid, leader.pid)
    release()
    const { result, error } = await started
    assert.ifError(error)
    assert.match(result.stdout, /平台已启动/u)
    assert.notEqual(readState().pid, leader.pid)
  } finally {
    release()
    await run('stop')
  }
})

test('直接重启继续拒绝无关进程占用的端口', async t => {
  const { run, record } = directRestartFixture(t)
  const unrelated = createServer().listen(0, '127.0.0.1')
  t.after(() => new Promise(resolve => unrelated.close(resolve)))
  await once(unrelated, 'listening')
  const existing = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' })
  t.after(() => existing.kill('SIGTERM'))
  await once(existing, 'spawn')
  const { port } = unrelated.address()
  record(existing.pid, port)
  await assert.rejects(run('restart', '--host', '127.0.0.1', '--port', String(port)), { code: 78, stderr: /平台端口不可用/u })
  assert.equal(unrelated.listening, true)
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
  const { root, dataRoot, stateRoot, run } = workspace(t)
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
  assert.deepEqual(readdirSync(join(dataRoot, '.tmp/work')), [])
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
  const result = spawnSync(process.execPath, [join(project, 'scripts/check/runner.mts'), '--root', root, '--point', 'H', '--json'], { encoding: 'utf8' })
  assert.equal(result.status, 1, result.stderr)
  assert.deepEqual(JSON.parse(result.stdout).repositories[0].checks.map(rule => [rule.id, rule.status]), [
    ['C-CFG-01', 'fail'], ['C-CFG-05', 'fail'],
  ])
})

test('systemd 启动终态区分配置错误、排队和自动恢复', async () => {
  const { assertSystemdStartup } = await import('../../platform-lifecycle.mts')
  const failed = { ActiveState: 'failed', SubState: 'failed', Result: 'exit-code', ExecMainStatus: '78' }
  const restarting = { ActiveState: 'activating', SubState: 'auto-restart', Result: 'exit-code', ExecMainStatus: '1' }
  for (const recovering of [true, false]) {
    assert.throws(() => assertSystemdStartup(failed, 'journal', recovering),
      error => error.exitCode === 78 && /ExecMainStatus=78/.test(error.message))
    assert.throws(() => assertSystemdStartup({ ...failed, ExecMainStatus: '1' }, 'journal', recovering), /启动失败/)
    assert.doesNotThrow(() => assertSystemdStartup({ ActiveState: 'inactive', Job: '42' }, 'journal', recovering))
    assert.doesNotThrow(() => assertSystemdStartup({ ActiveState: 'active', SubState: 'running' }, 'journal', recovering))
  }
  assert.throws(() => assertSystemdStartup(restarting, 'journal'), /启动失败/)
  assert.doesNotThrow(() => assertSystemdStartup(restarting, 'journal', true))
  assert.throws(() => assertSystemdStartup({ ...restarting, ExecMainStatus: '78' }, 'journal', true), { exitCode: 78 })
})

test('自启动工具配置无效时返回阻止重复重启的退出码', t => {
  const { root } = isolatedWorkspace(t, 'hep-recovery-bad-tool-')
  const launcher = join(project, 'packages/tooling/hep-deploy/platform-support/dsh-platform')
  const env = { ...process.env, HEP_NODE: join(root, 'missing-node') }
  const recovery = spawnSync(launcher, ['start', '--foreground', '--recover'], { env, encoding: 'utf8' })
  assert.equal(recovery.status, 78, recovery.stderr)
  assert.match(recovery.stderr, /HEP_NODE 指向的文件不可执行/)
  const interactive = spawnSync(launcher, ['start'], { env, encoding: 'utf8' })
  assert.equal(interactive.status, 2, interactive.stderr)
})

test('就绪探测拒绝旧监听的 HTTP，确认响应后再次核对进程', async t => {
  const { waitForPlatformHttp } = await import('../../platform-readiness.mts')
  const request = t.mock.method(globalThis, 'fetch', async () => new Response('running'))
  const options = { timeout: 1000, url: 'http://127.0.0.1/', full: true, ownsListener: () => false }
  await assert.rejects(waitForPlatformHttp({ ...options, checkProcess() { throw Error('已退出') } }), /已退出/)
  assert.equal(request.mock.callCount(), 0)
  let checked = 0
  await assert.rejects(waitForPlatformHttp({ ...options, ownsListener: () => true,
    checkProcess() { if (++checked === 2) throw Error('已被替换') } }), /已被替换/)
  assert.equal(request.mock.callCount(), 1)
})
