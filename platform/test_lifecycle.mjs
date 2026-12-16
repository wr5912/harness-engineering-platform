import assert from 'node:assert/strict'
import { execFile, spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { automaticPublicIPv4, launchAddress, managedState, ownsPort, platformNodeOptions, platformRuntimeEnvironment, processBirth, processHeapMb, renderAutostartUnit, systemdUserEnvironment } from './lifecycle.mts'
import { handoffService } from './bootstrap/server.ts'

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
    const result = spawnSync(join(import.meta.dirname, 'dsh-platform'), args, { encoding: 'utf8' })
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

test('自启动单元固定程序根、数据根和用户服务入口', () => {
  const unit = renderAutostartUnit('/opt/hep root', '/srv/hep data', '/opt/node/bin:/usr/bin')
  assert.match(unit, /WorkingDirectory=\/opt\/hep\\x20root/)
  assert.match(unit, /HARNESS_ASSET_ROOT=\/srv\/hep data/)
  assert.match(unit, /EnvironmentFile=-\/opt\/hep\\x20root\/config\/hep-platform\.env/)
  assert.match(unit, /ExecStart="\/opt\/hep root\/platform\/dsh-platform" start --foreground/)
  assert.match(unit, /WantedBy=default\.target/)
  assert.match(unit, /TimeoutStartSec=10min/)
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
    const result = spawnSync(process.execPath, [join(import.meta.dirname, 'lifecycle.mts'), 'autostart', 'enable'], { env, encoding: 'utf8' })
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
    mkdirSync(join(program, 'bin'), { recursive: true })
    writeFileSync(join(from, '.hep/state/platform-service/state.json'), JSON.stringify({ pid: process.ppid, birth: processBirth(process.ppid), programRoot: program, dataRoot: from }))
    writeFileSync(join(program, 'bin/hep-env.sh'), `export HARNESS_ASSET_ROOT=\${HARNESS_ASSET_ROOT:-'${from}'}\n`)
    mkdirSync(to)
    const temporary = join(to, '.tmp')
    symlinkSync(from, temporary, 'dir')
    assert.throws(() => handoffService(from, to, program), /须为实体目录/)
    assert.equal(managedState(from, program).dataRoot, from)
    assert.equal(managedState(to, program), undefined)
    rmSync(temporary)
    handoffService(from, to, program)
    assert.equal(managedState(to, program).dataRoot, to)
    assert.equal(managedState(from, program), undefined)
    assert.deepEqual(readdirSync(join(to, '.tmp/work')), [])
    const environment = { ...process.env }
    delete environment.HARNESS_ASSET_ROOT
    const result = spawnSync('bash', ['-c', 'source "$1" && printf "%s" "$HARNESS_ASSET_ROOT"', 'hep-env', join(program, 'bin/hep-env.sh')],
      { encoding: 'utf8', env: environment })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout, to)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

async function lifecycleFixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'hep-lifecycle-'))
  const repo = join(root, 'program with spaces'), data = join(root, 'data')
  for (const file of ['platform/dsh-platform', 'platform/tool-env.sh', 'platform/interpreters.sh', 'platform/runtime-env.sh', 'platform/lifecycle.mts', 'platform/build-env.mts', 'platform/business-readiness.mts', 'platform/paths.mts', 'platform/paths-cli.mts', 'platform/workspace-scratch.mts', 'platform/env/config.mts', 'platform/env/schema.mts', 'platform/env/file-lock.mts', 'platform/env/model-credential.mts', 'platform/store/registration.mts', 'platform/plugin/src/background.ts', 'platform/manager-home.mts', 'platform/plugin/src/manager-home.ts', 'platform/plugin/src/platform-entry.ts', 'platform/plugin/src/redact.ts', 'platform/plugin/src/workspace.ts', 'platform/plugin/src/version-id.ts', 'runtime/adapters/dsh-container/source-lock.mts', 'runtime/adapters/dsh-container/source.lock.json', ...['configuration.ts', 'entry.ts', 'contracts.ts', 'instance.ts', 'group-link.ts', 'route-projection.ts', 'runtime-address.ts', 'secret-file.ts'].map(file => `platform/plugin/src/business-control/${file}`)]) {
    const target = join(repo, file)
    mkdirSync(dirname(target), { recursive: true })
    copyFileSync(new URL('../' + file, import.meta.url), target)
  }
  for (const file of ['platform/service-records.mts', 'platform/workspace-roots.mts', 'platform/deploy/bundle-layout.mts']) {
    const target = join(repo, file)
    mkdirSync(dirname(target), { recursive: true })
    copyFileSync(new URL('../' + file, import.meta.url), target)
  }
  copyFileSync(new URL('./plugin/src/business-identity.ts', import.meta.url), join(repo, 'platform/plugin/src/business-identity.ts'))
  mkdirSync(join(repo, 'platform/plugin/node_modules'), { recursive: true })
  symlinkSync(join(import.meta.dirname, 'plugin/node_modules/zod'), join(repo, 'platform/plugin/node_modules/zod'), 'dir')
  mkdirSync(join(data, 'config'), { recursive: true })
  writeFileSync(join(data, 'workspace.json'), '{"schemaVersion":1,"id":"workspace-lifecycle-probe"}')
  writeFileSync(join(data, 'config/sites.json'), '{"platform":"/hep/"}')
  const health = join(data, 'fixture-health.txt')
  const runtimeTrace = join(data, 'runtime-readiness.jsonl')
  const runtimeCheck = join(repo, 'platform/deploy/runtime-image.mts')
  mkdirSync(dirname(runtimeCheck), { recursive: true })
  writeFileSync(runtimeCheck, `import { appendFileSync } from 'node:fs'
export async function runtimeImageReadiness(programRoot, dataRoot, signal) {
  signal.throwIfAborted()
  appendFileSync(${JSON.stringify(runtimeTrace)}, JSON.stringify({ programRoot, dataRoot }) + '\\n')
  if (process.env.HEP_FIXTURE_FAIL_RUNTIME) throw new Error('fixture Docker failure')
  return { state: 'missing', message: '本机缺少标准镜像，请准备镜像后再新建实例。', reference: 'hep:fixture', target_platform: 'linux/amd64' }
}
`)
  writeFileSync(join(repo, 'platform/dsh-platform-internal.py'), `import http.server, json, os, pathlib, sys, time
if sys.argv[1] == 'prepare':
    print('fixture: 平台准备完成')
    sys.exit(int(os.environ.get('HEP_FIXTURE_FAIL_PREPARE', '0')))
host = sys.argv[sys.argv.index('--host')+1]
port = int(sys.argv[sys.argv.index('--port')+1])
if '--dry-run' in sys.argv:
    if pathlib.Path(${JSON.stringify(join(data, 'fixture-invalid.txt'))}).exists():
        print('扩展尚未按当前来源构建', file=sys.stderr); sys.exit(1)
    print(json.dumps({'dry': True})); sys.exit(0)
if os.environ.get('HEP_FIXTURE_FAIL_START'):
    print('fixture startup failure Authorization: Bearer fixture-secret https://example.invalid/?token=fixture-query', file=sys.stderr)
    sys.exit(int(os.environ['HEP_FIXTURE_FAIL_START']))
pathlib.Path(${JSON.stringify(join(data, 'fixture-node-options.txt'))}).write_text(os.environ.get('NODE_OPTIONS', ''))
class Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        path = pathlib.Path(${JSON.stringify(health)})
        mode = path.read_text() if path.exists() else 'running'
        with path.with_suffix('.probes').open('a') as probes: probes.write(mode + '\\n')
        if mode == 'stall': time.sleep(2)
        if mode == 'redirect-only' and self.path == '/hep/':
            self.send_response(303)
            self.send_header('location', '/hep/login')
            self.end_headers()
            return
        self.send_response(503 if mode == 'failed' else 200)
        if mode == 'initializing': self.send_header('x-harness-bootstrap', '1')
        healthy = self.path == '/hep/healthz' and mode == 'running'
        if healthy: self.send_header('content-type', 'application/json')
        self.end_headers()
        try: self.wfile.write(b'{"alive":true}' if healthy else b'ready')
        except BrokenPipeError: pass
http.server.ThreadingHTTPServer((host, port), Handler).serve_forever()
`)
  const socket = createServer()
  await new Promise(resolve => socket.listen(0, '127.0.0.1', resolve))
  const port = socket.address().port
  await new Promise(resolve => socket.close(resolve))
  assert.notEqual(port, 18120)
  const file = join(data, 'config/business-access.json')
  const authoredAccess = '{ invalid gateway config'
  writeFileSync(file, authoredAccess)
  const platformEnv = join(repo, 'config/hep-platform.env')
  mkdirSync(dirname(platformEnv), { recursive: true })
  writeFileSync(platformEnv, `HEP_PLATFORM_HOST=127.0.0.1\nHEP_PLATFORM_PORT=${port}\n`)
  const projection = join(data, '.hep/state/platform-service/public/entry.json')
  const manager = join(root, 'manager-home'), toolHome = join(root, 'tool-home')
  mkdirSync(manager); mkdirSync(toolHome)
  const env = { ...process.env, HOME: toolHome, HEP_DATA_ROOT: data, HARNESS_PROGRAM_ROOT: repo, HARNESS_MANAGER_DSH_HOME: manager, HARNESS_ASSET_ROOT: data, HEP_PYTHON: process.env.HEP_PYTHON ?? process.env.HARNESS_PYTHON ?? '/usr/bin/python3.10', HARNESS_PYTHON: process.env.HEP_PYTHON ?? process.env.HARNESS_PYTHON ?? '/usr/bin/python3.10' }
  const pnpm = join(toolHome, 'fixture-pnpm')
  const { package_manager } = JSON.parse(readFileSync(join(repo, 'runtime/adapters/dsh-container/source.lock.json'), 'utf8'))
  assert.match(package_manager, /^pnpm@\d+\.\d+\.\d+$/)
  writeFileSync(pnpm, `#!/bin/sh\ntest "$1" = --version && printf '%s\\n' '${package_manager.slice(5)}'\n`, { mode: 0o755 })
  env.HEP_PNPM = pnpm
  env.HEP_ROOT = repo
  env.HARNESS_INSTANCE_STATE_ROOT = join(data, '.hep/state/instances')
  const launcher = join(repo, 'platform/dsh-platform'), lifecycle = join(repo, 'platform/lifecycle.mts')
  const unit = join(toolHome, '.config/systemd/user/harness-engineering-platform.service'), serviceBin = join(root, 'service-bin')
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
  return { root, repo, data, health, port, file, env, serviceEnv, unit, serviceBin, cli, cliWithEnv, run, start, state, lifecycle, readRuntimeTrace, projection, authoredAccess, platformEnv }
}

