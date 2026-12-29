import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { requireInstalledPlatformGeneration } from '../../host/hep-context/contracts/installed-workspace-identity.ts'
import { insidePlatformAutostartService } from './platform-lifecycle.mts'
import { foregroundReadyTimeoutMs } from './platform-readiness.mts'
import { recoverPlatformUpdate } from './platform-update-apply.mts'
import { blockingPlatformSwitch, type UpdateRoots } from './platform-update-receipt.mts'

async function recoverBeforeBoot(roots: UpdateRoots) {
  requireInstalledPlatformGeneration(roots.programRoot, roots.dataRoot)
  const deadline = performance.now() + foregroundReadyTimeoutMs
  let dispatchedAt: number | undefined
  let checkpoint: string | undefined
  while (performance.now() < deadline) {
    const pending = blockingPlatformSwitch(roots)
    if (!pending) return
    if (!pending.running) {
      if (dispatchedAt === undefined) {
        dispatchedAt = performance.now()
        checkpoint = pending.receipt.checkedAt
        console.log(`正在恢复未完成的平台升级：${pending.id}`)
        try { await recoverPlatformUpdate(roots, pending.id, 'recover-at-boot') }
        catch (error) {
          // 另一入口先开始处理同一事务时，等待它发布回执。
          await delay(250)
          const current = blockingPlatformSwitch(roots)
          if (current && (current.id !== pending.id || !current.running)) throw error
        }
      } else if (pending.receipt.checkedAt !== checkpoint || performance.now() - dispatchedAt > 15_000) {
        throw new Error(`平台升级恢复未完成：${pending.id}。请查阅原事务和更新日志。`)
      }
    }
    await delay(250)
  }
  throw new Error('等待平台升级恢复超时，请查阅原事务和更新日志')
}

const [programRoot, dataRoot] = process.argv.slice(2)
try {
  if (!programRoot || !dataRoot || !process.execve || !insidePlatformAutostartService(dataRoot, programRoot)) {
    throw new Error('安装启动入口必须由所属 systemd 用户服务执行')
  }
  await recoverBeforeBoot({ programRoot, dataRoot })
  const entry = join(programRoot, 'packages/tooling/hep-deploy/platform-support/dsh-platform')
  process.execve(entry, [entry, 'start', '--foreground', '--recover'], process.env)
} catch (error) {
  console.error(error instanceof Error ? error.message : error)
  // 故障保留原回执，由同一恢复入口重试，避免 systemd 不断重放事务。
  process.exitCode = 78
}
