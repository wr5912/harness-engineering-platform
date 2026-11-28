import { resolve } from 'node:path'
import { runtimeModule } from '../runtime/adapters/dsh-web/src/resolve-runtime.ts'

const [runtime, python, substrate, profile, pnpm, ...args] = process.argv.slice(2)
try {
  const { withFileLock } = await runtimeModule<{
    withFileLock: (file: string, operation: () => Promise<never>, options: { waitMs: number }) => Promise<never>
  }>('@deepseek-ai/dsh-atomic-write', runtime)
  await withFileLock(resolve(profile, 'package.json'), async () => {
    // 替换当前进程使文件锁继续记录真实写入者的 PID，避免父进程退出时锁提前失效。
    return process.execve(python, [python, substrate, 'migrate-native-profile-store', profile, pnpm, ...args], process.env)
  }, { waitMs: 120_000 })
} catch (error) {
  console.error(`dsh-platform: 无法完成管理助手 Profile 迁移：${(error as Error).message}`)
  process.exitCode = 78
}
