import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { renameSync, rmSync, writeFileSync } from 'node:fs'
import { cancelResilienceFixture } from './resilience-trace.mts'

export type Checkpoint = { step: string; atMs: number; elapsedMs?: number }
export type Stage = {
  name: string; startMs: number; endMs?: number; durationMs?: number; timeoutMs?: number
  status: 'running' | 'passed' | 'failed' | 'cancelled'; error?: string; steps?: Checkpoint[]
}

export function writeReport(path: string, report: unknown) {
  const temporary = path + '.' + randomUUID() + '.tmp'
  try {
    writeFileSync(temporary, JSON.stringify(report, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
    renameSync(temporary, path)
  } finally { rmSync(temporary, { force: true }) }
}

export function errorText(error: unknown) {
  const message = error instanceof Error ? error.message || error.name : String(error)
  return message.trim() || '未返回错误详情'
}

export function stageRecorder(stages: Stage[], persist: () => void, signal: AbortSignal) {
  return async function measure<T>(name: string, action: (stage: Stage) => T | Promise<T>, timeoutMs?: number) {
    const stage: Stage = { name, startMs: performance.now(), status: 'running', timeoutMs }
    stages.push(stage)
    persist()
    try {
      signal.throwIfAborted()
      const value = await action(stage)
      signal.throwIfAborted()
      stage.status = 'passed'
      return value
    } catch (error) {
      stage.status = signal.aborted ? 'cancelled' : 'failed'
      stage.error = errorText(error)
      throw error
    } finally {
      stage.endMs = performance.now()
      stage.durationMs = stage.endMs - stage.startMs
      persist()
    }
  }
}

// 每次仅拥有自己派生的进程组。等到 close 才判断成功，摘要先到不能掩盖超时或退出错误。
export async function runResilienceChild(command: string[], cwd: string, env: NodeJS.ProcessEnv,
  signal: AbortSignal, stage: Stage, onStep: (step: Checkpoint) => void,
  { build = false, cleanupGraceMs }: { build?: boolean; cleanupGraceMs?: number } = {}) {
  signal.throwIfAborted()
  const [file, ...args] = command
  const child = spawn(file!, args, { cwd, env, detached: true,
    stdio: cleanupGraceMs ? ['ignore', 'pipe', 'pipe', 'ipc'] : ['ignore', 'pipe', 'pipe'] })
  let error: Error | undefined
  let killTimer: NodeJS.Timeout | undefined
  let bytes = 0, stdout = '', stderr = ''
  const tails = { stdout: '', stderr: '' }
  const stop = (reason: Error) => {
    if (error) return
    error = reason
    if (!child.pid) return
    const kill = (pid: number, sig: NodeJS.Signals) => {
      try { process.kill(pid, sig) }
      catch (cause) { if ((cause as NodeJS.ErrnoException).code !== 'ESRCH') error = new AggregateError([reason, cause], reason.message + '，终止进程组失败') }
    }
    // 拥有独立单元或容器的夹具先结束当前操作，再按归属清理。
    if (cleanupGraceMs) {
      if (child.connected) child.send(cancelResilienceFixture, cause => {
        if (cause && (cause as NodeJS.ErrnoException).code !== 'ERR_IPC_CHANNEL_CLOSED') error = new AggregateError(
          [reason, cause], reason.message + '，无法通知夹具清理',
        )
      })
    } else kill(-child.pid, 'SIGTERM')
    killTimer = setTimeout(() => kill(-child.pid!, 'SIGKILL'), cleanupGraceMs ?? 1500)
  }
  const cancel = () => stop(signal.reason)
  signal.addEventListener('abort', cancel, { once: true })
  const timeout = stage.timeoutMs && setTimeout(() => stop(Error(stage.name + ' 超时 ' + stage.timeoutMs + ' ms')), stage.timeoutMs)
  function capture(chunk: string, stream: keyof typeof tails) {
    if (build) { process.stderr.write(chunk); return }
    bytes += Buffer.byteLength(chunk)
    if (bytes > 8 * 1024 * 1024) { stop(Error('测试输出超过 8 MiB')); return }
    if (stream === 'stdout') stdout += chunk
    else stderr += chunk
    const lines = (tails[stream] + chunk).split('\n')
    tails[stream] = lines.pop()!
    for (const line of lines) {
      const payload = /^(?:# )?hep-resilience-step (.+)$/.exec(line)?.[1]
      if (!payload) continue
      try {
        const step = JSON.parse(payload)
        if (!/^[a-z0-9-]{1,64}$/.test(step.step) || !Number.isFinite(step.atMs) || step.atMs < 0) continue
        const point: Checkpoint = { step: step.step, atMs: step.atMs,
          ...(Number.isFinite(step.elapsedMs) ? { elapsedMs: step.elapsedMs } : {}) }
        if ((stage.steps?.length ?? 0) < 256) (stage.steps ??= []).push(point)
        onStep(point)
      } catch (cause) { stop(Error('无法记录测试阶段 ' + errorText(cause))) }
    }
  }
  child.stdout.setEncoding('utf8').on('data', chunk => capture(chunk, 'stdout'))
  child.stderr.setEncoding('utf8').on('data', chunk => capture(chunk, 'stderr'))
  try {
    const result = await new Promise<{ status: number | null; signal: NodeJS.Signals | null }>(resolve => {
      child.once('error', cause => { error ??= cause })
      child.once('close', (status, signal) => resolve({ status, signal }))
    })
    const passed = Number(/^# pass (\d+)$/m.exec(stdout)?.[1] ?? 0)
    const cleanupMissing = Boolean(cleanupGraceMs && stage.steps?.at(-1)?.step !== 'cleanup-complete')
    if (error || result.status !== 0 || result.signal || cleanupMissing || !build && (!passed || !/^# fail 0$/m.test(stdout))) {
      const captured = [stdout, stderr].join('\n').trim()
      const output = captured.length <= 3800 ? captured : captured.slice(0, 2600) + '\n…\n' + captured.slice(-1200)
      const last = stage.steps?.findLast(point => !point.step.startsWith('cleanup'))
      const detail = [error?.message, '退出码 ' + (result.status ?? '无') + '，信号 ' + (result.signal ?? '无'),
        last && '最后业务阶段 ' + last.step, (cleanupMissing || stage.steps?.at(-1)?.step === 'cleanup') && '清理未完成',
        output || '没有执行断言']
      throw Error(detail.filter(Boolean).join('\n'))
    }
    return { passed, stdout }
  } finally {
    signal.removeEventListener('abort', cancel)
    if (timeout) clearTimeout(timeout)
    // 命令可能先退出并关闭输出，仍需清除同组中忽略终止信号的后代。
    if (killTimer && child.pid) {
      if (stage.steps?.at(-1)?.step === 'cleanup-complete') clearTimeout(killTimer)
      else {
        try { process.kill(-child.pid, 0) }
        catch (cause) { if ((cause as NodeJS.ErrnoException).code === 'ESRCH') clearTimeout(killTimer) }
      }
    }
  }
}
