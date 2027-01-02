import assert from 'node:assert/strict'
import { execFile, spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { connect, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { automaticPublicIPv4, launchAddress, lockPlatformServiceOperation, managedState, ownsPort, platformNodeOptions, platformRuntimeEnvironment, processBirth, processHeapMb, renderAutostartUnit, systemdUserEnvironment } from '../../packages/tooling/hep-deploy/platform-lifecycle.mts'
import { handoffService } from '../../packages/tooling/hep-deploy/bootstrap/server.mts'
import { platformListeners } from '../../packages/tooling/hep-deploy/platform-service-state.mts'
import { managementHostBundleInputs } from '../../packages/tooling/hep-deploy/profile/management-host-bundle.mts'
import { linkNativeManagementPackagePeers } from '../../packages/tooling/hep-deploy/profile/native-package-links.mts'
import { pluginCatalogSourcePath, readProgramPluginCatalog } from '../../packages/host/hep-context/contracts/plugin-catalog.ts'
import { lfxRuntimeDirectory } from '../../packages/host/hep-mcp/contracts/lfx-runtime-layout.ts'
import { installedToolBin } from '../../packages/tooling/hep-deploy/bundle-layout.mts'
import { inspectLayout, workspaceDirectoryLayout } from '../../packages/host/hep-context/contracts/directory-layout.ts'
import { setEnvironment } from '../../packages/host/hep-context/contracts/environment.ts'
import { initializeTestWorkspace, prepareResilienceProgram, prepareResilienceWorkspace, resilienceWorkspacePaths, useInstallationFixtureIdentity } from '../support/resilience-program.mts'

const sourceProgram = fileURLToPath(new URL('../../', import.meta.url))

test('终止 hep 时取消实例命令并等待清理结束', { timeout: 15_000 }, async t => {
  const program = mkdtempSync(join(tmpdir(), 'hep-cli-cancel-'))
  const adapter = join(program, 'packages/runtime/hep-business-runtime/adapter')
  const apps = join(program, 'apps/cli')
  mkdirSync(adapter, { recursive: true })
  mkdirSync(apps, { recursive: true })
  mkdirSync(join(program, 'packages/tooling'), { recursive: true })
  for (const file of ['hep.mts', 'retired-instance.mts']) copyFileSync(join(sourceProgram, 'apps/cli', file), join(apps, file))
  for (const path of ['packages/host', 'packages/tooling/hep-deploy']) symlinkSync(join(sourceProgram, path), join(program, path))
  const receipt = join(program, 'cancelled')
  writeFileSync(join(adapter, 'managed-instance-up.mts'), `
    import { writeFileSync } from 'node:fs'
    process.once('SIGTERM', () => setTimeout(() => {
      writeFileSync(${JSON.stringify(receipt)}, 'cancelled')
      process.exit(143)
    }, 30))
    console.log(process.pid)
    setInterval(() => {}, 1_000)
  `)
  const child = spawn(process.execPath, [join(apps, 'hep.mts'), 'instance', 'up'], {
    env: { ...process.env, HEP_NODE: process.execPath }, stdio: ['ignore', 'pipe', 'pipe'],
  })
  let worker, birth
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    if (birth && processBirth(worker) === birth) process.kill(worker, 'SIGKILL')
    rmSync(program, { recursive: true, force: true })
  })
  const [ready] = await once(child.stdout, 'data', { signal: AbortSignal.timeout(7_000) })
  worker = Number(ready.toString().trim())
  assert.ok(Number.isSafeInteger(worker) && worker > 1)
  birth = processBirth(worker)
  assert.ok(birth)
  const completed = once(child, 'exit', { signal: AbortSignal.timeout(7_000) })
  assert.equal(child.kill('SIGTERM'), true)
  const status = await completed
  assert.equal(readFileSync(receipt, 'utf8'), 'cancelled')
  assert.deepEqual(status, [143, null])
  assert.notEqual(processBirth(worker), birth)
})

test('七仓韧性夹具使用分离数据根并复用已准备的工具', t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-resilience-layout-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const source = join(root, 'source'), destination = join(root, 'fixture')
  const write = (path, data) => {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, data)
  }
  write(join(source, '.hep/sources.json'), JSON.stringify({ directory_layout_version: 3, repositories: {
    platform_plugins: { url: 'file:///platform-plugins' }, business_plugins: { url: 'file:///business-plugins' },
  } }))
  write(join(source, 'manager-workspace/.manager-workspace'), '')
  write(join(source, 'tools/hep-lab'), '#!/bin/sh\n')
  const { program } = resilienceWorkspacePaths(source)
  const input = join('.hep/state/deploy-platform-assets', process.arch === 'arm64' ? 'arm64' : 'amd64')
  const installed = '.hep/toolchain/installed'
  write(join(program, installed, 'dsh/apps/cli/lib/bin.js'), 'locked DSH')
  write(join(program, installed, 'pnpm/bin/pnpm'), 'locked pnpm')
  write(join(program, input, 'dsh/apps/cli/lib/bin.js'), 'DSH')
  write(join(program, input, 'data/workspace.json'), '{}')

  const target = resilienceWorkspacePaths(destination, source)
  prepareResilienceWorkspace(destination, program)
  assert.deepEqual(resilienceWorkspacePaths(destination), target)
  assert.equal(target.data, join(destination, 'harness-engineering-platform-data'))
  assert.equal(Object.keys(workspaceDirectoryLayout(destination).repositories).length, 7)
  assert.deepEqual(inspectLayout(destination).issues, [])
  assert.equal(realpathSync(join(target.program, input, 'dsh')), join(program, input, 'dsh'))
  assert.equal(existsSync(join(target.program, installed, 'dsh')), false)
  assert.equal(realpathSync(join(target.program, installed, 'pnpm')), join(program, installed, 'pnpm'))
  assert.equal(existsSync(join(target.program, input, 'data')), false)
})

test('启用下载代理后，实际平台子进程仍直连并保留业务环境', () => {
  const names = ['http_proxy', 'https_proxy', 'HTTP_PROXY', 'HTTPS_PROXY', 'all_proxy', 'ALL_PROXY', 'NODE_USE_ENV_PROXY', 'HEP_DOWNLOAD_PROXY']
  const source = { ...process.env, ...Object.fromEntries(names.map(name => [name, 'download-only'])), INSPECTION_ASSET_URL: 'http://127.0.0.1:53001/api/v1/assets' }
  const child = spawnSync(process.execPath, ['-e', `console.log(JSON.stringify({proxy:${JSON.stringify(names)}.filter(key=>process.env[key]),asset:process.env.INSPECTION_ASSET_URL}))`], { env: platformRuntimeEnvironment(source), encoding: 'utf8' })
  assert.equal(child.status, 0, child.stderr)
  assert.deepEqual(JSON.parse(child.stdout), { proxy: [], asset: source.INSPECTION_ASSET_URL })
  assert.equal(source.HEP_DOWNLOAD_PROXY, 'download-only')
})

test('平台 Node 堆上限默认 8 GiB，支持自定义并保留其他选项，重复启动不累加', () => {
  for (const [original, heapMb] of [['', undefined], ['--stack-trace-limit=42 --max-old-space-size=1024', undefined], ['--stack-trace-limit=42', 6144]]) {
    const options = platformNodeOptions(original, heapMb)
    assert.equal(platformNodeOptions(options, heapMb), options)
    const child = spawnSync(process.execPath, ['-p', 'JSON.stringify({ heap: require("node:v8").getHeapStatistics().heap_size_limit, stack: Error.stackTraceLimit })'], {
      env: { ...process.env, NODE_OPTIONS: options }, encoding: 'utf8',
    })
    assert.equal(child.status, 0, child.stderr)
    const actual = JSON.parse(child.stdout)
    const reference = spawnSync(process.execPath, [`--max-old-space-size=${heapMb ?? 8192}`, '-p', 'require("node:v8").getHeapStatistics().heap_size_limit'], { env: { ...process.env, NODE_OPTIONS: options }, encoding: 'utf8' })
    assert.equal(reference.status, 0, reference.stderr)
    assert.equal(actual.heap, Number(reference.stdout))
    if (original) assert.equal(actual.stack, 42)
  }
})

test('-h、--help 和子命令帮助说明默认堆上限与启动参数，不启动平台', () => {
  for (const args of [['-h'], ['--help'], ['start', '-h'], ['restart', '--help'], ['autostart', 'enable', '-h']]) {
    const result = spawnSync(join(sourceProgram, 'packages/tooling/hep-deploy/platform-support/dsh-platform'), args, { encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /--max-old-space-size MiB/)
    assert.match(result.stdout, /8192 MiB（8 GiB）/)
    assert.match(result.stdout, /restart --max-old-space-size 8192/)
  }
})

test('读取运行进程堆参数，以命令行覆盖 NODE_OPTIONS，退出后保持未知', async () => {
  const child = spawn(process.execPath, ['--max-old-space-size=4096', '-e', 'setInterval(() => {}, 1000)'], {
    env: { ...process.env, NODE_OPTIONS: '--max-old-space-size=8192' }, stdio: 'ignore',
  })
  try {
    await new Promise(resolve => child.once('spawn', resolve))
    assert.equal(processHeapMb(child.pid), 4096)
  } finally { child.kill(); await new Promise(resolve => child.once('exit', resolve)) }
  assert.equal(processHeapMb(child.pid), undefined)
})

test('识别真正持有监听的子进程，并拒绝另一地址的监听', { timeout: 5000 }, async t => {
  const child = spawn(process.execPath, ['-e', `
    const server = require('node:net').createServer()
    server.listen(0, '127.0.0.1', () => console.log(server.address().port))
  `], { stdio: ['ignore', 'pipe', 'inherit'] })
  const done = once(child, 'close')
  t.after(async () => { child.kill(); await done })
  const [output] = await once(child.stdout, 'data')
  const port = Number(output.toString().trim())
  const identity = { pid: child.pid, birth: processBirth(child.pid) }
  assert.ok(identity.birth)
  assert.deepEqual(platformListeners(process.pid, '127.0.0.1', port), [identity])
  assert.deepEqual(platformListeners(process.pid, '127.0.0.2', port), [])
})

test('自启动单元固定程序根、数据根和用户服务入口', t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-autostart-unit-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const { program, data, home } = initializeTestWorkspace(join(root, 'hep space'))
  const unit = renderAutostartUnit(program, data, '/opt/node/bin:/usr/bin')
  const escapedProgram = program.replaceAll(' ', '\\x20')
  assert.ok(unit.includes(`WorkingDirectory=${escapedProgram}`))
  assert.ok(unit.includes(`HARNESS_ASSET_ROOT=${data}`))
  assert.ok(unit.includes(`HARNESS_MANAGER_DSH_HOME=${home}`))
  assert.ok(unit.includes(`Environment="HEP_AUTOSTART_STATE_ROOT=${join(program, '.hep/state')}"`))
  assert.ok(unit.includes(`EnvironmentFile=-${escapedProgram}/.hep/state/config/hep-platform.env`))
  assert.ok(unit.includes(`ExecStart="${program}/packages/tooling/hep-deploy/platform-support/dsh-platform" start --foreground --recover`))
  assert.match(unit, /WantedBy=default\.target/)
  assert.match(unit, /TimeoutStartSec=10min/)
  const boot = join(program, '.hep/state/platform-update-boot.mjs')
  const installed = renderAutostartUnit(program, data, '/opt/node/bin:/usr/bin', boot)
  assert.ok(installed.includes(`ExecStart="${process.execPath}" "${boot}" "${program}" "${data}"`))
  assert.match(installed, /RestartPreventExitStatus=78/)
})

test('无交互 SSH 使用目标用户总线，保留显式会话环境', () => {
  assert.deepEqual(systemdUserEnvironment({ PATH: '/usr/bin' }, 0), {
    PATH: '/usr/bin', XDG_RUNTIME_DIR: '/run/user/0', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/0/bus',
  })
  assert.equal(systemdUserEnvironment({ XDG_RUNTIME_DIR: '/run/user/1006' }, 1006).DBUS_SESSION_BUS_ADDRESS, 'unix:path=/run/user/1006/bus')
  const explicit = { XDG_RUNTIME_DIR: '/custom/runtime', DBUS_SESSION_BUS_ADDRESS: 'unix:abstract=custom' }
  assert.deepEqual(systemdUserEnvironment(explicit, 1006), explicit)
})

