import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { platformUpdateControllerKey } from '../../host/hep-context/contracts/runtime-environment.ts'

const commands = new Set(['prepare-platform-update', 'apply-platform-update', 'recover-platform-update'])

if (import.meta.main) {
  const [unit, command, ...args] = process.argv.slice(2)
  if (!/^hep-platform-update-controller-[a-f0-9-]{36}\.service$/u.test(unit ?? '') || !commands.has(command ?? '') || !process.execve) {
    console.error('dsh-deploy: 宿主交接只接受平台更新命令及当前用户服务标识')
    process.exit(2)
  }
  // 进程环境经输入管道传递，命令行只携带一次更新所需的参数。
  const environment: NodeJS.ProcessEnv = JSON.parse(readFileSync(0, 'utf8'))
  const cli = fileURLToPath(new URL('./cli.mts', import.meta.url))
  process.execve(process.execPath, [process.execPath, cli, command!, ...args], { ...environment, [platformUpdateControllerKey]: unit })
}
