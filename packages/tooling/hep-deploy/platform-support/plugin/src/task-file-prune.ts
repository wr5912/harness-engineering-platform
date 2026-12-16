import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { Context } from '@deepseek-ai/cordis'
import { background } from '@harness-engineering-platform/hep-context/background'

const execute = promisify(execFile)

export function registerTaskFilePrune(ctx: Context, assetRoot: string) {
  const programRoot = process.env.HARNESS_PROGRAM_ROOT
  if (!programRoot) return
  ctx.effect(() => {
    const controller = new AbortController()
    let running = false
    const prune = () => {
      if (running || controller.signal.aborted) return
      running = true
      void background('manager-task-files/prune', async () => {
        const { stdout } = await execute(process.execPath,
          [join(programRoot, 'platform/task-files.mts'), 'prune', '--apply', '--json', '--data-root', assetRoot],
          { signal: controller.signal, timeout: 300_000, maxBuffer: 8 * 1024 * 1024 })
        const { candidates, deleted, skipped, failed } = JSON.parse(stdout) as {
          candidates: unknown[]; deleted: unknown[]; skipped: Array<{ reason: string }>; failed: Array<{ reason: string }>
        }
        const reasons: Record<string, number> = {}
        for (const { reason } of [...skipped, ...failed]) reasons[reason] = (reasons[reason] ?? 0) + 1
        const log = failed.length ? console.warn : console.info
        log('manager-task-files/prune %s', JSON.stringify({ candidates: candidates.length, deleted: deleted.length, skipped: skipped.length, failed: failed.length, reasons }))
      }, { signal: controller.signal }).finally(() => { running = false }).catch(() => {})
    }
    const first = setTimeout(prune, 0)
    const timer = setInterval(prune, 3_600_000)
    timer.unref()
    return () => { clearTimeout(first); clearInterval(timer); controller.abort() }
  })
}