test('自启动先启用用户驻留，再从无会话环境连接用户总线', () => {
  const root = mkdtempSync(join(tmpdir(), 'hep-autostart-'))
  try {
    const bin = join(root, 'bin'), state = join(root, 'linger'), calls = join(root, 'calls')
    const dataRoot = join(root, 'data')
    mkdirSync(bin); mkdirSync(dataRoot)
    writeFileSync(join(dataRoot, 'workspace.json'), '{"schemaVersion":1,"id":"workspace-test-autostart"}')
    writeFileSync(join(bin, 'loginctl'), `#!/bin/sh\nif [ "$1" = show-user ]; then test -f '${state}' && echo Linger=yes; else touch '${state}'; fi\n`, { mode: 0o755 })
    writeFileSync(join(bin, 'systemctl'), `#!/bin/sh\ntest -f '${state}' || exit 8\ntest "$XDG_RUNTIME_DIR" = /run/user/$(id -u) || exit 9\ntest "$DBUS_SESSION_BUS_ADDRESS" = unix:path=$XDG_RUNTIME_DIR/bus || exit 10\necho "$*" >> '${calls}'\n`, { mode: 0o755 })
    const env = { ...process.env, HOME: root, PATH: `${bin}:${process.env.PATH}`, HEP_ROOT: join(root, 'program'), HEP_DATA_ROOT: dataRoot, HARNESS_ASSET_ROOT: dataRoot }
    delete env.XDG_RUNTIME_DIR; delete env.DBUS_SESSION_BUS_ADDRESS
    const result = spawnSync(process.execPath, [join(sourceProgram, 'apps/cli/platform.mts'), 'autostart', 'enable'], { env, encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
    assert.match(readFileSync(calls, 'utf8'), /--user show-environment\n--user daemon-reload\n--user enable hep-platform-workspace-test-autostart\.service/)
    assert.match(readFileSync(join(root, '.config/systemd/user/hep-platform-workspace-test-autostart.service'), 'utf8'), /HARNESS_ASSET_ROOT=/)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('多网卡选择出口源地址；无可判定路由时仅接受唯一的 IPv4', () => {
  const interfaces = {
    eth0: [{ family: 'IPv4', internal: false, address: '192.0.2.10' }],
    lo: [{ family: 'IPv4', internal: true, address: '127.0.0.1' }],
    eth1: [{ family: 'IPv4', internal: false, address: '198.51.100.20' }],
  }
  assert.equal(automaticPublicIPv4(interfaces, '198.51.100.20'), '198.51.100.20')
  assert.equal(automaticPublicIPv4(interfaces, ''), undefined)
  assert.equal(automaticPublicIPv4({ eth1: interfaces.eth1, lo: interfaces.lo }, ''), '198.51.100.20')
})

test('地址配置独立于业务接入文件，允许多级站点基址', () => {
  const root = mkdtempSync(join(tmpdir(), 'hep-address-'))
  try {
    mkdirSync(join(root, 'config'))
    writeFileSync(join(root, 'config/sites.json'), '{"platform":"/Tools/hep_1/"}')
    const file = join(root, 'config/business-access.json')
    writeFileSync(file, '{"gateway":{"managementUrl":"http://127.0.0.1:18220/Tools/hep_1/"}}')
    const before = readFileSync(file, 'utf8')
    assert.equal(launchAddress(root, '127.0.0.1').port, 18120)
    assert.equal(launchAddress(root, '127.0.0.1', '18221').url, 'http://127.0.0.1:18221/Tools/hep_1/')
    assert.equal(readFileSync(file, 'utf8'), before)
    assert.throws(() => launchAddress(root, '192.0.2.10'), /不属于本机/)
    const nat = launchAddress(root, '127.0.0.1', '18221', 'https://platform.example/Tools/hep_1/')
    assert.equal(nat.url, 'http://127.0.0.1:18221/Tools/hep_1/')
    assert.equal(nat.publicUrl, 'https://platform.example/Tools/hep_1/')
    const wildcard = launchAddress(root, '0.0.0.0', '18221', nat.publicUrl)
    assert.deepEqual(wildcard, { ...nat, host: '0.0.0.0' })
    for (const url of ['ftp://platform.example/Tools/hep_1/', 'https://user:pass@platform.example/Tools/hep_1/',
      'https://platform.example/Tools/hep_1/?key=example', 'https://platform.example/Tools/hep_1/#section',
      'https://platform.example/wrong/', 'http://0.0.0.0/Tools/hep_1/']) {
      assert.throws(() => launchAddress(root, '127.0.0.1', '18221', url))
    }
    assert.equal(readFileSync(file, 'utf8'), before)
    writeFileSync(file, 'invalid JSON')
    assert.equal(launchAddress(root, '0.0.0.0', undefined, nat.publicUrl).publicUrl, nat.publicUrl)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('过往运行记录和业务配置无法覆盖启动参数及缺省端口', () => {
  const root = mkdtempSync(join(tmpdir(), 'hep-address-migration-'))
  try {
    mkdirSync(join(root, 'config'), { recursive: true })
    writeFileSync(join(root, 'config/sites.json'), '{"platform":"/hep/"}')
    const file = join(root, 'config/business-access.json')
    writeFileSync(file, JSON.stringify({ schemaVersion: 1, enabled: true, agents: [], gateway: {
      managementUrl: 'http://172.16.138.228:18121/hep/', managementUrlMode: 'explicit',
      publicOrigin: 'http://172.16.138.228:53106', publicOriginMode: 'auto', port: 53106,
    }}))
    mkdirSync(join(root, '.hep/state/platform-service'), { recursive: true })
    writeFileSync(join(root, '.hep/state/platform-service/state.json'), JSON.stringify({
      pid: 1, birth: 'stale', dataRoot: root, programRoot: root, host: '172.16.138.228', port: 18121,
      url: 'http://172.16.138.228:18121/hep/', publicUrl: 'http://172.16.138.228:18121/hep/', phase: 'stopped', detached: true,
    }))
    const migrated = launchAddress(root, '127.0.0.1', '18120')
    assert.deepEqual(migrated, { host: '127.0.0.1', port: 18120, url: 'http://127.0.0.1:18120/hep/', publicUrl: 'http://127.0.0.1:18120/hep/' })

    writeFileSync(file, JSON.stringify({ schemaVersion: 1, enabled: true, agents: [], gateway: {
      managementUrl: 'https://proxy.example/hep/', managementUrlMode: 'explicit',
      publicOrigin: 'https://business.example', publicOriginMode: 'explicit', port: 53106,
    }}))
    const explicit = launchAddress(root, '127.0.0.1', undefined, 'https://proxy.example/hep/')
    assert.equal(explicit.publicUrl, 'https://proxy.example/hep/')
    assert.equal(explicit.port, 18120)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('过期 PID 不归属服务；活动记录必须匹配程序和数据根', () => {
  const root = mkdtempSync(join(tmpdir(), 'hep-state-'))
  try {
    mkdirSync(join(root, '.hep/state/platform-service'), { recursive: true })
    const file = join(root, '.hep/state/platform-service/state.json')
    const state = { pid: process.pid, birth: 'expired', programRoot: '/other', dataRoot: root }
    writeFileSync(file, JSON.stringify(state))
    assert.equal(managedState(root), undefined)
    state.birth = processBirth(process.pid)
    writeFileSync(file, JSON.stringify(state))
    assert.throws(() => managedState(root), /另一程序目录/)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('浏览器选择其他数据根后迁移受管进程记录和安装默认目录', () => {
  const root = mkdtempSync(join(tmpdir(), 'hep-handoff-'))
  const from = join(root, 'old'), to = join(root, 'new'), program = join(root, 'program')
  try {
    mkdirSync(join(from, '.hep/state/platform-service'), { recursive: true })
    const environmentFile = join(program, installedToolBin, 'hep-env.sh')
    mkdirSync(dirname(environmentFile), { recursive: true })
    writeFileSync(join(from, '.hep/state/platform-service/state.json'), JSON.stringify({ pid: process.ppid, birth: processBirth(process.ppid), programRoot: program, dataRoot: from }))
    writeFileSync(environmentFile, `export HARNESS_ASSET_ROOT=\${HARNESS_ASSET_ROOT:-'${from}'}\n`)
    handoffService(from, to, program)
    assert.equal(managedState(to, program).dataRoot, to)
    assert.equal(managedState(from, program), undefined)
    assert.deepEqual(readdirSync(join(to, '.tmp/work')), [])
    const environment = { ...process.env }
    delete environment.HARNESS_ASSET_ROOT
    const result = spawnSync('bash', ['-c', 'source "$1" && printf "%s" "$HARNESS_ASSET_ROOT"', 'hep-env', environmentFile],
      { encoding: 'utf8', env: environment })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout, to)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

function writeFixtureLauncher(repo, data, health) {
  mkdirSync(join(repo, 'packages/tooling/hep-deploy/profile'), { recursive: true })
  writeFileSync(join(repo, 'packages/tooling/hep-deploy/profile/prepare.mts'), `
if (process.argv[2] !== 'prepare') process.exit(2)
console.log('fixture: 平台准备完成')
process.exit(Number(process.env.HEP_FIXTURE_FAIL_PREPARE ?? '0'))
`)
  mkdirSync(join(repo, 'apps/cli'), { recursive: true })
  writeFileSync(join(repo, 'apps/cli/manager-start.mts'), `
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
const host = process.argv[process.argv.indexOf('--host') + 1]
const port = Number(process.argv[process.argv.indexOf('--port') + 1])
if (process.argv.includes('--dry-run')) {
  if (existsSync(${JSON.stringify(join(data, 'fixture-invalid.txt'))})) {
    console.error('扩展尚未按当前来源构建')
    process.exit(1)
  }
  console.log(JSON.stringify({ dry: true }))
  process.exit(0)
}
if (process.env.HEP_FIXTURE_FAIL_START) {
  console.error('fixture startup failure Authorization: Bearer fixture-secret https://example.invalid/?token=fixture-query')
  process.exit(Number(process.env.HEP_FIXTURE_FAIL_START))
}
writeFileSync(${JSON.stringify(join(data, 'fixture-node-options.txt'))}, process.env.NODE_OPTIONS ?? '')
createServer(async (_request, response) => {
  const path = ${JSON.stringify(health)}
  const mode = existsSync(path) ? readFileSync(path, 'utf8') : 'running'
  appendFileSync(path.replace(/\\.txt$/, '.probes'), mode + '\\n')
  if (mode === 'stall') await delay(2000)
  if (mode === 'initializing') response.setHeader('x-harness-bootstrap', '1')
  response.writeHead(mode === 'failed' ? 503 : 200)
  response.end('ready')
}).listen(port, host)
`)
}

async function lifecycleFixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'hep-lifecycle-'))
  const { program: repo, data, home: manager } = initializeTestWorkspace(join(root, 'workspace with spaces'), { split: true })
  prepareResilienceProgram(repo)
  mkdirSync(join(data, 'config'), { recursive: true })
  writeFileSync(join(data, 'workspace.json'), '{"schemaVersion":1,"id":"workspace-lifecycle-probe"}')
  writeFileSync(join(data, 'config/sites.json'), '{"platform":"/hep/"}')
  const health = join(data, 'fixture-health.txt')
  const runtimeTrace = join(data, 'runtime-readiness.jsonl')
  const runtimeCheck = join(repo, 'packages/tooling/hep-deploy/runtime-image.mts')
  rmSync(runtimeCheck)
  writeFileSync(runtimeCheck, `import { appendFileSync } from 'node:fs'
export async function runtimeImageReadiness(programRoot, dataRoot, signal) {
  signal.throwIfAborted()
  appendFileSync(${JSON.stringify(runtimeTrace)}, JSON.stringify({ programRoot, dataRoot }) + '\\n')
  if (process.env.HEP_FIXTURE_FAIL_RUNTIME) throw new Error('fixture Docker failure')
  return { state: 'missing', message: '本机缺少标准镜像，请准备镜像后再新建实例。', reference: 'hep:fixture', target_platform: 'linux/amd64' }
}
`)
  writeFileSync(join(repo, 'packages/tooling/hep-deploy/build/source-build.mts'), "export function buildSourceArtifacts() { console.log('fixture: TypeScript 源码构建') }\n")
  writeFixtureLauncher(repo, data, health)
  const socket = createServer()
  await new Promise(resolve => socket.listen(0, '127.0.0.1', resolve))
  const port = socket.address().port
  await new Promise(resolve => socket.close(resolve))
  assert.notEqual(port, 18120)
  const file = join(data, 'config/business-access.json')
  const authoredAccess = '{ invalid gateway config'
  writeFileSync(file, authoredAccess)
  const platformEnv = join(repo, '.hep/state/config/hep-platform.env')
  mkdirSync(dirname(platformEnv), { recursive: true })
  writeFileSync(platformEnv, `HEP_PLATFORM_HOST=127.0.0.1\nHEP_PLATFORM_PORT=${port}\n`)
  const projection = join(data, '.hep/state/platform-service/public/entry.json')
  const toolHome = join(root, 'tool-home')
  mkdirSync(toolHome)
  const python = process.env.HEP_PYTHON ?? process.env.HARNESS_PYTHON ?? '/usr/bin/python3.10'
  const env = { HOME: toolHome, PATH: process.env.PATH ?? '/usr/bin:/bin', HEP_ROOT: repo, HEP_DATA_ROOT: data,
    HARNESS_PROGRAM_ROOT: repo, HARNESS_MANAGER_DSH_HOME: manager, HARNESS_ASSET_ROOT: data, HEP_PYTHON: python, HARNESS_PYTHON: python }
  const serviceBin = join(root, 'service-bin')
  mkdirSync(serviceBin)
  env.HEP_NODE = join(serviceBin, 'node')
  symlinkSync(process.execPath, env.HEP_NODE)
  const pnpm = join(serviceBin, 'fixture-pnpm')
  const { package_manager } = JSON.parse(readFileSync(join(repo, 'packages/runtime/hep-business-runtime/adapter/source.lock.json'), 'utf8'))
  assert.match(package_manager, /^pnpm@\d+\.\d+\.\d+$/)
  writeFileSync(pnpm, `#!/bin/sh\ntest "$1" = --version && printf '%s\\n' '${package_manager.slice(5)}'\n`, { mode: 0o755 })
  env.HEP_PNPM = pnpm
  env.HARNESS_INSTANCE_STATE_ROOT = join(data, '.hep/state/instances')
  const launcher = join(repo, 'packages/tooling/hep-deploy/platform-support/dsh-platform'), platform = join(repo, 'apps/cli/platform.mts')
  const lifecycle = join(repo, 'packages/tooling/hep-deploy/platform-lifecycle.mts')
  const unit = join(toolHome, '.config/systemd/user/hep-platform-workspace-lifecycle-probe.service')
  const serviceEnv = { ...env, PATH: `${serviceBin}:${env.PATH}` }
  const cliWithEnv = (overrides, ...args) => spawnSync(launcher, args, { env: { ...env, ...overrides }, encoding: 'utf8', timeout: 15_000 })
  const cli = (...args) => cliWithEnv({}, ...args)
  const pending = new Set()
  const run = (environment, command, args) => new Promise(resolve => {
    const child = execFile(command, args, { env: environment, timeout: 15_000 }, (error, stdout, stderr) => {
      pending.delete(child)
      resolve({ status: error ? error.code : 0, stdout, stderr })
    })
    pending.add(child)
  })
  const start = (environment, args) => run(environment, launcher, args)
  const state = () => JSON.parse(cli('status', '--json').stdout)
  const readRuntimeTrace = () => readFileSync(runtimeTrace, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  t.after(async () => {
    await Promise.all([...pending].map(async child => { const done = once(child, 'close'); child.kill(); await done }))
    rmSync(unit, { force: true })
    cli('stop')
    rmSync(root, { recursive: true, force: true })
  })
  return { root, repo, data, health, port, file, env, serviceEnv, unit, serviceBin, cli, cliWithEnv, run, start, state, platform, lifecycle, readRuntimeTrace, projection, authoredAccess, platformEnv }
}

function nativeLifecycleFixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'hep-native-lifecycle-'))
  const { program: repo, data, home, managerWorkspace: manager } = initializeTestWorkspace(join(root, 'workspace'))
  const cwd = join(root, 'unrelated cwd')
  const bin = join(root, 'bin'), profile = join(home, 'profiles/harness-platform')
  const settings = 'packages/runtime/hep-business-runtime/adapter/source.lock.json'
  const launcher = join(repo, 'packages/tooling/hep-deploy/platform-support/dsh-platform'), app = join(repo, 'apps/cli/hep')
  const dsh = join(bin, 'dsh'), trace = join(root, 'native-launches.jsonl'), missingPython = join(bin, 'missing-python')
  const statePath = join(data, '.hep/state/platform-service/state.json')
  const env = {
    HOME: join(root, 'user'), PATH: `${bin}:/usr/bin:/bin`, HEP_ROOT: repo, HARNESS_PROGRAM_ROOT: repo,
    HEP_DATA_ROOT: data, HARNESS_ASSET_ROOT: data, DSH_HOME: join(root, 'unrelated DSH HOME'),
    HEP_NODE: process.execPath, HEP_PNPM: join(bin, 'pnpm'), HEP_DSH: dsh, HEP_OFFLINE: '1',
    HEP_PYTHON: missingPython, HARNESS_PYTHON: missingPython, HEP_LFX_PYTHON: missingPython,
  }
  const run = (file, ...args) => spawnSync(file, args, { cwd, env, encoding: 'utf8', timeout: 20_000 })
  const cli = (...args) => run(launcher, ...args)
  const nativeStart = (args, route) => spawnSync(process.execPath, [join(repo, 'apps/cli/manager-start.mts'), ...args], {
    cwd, env: { ...env, PATH: bin, FIXTURE_IPV4_ROUTE: route }, encoding: 'utf8', timeout: 15_000,
  })
  t.after(() => {
    try {
      if (managedState(data, repo)) {
        const stopped = cli('stop')
        assert.equal(stopped.status, 0, stopped.stderr)
      }
    } finally { rmSync(root, { recursive: true, force: true }) }
  })
  prepareResilienceProgram(repo)
  const rootManifest = join(repo, 'package.json')
  rmSync(rootManifest)
  writeFileSync(rootManifest, '{"private":true,"type":"module"}\n')
  const plugin = join(repo, 'packages/tooling/hep-deploy/platform-support/plugin')
  rmSync(plugin)
  mkdirSync(plugin)
  for (const name of ['pnpm-lock.yaml', 'node_modules']) {
    symlinkSync(join(sourceProgram, 'packages/tooling/hep-deploy/platform-support/plugin', name), join(plugin, name))
  }
  const pluginManifest = JSON.parse(readFileSync(join(sourceProgram, 'packages/tooling/hep-deploy/platform-support/plugin/package.json'), 'utf8'))
  const supportPath = 'packages/tooling/hep-deploy/platform-support/plugin/lib/support-host-context.js'
  pluginManifest.exports = { './host-context': './lib/support-host-context.js' }
  delete pluginManifest.compatibilitySources
  writeFileSync(join(plugin, 'package.json'), JSON.stringify(pluginManifest))
  const support = join(repo, supportPath)
  const chunk = join(plugin, 'lib/chunk-fixture.js')
  const supportIndex = join(plugin, 'lib/composition-source-index.json')
  mkdirSync(dirname(support))
  writeFileSync(support, "export * from './chunk-fixture.js'\n")
  writeFileSync(chunk, 'export {}\n')
  writeFileSync(supportIndex, JSON.stringify({ schema_version: 1, artifacts: [supportPath, 'packages/tooling/hep-deploy/platform-support/plugin/lib/chunk-fixture.js'].map(path => ({
    path, sha256: createHash('sha256').update(readFileSync(join(repo, path))).digest('hex'),
  })) }))
  const catalog = readProgramPluginCatalog(sourceProgram)
  const node = catalog.nodes.find(entry => entry.id === 'H12')
  node.ownership = { retiredAggregateExports: { './legacy-route': './lib/legacy-route.js' } }
  const directory = catalog.packages[node.package], pluginRoot = join(repo, directory)
  writeFileSync(join(repo, pluginCatalogSourcePath), JSON.stringify(catalog))
  const { version } = JSON.parse(readFileSync(join(pluginRoot, 'package.json'), 'utf8'))
  rmSync(join(pluginRoot, 'package.json'))
  rmSync(join(pluginRoot, 'lib'), { force: true })
  const route = join(pluginRoot, 'lib/required-route.js')
  mkdirSync(dirname(route), { recursive: true })
  writeFileSync(join(pluginRoot, 'package.json'), JSON.stringify({ name: node.package, version, type: 'module', exports: {
    '.': './lib/index.js', './required-route': './lib/required-route.js',
  } }))
  for (const output of [join(repo, node.output), route]) writeFileSync(output, 'export {}\n')
  linkNativeManagementPackagePeers(repo)
  const webAdapter = join(repo, 'apps/web/dsh-adapter')
  rmSync(webAdapter)
  mkdirSync(join(webAdapter, 'lib'), { recursive: true })
  writeFileSync(join(webAdapter, 'lib/platform-webserver.mjs'), 'export {}\n')
  rmSync(join(repo, '.hep/state/deploy-platform-assets'), { force: true })
  rmSync(join(repo, '.hep/toolchain/installed/python'), { force: true })
  for (const path of [bin, cwd, profile, join(data, 'config'), join(data, '.hep/state/credentials')]) mkdirSync(path, { recursive: true })
  for (const name of ['git', 'flock']) symlinkSync(join('/usr/bin', name), join(bin, name))
  const { cli_version, package_manager } = JSON.parse(readFileSync(join(repo, settings)))
  const arch = process.arch === 'arm64' ? 'arm64' : 'amd64'
  const lfx = join(repo, '.hep/state/lfx-runtime', arch, 'python/bin/python3')
  mkdirSync(dirname(lfx), { recursive: true })
  symlinkSync(process.execPath, lfx)
  writeFileSync(env.HEP_PNPM, `#!/bin/sh\ntest "$*" = --version && printf '%s\\n' '${package_manager.slice(5)}'\n`, { mode: 0o700 })
  writeFileSync(join(data, 'workspace.json'), '{"schemaVersion":1,"id":"workspace-native-lifecycle"}')
  writeFileSync(join(data, 'config/sites.json'), '{"platform":"/hep/","assistant":"/assistant/"}')
  writeFileSync(join(data, 'config/assistant-workspace.json'), '{"workspaceRoot":".."}')
  writeFileSync(join(data, '.hep/state/credentials/admin.json'), '{"username":"fixture","password":"fixture-password"}', { mode: 0o600 })
  const patch = join(profile, 'harness-platform.patch.yml')
  const initialOverlay = '[]\n'
  copyFileSync(join(repo, 'packages/tooling/hep-deploy/platform-support/profile/package.json'), join(profile, 'package.json'))
  writeFileSync(patch, initialOverlay)
  writeFileSync(join(profile, 'harness-platform.sources.json'), JSON.stringify({ schemaVersion: 1, dshVersion: cli_version,
    overlaySha256: createHash('sha256').update(initialOverlay).digest('hex'), extensions: [], inputs: managementHostBundleInputs(repo) }))
  writeFileSync(dsh, `#!${process.execPath}
import { appendFileSync } from 'node:fs'
import { createServer } from 'node:http'
const args = process.argv.slice(2)
if (args.length === 1 && args[0] === '--version') { console.log(${JSON.stringify(cli_version)}); process.exit(0) }
appendFileSync(${JSON.stringify(trace)}, JSON.stringify({ args, pid: process.pid, cwd: process.cwd(),
  home: process.env.DSH_HOME, python: process.env.HARNESS_PYTHON, lfx: process.env.HEP_LFX_PYTHON,
  program: process.env.HARNESS_PROGRAM_ROOT, data: process.env.HARNESS_ASSET_ROOT, pnpm: process.env.HEP_PNPM,
  agentsHome: process.env.DSH_AGENTS_HOME, extensionGeneration: process.env.HARNESS_DATA_EXTENSION_GENERATION }) + '\\n')
if (process.env.FIXTURE_CAPTURE_LAUNCH === '1') process.exit(0)
const argument = flag => args[args.indexOf(flag) + 1]
createServer((request, response) => { response.writeHead(request.url === '/hep/' ? 200 : 404).end('fixture') })
  .listen(Number(argument('--port')), argument('--host'))
`, { mode: 0o700 })
  return { cli, nativeStart, ip: join(bin, 'ip'), restart: (...options) => run(app, 'platform', 'restart', ...options),
    root, cwd, env, manager, data, home, lfx, patch, repo, route, statePath, trace, support, chunk, supportIndex }
}

async function listeningPort(listener) {
  listener.listen(0, '127.0.0.1')
  await once(listener, 'listening')
  const address = listener.address()
  assert.ok(address && typeof address !== 'string')
  assert.notEqual(address.port, 18120)
  return address.port
}

function processGroup(pid) {
  const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
  return Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[2])
}

function browserInitializationFixture(t) {
  const f = nativeLifecycleFixture(t)
  const bin = dirname(f.env.HEP_DSH), node = join(bin, 'node')
  const temporary = join(f.root, 'bootstrap temporary'), missing = f.data
  mkdirSync(temporary)
  rmSync(join(f.data, 'workspace.json'))
  rmSync(join(f.data, '.hep/state/credentials/admin.json'))
  for (const name of ['dirname', 'uname']) symlinkSync(join('/usr/bin', name), join(bin, name))
  symlinkSync(process.execPath, node)
  const env = { ...f.env, PATH: `${bin}:/usr/bin:/bin`, HEP_NODE: node, HEP_LFX_PYTHON: f.lfx, TMPDIR: temporary, HEP_DATA_ROOT: missing, HARNESS_ASSET_ROOT: missing }
  delete env.HEP_OFFLINE

  // 保留真实的工作区准备和 Profile 写入。编译与外部依赖由私有项目中的工具替身承担。
  rmSync(lfxRuntimeDirectory(f.repo), { recursive: true })
  const { package_manager } = JSON.parse(readFileSync(join(f.repo, 'packages/runtime/hep-business-runtime/adapter/source.lock.json'), 'utf8'))
  const version = package_manager.slice('pnpm@'.length), buildTrace = join(f.root, 'pnpm-build.jsonl')
  const pnpm = selectedVersion => `#!${process.execPath}
const { appendFileSync } = require('node:fs')
const args = process.argv.slice(2)
if (args[0] === '--version') console.log(${JSON.stringify(selectedVersion)})
else appendFileSync(${JSON.stringify(buildTrace)}, JSON.stringify({ args, cwd: process.cwd() }) + '\\n')
`
  writeFileSync(env.HEP_PNPM, pnpm('10.30.3'), { mode: 0o700 })
  writeFileSync(join(bin, 'npm'), `#!${process.execPath}
const { mkdirSync, writeFileSync } = require('node:fs')
const { join } = require('node:path')
const assert = require('node:assert/strict')
const args = process.argv.slice(2)
if (args[0] === '--version') { console.log('11.9.0'); process.exit(0) }
assert.equal(args[0], 'install')
assert.equal(args.at(-1), ${JSON.stringify(package_manager)})
assert.ok(args.includes('--ignore-scripts'))
const target = join(args[args.indexOf('--prefix') + 1], 'node_modules/pnpm')
mkdirSync(join(target, 'bin'), { recursive: true })
writeFileSync(join(target, 'package.json'), JSON.stringify({ name: 'pnpm', version: ${JSON.stringify(version)}, bin: 'bin/pnpm.cjs' }))
writeFileSync(join(target, 'bin/pnpm.cjs'), ${JSON.stringify(pnpm(version))}, { mode: 0o700 })
`, { mode: 0o700 })
  return { ...f, env, missing, temporary, buildTrace,
    lockedPnpm: join(f.repo, '.hep/state/toolchain/pnpm', version, 'node_modules/pnpm/bin/pnpm.cjs') }
}

async function startBrowserInitialization(f) {
  const probe = createServer(), port = await listeningPort(probe)
  await new Promise(resolve => probe.close(resolve))
  const origin = `http://127.0.0.1:${port}`
  const entry = join(f.repo, 'apps/cli/manager-start.mts')
  const flags = ['--host', '127.0.0.1', '--port', String(port)]
  const child = spawn(process.execPath, [entry, ...flags], { cwd: f.cwd, env: f.env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
  const closed = once(child, 'close')
  let log = ''
  for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', chunk => { log += chunk })
  const stop = async () => {
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      try { process.kill(-child.pid, 'SIGTERM') } catch (error) { if (error.code !== 'ESRCH') throw error }
    }
    return closed
  }
  try {
    for (let i = 0; i < 300 && child.exitCode === null; i++) {
      const found = /文件：(.+\/access-url)\r?\n/.exec(log)
      if (found && log.includes('初始化页面：')) {
        return { child, port, origin, entry, flags, stop, closed, log: () => log, accessFile: found[1] }
      }
      await delay(30)
    }
    assert.fail(log || '没有收到浏览器初始化回执')
  } catch (error) { await stop(); throw error }
}

test('浏览器初始化提交后真实启动器沿用 PID、端口和同一分离数据根', { timeout: 45_000 }, async t => {
  const f = browserInitializationFixture(t), service = await startBrowserInitialization(f)
  const { child, origin, port, accessFile } = service
  const selected = f.data, stateName = '.hep/state/platform-service/state.json'
  const initialState = join(f.missing, stateName), birth = processBirth(child.pid)
  const http = (path, options = {}) => fetch(new URL(path, origin), { signal: AbortSignal.timeout(15_000), ...options })
  try {
    assert.ok(birth)
    const initializerPids = readFileSync(`/proc/${child.pid}/task/${child.pid}/children`, 'utf8').trim().split(/\s+/u)
    assert.equal(initializerPids.length, 1)
    const initializerCommand = readFileSync(`/proc/${initializerPids[0]}/cmdline`, 'utf8').split('\0')
    assert.deepEqual(initializerCommand.slice(1, -1), [
      join(f.repo, 'apps/cli/manager-initialize.mts'), 'initialize', f.missing, '127.0.0.1', String(port), f.repo, '3',
    ])
    assert.equal(statSync(accessFile).mode & 0o777, 0o600)
    assert.equal(statSync(dirname(accessFile)).mode & 0o777, 0o700)
    assert.doesNotMatch(service.log(), /\?bootstrap=/)
    mkdirSync(dirname(initialState), { recursive: true })
    writeFileSync(initialState, JSON.stringify({ pid: child.pid, birth, programRoot: f.repo, dataRoot: f.missing, phase: 'initializing' }))
    assert.equal((await http('/hep/bootstrap/status')).status, 401)
    const access = readFileSync(accessFile, 'utf8').trim()
    assert.equal(new URL(access).origin, origin)
    const exchange = await http(access, { redirect: 'manual' })
    assert.equal(exchange.status, 303)
    const cookie = exchange.headers.get('set-cookie')
    assert.match(cookie, /^harness_bootstrap=[^;]+; Path=\/hep\/; HttpOnly; SameSite=Strict$/)
    const replay = await http(access, { redirect: 'manual' })
    assert.equal(replay.headers.has('set-cookie'), false)
    const page = await http(exchange.headers.get('location'), { headers: { cookie: cookie.split(';')[0] } })
    assert.equal(page.status, 200)
    assert.equal(page.headers.get('x-harness-bootstrap'), '1')
    await page.body.cancel()
    await replay.body.cancel()
    const submit = async (operation, payload) => {
      const response = await http(`/hep/bootstrap/${operation}`, { method: 'POST',
        headers: { cookie: cookie.split(';')[0], origin, 'content-type': 'application/json' }, body: JSON.stringify(payload) })
      const value = await response.json()
      assert.equal(response.status, 200, value.error)
      return value
    }
    const selection = { action: 'existing', root: selected }, preview = await submit('preview', selection)
    assert.equal(preview.canApply, true)
    const applied = await submit('apply', { ...selection, previewRevision: preview.revision })
    assert.deepEqual([applied.ok, applied.root], [true, selected])
    const readyBy = performance.now() + 15_000
    let ready = false
    while (child.exitCode === null && child.signalCode === null && performance.now() < readyBy && !ready) {
      try {
        const response = await http('/hep/', { signal: AbortSignal.timeout(500) })
        const body = await response.text()
        ready = response.status === 200 && !response.headers.has('x-harness-bootstrap') && body === 'fixture'
          && ownsPort(child.pid, '127.0.0.1', port)
      } catch { /* 初始化子进程释放端口后，正常服务才会监听。 */ }
      if (!ready) await delay(30)
    }
    if (child.exitCode !== null || child.signalCode !== null) await service.closed
    assert.ok(ready, `进程退出状态 ${child.exitCode ?? child.signalCode ?? '仍运行'}\n${service.log()}`)
    assert.doesNotMatch(service.log(), /\?bootstrap=|admin123/)
    const state = JSON.parse(readFileSync(join(selected, stateName), 'utf8'))
    assert.deepEqual([state.pid, state.birth, state.programRoot, state.dataRoot], [child.pid, birth, f.repo, selected])
    const trace = JSON.parse(readFileSync(f.trace, 'utf8'))
    assert.equal(processGroup(trace.pid), child.pid)
    assert.deepEqual([trace.data, trace.home, trace.pnpm], [selected, f.home, f.lockedPnpm])
    const builds = readFileSync(f.buildTrace, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    assert.ok(builds.some(step => step.cwd === join(f.repo, 'packages/tooling/hep-deploy/platform-support/plugin') && step.args.join(' ') === 'run build'))
    assert.deepEqual(readdirSync(f.temporary), [])
    const { HEP_DATA_ROOT, HARNESS_ASSET_ROOT, ...env } = f.env
    const later = spawnSync(process.execPath, [service.entry, ...service.flags, '--dry-run'], { cwd: f.cwd, env, encoding: 'utf8', timeout: 10_000 })
    assert.equal(later.status, 0, later.stderr)
    assert.equal(JSON.parse(later.stdout).asset_root, selected)
  } finally { await service.stop() }
  assert.equal(processBirth(child.pid), undefined)
})

test('取消浏览器初始化会退出真实进程并回收私有入口和回环端口', { timeout: 20_000 }, async t => {
  const f = browserInitializationFixture(t), service = await startBrowserInitialization(f)
  const { child, origin, port, accessFile } = service
  try {
    assert.equal(statSync(accessFile).mode & 0o777, 0o600)
    assert.ok(ownsPort(child.pid, '127.0.0.1', port))
    const page = await fetch(origin + '/hep/', { signal: AbortSignal.timeout(5000) })
    assert.equal(page.status, 200)
    assert.equal(page.headers.get('x-harness-bootstrap'), '1')
    await page.body.cancel()
  } finally { await service.stop() }
  assert.equal(processBirth(child.pid), undefined)
  assert.deepEqual(readdirSync(f.temporary), [])
  assert.equal(existsSync(join(f.data, 'workspace.json')), false)
  assert.equal(existsSync(join(f.data, '.hep/state/credentials/admin.json')), false)
  assert.ok(existsSync(join(f.data, '.git')))
  assert.equal(existsSync(f.trace), false)
  assert.equal(existsSync(join(f.env.HOME, '.config/harness-engineering-platform/workspace.json')), false)
  const rebind = createServer()
  rebind.listen(port, '127.0.0.1')
  await once(rebind, 'listening')
  await new Promise(resolve => rebind.close(resolve))
})

test('物理管理工作区作为原生 cwd，数据仓仍是资源根', async t => {
  const f = nativeLifecycleFixture(t)
  const probe = createServer()
  const port = await listeningPort(probe)
  await new Promise(resolve => probe.close(resolve))
  const agentsHome = join(f.root, '自选 agents')
  Object.assign(f.env, {
    DSH_AGENTS_HOME: agentsHome, HARNESS_DATA_EXTENSION_GENERATION: 'obsolete',
    HEP_PYTHON: process.execPath, FIXTURE_CAPTURE_LAUNCH: '1',
  })
  const result = f.nativeStart(['--host', '127.0.0.1', '--port', String(port)])
  assert.equal(result.status, 0, result.stderr || result.stdout)
  const call = JSON.parse(readFileSync(f.trace, 'utf8'))
  assert.deepEqual(
    [call.cwd, call.data, call.home, call.program, call.agentsHome, call.python],
    [f.manager, f.data, f.home, f.repo, agentsHome, process.execPath],
  )
  assert.equal(call.extensionGeneration, undefined)
})

test('准备与预检使用同一安装管理 HOME，预检保留已有 Profile', t => {
  const f = nativeLifecycleFixture(t)
  const home = f.home, profile = dirname(f.patch)
  const manifest = join(profile, 'package.json'), original = readFileSync(manifest, 'utf8')
  const projections = ['harness-platform.patch.yml', 'harness-platform.sources.json'].map(name => {
    const path = join(profile, name), bytes = readFileSync(path)
    rmSync(path)
    return { path, bytes }
  })
  const context = spawnSync(process.execPath, ['--input-type=module', '-e', `
    const { prepareContext } = await import(process.argv[1])
    const { home, managerRoot, dataRoot, profile } = prepareContext(process.argv[2], process.argv[3])
    console.log(JSON.stringify({ home, managerRoot, dataRoot, profile }))
  `, pathToFileURL(join(f.repo, 'packages/tooling/hep-deploy/profile/prepare.mts')).href, f.repo, f.data],
  { cwd: f.cwd, env: f.env, encoding: 'utf8', timeout: 15_000 })
  assert.equal(context.status, 0, context.stderr || context.stdout)
  assert.deepEqual(JSON.parse(context.stdout), { home, managerRoot: f.manager, dataRoot: f.data, profile })

  const args = ['--host', '127.0.0.1', '--port', '19293', '--dry-run']
  const missing = f.nativeStart(args)
  assert.equal(missing.status, 78, missing.stderr || missing.stdout)
  assert.ok(missing.stderr.includes(join(profile, 'harness-platform.patch.yml')))
  assert.deepEqual(readdirSync(profile), ['package.json'])
  for (const { path, bytes } of projections) writeFileSync(path, bytes)
  const preview = f.nativeStart(args)
  assert.equal(preview.status, 0, preview.stderr || preview.stdout)
  const plan = JSON.parse(preview.stdout)
  assert.deepEqual([plan.home, plan.profile, plan.asset_root], [home, profile, f.data])
  assert.equal(readFileSync(manifest, 'utf8'), original)
  assert.equal(readFileSync(plan.patch, 'utf8'), readFileSync(f.patch, 'utf8'))
  assert.equal(existsSync(f.trace), false)
})

test('统一启动入口切换数据根时重新定位管理 HOME', t => {
  const f = nativeLifecycleFixture(t)
  const inheritedHome = join(f.root, 'previous-manager-home')
  mkdirSync(inheritedHome)
  f.env.HARNESS_ASSET_ROOT = join(f.root, 'previous-data')
  f.env.HARNESS_MANAGER_DSH_HOME = inheritedHome
  const args = ['start', '--set', `HEP_DATA_ROOT=${f.data}`, '--host', '127.0.0.1', '--dry-run']
  const switched = f.cli(...args)
  assert.equal(switched.status, 0, switched.stderr || switched.stdout)
  const plan = JSON.parse(switched.stdout)
  assert.deepEqual([plan.asset_root, plan.home], [f.data, f.home])
  f.env.HARNESS_ASSET_ROOT = f.data
  const missing = f.cli(...args)
  assert.equal(missing.status, 78, missing.stderr || missing.stdout)
  assert.match(missing.stderr, /须归属于同一工作区/)
  assert.deepEqual(readdirSync(inheritedHome), [])
  delete f.env.HARNESS_MANAGER_DSH_HOME
  const same = f.cli(...args)
  assert.equal(same.status, 0, same.stderr || same.stdout)
  assert.equal(JSON.parse(same.stdout).home, f.home)
  assert.equal(existsSync(f.statePath), false)
})

test('实际平台启停以同一个原生进程组运行，重启换代且保留私有根和 LFX 解释器', async t => {
  const f = nativeLifecycleFixture(t)
  const probe = createServer()
  const port = await listeningPort(probe)
  await new Promise(resolve => probe.close(resolve))
  const host = '127.0.0.1', flags = ['--host', host, '--port', String(port)]
  const observed = () => readFileSync(f.trace, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  function assertStarted(count) {
    const state = JSON.parse(readFileSync(f.statePath, 'utf8'))
    const calls = observed()
    assert.equal(calls.length, count)
    const call = calls.at(-1)
    assert.equal(state.phase, 'running')
    assert.equal(state.pid, processGroup(call.pid))
    assert.equal(state.birth, processBirth(state.pid))
    assert.ok(ownsPort(state.pid, host, port))
    assert.deepEqual([call.cwd, call.data, call.home, call.program, call.python, call.lfx], [f.manager, f.data, f.home, f.repo, '', f.lfx])
    assert.deepEqual(call.args.slice(0, 12), ['--profile', 'harness-platform', '--patch', f.patch, ...flags,
      '--no-open', '--public-url', state.url, '--trusted-host'])
    assert.ok(call.args.slice(12).includes(`${host}:${port}`))
    return state
  }
  const started = f.cli('start', ...flags, '--ready-timeout-ms', '12000')
  assert.equal(started.status, 0, started.stderr || started.stdout)
  const first = assertStarted(1)
  const fetchFresh = (url) => fetch(url, { headers: { connection: 'close' } })
  assert.equal((await fetchFresh(first.url)).status, 200)
  for (const owner of [f.repo, f.data]) {
    const temporary = join(owner, '.tmp')
    mkdirSync(temporary, { recursive: true })
    writeFileSync(join(temporary, 'discarded'), '临时内容')
    rmSync(temporary, { recursive: true })
  }
  assert.equal(assertStarted(1).pid, first.pid)
  assert.equal((await fetchFresh(first.url)).status, 200)
  const repeated = f.cli('start', ...flags)
  assert.equal(repeated.status, 0, repeated.stderr || repeated.stdout)
  assert.equal(assertStarted(1).pid, first.pid)
  const builtRoute = readFileSync(f.route)
  rmSync(f.route)
  const preview = f.cli('start', ...flags, '--dry-run')
  assert.equal(preview.status, 78, preview.stderr || preview.stdout)
  assert.match(preview.stderr, /H12 packages\/host\/hep-web\/lib\/required-route\.js/)
  const rejected = f.restart(...flags)
  assert.notEqual(rejected.status, 0, rejected.stderr || rejected.stdout)
  assert.match(rejected.stderr, /原平台进程已保留/)
  assert.equal(assertStarted(1).pid, first.pid)
  assert.equal((await fetch(first.url)).status, 200)
  writeFileSync(f.route, "export * from '@harness-engineering-platform/harness-platform/legacy-route'\n")
  const stale = f.restart(...flags)
  assert.notEqual(stale.status, 0, stale.stderr || stale.stdout)
  assert.match(stale.stderr, /required-route\.js → @harness-engineering-platform\/harness-platform\/legacy-route \((?:ERR_PACKAGE_PATH_NOT_EXPORTED|MODULE_NOT_FOUND)\)/)
  assert.equal(assertStarted(1).pid, first.pid)
  writeFileSync(f.route, builtRoute)
  const builtSupport = readFileSync(f.support)
  writeFileSync(f.support, 'export const validDifferentBuild = true\n')
  const mixed = f.restart(...flags)
  assert.equal(mixed.status, 1, mixed.stderr || mixed.stdout)
  assert.match(mixed.stderr, /support-host-context\.js.*SHA-256/)
  assert.match(mixed.stderr, /原平台进程已保留/)
  assert.equal(assertStarted(1).pid, first.pid)
  assert.equal((await fetch(first.url)).status, 200)
  writeFileSync(f.support, builtSupport)
  const builtOverlay = readFileSync(f.patch)
  writeFileSync(f.patch, '[]\n# 另一批生成文件\n')
  const mixedProfile = f.restart(...flags)
  assert.equal(mixedProfile.status, 1, mixedProfile.stderr || mixedProfile.stdout)
  assert.match(mixedProfile.stderr, /生成的管理 Profile.*SHA-256/)
  assert.match(mixedProfile.stderr, /原平台进程已保留/)
  assert.equal(assertStarted(1).pid, first.pid)
  assert.equal((await fetch(first.url)).status, 200)
  writeFileSync(f.patch, builtOverlay)
  const restarted = f.restart(...flags)
  assert.equal(restarted.status, 0, restarted.stderr || restarted.stdout)
  const second = assertStarted(2)
  assert.notEqual(second.pid, first.pid)
  assert.equal(processBirth(first.pid), undefined)
  const stopped = f.cli('stop')
  assert.equal(stopped.status, 0, stopped.stderr || stopped.stdout)
  assert.equal(processBirth(second.pid), undefined)
  assert.equal(managedState(f.data, f.repo), undefined)
  await once(probe.listen(port, host), 'listening')
  await new Promise(resolve => probe.close(resolve))
})

test('前台两次 SIGINT 退出 130，重新准备保留原生 Patch 和会话', async t => {
  const f = nativeLifecycleFixture(t)
  rmSync(lfxRuntimeDirectory(f.repo), { recursive: true })
  writeFileSync(f.env.HEP_PNPM, '#!/bin/sh\ntest "$*" = "run build"\n', { mode: 0o700 })

  const prepare = () => {
    const result = spawnSync(process.execPath, [join(f.repo, 'packages/tooling/hep-deploy/profile/prepare.mts'), 'prepare', '--offline'], {
      cwd: f.cwd, env: { ...f.env, PATH: dirname(f.env.HEP_DSH) }, encoding: 'utf8', timeout: 15_000,
    })
    assert.equal(result.status, 0, result.stderr || result.stdout)
    assert.match(result.stdout, /平台准备完成/)
  }
  prepare()
  const patch = join(dirname(f.patch), 'cordis.patch.yml')
  const session = join(f.home, 'sessions/keep-session')
  const sessionContent = Buffer.from('retained\n')
  const patchContent = Buffer.from('- id: ui-settings-general\n  config:\n    welcomeNoticeVersion: 1\n')
  const { cli_version: version } = JSON.parse(readFileSync(join(f.repo, 'packages/runtime/hep-business-runtime/adapter/source.lock.json')))
  mkdirSync(dirname(session), { recursive: true })
  writeFileSync(session, sessionContent)
  writeFileSync(f.env.HEP_DSH, `#!${process.execPath}
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
const args = process.argv.slice(2)
if (args.length === 1 && args[0] === '--version') { console.log(${JSON.stringify(version)}); process.exit(0) }
const { DSH_HOME, HARNESS_ASSET_ROOT, HARNESS_DSH_ENTRY, FIXTURE_READY } = process.env
const patch = ${JSON.stringify(patch)}
if (!readFileSync(patch, 'utf8').includes('welcomeNoticeVersion')) writeFileSync(patch, ${JSON.stringify(patchContent.toString())})
appendFileSync(${JSON.stringify(f.trace)}, JSON.stringify({ args, home: DSH_HOME, data: HARNESS_ASSET_ROOT, entry: HARNESS_DSH_ENTRY }) + '\\n')
process.on('SIGINT', () => process.exit(130))
writeFileSync(FIXTURE_READY, '')
setInterval(() => {}, 1000)
`, { mode: 0o700 })

  for (const attempt of [0, 1]) {
    const reservation = createServer()
    const port = await listeningPort(reservation)
    await new Promise(resolve => reservation.close(resolve))
    const ready = join(f.root, `foreground-ready-${attempt}`)
    const args = ['--host', '127.0.0.1', '--port', String(port)]
    const child = spawn(process.execPath, [join(f.repo, 'apps/cli/manager-start.mts'), ...args], {
      cwd: f.cwd, env: { ...f.env, FIXTURE_READY: ready }, detached: true, stdio: ['ignore', 'ignore', 'pipe'],
    })
    const closed = once(child, 'close')
    let stderr = ''
    child.stderr.setEncoding('utf8').on('data', text => { stderr += text })
    try {
      const deadline = Date.now() + 6000
      while (!existsSync(ready) && child.exitCode === null && Date.now() < deadline) await delay(20)
      assert.ok(existsSync(ready), stderr || '管理助手未进入原生前台启动')
      assert.deepEqual(readFileSync(patch), patchContent)
      process.kill(-child.pid, 'SIGINT')
      const result = await Promise.race([closed, delay(5000, 'SIGINT 未退出', { ref: false })])
      assert.ok(Array.isArray(result), String(result))
      const [code, signal] = result
      assert.equal(code ?? (signal === 'SIGINT' ? 130 : -1), 130)
    } finally {
      if (child.exitCode === null && child.signalCode === null) process.kill(-child.pid, 'SIGKILL')
      await closed
    }
    assert.deepEqual(readFileSync(session), sessionContent)
    const preview = f.nativeStart([...args, '--dry-run'], '[{"prefsrc":"127.0.0.1"}]')
    assert.equal(preview.status, 0, preview.stderr)
    const plan = JSON.parse(preview.stdout)
    assert.deepEqual([plan.home, plan.patch, plan.asset_root], [f.home, f.patch, f.data])
    prepare()
    assert.deepEqual(readFileSync(patch), patchContent)
    assert.deepEqual(readFileSync(session), sessionContent)
  }
  const launches = readFileSync(f.trace, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.equal(launches.length, 2)
  for (const { args, home, data, entry } of launches) {
    assert.deepEqual([home, data, entry], [f.home, f.data, f.env.HEP_DSH])
    assert.deepEqual(args.slice(0, 6), ['--profile', 'harness-platform', '--patch', f.patch, '--host', '127.0.0.1'])
    assert.equal(args.at(-1), '--no-open')
  }
})

test('实际启动预检保留显式端口，端口占用返回 78 且原生执行零派发', async t => {
  const f = nativeLifecycleFixture(t)
  const occupied = createServer()
  const port = await listeningPort(occupied)
  try {
    const flags = ['--host', '127.0.0.1', '--port', String(port)]
    const preview = f.cli('start', ...flags, '--dry-run')
    assert.equal(preview.status, 0, preview.stderr)
    assert.equal(JSON.parse(preview.stdout).port, port)
    const start = f.cli('start', ...flags)
    assert.equal(start.status, 78, start.stderr || start.stdout)
    assert.ok(start.stderr.includes(`127.0.0.1:${port}`), start.stderr)
    assert.equal(existsSync(f.trace), false)
    assert.equal(managedState(f.data, f.repo), undefined)
    assert.ok(ownsPort(process.pid, '127.0.0.1', port))
  } finally { await new Promise(resolve => occupied.close(resolve)) }
})

function installFixtureRoute(ip) {
  writeFileSync(ip, '#!/bin/sh\n[ "$*" = "-j -4 route get 1.1.1.1" ] || exit 15\nprintf "%s\\n" "$FIXTURE_IPV4_ROUTE"\n', { mode: 0o700 })
}

test('实际启动预检识别旧管理制品动态调用的研究入口', async t => {
  const f = nativeLifecycleFixture(t)
  const socket = createServer()
  const port = await listeningPort(socket)
  await new Promise(resolve => socket.close(resolve))
  const preview = () => f.cli('start', '--host', '127.0.0.1', '--port', String(port), '--dry-run')
  const inspection = 'packages/host/hep-compute-variants/tools/inspect-source.mts'
  const training = 'packages/host/hep-compute-variants/tools/kev-training-provider.mts'
  const research = join(f.repo, 'packages/host/hep-compute-variants/tools')
  rmSync(research)
  mkdirSync(research)
  writeFileSync(f.route, `
    import { join as join3 } from 'node:path';
    import { pathToFileURL } from 'node:url';
    export const inspect = (programRoot, exec) => exec([join3(programRoot(), '${inspection}')]);
    export async function training(program) {
      const entry = pathToFileURL(join3(program, '${training}')).href;
      return await import(entry);
    }
  `)
  const rejected = preview()
  assert.equal(rejected.status, 78, rejected.stderr || rejected.stdout)
  for (const path of [inspection, training]) assert.ok(rejected.stderr.includes(`${path} (ERR_MODULE_NOT_FOUND)`), rejected.stderr)
  assert.equal(existsSync(f.trace), false)
  assert.equal(existsSync(f.statePath), false)

  for (const path of [inspection, training]) writeFileSync(join(f.repo, path), 'export {}\n')
  const legacyRestored = preview()
  assert.equal(legacyRestored.status, 78, legacyRestored.stderr)
  for (const path of [inspection, training]) assert.ok(legacyRestored.stderr.includes(`${path} (RETIRED_RESEARCH_SOURCE)`), legacyRestored.stderr)

  for (const path of [inspection, training]) rmSync(join(f.repo, path))
  writeFileSync(f.route, `export const metadata = { historical: '${training}', note: '${inspection}' };\n`)
  const modern = preview()
  assert.equal(modern.status, 0, modern.stderr)
  assert.equal(existsSync(f.trace), false)
})

test('同一程序和数据根还有旧 systemd 单元时拒绝启动和停用', t => {
  const f = nativeLifecycleFixture(t)
  const path = join(f.env.HOME, '.config/systemd/user/harness-engineering-platform.service')
  const contents = renderAutostartUnit(f.repo, f.data)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, contents)
  for (const command of [['start', '--dry-run'], ['stop'], ['autostart', 'disable']]) {
    const result = f.cli(...command)
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /旧站点流程退役该单元/)
    assert.equal(readFileSync(path, 'utf8'), contents)
  }
  assert.equal(existsSync(f.trace), false)
})

test('实际启动预检校验聚合构建索引及分片，失败时不派发 DSH', async t => {
  const f = nativeLifecycleFixture(t)
  const flags = ['--host', '127.0.0.1', '--dry-run']
  const plan = () => f.cli('start', ...flags)
  const original = readFileSync(f.supportIndex)
  const originalChunk = readFileSync(f.chunk)
  const baseline = plan()
  assert.equal(baseline.status, 0, baseline.stderr || baseline.stdout)

  writeFileSync(f.chunk, 'export const validDifferentBuild = true\n')
  const mixed = plan()
  assert.equal(mixed.status, 78, mixed.stderr || mixed.stdout)
  assert.match(mixed.stderr, /chunk-fixture\.js.*SHA-256/)
  writeFileSync(f.chunk, originalChunk)

  const index = JSON.parse(original)
  index.artifacts.shift()
  writeFileSync(f.supportIndex, JSON.stringify(index))
  const omitted = plan()
  assert.equal(omitted.status, 78, omitted.stderr || omitted.stdout)
  assert.match(omitted.stderr, /构建索引未登记.*support-host-context\.js/)

  rmSync(f.supportIndex)
  const missing = plan()
  assert.equal(missing.status, 78, missing.stderr || missing.stdout)
  assert.match(missing.stderr, /缺少.*composition-source-index\.json/)
  writeFileSync(f.supportIndex, original)
  const restored = plan()
  assert.equal(restored.status, 0, restored.stderr || restored.stdout)
  assert.equal(existsSync(f.trace), false)
  assert.equal(existsSync(f.statePath), false)
})

test('原生启动计划分离反代公开地址与回环基址', async t => {
  const f = nativeLifecycleFixture(t)
  installFixtureRoute(f.ip)
  const probe = createServer()
  const port = await listeningPort(probe)
  await new Promise(resolve => probe.close(resolve))
  const publicUrl = 'https://platform.example/hep/'
  const preview = f.nativeStart(['--dry-run', '--port', String(port), '--public-url', publicUrl], '[{"prefsrc":"127.0.0.1"}]')
  assert.equal(preview.status, 0, preview.stderr)
  const plan = JSON.parse(preview.stdout)
  const local = `127.0.0.1:${port}`
  assert.equal(plan.base_url, `http://${local}/hep/`)
  assert.equal(plan.public_url, publicUrl)
  assert.equal(plan.command[plan.command.indexOf('--public-url') + 1], publicUrl)
  const trusted = plan.command.slice(plan.command.indexOf('--trusted-host') + 1)
  assert.ok(trusted.includes('platform.example'))
  assert.ok(trusted.includes(local))
  assert.equal(existsSync(f.trace), false)
  assert.equal(existsSync(f.statePath), false)
})

test('原生启动计划用默认路由选址，显式 IPv4 可在无路由工具时读取', t => {
  const f = nativeLifecycleFixture(t)
  installFixtureRoute(f.ip)
  const automatic = f.nativeStart(['--dry-run'], '[{"prefsrc":"127.0.0.2"}]')
  assert.equal(automatic.status, 0, automatic.stderr)
  const autoPlan = JSON.parse(automatic.stdout)
  assert.equal(autoPlan.host, '127.0.0.2')
  assert.equal(autoPlan.command[autoPlan.command.indexOf('--host') + 1], '127.0.0.2')
  rmSync(f.ip)
  const explicit = f.nativeStart(['--dry-run', '--host', '127.0.0.1'])
  assert.equal(explicit.status, 0, explicit.stderr)
  assert.equal(JSON.parse(explicit.stdout).host, '127.0.0.1')
  const missingRoute = f.nativeStart(['--dry-run'])
  assert.equal(missingRoute.status, 78, missingRoute.stderr)
  assert.match(missingRoute.stderr, /请通过 --host 指定监听地址/)
  assert.equal(existsSync(f.trace), false)
})

test('原生启动拒绝无效路由和 IPv4 地址，没有启动 DSH 或创建平台进程状态', t => {
  const f = nativeLifecycleFixture(t)
  installFixtureRoute(f.ip)
  for (const route of ['[]', 'invalid', '[{}]', '[{"prefsrc":"0.0.0.0"}]']) {
    const result = f.nativeStart(['--dry-run'], route)
    assert.equal(result.status, 78, route)
    assert.match(result.stderr, /请通过 --host 指定监听地址/)
  }
  for (const host of ['::', 'localhost', 'bad', '224.0.0.1', '255.255.255.255']) {
    const result = f.nativeStart(['--host', host])
    assert.equal(result.status, 2, host)
    assert.match(result.stderr, /IPv4/)
  }
  assert.equal(existsSync(f.trace), false)
  assert.equal(existsSync(f.statePath), false)
})

test('真实启动在已关闭监听的 TIME_WAIT 阶段复用同一端口', async t => {
  const f = nativeLifecycleFixture(t)
  const host = '127.0.0.1', server = createServer(socket => socket.end())
  t.after(() => { if (server.listening) server.close() })
  const port = await listeningPort(server)
  const client = connect({ host, port })
  await once(client, 'close')
  await new Promise(resolve => server.close(resolve))
  if (process.platform === 'linux') {
    const address = '0100007F:' + port.toString(16).toUpperCase().padStart(4, '0')
    const rows = readFileSync('/proc/net/tcp', 'utf8').trim().split('\n').map(line => line.trim().split(/\s+/))
    assert.ok(rows.some(row => row[1] === address && row[3] === '06'))
  }
  const flags = ['--host', host, '--port', String(port)]
  const preview = f.nativeStart(['--dry-run', ...flags])
  assert.equal(preview.status, 0, preview.stderr)
  assert.equal(JSON.parse(preview.stdout).port, port)
  const result = f.cli('start', ...flags, '--ready-timeout-ms', '12000')
  assert.equal(result.status, 0, result.stderr || result.stdout)
  const state = managedState(f.data, f.repo)
  assert.equal(state.port, port)
  assert.ok(ownsPort(state.pid, host, port))
  assert.equal((await fetch(state.url)).status, 200)
  const stopped = f.cli('stop')
  assert.equal(stopped.status, 0, stopped.stderr || stopped.stdout)
  assert.equal(managedState(f.data, f.repo), undefined)
})

test('平台状态按已选程序目录检查 H14 数据库公开合同', async t => {
  const { repo, root, cli, platformEnv } = await lifecycleFixture(t)
  const urlFile = join(root, 'status-fixture.url')
  const entry = join(repo, 'packages/host/hep-persistence-postgres/contracts/postgres-store.ts')
  const legacy = join(repo, 'packages/tooling/hep-deploy/platform-support/store/store.mts')
  rmSync(dirname(legacy), { force: true })
  mkdirSync(dirname(legacy))
  writeFileSync(legacy, 'throw new Error("unexpected legacy PostgreSQL import")\n')
  const unconfigured = cli('status', '--json')
  assert.equal(unconfigured.status, 0, unconfigured.stderr)
  assert.equal(JSON.parse(unconfigured.stdout).database, undefined)
  writeFileSync(urlFile, 'postgresql://fixture:fixture@127.0.0.1:1/fixture\n', { mode: 0o600 })
  writeFileSync(platformEnv, readFileSync(platformEnv, 'utf8') + `HEP_DATABASE_URL_FILE=${urlFile}\n`)
  const contracts = dirname(entry)
  assert.equal(realpathSync(dirname(contracts)), dirname(contracts))
  if (lstatSync(contracts).isSymbolicLink()) {
    rmSync(contracts)
    cpSync(join(sourceProgram, 'packages/host/hep-persistence-postgres/contracts'), contracts, { recursive: true })
  }
  rmSync(entry)
  writeFileSync(entry, `export async function inspectStore(file) {
    if (file !== ${JSON.stringify(urlFile)}) throw new Error('wrong PostgreSQL configuration')
    return { state: 'ready' }
  }\n`)
  const configured = cli('status', '--json')
  assert.equal(configured.status, 0, configured.stderr)
  assert.deepEqual(JSON.parse(configured.stdout).database, { state: 'ready' })
})

test('统一入口后台启停、重复启动、重启、只读预检与端口冲突', async t => {
  const fixture = await lifecycleFixture(t)
  const { root, repo, data, health, port, file, env, unit, serviceBin, cli, cliWithEnv, state, readRuntimeTrace, projection, authoredAccess, platformEnv } = fixture
  {
    for (const args of [[], ['--offline']]) {
      const prepared = cli('prepare', ...args)
      assert.equal(prepared.status, 0, prepared.stderr)
      assert.match(prepared.stdout, /平台准备完成\s+托管实例镜像：本机缺少标准镜像/)
      assert.match(prepared.stdout, /hep image build，或.*导入已有镜像.*设为默认/)
      assert.equal(prepared.stdout.match(/托管实例镜像：/g).length, 1)
    }
    for (const args of [['--build-only'], ['--business-only'], ['--offline', '--use-prebuilt']]) {
      const prepared = cli('prepare', ...args)
      assert.equal(prepared.status, 0, prepared.stderr)
      assert.doesNotMatch(prepared.stdout, /托管实例镜像/)
    }
    const buildOnly = cliWithEnv({ HEP_PYTHON: '/missing-python', HARNESS_PYTHON: '/missing-python' }, 'prepare', '--build-only')
    assert.equal(buildOnly.status, 0, buildOnly.stderr)
    assert.match(buildOnly.stdout, /TypeScript 源码构建/)
    const failedPrepare = cliWithEnv({ HEP_FIXTURE_FAIL_PREPARE: '4' }, 'prepare')
    assert.equal(failedPrepare.status, 4)
    assert.doesNotMatch(failedPrepare.stdout, /托管实例镜像/)
    const dry = cli('start', '--dry-run')
    assert.equal(dry.status, 0, dry.stderr || dry.stdout)
    assert.equal(JSON.parse(dry.stdout).node_heap_mb, 8192)
    assert.equal(managedState(data, repo), undefined)
    assert.equal(existsSync(projection), false)
    assert.deepEqual(readRuntimeTrace(), Array(2).fill({ programRoot: repo, dataRoot: data }))
    const stopped = cliWithEnv({ HEP_PYTHON: '/missing-python', HARNESS_PYTHON: '/missing-python' }, 'status', '--json')
    assert.equal(stopped.status, 0, stopped.stderr)
    const statusReport = JSON.parse(stopped.stdout)
    assert.equal(statusReport.status, 'stopped')
    assert.equal(statusReport.instance_runtime.state, 'missing')
    assert.equal(statusReport.instance_runtime.reference, 'hep:fixture')
    const failedCheck = cliWithEnv({ HEP_FIXTURE_FAIL_RUNTIME: '1' }, 'status')
    assert.equal(failedCheck.status, 0, failedCheck.stderr)
    assert.match(failedCheck.stdout, /^stopped\s+托管实例镜像：暂时无法检查/)
    assert.doesNotMatch(failedCheck.stdout, /fixture Docker failure/)
    const restored = join(data, '.hep/state/instances/restored/instance.json')
    mkdirSync(dirname(restored), { recursive: true })
    writeFileSync(restored, '{}')
    const auditMarker = join(data, 'runtime-audit.json')
    const adapter = join(repo, 'packages/runtime/hep-business-runtime/adapter/managed-instance-runtime-image-audit.mts')
    mkdirSync(dirname(adapter), { recursive: true })
    writeFileSync(adapter, `import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
assert.deepEqual(process.argv.slice(2), ['--repo', ${JSON.stringify(data)}, 'runtime-image-audit'])
const marker = ${JSON.stringify(auditMarker)}
writeFileSync(marker, String((existsSync(marker) ? Number(readFileSync(marker, 'utf8')) : 0) + 1))
console.log(JSON.stringify({instances: []}))
`)
    const first = cli('start')
    assert.equal(first.status, 0, first.stderr || first.stdout)
    assert.equal(readRuntimeTrace().length, 4, '启动不重复查询新实例镜像')
    assert.equal(existsSync(auditMarker), false, '冷启动只检查实际业务入口')
    assert.match(first.stdout, /启动预检通过/)
    assert.match(first.stdout, /平台启动中/)
    const pid = state().pid
    assert.equal(state().nodeHeapMb, 8192)
    assert.match(readFileSync(join(data, 'fixture-node-options.txt'), 'utf8'), /--max-old-space-size=8192$/)
    assert.equal(state().status, 'running')
    assert.equal(state().publicUrlExplicit, false)
    assert.deepEqual(JSON.parse(readFileSync(projection, 'utf8')), {
      schemaVersion: 1, workspaceId: 'workspace-lifecycle-probe', publicUrl: `http://127.0.0.1:${port}/hep/`,
    })
    assert.equal(readFileSync(file, 'utf8'), authoredAccess, '自动入口不回写版本化配置')
    const stateFile = join(data, '.hep/state/platform-service/state.json')
    const boot = JSON.parse(readFileSync(stateFile, 'utf8'))
    // 模拟后台启动的等待超时后，原进程才开始响应 HTTP。
    writeFileSync(stateFile, JSON.stringify({ ...boot, phase: 'starting' }))
    rmSync(projection)
    const resumed = cli('start')
    assert.equal(resumed.status, 0, resumed.stderr || resumed.stdout)
    assert.ok(existsSync(auditMarker), resumed.stderr || resumed.stdout)
    assert.equal(readFileSync(auditMarker, 'utf8'), '1', '平台已经运行时报告已有实例镜像诊断')
    assert.equal(state().pid, pid)
    assert.equal(managedState(data, repo)?.phase, 'running')
    assert.equal(JSON.parse(readFileSync(projection, 'utf8')).publicUrl, boot.publicUrl)
    mkdirSync(dirname(unit), { recursive: true })
    writeFileSync(unit, renderAutostartUnit(repo, data, env.PATH))
    writeFileSync(join(serviceBin, 'systemctl'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
    const alreadyManaged = cliWithEnv({ PATH: `${serviceBin}:${env.PATH}` }, 'start')
    assert.equal(alreadyManaged.status, 0, alreadyManaged.stderr || alreadyManaged.stdout)
    assert.equal(readFileSync(auditMarker, 'utf8'), '2', '已运行的 systemd 服务也报告镜像诊断')
    writeFileSync(adapter, "console.log(JSON.stringify({ instances: [{ name: 'restored', status: 'warning', warning: '现场镜像记录已修改' }] }))\n")
    const warning = cliWithEnv({ PATH: `${serviceBin}:${env.PATH}` }, 'start')
    assert.equal(warning.status, 0, warning.stderr)
    assert.match(warning.stderr, /现场镜像记录已修改/)
    assert.equal(state().pid, pid)
    writeFileSync(adapter, 'throw new Error("diagnostic unavailable")\n')
    const unavailable = cliWithEnv({ PATH: `${serviceBin}:${env.PATH}` }, 'start')
    assert.equal(unavailable.status, 0, unavailable.stderr)
    assert.match(unavailable.stderr, /Runtime 镜像诊断未完成，平台继续启动/)
    assert.equal(state().pid, pid)
    rmSync(unit)
    for (const mode of ['failed', 'stall']) {
      writeFileSync(health, mode)
      const before = readFileSync(file, 'utf8')
      assert.equal(state().status, 'unavailable')
      const unavailable = cli('start')
      assert.notEqual(unavailable.status, 0)
      assert.match(unavailable.stderr, /HTTP 未就绪/)
      assert.equal(managedState(data, repo).pid, pid, '探测失败不能擅自终止原进程')
      assert.equal(readFileSync(file, 'utf8'), before)
    }
    writeFileSync(health, 'initializing')
    assert.equal(state().status, 'initializing')
    assert.match(cli('start').stdout, /等待初始化/)
    writeFileSync(health, 'running')
    const invalid = join(data, 'fixture-invalid.txt')
    writeFileSync(invalid, 'stale')
    const published = readFileSync(projection)
    const blocked = cli('restart')
    assert.notEqual(blocked.status, 0)
    assert.match(blocked.stderr, /扩展尚未按当前来源构建/)
    assert.equal(state().pid, pid, '启动检查失败必须保留正在运行的平台')
    assert.equal(state().status, 'running')
    assert.deepEqual(readFileSync(projection), published)
    rmSync(invalid)
    for (const value of ['0', '-1', '1.5', 'no', 'Infinity', '9007199254740992']) {
      const rejected = cli('restart', '--max-old-space-size', value)
      assert.notEqual(rejected.status, 0)
      assert.match(rejected.stderr, /正整数/)
      assert.equal(state().pid, pid, '无效堆上限不能停止原平台')
    }
    const mismatch = cli('start', '--max-old-space-size', '6144')
    assert.notEqual(mismatch.status, 0)
    assert.match(mismatch.stderr, /需要重启生效/)
    assert.equal(state().pid, pid)
    const custom = cli('restart', '--max-old-space-size', '6144')
    assert.equal(custom.status, 0, custom.stderr || custom.stdout)
    assert.equal(state().nodeHeapMb, 6144)
    assert.match(readFileSync(join(data, 'fixture-node-options.txt'), 'utf8'), /--max-old-space-size=6144$/)
    assert.equal(cli('restart').status, 0)
    assert.notEqual(state().pid, pid)
    assert.equal(state().nodeHeapMb, 6144, '未指定堆上限时沿用上次设置')
    assert.equal(state().publicUrlExplicit, false)
    assert.equal(readFileSync(file, 'utf8'), authoredAccess)
    const publicUrl = 'https://platform.example/hep/'
    const nat = cli('restart', '--public-url', publicUrl, '--save')
    assert.equal(nat.status, 0, nat.stderr || nat.stdout)
    assert.equal(state().status, 'running', '健康检查访问本机监听，不请求不可达的公网示例地址')
    assert.equal(state().url, `http://127.0.0.1:${port}/hep/`)
    assert.equal(state().publicUrl, publicUrl)
    assert.equal(state().publicUrlExplicit, true)
    assert.equal(JSON.parse(readFileSync(projection, 'utf8')).publicUrl, publicUrl)
    const groupEntry = spawnSync(process.execPath, ['--input-type=module', '-e',
      "import { platformGroupUrl } from './packages/host/hep-mcp/contracts/platform-links.ts'; console.log(platformGroupUrl(process.argv[1], 'example'))", data],
    { cwd: repo, env: { ...env, HEP_ROOT: repo }, encoding: 'utf8' })
    assert.equal(groupEntry.status, 0, groupEntry.stderr)
    assert.equal(groupEntry.stdout.trim(), publicUrl + 'mcp/groups/example/v2')
    assert.equal(cli('restart').status, 0)
    assert.equal(state().publicUrl, publicUrl)
    assert.equal(state().port, port)
    assert.equal(state().host, '127.0.0.1', '反向代理公开域名不应改变已选的本机监听地址')
    for (const explicit of ['http://platform.example/hep/', 'http://192.0.2.1:18121/hep/']) {
      const changed = cli('restart', '--public-url', explicit)
      assert.equal(changed.status, 0, changed.stderr || changed.stdout)
      assert.equal(state().publicUrl, explicit)
      const restarted = cli('restart')
      assert.equal(restarted.status, 0, restarted.stderr || restarted.stdout)
      assert.equal(state().publicUrl, publicUrl, '临时地址在下次重启时恢复为保存值')
      assert.equal(state().host, '127.0.0.1')
    }
    assert.equal(cli('restart', '--public-url', publicUrl).status, 0)
    const stoppedWithoutPython = cliWithEnv({ HEP_PYTHON: '/missing-python', HARNESS_PYTHON: '/missing-python' }, 'stop')
    assert.equal(stoppedWithoutPython.status, 0, stoppedWithoutPython.stderr)
    assert.equal(state().status, 'stopped')
    assert.equal(existsSync(projection), false)
    assert.equal(cli('stop').status, 0)
    writeFileSync(invalid, 'stale')
    const blockedStart = cli('start')
    assert.notEqual(blockedStart.status, 0)
    assert.match(blockedStart.stderr, /扩展尚未按当前来源构建/)
    assert.equal(state().status, 'stopped', '普通启动预检失败不能拉起子进程')
    rmSync(invalid)
    const log = join(data, '.hep/state/platform-service/platform.log')
    writeFileSync(log, 'old failure token=old-secret\n')
    const failedStart = cliWithEnv({ HEP_FIXTURE_FAIL_START: '78' }, 'start')
    assert.equal(failedStart.status, 78, '实际启动配置错误保留终止重试的退出码')
    assert.match(failedStart.stderr, /fixture startup failure/)
    assert.match(failedStart.stderr, /\[REDACTED\]/)
    assert.doesNotMatch(failedStart.stderr, /fixture-secret|fixture-query|old-secret/)
    assert.match(failedStart.stderr, /日志：/)
    assert.equal(existsSync(projection), false)
    assert.equal(cli('start').status, 0)
    assert.equal(state().nodeHeapMb, 6144, '停止后再启动保留堆上限')
    assert.equal(state().publicUrl, publicUrl, '停止后启动仍保留公开入口')
    assert.equal(state().port, port, '停止后启动复用此前本机监听端口')
    assert.equal(cli('stop').status, 0)
    const foreground = spawn(join(repo, 'packages/tooling/hep-deploy/platform-support/dsh-platform'), ['start', '--foreground'], { env, stdio: 'ignore' })
    const foregroundExit = new Promise(resolve => foreground.once('exit', resolve))
    for (let n = 0; n < 50 && state().status !== 'running'; n++) await new Promise(resolve => setTimeout(resolve, 100))
    assert.equal(state().status, 'running')
    assert.equal(cli('stop').status, 0)
    await foregroundExit
    assert.equal(cli('start').status, 0)
    const directPid = state().pid
    const { mode, calls } = installSystemdFixture(fixture)
    writeFileSync(mode, 'http')
    try {
      const restarted = cliWithEnv({ PATH: `${serviceBin}:${env.PATH}` }, 'restart')
      assert.equal(restarted.status, 0, restarted.stderr || restarted.stdout)
      assert.equal(state().status, 'running')
      assert.notEqual(state().pid, directPid, '启用自启动后 restart 必须启动新进程')
      assert.equal(processBirth(directPid), undefined)
      const restartedPid = state().pid
      renameSync(unit + '.disabled', unit)
      const stopped = cliWithEnv({ PATH: `${serviceBin}:${env.PATH}` }, 'stop')
      assert.equal(stopped.status, 0, stopped.stderr || stopped.stdout)
      assert.equal(state().status, 'stopped', '启用自启动后 stop 仍须停止此前直接启动的进程')
      assert.equal(processBirth(restartedPid), undefined)
      assert.match(readFileSync(calls, 'utf8'), /stop\nreset-failed\nstart\n(?:(?:show|is-failed)\n)*stop\n/)
    } finally { rmSync(unit, { force: true }) }
    const occupied = spawn(process.execPath, ['--input-type=module', '-e',
      "import { createServer } from 'node:net'; createServer().listen(Number(process.argv[1]), '127.0.0.1')", String(port)], { stdio: 'ignore' })
    try {
      for (let n = 0; n < 100 && occupied.exitCode === null && !ownsPort(occupied.pid, '127.0.0.1', port); n++) {
        await new Promise(resolve => setTimeout(resolve, 20))
      }
      assert.ok(ownsPort(occupied.pid, '127.0.0.1', port), '冲突进程必须已实际监听被测端口')
      const before = readFileSync(file, 'utf8')
      assert.notEqual(cli('start').status, 0)
      assert.equal(readFileSync(file, 'utf8'), before)
      assert.ok(processBirth(occupied.pid))
    } finally { occupied.kill(); await new Promise(resolve => occupied.once('exit', resolve)) }
    assert.equal(cli('start').status, 0)
    const priorPid = state().pid
    const nextSocket = createServer()
    await new Promise(resolve => nextSocket.listen(0, '127.0.0.1', resolve))
    const configuredPort = nextSocket.address().port
    await new Promise(resolve => nextSocket.close(resolve))
    assert.notEqual(configuredPort, 18120)
    const nextInstallation = `HEP_PLATFORM_HOST=127.0.0.1\nHEP_PLATFORM_PORT=${configuredPort}\n`
    writeFileSync(platformEnv, nextInstallation)
    const restarted = cli('restart')
    assert.equal(restarted.status, 0, restarted.stderr || restarted.stdout)
    assert.notEqual(state().pid, priorPid)
    assert.equal(state().port, configuredPort)
    assert.ok(ownsPort(state().pid, '127.0.0.1', configuredPort))
    assert.equal(cli('restart', '--set', `HEP_PLATFORM_PORT=${port}`).status, 0)
    assert.equal(state().port, port)
    assert.equal(readFileSync(platformEnv, 'utf8'), nextInstallation)
    assert.equal(cli('restart').status, 0)
    assert.equal(state().port, configuredPort)
    assert.ok(ownsPort(state().pid, '127.0.0.1', configuredPort))
  }
})

async function finishInitialization(f, operation, minimumProbes = 2) {
  const probes = f.health.replace(/\.txt$/, '.probes')
  const deadline = performance.now() + 12_000
  let observed = 0
  while (performance.now() < deadline) {
    observed = existsSync(probes) ? readFileSync(probes, 'utf8').split('\n').filter(mode => mode === 'initializing').length : 0
    if (observed >= minimumProbes) break
    await delay(25)
  }
  if (observed < minimumProbes) assert.fail(`只观测到 ${observed}/${minimumProbes} 次初始化探测：${JSON.stringify(await operation)}`)
  // 原子切换由夹具返回的 HTTP 阶段，避免探针读到临时空文件。
  writeFileSync(f.health + '.next', 'running'); renameSync(f.health + '.next', f.health)
  const result = await operation
  assert.equal(result.status, 0, result.stderr || result.stdout)
  assert.equal(f.state().status, 'running')
  return result
}

test('显式启动窗口等待完整 HTTP、区分失败和超时，普通启动保留初始化行为', async t => {
  const f = await lifecycleFixture(t)
  writeFileSync(f.health, 'initializing')
  const normal = f.cli('start')
  assert.equal(normal.status, 0, normal.stderr)
  assert.match(normal.stdout, /等待初始化/)
  const pid = f.state().pid
  const existing = f.cli('start', '--ready-timeout-ms', '275')
  assert.equal(existing.status, 124, existing.stderr)
  assert.match(existing.stderr, /HTTP 就绪等待超过 275 毫秒/)
  assert.equal(f.state().pid, pid, '超时不得终止既有受管进程')
  assert.equal(f.cli('stop').status, 0)

  for (const value of ['0', '-1', '1.5', 'no', 'Infinity', '9007199254740992']) {
    const invalid = f.cli('start', '--ready-timeout-ms', value)
    assert.notEqual(invalid.status, 0)
    assert.match(invalid.stderr, /--ready-timeout-ms 必须是正整数/)
    assert.equal(managedState(f.data, f.repo), undefined)
  }
  for (const args of [['start', '--ready-timeout-ms'], ['restart', '--ready-timeout-ms', '600000']]) {
    const invalid = f.cli(...args)
    assert.notEqual(invalid.status, 0)
    assert.match(invalid.stderr, /--ready-timeout-ms/)
  }
  assert.equal(f.cli('start', '--dry-run', '--ready-timeout-ms', '600000').status, 0)
  assert.equal(managedState(f.data, f.repo), undefined)

  writeFileSync(f.health, 'stall')
  const timeout = f.cli('start', '--ready-timeout-ms', '275')
  assert.equal(timeout.status, 124, timeout.stderr)
  assert.match(timeout.stderr, /平台启动等待超过 275 毫秒/)
  assert.ok(managedState(f.data, f.repo), 'HTTP 未就绪不能当作进程退出')
  assert.equal(f.cli('stop').status, 0)
  const failure = f.cliWithEnv({ HEP_FIXTURE_FAIL_START: '1' }, 'start', '--ready-timeout-ms', '600000')
  assert.equal(failure.status, 1, failure.stderr)
  assert.match(failure.stderr, /平台启动失败/)
  assert.doesNotMatch(failure.stderr, /等待超过|fixture-secret|fixture-query/)
  assert.equal(managedState(f.data, f.repo), undefined)

  writeFileSync(f.health, 'initializing')
  writeFileSync(f.health.replace(/\.txt$/, '.probes'), '')
  const started = await finishInitialization(f, f.start(f.env, ['start', '--ready-timeout-ms', '600000']))
  assert.match(started.stdout, /平台已启动/)
  assert.equal(managedState(f.data, f.repo).phase, 'running')
})

// 只替换外部 systemctl，真实外层进程仍按 serviceOwner 选择 systemd 并等待本机 HTTP。
function installSystemdFixture(f, { expectNoBlock = true } = {}) {
  const entry = join(f.repo, 'packages/host/hep-context/contracts/platform-entry.ts')
  const autostart = join(f.repo, 'packages/tooling/hep-deploy/platform-autostart.mts')
  const unitName = f.unit.split('/').at(-1)
  const source = readFileSync(entry, 'utf8')
  const boundary = "export function insideService(service: string, pid: number | 'self' = 'self'): boolean {"
  const modified = source.replace(boundary,
    boundary + "\n  if (pid === 'self' && process.env.FIXTURE_MANAGED_UNIT === service) return true")
  assert.notEqual(modified, source, 'systemd 夹具未接入当前服务归属检查')
  rmSync(entry)
  writeFileSync(entry, modified)
  const serviceSource = readFileSync(autostart)
  rmSync(autostart)
  writeFileSync(autostart, serviceSource)
  const mode = join(f.root, 'service-mode'), calls = join(f.root, 'service-calls')
  mkdirSync(dirname(f.unit), { recursive: true })
  writeFileSync(f.unit, renderAutostartUnit(f.repo, f.data, f.env.PATH))
  writeFileSync(join(f.serviceBin, 'systemctl'), `#!${process.execPath}
const fs = require('node:fs'), { spawn } = require('node:child_process')
const unit = ${JSON.stringify(f.unit)}, mode = fs.readFileSync(${JSON.stringify(mode)}, 'utf8').trim()
const action = process.argv[3]
fs.appendFileSync(${JSON.stringify(calls)}, action + '\\n')
if (action === 'is-failed') process.exit(mode === 'failed' ? 0 : 1)
if (action === 'show') {
  if (mode === 'failed') console.log('ActiveState=failed\\nSubState=failed\\nResult=exit-code')
  else if (mode === 'configuration') console.log('ActiveState=failed\\nSubState=failed\\nResult=exit-code\\nExecMainStatus=78')
  else if (mode === 'auto-restart') console.log('ActiveState=activating\\nSubState=auto-restart\\nResult=exit-code')
  else if (mode === 'queued') {
    const started = fs.readFileSync(${JSON.stringify(calls)}, 'utf8').includes('start\\n')
    console.log('ActiveState=inactive\\nJob=' + (started ? '12' : '0') + '\\nMainPID=0')
  }
  else console.log('ActiveState=active\\nSubState=running\\nResult=success')
}
if (action === 'start' && mode === 'http') {
  if (process.argv.includes('--no-block') !== ${expectNoBlock}) {
    throw new Error('systemd 启动方式与用例预期不符')
  }
  fs.renameSync(unit, unit + '.disabled')
  const launcher = ${JSON.stringify(join(f.repo, 'packages/tooling/hep-deploy/platform-support/dsh-platform'))}
  const child = spawn(launcher, ['start', '--foreground', '--recover'], {
    cwd: ${JSON.stringify(f.repo)}, detached: true, stdio: 'ignore',
    env: { ...process.env, FIXTURE_MANAGED_UNIT: ${JSON.stringify(unitName)},
      HEP_AUTOSTART_STATE_ROOT: ${JSON.stringify(join(f.repo, '.hep/state'))} },
  })
  child.unref()
}
`, { mode: 0o755 })
  return { mode, calls }
}

test('systemd 显式启动跟踪真实 HTTP，区分 unit 失败、自动重启和等候超时', async t => {
  const f = await lifecycleFixture(t), { mode, calls } = installSystemdFixture(f)
  writeFileSync(mode, 'http'); writeFileSync(f.health, 'initializing')
  const normal = f.cliWithEnv(f.serviceEnv, 'start')
  assert.equal(normal.status, 0, normal.stderr)
  assert.match(normal.stdout, /平台已启动（systemd）/)
  assert.equal(f.state().status, 'initializing', '普通 systemd 启动保留浏览器引导行为')
  assert.equal(f.cli('stop').status, 0)
  renameSync(f.unit + '.disabled', f.unit)
  for (const failed of ['failed', 'auto-restart']) {
    writeFileSync(mode, failed)
    const result = f.cliWithEnv(f.serviceEnv, 'start', '--ready-timeout-ms', '600000')
    assert.equal(result.status, 1, result.stderr)
    assert.match(result.stderr, /systemd 平台启动失败.*Result=exit-code/)
    assert.doesNotMatch(result.stderr, /未在 .*内就绪/)
  }
  writeFileSync(mode, 'waiting')
  const timeout = f.cliWithEnv(f.serviceEnv, 'start', '--ready-timeout-ms', '275')
  assert.equal(timeout.status, 124, timeout.stderr)
  assert.match(timeout.stderr, /systemd 平台未在 275 毫秒内就绪/)

  writeFileSync(mode, 'http'); writeFileSync(f.health, 'initializing')
  writeFileSync(f.health.replace(/\.txt$/, '.probes'), '')
  const started = await finishInitialization(f, f.start(f.serviceEnv, ['start', '--ready-timeout-ms', '600000']), 3)
  assert.match(started.stdout, /平台已启动（systemd）/)
  assert.match(readFileSync(calls, 'utf8'), /reset-failed\nstart\nshow\n/)
})

test('已应用平台冷启动交给所属服务校验，重启前仍执行只读预检', async t => {
  const f = await lifecycleFixture(t), { mode, calls } = installSystemdFixture(f)
  const managerRoot = join(dirname(f.repo), 'manager-workspace')
  writeFileSync(join(f.repo, '.hep/state/applied-platform.json'), JSON.stringify({
    schemaVersion: 1, directoryLayoutVersion: 3, dataRoot: f.data, managerWorkspaceRoot: managerRoot,
    businessRoot: join(managerRoot, 'business-agents'), platform: '/hep/', assistant: '/assistant/',
    workspace: { schemaVersion: 1, id: 'workspace-lifecycle-probe' }, extensions: [],
  }))
  const invalid = join(f.data, 'fixture-invalid.txt')
  writeFileSync(invalid, '外层预检不宜重复派发')
  writeFileSync(mode, 'configuration')
  const started = f.cliWithEnv(f.serviceEnv, 'start', '--ready-timeout-ms', '600000')
  assert.equal(started.status, 78, started.stderr)
  assert.match(started.stderr, /systemd 平台启动失败.*ExecMainStatus=78/)
  assert.match(readFileSync(calls, 'utf8'), /reset-failed\nstart\nshow\n/)

  const beforeRestart = readFileSync(calls, 'utf8')
  const restarted = f.cliWithEnv(f.serviceEnv, 'restart')
  assert.equal(restarted.status, 78, restarted.stderr)
  assert.match(restarted.stderr, /扩展尚未按当前来源构建/)
  assert.equal(readFileSync(calls, 'utf8'), beforeRestart)
})

function interruptManagerRegistration(f, action) {
  const hook = join(f.root, 'signal-after-spawn.mjs')
  const receipt = join(f.root, 'spawned-platform.json')
  const identity = pathToFileURL(join(f.repo, 'packages/host/hep-context/contracts/platform-entry.ts')).href
  writeFileSync(hook, `
    import childProcess from 'node:child_process'
    import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
    import { syncBuiltinESMExports } from 'node:module'
    import { processBirth } from ${JSON.stringify(identity)}
    if (process.argv[1]?.endsWith('/apps/cli/platform.mts')) {
      const originalSpawn = childProcess.spawn
      childProcess.spawn = function (executable, args, options) {
        const child = originalSpawn.call(this, executable, args, options)
        if (options?.detached && args[0]?.endsWith('/apps/cli/manager-start.mts')) {
          writeFileSync(${JSON.stringify(receipt)}, JSON.stringify({ pid: child.pid, birth: processBirth(child.pid) }))
          ${action}
        }
        return child
      }
      syncBuiltinESMExports()
    }
  `)
  return { receipt, env: { ...f.env, NODE_OPTIONS: `--import=${pathToFileURL(hook).href}` } }
}

test('管理子进程登记前取消前台启动会结束本次独立进程组', { timeout: 20_000 }, async t => {
  const f = await lifecycleFixture(t)
  const { receipt, env } = interruptManagerRegistration(f, `
    process.kill(process.pid, 'SIGTERM')
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 120)
  `)
  const result = await f.start(env, ['start', '--foreground'])
  const { pid, birth } = JSON.parse(readFileSync(receipt, 'utf8'))
  assert.ok(Number.isSafeInteger(pid) && pid > 1 && birth)
  try {
    assert.notEqual(result.status, 0)
    assert.notEqual(processBirth(pid), birth, '取消后本次派生的管理子进程仍存活')
    assert.equal(managedState(f.data, f.repo), undefined)
    const listener = createServer()
    await once(listener.listen(f.port, '127.0.0.1'), 'listening')
    await new Promise(resolve => listener.close(resolve))
  } finally {
    if (processBirth(pid) === birth) process.kill(-pid, 'SIGTERM')
  }
})

test('登记路径不可写时结束未登记且忽略 TERM 的管理子进程', { timeout: 20_000 }, async t => {
  const f = await lifecycleFixture(t)
  const ready = join(f.root, 'manager-ready')
  const destination = join(f.data, '.hep/state/platform-service/state.json')
  const manager = join(f.repo, 'apps/cli/manager-start.mts')
  const original = readFileSync(manager, 'utf8')
  writeFileSync(manager, `
    if (!process.argv.includes('--dry-run')) {
      process.on('SIGTERM', () => {})
      writeFileSync(${JSON.stringify(ready)}, '')
    }
    ${original}
  `)
  const { receipt, env } = interruptManagerRegistration(f, `
    const deadline = Date.now() + 4000
    const timer = new Int32Array(new SharedArrayBuffer(4))
    while (!existsSync(${JSON.stringify(ready)}) && Date.now() < deadline) Atomics.wait(timer, 0, 0, 20)
    if (!existsSync(${JSON.stringify(ready)})) throw new Error('管理夹具没有安装 TERM 处理')
    mkdirSync(${JSON.stringify(destination)})
  `)
  const launch = spawn(join(f.repo, 'packages/tooling/hep-deploy/platform-support/dsh-platform'), ['start', '--foreground'],
    { env, stdio: ['ignore', 'ignore', 'pipe'] })
  const closed = once(launch, 'close')
  let diagnostic = ''
  launch.stderr.on('data', chunk => { diagnostic += chunk })
  try {
    const [code] = await Promise.race([
      closed,
      delay(8000, undefined, { ref: false }).then(() => assert.fail('登记失败后前台启动未及时退出')),
    ])
    const { pid, birth } = JSON.parse(readFileSync(receipt, 'utf8'))
    assert.ok(Number.isSafeInteger(pid) && pid > 1 && birth)
    assert.ok(existsSync(ready))
    assert.equal(code, 1, diagnostic)
    assert.match(diagnostic, /state\.json/)
    assert.notEqual(processBirth(pid), birth)
    const listener = createServer()
    await once(listener.listen(f.port, '127.0.0.1'), 'listening')
    await new Promise(resolve => listener.close(resolve))
  } finally {
    if (existsSync(receipt)) {
      const { pid, birth } = JSON.parse(readFileSync(receipt, 'utf8'))
      if (birth && processBirth(pid) === birth) process.kill(-pid, 'SIGKILL')
    }
    if (launch.exitCode === null && launch.signalCode === null) launch.kill('SIGKILL')
    await closed
    if (existsSync(destination)) rmdirSync(destination)
  }
})

test('启停跨进程共享服务锁，持锁进程异常退出后可继续', { timeout: 10_000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-service-lock-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const lifecycle = new URL('../../packages/tooling/hep-deploy/platform-lifecycle.mts', import.meta.url)
  const child = spawn(process.execPath, ['--input-type=module', '--eval', `
    import { lockPlatformServiceOperation } from ${JSON.stringify(lifecycle.href)}
    await lockPlatformServiceOperation(process.argv[1])
    process.send('locked')
    setInterval(() => {}, 1000)
  `, root], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] })
  const closed = once(child, 'close')
  try {
    assert.equal(await Promise.race([once(child, 'message').then(([value]) => value), closed]), 'locked')
    const next = lockPlatformServiceOperation(root)
    assert.equal(await Promise.race([next.then(() => true), delay(180, false)]), false)
    child.kill('SIGKILL')
    await closed
    const unlock = await next
    unlock()
  } finally {
    child.kill('SIGKILL')
    await closed
  }
})

test('systemd 在切换回执出现后拒绝重启及停机，保留启动请求和配置', async t => {
  const f = await lifecycleFixture(t), { mode, calls } = installSystemdFixture(f)
  const root = dirname(f.repo)
  useInstallationFixtureIdentity(root)
  const databaseUrl = join(dirname(root), 'fixture-database.url')
  writeFileSync(databaseUrl, 'postgresql://fixture@127.0.0.1:1/fixture\n', { mode: 0o600 })
  setEnvironment({ root: f.repo, entries: ['HEP_INSTANCE_PG_ENABLED=true', 'HEP_BUSINESS_CONTROL_PG_ENABLED=true',
    'HEP_EVALUATION_PG_ENABLED=true', 'HEP_DATABASE_URL_FILE=' + databaseUrl] })
  writeFileSync(mode, 'queued')
  const request = join(f.data, '.tmp/work/operation-platform-start/next-start-env.json')
  const existing = JSON.stringify({ overrides: ['HEP_PLATFORM_PORT=18125'] })
  mkdirSync(dirname(request), { recursive: true })
  writeFileSync(request, existing)
  const previous = readFileSync(f.platformEnv, 'utf8')

  // pnpm 版本探测发生在应用只读预检中，模拟此时发布签名升级回执。
  rmSync(join(f.repo, '.hep/state/deploy-platform-assets'), { force: true })
  const id = '00000000-0000-4000-8000-000000000001'
  const path = join(f.repo, '.hep/state/platform-updates', id, 'receipt.json')
  mkdirSync(dirname(path), { recursive: true })
  const receipt = {
    schemaVersion: 1, kind: 'platform-update-preflight', id, attempts: 1, status: 'switching',
    binding: { programRoot: f.repo, dataRoot: f.data, workspaceId: 'workspace-lifecycle-probe' },
    release: { manifestSha256: 'c'.repeat(64) },
  }
  const { package_manager } = JSON.parse(readFileSync(join(f.repo, 'packages/runtime/hep-business-runtime/adapter/source.lock.json'), 'utf8'))
  writeFileSync(f.env.HEP_PNPM, `#!${process.execPath}
const { writeFileSync } = require('node:fs')
writeFileSync(${JSON.stringify(path)}, ${JSON.stringify(JSON.stringify(receipt))})
console.log(${JSON.stringify(package_manager.slice(5))})
`, { mode: 0o700 })
  const restarted = f.cliWithEnv(f.serviceEnv, 'restart', '--set', 'HEP_PLATFORM_PORT=18124', '--save')
  assert.equal(restarted.status, 1, restarted.stderr)
  assert.match(restarted.stderr, /升级事务.*尚未完成/)
  assert.ok(existsSync(path))
  writeFileSync(path, JSON.stringify({ ...receipt, status: 'starting' }))
  const stopped = f.cliWithEnv(f.serviceEnv, 'stop')
  assert.equal(stopped.status, 1, stopped.stderr)
  assert.match(stopped.stderr, /须先查询或恢复/)
  assert.equal(readFileSync(request, 'utf8'), existing)
  assert.equal(readFileSync(f.platformEnv, 'utf8'), previous)
  assert.equal(existsSync(calls), false)
})

test('systemd 有待消费的启动请求时，另一个 start 不得覆盖临时启动设置', async t => {
  const f = await lifecycleFixture(t), { mode, calls } = installSystemdFixture(f)
  writeFileSync(mode, 'queued')
  const first = f.cliWithEnv(f.serviceEnv, 'start', '--set', 'HEP_PLATFORM_PORT=18124', '--ready-timeout-ms', '275')
  assert.equal(first.status, 124, first.stderr)
  const request = join(f.data, '.tmp/work/operation-platform-start/next-start-env.json')
  assert.deepEqual(JSON.parse(readFileSync(request, 'utf8')).overrides, ['HEP_PLATFORM_PORT=18124'])
  const second = f.cliWithEnv(f.serviceEnv, 'start', '--set', 'HEP_PLATFORM_PORT=18125')
  assert.equal(second.status, 1, second.stderr)
  assert.match(second.stderr, /已有 systemd 平台启动请求/)
  assert.deepEqual(JSON.parse(readFileSync(request, 'utf8')).overrides, ['HEP_PLATFORM_PORT=18124'])
  assert.equal(readFileSync(calls, 'utf8').split('\n').filter(action => action === 'start').length, 1)
})

test('systemd 的二次重启不能让先前的启动请求误报成功', async t => {
  const f = await lifecycleFixture(t), { mode, calls } = installSystemdFixture(f)
  writeFileSync(mode, 'queued')
  const first = f.start(f.serviceEnv, ['start', '--ready-timeout-ms', '10000'])
  const deadline = performance.now() + 6000
  while (performance.now() < deadline && (!existsSync(calls) || !readFileSync(calls, 'utf8').includes('start\n'))) await delay(20)
  assert.match(readFileSync(calls, 'utf8'), /reset-failed\nstart\n/)
  writeFileSync(mode, 'http')
  const second = await f.start(f.serviceEnv, ['restart'])
  const original = await first
  assert.equal(second.status, 0, second.stderr || second.stdout)
  assert.equal(original.status, 1, original.stderr || original.stdout)
  assert.match(original.stderr, /已由另一启停操作替代/)
})

async function restoreFixture(t) {
  const f = await lifecycleFixture(t)
  const service = join(f.data, '.hep/state/platform-service')
  mkdirSync(service, { recursive: true })
  const snapshot = { pid: 123, birth: 'stale', programRoot: f.repo, dataRoot: f.data, host: '127.0.0.1', port: f.port,
    url: `http://127.0.0.1:${f.port}/hep/`, log: join(service, 'platform.log'), phase: 'running', detached: true }
  const restore = (timeoutMs, env = f.env) => {
    const environment = { ...env, DSH_HOME: env.HARNESS_MANAGER_DSH_HOME }
    const command = [process.execPath, join(f.repo, 'apps/cli/manager-start.mts'), '--host', snapshot.host, '--port', String(f.port),
      '--profile', 'harness-platform', '--patch', join(environment.DSH_HOME, 'profiles/harness-platform/harness-platform.patch.yml')]
    const script = `import { restoreManagedProcess } from ${JSON.stringify(pathToFileURL(f.lifecycle).href)}
try { console.log(JSON.stringify(await restoreManagedProcess(${JSON.stringify(snapshot)}, ${JSON.stringify(command)}, process.env, ${timeoutMs}))) }
catch (error) { console.error(JSON.stringify({code: error.code, message: error.message})); process.exitCode = error.exitCode ?? 1 }`
    return f.run(environment, process.execPath, ['--input-type=module', '-e', script])
  }
  return { ...f, restore }
}

test('直启对称恢复使用自定义窗口，仅在完整 HTTP 后返回 running', async t => {
  const f = await restoreFixture(t)
  writeFileSync(f.health, 'initializing')
  const timeout = await f.restore(275)
  assert.equal(timeout.status, 124, timeout.stderr)
  assert.match(JSON.parse(timeout.stderr).message, /原平台恢复等待超过 275 毫秒/)
  assert.equal(JSON.parse(timeout.stderr).code, 'ETIMEDOUT')
  assert.equal(f.cli('stop').status, 0)
  const failure = await f.restore(600_000, { ...f.env, HEP_FIXTURE_FAIL_START: '1' })
  assert.equal(failure.status, 1, failure.stderr)
  assert.match(JSON.parse(failure.stderr).message, /原平台启动失败/)
  assert.equal(JSON.parse(failure.stderr).code, undefined)
  writeFileSync(f.health.replace(/\.txt$/, '.probes'), '')
  const restored = await finishInitialization(f, f.restore(600_000))
  assert.equal(JSON.parse(restored.stdout).phase, 'running')
})

test('systemd 对称恢复将同一自定义窗口用于完整 HTTP，并保留超时类别', async t => {
  const f = await restoreFixture(t), { mode } = installSystemdFixture(f, { expectNoBlock: false })
  writeFileSync(mode, 'waiting')
  const timeout = await f.restore(275, f.serviceEnv)
  assert.equal(timeout.status, 124, timeout.stderr)
  assert.equal(JSON.parse(timeout.stderr).code, 'ETIMEDOUT')
  assert.match(JSON.parse(timeout.stderr).message, /systemd 平台未在 275 毫秒内就绪/)
  writeFileSync(mode, 'auto-restart')
  const failure = await f.restore(600_000, f.serviceEnv)
  assert.equal(failure.status, 1, failure.stderr)
  assert.match(JSON.parse(failure.stderr).message, /systemd 平台启动失败/)

  writeFileSync(mode, 'http'); writeFileSync(f.health, 'initializing')
  const restored = await finishInitialization(f, f.restore(600_000, f.serviceEnv))
  assert.equal(JSON.parse(restored.stdout).phase, 'running')
})
