import { spawn, type ChildProcess } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { insideService, systemdUserEnvironment } from './platform-lifecycle.mts'

type WorkerOptions = { cwd: string; log: number; env: NodeJS.ProcessEnv; scope?: string }

async function waitForScope(child: ChildProcess, scope: string) {
  const deadline = performance.now() + 15_000
  do {
    if (child.pid && insideService(scope, child.pid) || child.exitCode === 0) return
    if (child.exitCode !== null || child.signalCode !== null) throw new Error('systemd 用户管理器未能启动独立平台更新执行器')
    await delay(25)
  } while (performance.now() < deadline)
  child.kill()
  throw new Error('独立平台更新执行器未进入自己的 systemd scope')
}

/** 在平台的 systemd 单元内发起时，先把执行器交给独立的用户 scope。 */
export async function startUpdateWorker(args: string[], { cwd, log, env, scope }: WorkerOptions) {
  const command = scope ? 'systemd-run' : process.execPath
  const argv = scope ? ['--user', '--scope', '--quiet', '--collect', '--no-ask-password', '--unit', scope, '--', process.execPath, ...args] : args
  const child = spawn(command, argv, { cwd, detached: true, stdio: ['ignore', log, log], env: scope ? systemdUserEnvironment(env) : env })
  await new Promise<void>((resolve, reject) => {
    child.once('error', reject)
    child.once('spawn', resolve)
  })
  if (scope) await waitForScope(child, scope)
  child.unref()
}
