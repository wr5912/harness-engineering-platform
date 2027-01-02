import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { Context } from '@deepseek-ai/cordis'
import { background } from '../contracts/background.ts'

const execute = promisify(execFile)
const name = 'manager-task-files/prune'

type PruneSummary = {
  candidates: unknown[]
  deleted: unknown[]
  skipped: { reason: string }[]
  failed: { reason: string }[]
}

function logPruneResult(stdout: string) {
  const { candidates, deleted, skipped, failed } = JSON.parse(stdout) as PruneSummary
  if (!candidates.length && !skipped.length && !failed.length) return
  const reasons: Record<string, number> = {}
  for (const { reason } of [...skipped, ...failed]) reasons[reason] = (reasons[reason] ?? 0) + 1
  const log = failed.length ? console.warn : console.info
  log('%s %s', name, JSON.stringify({ candidates: candidates.length, deleted: deleted.length, skipped: skipped.length, failed: failed.length, reasons }))
}

async function runPrune(args: string[], signal: AbortSignal) {
  try {
    const { stdout } = await execute(process.execPath, args, { signal, timeout: 300_000, maxBuffer: 8 * 1024 * 1024 })
    logPruneResult(stdout)
  } catch (error) {
    // CLI 用非零退出码报告部分失败，此时仍核对并记录汇总。
    const stdout = (error as { stdout?: unknown }).stdout
    if (typeof stdout === 'string' && stdout) logPruneResult(stdout)
    else throw error
  }
}

async function runTemporaryGc(programRoot: string, dataRoot: string, signal: AbortSignal) {
  try {
    const { stdout } = await execute(process.execPath, [
      join(programRoot, 'apps/cli/gc.mts'), 'gc', '--tmp', '--apply', '--automatic',
      '--root', programRoot, '--data-root', dataRoot,
    ], { signal, timeout: 300_000, maxBuffer: 8 * 1024 * 1024 })
    logTemporaryGc(stdout)
  } catch (error) {
    if (signal.aborted) return
    const { code, killed, stdout } = error as { code?: string | number; killed?: boolean; stdout?: string }
    if (code === 1 && stdout) logTemporaryGc(stdout)
    else console.warn('temporary-gc 未完成 %s', JSON.stringify({
      timedOut: killed === true, exitCode: typeof code === 'number' ? code : undefined,
      commandError: typeof code === 'string' && /^(?:E[A-Z_0-9]+)$/u.test(code) ? code : undefined,
    }))
  }
}

function logTemporaryGc(stdout: string) {
  const result = JSON.parse(stdout)
  const removed = result.removed?.length ?? 0, failed = result.failed?.length ?? 0
  if (removed || failed) (failed ? console.warn : console.info)('temporary-gc %s', JSON.stringify({ removed, failed, receipt: result.receipt }))
}

export function registerManagerTaskPrune(ctx: Context, dataRoot: string) {
  const programRoot = process.env.HARNESS_PROGRAM_ROOT
  if (!programRoot) return
  const args = [join(programRoot, 'apps/cli/task-files.mts'), 'prune', '--apply', '--json', '--data-root', dataRoot]
  ctx.effect(() => {
    const signal = ctx.fiber.signal
    let running = false
    const prune = () => {
      if (running || signal.aborted) return
      running = true
      ctx.fiber.task(async () => {
        try {
          await Promise.all([
            background(name, () => runPrune(args, signal), { signal }),
            background('temporary-gc', () => runTemporaryGc(programRoot, dataRoot, signal), { signal }),
          ])
        } finally { running = false }
      }).catch(() => console.warn('管理任务清理未能报告结果'))
    }
    // 启动初期在线身份与在途查询尚未就绪，等待平台完成装载。
    const first = setTimeout(prune, 60_000).unref()
    const hourly = setInterval(prune, 3_600_000).unref()
    return () => { clearTimeout(first); clearInterval(hourly) }
  }, name)
}
