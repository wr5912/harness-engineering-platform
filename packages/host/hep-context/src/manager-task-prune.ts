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
  const { stdout } = await execute(process.execPath, [
    join(programRoot, 'apps/cli/gc.mts'), 'gc', '--tmp', '--apply', '--automatic',
    '--root', programRoot, '--data-root', dataRoot,
  ], { signal, timeout: 300_000, maxBuffer: 8 * 1024 * 1024 })
  const result = JSON.parse(stdout)
  if (result.removed?.length) console.info('temporary-gc %s', JSON.stringify({
    removed: result.removed.length, receipt: result.receipt,
  }))
}

export function registerManagerTaskPrune(ctx: Context, dataRoot: string) {
  const programRoot = process.env.HARNESS_PROGRAM_ROOT
  if (!programRoot) return
  const args = [join(programRoot, 'apps/cli/task-files.mts'), 'prune', '--apply', '--json', '--data-root', dataRoot]
  ctx.effect(() => {
    const controller = new AbortController()
    let running = false
    const prune = () => {
      if (running || controller.signal.aborted) return
      running = true
      const options = { signal: controller.signal }
      void Promise.all([
        background(name, () => runPrune(args, controller.signal), options),
        background('temporary-gc', () => runTemporaryGc(programRoot, dataRoot, controller.signal), options),
      ])
        .finally(() => { running = false })
    }
    // 启动初期在线身份与在途查询尚未就绪，等待平台完成装载。
    const first = setTimeout(prune, 60_000).unref()
    const hourly = setInterval(prune, 3_600_000).unref()
    return () => { clearTimeout(first); clearInterval(hourly); controller.abort() }
  }, name)
}
