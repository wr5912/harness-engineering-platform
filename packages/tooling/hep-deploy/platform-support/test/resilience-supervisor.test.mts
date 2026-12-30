import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, watch, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { nativeImagePlatform } from '../../../../runtime/hep-business-runtime/adapter/image-identity.mts'
import { webComposeStartTimeoutMs } from '../../../../runtime/hep-business-runtime/adapter/instance-compose.mts'
import { expectedImage, inspectImage, verifySharedRuntimeImage } from '../../image.mts'
import { platformEnvPath, setEnvironment } from '../../../../host/hep-context/contracts/environment.ts'
import { managedState, systemdUserEnvironment, workspaceAutostartService } from '../../platform-lifecycle.mts'
import { platformEntryProjectionPath } from '../../../../host/hep-context/contracts/platform-entry.ts'
import { initialPlatformReadyTimeoutMs, offlinePrepareTimeoutMs, prepareResilienceWorkspace, resilienceControlCommandTimeoutMs, resilienceWorkspacePaths } from '../../../../../tests/support/resilience-program.mts'

const program = fileURLToPath(new URL('../../../../../', import.meta.url)).replace(/\/$/, '')
const instancePort = 17881

async function randomPort() {
  const listener = createServer().listen(0, '127.0.0.1')
  await once(listener, 'listening')
  const address = listener.address()
  assert.ok(address && typeof address !== 'string')
  await new Promise<void>(resolve => listener.close(() => resolve()))
  return address.port
}

async function observe<T>(read: () => T | Promise<T>, timeoutMs: number) {
  const deadline = performance.now() + timeoutMs
  do {
    const value = await read()
    if (value) return value
    await delay(80)
  } while (performance.now() < deadline)
}

