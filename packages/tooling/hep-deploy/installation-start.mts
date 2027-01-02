import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { loadEnvironment } from '../../host/hep-context/contracts/environment.ts'
import { installationProgressStdio, installationStdio, run } from './fsutil.mts'
import { prepareInstalledFirewall, type InstallOptions, type InstallReport } from './install.mts'
import { platformAddressFromEnvironment } from './platform-lifecycle.mts'
import { defaultReadyTimeoutMs, foregroundReadyTimeoutMs, platformStartPreflightTimeoutMs, readyTimeoutExitCode, remainingReadyTime } from './platform-readiness.mts'
import { managedState, waitForPlatformModuleReadiness } from './platform-service-state.mts'

function serviceCommand(prefix: string, ...args: string[]) {
  return [join(prefix, 'packages/tooling/hep-deploy/platform-support/dsh-platform'), args] as const
}

async function waitForStartedInstallation(report: InstallReport, env: NodeJS.ProcessEnv) {
  const { prefix, dataRoot } = report
  const deadline = performance.now() + foregroundReadyTimeoutMs
  const [launcher, args] = serviceCommand(prefix, 'start', '--ready-timeout-ms', String(defaultReadyTimeoutMs))
  const started = spawnSync(launcher, args, { cwd: prefix, env, stdio: installationStdio(installationProgressStdio()),
    timeout: defaultReadyTimeoutMs + platformStartPreflightTimeoutMs })
  if (started.error || started.status !== 0 && started.status !== readyTimeoutExitCode) {
    throw new Error(`平台启动命令失败（${started.error?.message ?? started.signal ?? started.status}）`)
  }
  const owned = managedState(dataRoot, prefix)
  if (!owned) throw new Error('平台启动进程已退出或未登记')
  const expected = platformAddressFromEnvironment(dataRoot, loadEnvironment({ root: prefix }))
  if (owned.host !== expected.host || owned.port !== expected.port || owned.url !== expected.url) {
    throw new Error('平台进程的安装地址与当前配置不一致')
  }
  try {
    await waitForPlatformModuleReadiness(owned, remainingReadyTime(deadline, foregroundReadyTimeoutMs), { waitForListener: true })
  } catch (error) {
    throw new Error(`安装未就绪。PID ${owned.pid}，日志 ${owned.log}，${(error as Error).message}`, { cause: error })
  }
  if (started.status === readyTimeoutExitCode) {
    // 从旧等待窗口返回后，仍由正式启动入口发布同一受管进程的最终状态。
    run(...serviceCommand(prefix, 'start', '--ready-timeout-ms', String(defaultReadyTimeoutMs)), { cwd: prefix, env })
  }
  return owned
}

function enableInstallAutostart(report: InstallReport, env: NodeJS.ProcessEnv) {
  const { prefix, dataRoot } = report
  const status = () => JSON.parse(run(...serviceCommand(prefix, 'autostart', 'status', '--json'), { cwd: prefix, env, timeout: 60_000 }))
  const ready = (unit: ReturnType<typeof status>) => typeof unit.service === 'string' && unit.service.endsWith('.service')
    && unit.unitOwned === true && unit.enabled === 'enabled'
    && unit.linger === 'Linger=yes' && unit.programRoot === prefix && unit.dataRoot === dataRoot
  let current = status()
  if (!ready(current)) {
    run(...serviceCommand(prefix, 'autostart', 'enable'), { cwd: prefix, env, timeout: platformStartPreflightTimeoutMs })
    current = status()
    if (!ready(current)) throw new Error('安装的 systemd 用户单元未实际启用')
  }
  return current.service as string
}

export async function startInstalledPlatform(options: InstallOptions, report: InstallReport, env: NodeJS.ProcessEnv) {
  const { prefix, dataRoot, warnings } = report
  if (options.host) {
    try { warnings.push(...prepareInstalledFirewall(prefix, dataRoot)) }
    catch (error) { throw new Error(`安装目录已保留：${(error as Error).message}`, { cause: error }) }
  }
  console.error('install: 正在核对受管进程、平台就绪和用户级自启动')
  const owned = await waitForStartedInstallation(report, env)
  const service = enableInstallAutostart(report, env)
  await waitForPlatformModuleReadiness(owned)
  report.readiness = { pid: owned.pid, birth: owned.birth, url: owned.url, service, checkedAt: new Date().toISOString() }
  report.autostart = 'enabled'
}