test('统一入口后台启停、重复启动、重启、只读预检与端口冲突', async t => {
  const { root, repo, data, health, port, file, env, unit, serviceBin, cli, cliWithEnv, state, readRuntimeTrace, projection, authoredAccess, platformEnv } = await lifecycleFixture(t)
  {
    for (const args of [[], ['--offline']]) {
      const prepared = cli('prepare', ...args)
      assert.equal(prepared.status, 0, prepared.stderr)
      assert.match(prepared.stdout, /平台准备完成\s+托管实例镜像：本机缺少标准镜像/)
      assert.match(prepared.stdout, /image build --runtime-role managed.*导入已有镜像.*设为默认/)
      assert.equal(prepared.stdout.match(/托管实例镜像：/g).length, 1)
    }
    for (const args of [['--build-only'], ['--business-only'], ['--offline', '--use-prebuilt']]) {
      const prepared = cli('prepare', ...args)
      assert.equal(prepared.status, 0, prepared.stderr)
      assert.doesNotMatch(prepared.stdout, /托管实例镜像/)
    }
    const failedPrepare = cliWithEnv({ HEP_FIXTURE_FAIL_PREPARE: '4' }, 'prepare')
    assert.equal(failedPrepare.status, 4)
    assert.doesNotMatch(failedPrepare.stdout, /托管实例镜像/)
    const dry = cli('start', '--dry-run')
    assert.equal(dry.status, 0, dry.stderr || dry.stdout)
    assert.equal(JSON.parse(dry.stdout).node_heap_mb, 8192)
    assert.equal(managedState(data, repo), undefined)
    assert.equal(existsSync(projection), false)
    assert.deepEqual(readRuntimeTrace(), Array(2).fill({ programRoot: repo, dataRoot: data }))
    const stopped = cli('status', '--json')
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
    const adapter = join(repo, 'runtime/adapters/dsh-container/dsh-dev')
    mkdirSync(dirname(adapter), { recursive: true })
    writeFileSync(adapter, `import json, pathlib, sys\nassert sys.argv[1:] == ['runtime-image-audit']\npath = pathlib.Path(${JSON.stringify(auditMarker)})\npath.write_text(str(int(path.read_text()) + 1) if path.exists() else '1')\nprint(json.dumps({'instances': []}))\n`)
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
    assert.equal(cli('start').status, 0)
    assert.equal(readFileSync(auditMarker, 'utf8'), '1', '平台已经运行时报告已有实例镜像诊断')
    assert.equal(state().pid, pid)
    assert.equal(managedState(data, repo)?.phase, 'running')
    assert.equal(JSON.parse(readFileSync(projection, 'utf8')).publicUrl, boot.publicUrl)
    mkdirSync(dirname(unit), { recursive: true }); mkdirSync(serviceBin)
    writeFileSync(unit, renderAutostartUnit(repo, data, env.PATH))
    writeFileSync(join(serviceBin, 'systemctl'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
    const alreadyManaged = cliWithEnv({ PATH: `${serviceBin}:${env.PATH}` }, 'start')
    assert.equal(alreadyManaged.status, 0, alreadyManaged.stderr || alreadyManaged.stdout)
    assert.equal(readFileSync(auditMarker, 'utf8'), '2', '已运行的 systemd 服务也报告镜像诊断')
    writeFileSync(adapter, `import json\nprint(json.dumps({'instances': [{'name': 'restored', 'status': 'warning', 'warning': '现场镜像记录已修改'}]}))\n`)
    const warning = cliWithEnv({ PATH: `${serviceBin}:${env.PATH}` }, 'start')
    assert.equal(warning.status, 0, warning.stderr)
    assert.match(warning.stderr, /现场镜像记录已修改/)
    assert.equal(state().pid, pid)
    writeFileSync(adapter, 'raise RuntimeError("diagnostic unavailable")\n')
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
      "import { platformGroupUrl } from './platform/plugin/src/business-control/group-link.ts'; console.log(platformGroupUrl(process.argv[1], 'example'))", data],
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
    assert.equal(cli('stop').status, 0)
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
    const foreground = spawn(join(repo, 'platform/dsh-platform'), ['start', '--foreground'], { env, stdio: 'ignore' })
    const foregroundExit = new Promise(resolve => foreground.once('exit', resolve))
    for (let n = 0; n < 50 && state().status !== 'running'; n++) await new Promise(resolve => setTimeout(resolve, 100))
    assert.equal(state().status, 'running')
    assert.equal(cli('stop').status, 0)
    await foregroundExit
    assert.equal(cli('start').status, 0)
    const directPid = state().pid
    writeFileSync(unit, renderAutostartUnit(repo, data, env.PATH))
    writeFileSync(join(serviceBin, 'systemctl'), `#!${process.execPath}
const fs = require('node:fs'), { spawnSync } = require('node:child_process')
if (process.argv[3] === 'start') {
  const unit = ${JSON.stringify(unit)}
  fs.renameSync(unit, unit + '.disabled')
  try {
    const result = spawnSync(${JSON.stringify(join(repo, 'platform/dsh-platform'))}, ['start'], { env: process.env, encoding: 'utf8', timeout: 15000 })
    if (result.status !== 0) throw new Error(result.stderr || result.stdout)
  } finally { fs.renameSync(unit + '.disabled', unit) }
}
`, { mode: 0o755 })
    try {
      const restarted = cliWithEnv({ PATH: `${serviceBin}:${env.PATH}` }, 'restart')
      assert.equal(restarted.status, 0, restarted.stderr || restarted.stdout)
      assert.equal(state().status, 'running')
      assert.notEqual(state().pid, directPid, '启用自启动后 restart 必须启动新进程')
      assert.equal(processBirth(directPid), undefined)
      const restartedPid = state().pid
      const stopped = cliWithEnv({ PATH: `${serviceBin}:${env.PATH}` }, 'stop')
      assert.equal(stopped.status, 0, stopped.stderr || stopped.stdout)
      assert.equal(state().status, 'stopped', '启用自启动后 stop 仍须停止此前直接启动的进程')
      assert.equal(processBirth(restartedPid), undefined)
    } finally { rmSync(unit, { force: true }) }
    const occupied = spawn(process.env.HEP_PYTHON ?? process.env.HARNESS_PYTHON ?? '/usr/bin/python3.10', ['-m', 'http.server', String(port), '--bind', '127.0.0.1'], { stdio: 'ignore' })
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
  let completed
  void operation.then(result => { completed = result })
  // 等待实际探测或夹具子进程退出，给启动预检与探针使用同一个进程超时。
  while (!existsSync(probes) || readFileSync(probes, 'utf8').split('\n').filter(mode => mode === 'initializing').length < minimumProbes) {
    if (completed) assert.fail(`未观测到重复的初始化探测：${JSON.stringify(completed)}`)
    await delay(25)
  }
  // 原子切换由夹具返回的 HTTP 阶段，避免探针读到临时空文件。
  writeFileSync(f.health + '.next', 'running'); renameSync(f.health + '.next', f.health)
  const result = await operation
  assert.equal(result.status, 0, result.stderr || result.stdout)
  assert.equal(f.state().status, 'running')
  return result
}

test('根路径可以重定向时仍需等待平台健康端点，期间不发布入口', async t => {
  const f = await lifecycleFixture(t)
  writeFileSync(f.health, 'redirect-only')
  const reply = f.cli('start', '--ready-timeout-ms', '450')
  assert.equal(reply.status, 124, reply.stderr || reply.stdout)
  assert.match(reply.stderr, /平台启动等待超过 450 毫秒/)
  assert.equal(managedState(f.data, f.repo).phase, 'starting')
  assert.equal(existsSync(f.projection), false)
  assert.equal(f.state().status, 'unavailable')

  writeFileSync(f.health, 'running')
  const ready = f.cli('start', '--ready-timeout-ms', '2000')
  assert.equal(ready.status, 0, ready.stderr || ready.stdout)
  assert.equal(managedState(f.data, f.repo).phase, 'running')
  assert.ok(existsSync(f.projection))
})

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
function installSystemdFixture(f) {
  const mode = join(f.root, 'service-mode'), calls = join(f.root, 'service-calls')
  mkdirSync(dirname(f.unit), { recursive: true }); mkdirSync(f.serviceBin)
  writeFileSync(f.unit, renderAutostartUnit(f.repo, f.data, f.env.PATH))
  writeFileSync(join(f.serviceBin, 'systemctl'), `#!${process.execPath}
const fs = require('node:fs'), { spawn } = require('node:child_process')
const unit = ${JSON.stringify(f.unit)}, mode = fs.readFileSync(${JSON.stringify(mode)}, 'utf8').trim()
const action = process.argv[3]
fs.appendFileSync(${JSON.stringify(calls)}, action + '\\n')
if (action === 'is-failed') process.exit(mode === 'failed' ? 0 : 1)
if (action === 'show') {
  if (mode === 'failed') console.log('ActiveState=failed\\nSubState=failed\\nResult=exit-code')
  else if (mode === 'auto-restart') console.log('ActiveState=activating\\nSubState=auto-restart\\nResult=exit-code')
  else console.log('ActiveState=active\\nSubState=running\\nResult=success')
}
if (action === 'start' && mode === 'http') {
  fs.renameSync(unit, unit + '.disabled')
  const child = spawn(${JSON.stringify(process.execPath)}, [${JSON.stringify(f.lifecycle)}, 'start'], { env: process.env, detached: true, stdio: 'ignore' })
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

async function restoreFixture(t) {
  const f = await lifecycleFixture(t)
  const service = join(f.data, '.hep/state/platform-service')
  mkdirSync(service, { recursive: true })
  const snapshot = { pid: 123, birth: 'stale', programRoot: f.repo, dataRoot: f.data, host: '127.0.0.1', port: f.port,
    url: `http://127.0.0.1:${f.port}/hep/`, log: join(service, 'platform.log'), phase: 'running', detached: true }
  const restore = (timeoutMs, env = f.env) => {
    const environment = { ...env, DSH_HOME: env.HARNESS_MANAGER_DSH_HOME }
    const command = [env.HEP_PYTHON, join(f.repo, 'platform/dsh-platform-internal.py'), 'start', '--host', snapshot.host, '--port', String(f.port),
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
  const f = await restoreFixture(t), { mode } = installSystemdFixture(f)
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