test('systemd 在五秒内恢复平台，已运行 DSH 实例保持原进程', async t => {
  const env = systemdUserEnvironment()
  assert.ok(process.getuid, '需要 Linux systemd 用户管理器')
  function command(executable: string, args: string[], timeout = 15_000, config = env) {
    return spawnSync(executable, args, { env: config, encoding: 'utf8', timeout })
  }
  function commandDetail(result: ReturnType<typeof command>) {
    return [result.error?.message, result.stderr, result.stdout, result.signal].filter(Boolean).join('\n').slice(-3000)
  }
  function checked(result: ReturnType<typeof command>, label: string) {
    assert.ok(!result.error && result.status === 0, `${label}：${commandDetail(result)}`)
    return result.stdout.trim()
  }
  function systemctl(...args: string[]) { return command('systemctl', ['--user', ...args], 60_000) }
  function docker(...args: string[]) { return command('docker', args) }

  assert.equal(checked(command('loginctl', ['show-user', String(process.getuid()), '-p', 'Linger', '--value']), '查询测试用户驻留'),
    'yes', '运行测试前 systemd 用户驻留需要已启用')
  checked(systemctl('show-environment'), '访问 systemd 用户管理器')
  const sourceProgram = resolve(env.HARNESS_PROGRAM_ROOT || program)
  const arch = nativeImagePlatform() === 'linux/arm64' ? 'arm64' : 'amd64'
  const expected = expectedImage(sourceProgram, arch, env)
  const imageRef = env.HARNESS_TEST_DSH_IMAGE || expected.tag
  const image = inspectImage(imageRef)
  assert.deepEqual(verifySharedRuntimeImage(image, { arch, fingerprint: expected.fingerprint }), [],
    `当前程序的 standalone 标准镜像校验失败：${imageRef}`)

  const root = mkdtempSync(join(tmpdir(), 'hep-resilience-user-'))
  const { program: privateProgram, data: dataRoot, home, business, managerWorkspace } = resilienceWorkspacePaths(root, dirname(sourceProgram))
  const launcher = join(privateProgram, 'packages/tooling/hep-deploy/platform-support/dsh-platform')
  const profile = join(home, 'profiles/harness-platform')
  const id = `workspace-resilience-${randomUUID()}`
  const scopedContainers = () => command('docker', ['container', 'ls', '-aq', '--filter', `label=io.hep.workspace=${id}`], 60_000)
  const launcherEnv = { ...env, HEP_ROOT: privateProgram, HARNESS_PROGRAM_ROOT: privateProgram, HEP_DATA_ROOT: dataRoot,
    HARNESS_ASSET_ROOT: dataRoot, HARNESS_MANAGER_DSH_HOME: home, HARNESS_BUSINESS_AGENTS_ROOT: business,
    HARNESS_MANAGER_WORKSPACE_ROOT: managerWorkspace }
  const cli = (args: string[], timeout?: number) => checked(command(launcher, args, timeout, launcherEnv), args[0])
  let containerRequested = false
  let unit: string | undefined
  let unitFile: string | undefined
  t.after(() => {
    const errors: string[] = []
    function cleaned(result: ReturnType<typeof command>, label: string) {
      if (!result.error && result.status === 0) return true
      errors.push(`${label}：${commandDetail(result)}`)
      return false
    }
    if (unit && unitFile && existsSync(unitFile) && readFileSync(unitFile, 'utf8').includes(dataRoot)) {
      const stopped = cleaned(systemctl('stop', unit), '停止隔离单元')
      systemctl('reset-failed', unit)
      const disabled = cleaned(systemctl('disable', '--no-reload', unit), '禁用隔离单元')
      if (stopped && disabled) {
        rmSync(unitFile)
        cleaned(systemctl('daemon-reload'), '重新加载用户单元')
      }
    }
    if (containerRequested) {
      const containers = scopedContainers()
      if (cleaned(containers, '查询隔离容器')) for (const owned of containers.stdout.trim().split(/\s+/).filter(Boolean)) {
        cleaned(command('docker', ['container', 'rm', '--force', '--volumes', owned], 60_000), `清理隔离容器 ${owned}`)
      }
    }
    assert.deepEqual(errors, [], `清理隔离测试资源失败：${root}`)
    rmSync(root, { recursive: true, force: true })
  })
  assert.doesNotThrow(() => watch(root, () => {}).close(), '用户 systemd 场景需要可用的 inotify 监视配额')
  prepareResilienceWorkspace(root, sourceProgram)

  for (const directory of [profile, join(home, 'skills'), join(dataRoot, 'config'), join(dataRoot, '.hep/state/credentials'), join(business, 'agents')]) {
    mkdirSync(directory, { recursive: true, mode: 0o700 })
  }
  const httpPort = await randomPort()
  let gatewayPort = await randomPort()
  while (gatewayPort === httpPort) gatewayPort = await randomPort()
  assert.notEqual(httpPort, 18120)
  assert.notEqual(gatewayPort, 18120)
  const basePath = '/verification/hep/'
  const url = `http://127.0.0.1:${httpPort}${basePath}`
  const publicUrl = `https://platform-resilience.example${basePath}`
  setEnvironment({ root: privateProgram, entries: [
    'HEP_PLATFORM_HOST=127.0.0.1', `HEP_PLATFORM_PORT=${httpPort}`, `HEP_PLATFORM_PUBLIC_URL=${publicUrl}`,
  ] })
  const environment = readFileSync(platformEnvPath(privateProgram), 'utf8')
  copyFileSync(join(sourceProgram, 'packages/tooling/hep-deploy/platform-support/profile/package.json'), join(profile, 'package.json'))
  writeFileSync(join(profile, 'cordis.yml'), '[]\n')
  writeFileSync(join(dataRoot, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id }))
  writeFileSync(join(dataRoot, 'config/sites.json'), JSON.stringify({ platform: basePath, business: '/assistant/' }))
  writeFileSync(join(dataRoot, 'config/business-access.json'), JSON.stringify({ schemaVersion: 1, enabled: false, agents: [],
    gateway: { host: '127.0.0.1', port: gatewayPort } }))
  writeFileSync(join(dataRoot, '.hep/state/credentials/admin.json'), JSON.stringify({ username: 'fixture', password: 'local-fixture-password' }), { mode: 0o600 })
  unit = workspaceAutostartService(dataRoot)
  unitFile = join(homedir(), '.config/systemd/user', unit)
  assert.equal(existsSync(unitFile), false)
  cli(['prepare', '--offline', '--use-prebuilt'], offlinePrepareTimeoutMs)
  cli(['autostart', 'enable'], resilienceControlCommandTimeoutMs)
  const unitText = readFileSync(unitFile, 'utf8')
  assert.ok(unitText.includes(dataRoot) && unitText.includes(`HARNESS_MANAGER_DSH_HOME=${home}`))

  assert.equal(checked(scopedContainers(), '核对测试容器标签'), '')
  containerRequested = true
  const container = checked(command('docker', ['run', '--pull', 'never', '--detach', '--network', 'none', '--label', `io.hep.workspace=${id}`,
    '--label', 'io.hep.retention=ephemeral',
    image.id, 'web', '--host', '127.0.0.1', '--port', String(instancePort), '--no-open'], 90_000), '启动隔离 DSH 实例')
  const instanceState = () => JSON.parse(checked(docker('container', 'inspect', '--format', '{{json .State}}', container), '核对实例进程'))
  // 冷启动期间复用一条容器内探测进程，避免反复启动 Docker exec 和 Node。
  const requireInstanceReady = (waitMs: number) => checked(command('docker', ['exec', container, 'node', '--input-type=module', '-e', `
    import { setTimeout as delay } from 'node:timers/promises'
    const deadline = performance.now() + ${waitMs}
    while (true) {
      const outcome = await fetch('http://127.0.0.1:${instancePort}/', { signal: AbortSignal.timeout(2500) }).then(
        async response => {
          await response.body?.cancel()
          return response.status
        },
        error => error.cause?.code ?? error.name,
      )
      if (outcome === 401) break
      if (performance.now() >= deadline) throw Error('隔离 DSH 就绪探测结果：' + outcome)
      await delay(250)
    }
  `], waitMs + 15_000), '核对隔离 DSH 就绪')
  const instanceStarted = performance.now()
  requireInstanceReady(webComposeStartTimeoutMs)
  t.diagnostic(`隔离 DSH 首次就绪 ${Math.round(performance.now() - instanceStarted)} ms`)
  const before = instanceState()
  assert.equal(before.Running, true)

  const isOwned = (pid: number) => readFileSync(`/proc/${pid}/cgroup`, 'utf8').split('\n').some(line => line.endsWith('/' + unit))
  const healthy = () => fetch(url + 'healthz', { signal: AbortSignal.timeout(1500) }).then(response => response.ok, () => false)
  const platformReady = async () => managedState(dataRoot, privateProgram)?.phase === 'running' && await healthy()
  checked(systemctl('start', unit), '启动隔离 systemd 单元')
  assert.ok(await observe(platformReady, initialPlatformReadyTimeoutMs), '隔离 systemd 单元未完成首次启动')
  const previous = managedState(dataRoot, privateProgram)
  assert.ok(previous && isOwned(previous.pid), '仅允许故障注入本次测试单元的子进程')
  const projection = () => JSON.parse(readFileSync(platformEntryProjectionPath(dataRoot), 'utf8'))
  assert.equal(previous.url, url)
  assert.equal(previous.publicUrl, publicUrl)
  assert.deepEqual(projection(), { schemaVersion: 1, workspaceId: id, publicUrl })
  const usesPrivateHome = (pid: number) => readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0').includes(`DSH_HOME=${home}`)
  const runtimeTemporaryDirectory = (pid: number) => {
    const rows = readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0')
    const temporary = rows.find(row => row.startsWith('TMPDIR='))?.slice('TMPDIR='.length)
    assert.ok(temporary && existsSync(temporary), '原生平台须使用已创建的暂存目录')
    assert.equal(dirname(temporary), join(dataRoot, '.tmp/work'))
    assert.ok(rows.includes(`TMP=${temporary}`) && rows.includes(`TEMP=${temporary}`))
    return temporary
  }
  assert.ok(usesPrivateHome(previous.pid), '平台初次启动须使用私有 HOME')
  const previousTemporary = runtimeTemporaryDirectory(previous.pid)
  const clockTicks = Number(checked(command('getconf', ['CLK_TCK']), '读取 Linux 进程时钟频率'))
  assert.ok(Number.isSafeInteger(clockTicks) && clockTicks > 0)
  const started = performance.now()
  const terminatedAt = Number.parseFloat(readFileSync('/proc/uptime', 'utf8')) * 1_000
  process.kill(previous.pid, 'SIGKILL')
  const recovered = await observe(() => {
    const candidate = managedState(dataRoot, privateProgram)
    return candidate && candidate.pid !== previous.pid && isOwned(candidate.pid) ? candidate : undefined
  }, 120_000)
  assert.ok(recovered, 'systemd 未拉起私有平台进程')
  const observedMs = Math.round(performance.now() - started)
  // 进程恢复使用内核记录的出生时刻，HTTP 恢复仍从发起故障计时。
  const elapsedMs = Math.round(Number(recovered.birth) * 1_000 / clockTicks - terminatedAt)
  assert.ok(Number.isFinite(elapsedMs) && elapsedMs >= 0)
  assert.ok(await observe(platformReady, 120_000), '拉起后的平台未恢复 HTTP 或未发布公开入口')
  const healthMs = Math.round(performance.now() - started)
  assert.equal(managedState(dataRoot, privateProgram)?.pid, recovered.pid, 'HTTP 服务属于已恢复的进程')
  assert.equal(recovered.url, url)
  assert.equal(recovered.publicUrl, publicUrl)
  assert.deepEqual(projection(), { schemaVersion: 1, workspaceId: id, publicUrl })
  assert.equal(readFileSync(platformEnvPath(privateProgram), 'utf8'), environment)
  assert.ok(usesPrivateHome(recovered.pid), '恢复须复用私有 HOME')
  assert.notEqual(runtimeTemporaryDirectory(recovered.pid), previousTemporary, '新进程使用新登记的暂存')
  const after = instanceState()
  assert.equal(after.Running, true)
  assert.equal(after.Pid, before.Pid)
  assert.equal(after.StartedAt, before.StartedAt)
  requireInstanceReady(0)
  t.diagnostic(`平台进程恢复 ${elapsedMs} ms，HTTP 恢复 ${healthMs} ms，监听和公开入口与安装配置一致，DSH 实例 PID 和启动时间保持一致`)
  t.diagnostic(`在 ${observedMs} ms 时从私有平台登记读到新进程`)
  assert.ok(elapsedMs <= 5_000, `systemd 未在五秒内拉起私有平台进程：${elapsedMs} ms`)
})
