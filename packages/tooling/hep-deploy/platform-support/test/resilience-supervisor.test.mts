import { resilienceFixture } from '../../../../../tests/support/resilience-trace.mts'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, watch, writeFileSync } from 'node:fs'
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
import { checkSystemdStartup, insideService, managedState, ownsPort, systemdUserEnvironment, workspaceAutostartService } from '../../platform-lifecycle.mts'
import { platformListeners } from '../../platform-service-state.mts'
import { platformEntryProjectionPath, processBirth } from '../../../../host/hep-context/contracts/platform-entry.ts'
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

async function observe<T>(read: () => T | Promise<T>, timeoutMs: number, signal: AbortSignal) {
  const deadline = performance.now() + timeoutMs
  do {
    signal.throwIfAborted()
    const value = await read()
    if (value) return value
    await delay(80, undefined, { signal })
  } while (performance.now() < deadline)
}

test('systemd 在五秒内恢复平台，已运行 DSH 实例保持原进程', async t => {
  const { registerCleanup, mark, signal } = resilienceFixture(t)
  mark('fixture')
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
  const profileName = 'harness-platform'
  const profile = join(home, 'profiles', profileName)
  const id = `workspace-resilience-${randomUUID()}`
  const scopedContainers = () => command('docker', ['container', 'ls', '-aq', '--filter', `label=io.hep.workspace=${id}`], 60_000)
  const launcherEnv = { ...env, HEP_ROOT: privateProgram, HARNESS_PROGRAM_ROOT: privateProgram, HEP_DATA_ROOT: dataRoot,
    HARNESS_ASSET_ROOT: dataRoot, HARNESS_MANAGER_DSH_HOME: home, HARNESS_BUSINESS_AGENTS_ROOT: business,
    HARNESS_MANAGER_WORKSPACE_ROOT: managerWorkspace }
  const cli = (args: string[], timeout?: number) => checked(command(launcher, args, timeout, launcherEnv), args[0])
  let containerRequested = false
  let unit: string | undefined
  let unitFile: string | undefined
  registerCleanup(() => {
    const errors: string[] = []
    function cleaned(result: ReturnType<typeof command>, label: string) {
      if (!result.error && result.status === 0) return true
      errors.push(`${label}：${commandDetail(result)}`)
      return false
    }
    if (unit && unitFile) {
      if (existsSync(unitFile)) {
        if (readFileSync(unitFile, 'utf8').includes(dataRoot)) {
          const stopped = cleaned(systemctl('stop', unit), '停止隔离单元')
          systemctl('reset-failed', unit)
          const disabled = cleaned(systemctl('disable', '--no-reload', unit), '禁用隔离单元')
          if (stopped && disabled) {
            rmSync(unitFile)
            cleaned(systemctl('daemon-reload'), '重新加载用户单元')
          }
        } else errors.push('隔离单元文件的归属已变化')
      }
      const state = systemctl('show', unit, '-p', 'LoadState', '--value')
      if (!cleaned(state, '核对隔离单元状态') || state.stdout.trim() !== 'not-found') {
        errors.push('隔离单元仍可被 systemd 装载')
      }
    }
    if (containerRequested) {
      const containers = scopedContainers()
      if (cleaned(containers, '查询隔离容器')) for (const owned of containers.stdout.trim().split(/\s+/).filter(Boolean)) {
        cleaned(command('docker', ['container', 'rm', '--force', '--volumes', owned], 60_000), `清理隔离容器 ${owned}`)
      }
    }
    if (containerRequested) {
      const remaining = scopedContainers()
      if (cleaned(remaining, '核对隔离容器清理结果') && remaining.stdout.trim()) errors.push('隔离容器仍存在')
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
  assert.equal(checked(systemctl('show', unit, '-p', 'LoadState', '--value'), '核对新单元'), 'not-found')
  mark('prepare-offline')
  cli(['prepare', '--offline', '--use-prebuilt'], offlinePrepareTimeoutMs)
  mark('enable-unit')
  cli(['autostart', 'enable'], resilienceControlCommandTimeoutMs)
  const unitText = readFileSync(unitFile, 'utf8')
  assert.ok(unitText.includes(dataRoot) && unitText.includes(`HARNESS_MANAGER_DSH_HOME=${home}`))

  assert.equal(checked(scopedContainers(), '核对测试容器标签'), '')
  mark('instance-start')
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

  const service = unit
  const isOwned = (pid: number) => insideService(service, pid)
  function nativeListener(state: NonNullable<ReturnType<typeof managedState>>) {
    const listeners = platformListeners(state.pid, state.host, state.port)
    assert.equal(listeners.length, 1, '隔离平台须有唯一实际监听进程')
    const [listener] = listeners
    assert.ok(listener && isOwned(listener.pid) && processBirth(listener.pid) === listener.birth, '监听进程须属于本次单元')
    const args = readFileSync(`/proc/${listener.pid}/cmdline`, 'utf8').split('\0')
    const profileFlag = args.indexOf('--profile')
    assert.ok(profileFlag >= 0 && args[profileFlag + 1] === profileName, '实际监听进程须装载测试管理 Profile')
    return listener
  }
  let nextProbe = 0, lastState: string | undefined
  let mainProcess: { pid: number; birth: string } | undefined
  const check = (recovering: boolean) => {
    // 用户单元主进程仍在运行时，直接核对内核身份。重启或退出才重新查询 systemd。
    if (mainProcess && processBirth(mainProcess.pid) === mainProcess.birth) return
    if (performance.now() < nextProbe) return
    nextProbe = performance.now() + 500
    try {
      const state = checkSystemdStartup(service, 750, undefined, recovering)
      const pid = Number(state?.MainPID)
      const birth = state?.ActiveState === 'active' && Number.isSafeInteger(pid) && pid > 1 && isOwned(pid) ? processBirth(pid) : undefined
      if (birth) mainProcess = { pid, birth }
      if (state && state.SubState !== lastState) {
        lastState = state.SubState
        mark('systemd-' + lastState)
      }
    } catch (error) {
      mark((error as { exitCode?: number }).exitCode === 78 ? 'config-exit-78' : 'systemd-failed')
      throw error
    }
  }
  const platformReady = async (expected?: { pid: number; birth: string }) => {
    check(Boolean(expected))
    const live = managedState(dataRoot, privateProgram)
    if (!live || live.phase !== 'running' || !isOwned(live.pid) || !ownsPort(live.pid, live.host, live.port)) return false
    if (expected && (expected.pid !== live.pid || expected.birth !== live.birth)) throw Error('HTTP 恢复前平台进程已更换')
    const response = await fetch(url + 'healthz', {
      signal: AbortSignal.any([signal, AbortSignal.timeout(1500)]), redirect: 'manual',
    }).catch(() => undefined)
    await response?.body?.cancel()
    const current = managedState(dataRoot, privateProgram)
    return response?.ok && !response.headers.has('x-harness-bootstrap') &&
      current?.pid === live.pid && current.birth === live.birth && ownsPort(live.pid, live.host, live.port)
  }
  mark('platform-start')
  checked(systemctl('start', unit), '启动隔离 systemd 单元')
  assert.ok(await observe(platformReady, initialPlatformReadyTimeoutMs, signal), '隔离 systemd 单元未完成首次启动')
  mark('platform-ready')
  const previous = managedState(dataRoot, privateProgram)
  assert.ok(previous && isOwned(previous.pid), '仅允许故障注入本次测试单元的子进程')
  const previousNative = nativeListener(previous)
  t.diagnostic(`受管入口 PID ${previous.pid}，故障注入实际监听 PID ${previousNative.pid}`)
  const projection = () => JSON.parse(readFileSync(platformEntryProjectionPath(dataRoot), 'utf8'))
  assert.equal(previous.url, url)
  assert.equal(previous.publicUrl, publicUrl)
  assert.deepEqual(projection(), { schemaVersion: 1, workspaceId: id, publicUrl })
  const expectedDshEntry = process.env.HARNESS_DSH_ENTRY
  assert.ok(expectedDshEntry, '验收入口须登记核验过的宿主 DSH')
  const lockedDsh = realpathSync(expectedDshEntry)
  const runtimeTemporaryDirectory = (pid: number) => {
    const rows = readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0')
    assert.ok(rows.includes(`DSH_HOME=${home}`), '实际平台服务须使用私有 HOME')
    assert.ok(rows.includes(`HARNESS_DSH_ENTRY=${lockedDsh}`), '实际平台服务须使用验收入口核验的宿主 DSH')
    const temporary = rows.find(row => row.startsWith('TMPDIR='))?.slice('TMPDIR='.length)
    assert.ok(temporary && existsSync(temporary), '原生平台须使用已创建的暂存目录')
    assert.equal(dirname(temporary), join(dataRoot, '.tmp/work'))
    assert.ok(rows.includes(`TMP=${temporary}`) && rows.includes(`TEMP=${temporary}`))
    return temporary
  }
  const previousTemporary = runtimeTemporaryDirectory(previousNative.pid)
  const clockTicks = Number(checked(command('getconf', ['CLK_TCK']), '读取 Linux 进程时钟频率'))
  assert.ok(Number.isSafeInteger(clockTicks) && clockTicks > 0)
  mark('sigkill')
  nextProbe = 0
  const started = performance.now()
  const terminatedAt = Number.parseFloat(readFileSync('/proc/uptime', 'utf8')) * 1_000
  process.kill(previousNative.pid, 'SIGKILL')
  const recovered = await observe(() => {
    check(true)
    const candidate = managedState(dataRoot, privateProgram)
    return candidate && candidate.pid !== previous.pid && isOwned(candidate.pid) ? candidate : undefined
  }, 120_000, signal)
  assert.ok(recovered, 'systemd 未拉起私有平台进程')
  const observedMs = Math.round(performance.now() - started)
  mark('launch-registered', Math.round(Number(recovered.birth) * 1_000 / clockTicks - terminatedAt))
  assert.ok(await observe(() => platformReady(recovered), 120_000, signal), '拉起后的平台未恢复 HTTP 或未发布公开入口')
  const healthMs = Math.round(performance.now() - started)
  const recoveredNative = nativeListener(recovered)
  assert.notDeepEqual(recoveredNative, previousNative, 'HTTP 须由新的实际平台进程提供')
  // 以真实监听进程的内核出生时刻计时，外层 bwrap 和启动入口不计作恢复。
  const elapsedMs = Math.round(Number(recoveredNative.birth) * 1_000 / clockTicks - terminatedAt)
  assert.ok(Number.isFinite(elapsedMs) && elapsedMs >= 0)
  mark(elapsedMs > 5000 ? 'recovery-over-budget' : 'process-recovered', elapsedMs)
  mark('http-recovered', healthMs)
  assert.equal(managedState(dataRoot, privateProgram)?.pid, recovered.pid, 'HTTP 服务属于已恢复的进程')
  assert.equal(recovered.url, url)
  assert.equal(recovered.publicUrl, publicUrl)
  assert.deepEqual(projection(), { schemaVersion: 1, workspaceId: id, publicUrl })
  assert.equal(readFileSync(platformEnvPath(privateProgram), 'utf8'), environment)
  assert.notEqual(runtimeTemporaryDirectory(recoveredNative.pid), previousTemporary, '新进程使用新登记的暂存')
  const after = instanceState()
  assert.equal(after.Running, true)
  assert.equal(after.Pid, before.Pid)
  assert.equal(after.StartedAt, before.StartedAt)
  requireInstanceReady(0)
  t.diagnostic(`平台进程恢复 ${elapsedMs} ms，HTTP 恢复 ${healthMs} ms，监听和公开入口与安装配置一致，DSH 实例 PID 和启动时间保持一致`)
  t.diagnostic(`在 ${observedMs} ms 时从私有平台登记读到新进程`)
  assert.ok(elapsedMs <= 5_000, `systemd 未在五秒内拉起私有平台进程：${elapsedMs} ms`)
})
