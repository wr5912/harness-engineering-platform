import { join, resolve } from 'node:path'
import { compose, ExecutionError, followCompose, startWeb } from './instance-execution.mts'
import { initializeManagedWorkspace } from './instance-workspace.mts'
import { readSdkInput } from './sdk-input.mts'
import { runStandaloneInstance } from './standalone-instance.mts'
import { redactText } from '../../../platform/plugin/src/redact.ts'

const [mode, root, ...args] = process.argv.slice(2)
function managedTarget(directory: string, project: string) {
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(project ?? '')) throw new Error('无效的 Compose 项目名')
  const target = resolve(directory)
  return { directory: target, file: join(target, 'compose.yaml'), project, environment: process.env }
}

try {
  if (mode === '--standalone-root' && root) {
    process.exitCode = await runStandaloneInstance(resolve(root), args)
  } else if (mode === '--sdk-input' && root && !args.length) {
    console.log(JSON.stringify(readSdkInput(root)))
  } else if (mode === '--managed-workspace' && root && args.length === 3) {
    initializeManagedWorkspace(root, args[0] || null, args[1] || null, args[2]!)
  } else if (mode === '--managed-web' && root && (args.length === 1 || args.length === 2 && args[1] === '--force-recreate')) {
    // 平台转交依据当前运行登记生成的受控 Compose 环境。
    const target = managedTarget(root, args[0])
    compose(target, ['config', '--quiet'])
    startWeb(target, { replace: args[1] === '--force-recreate', recreateDependencies: false })
  } else if (mode === '--managed-logs' && root && args.length === 2 && /^-?\d+$/.test(args[1])) {
    const { stdout } = compose(managedTarget(root, args[0]), ['logs', '--no-color', '--tail', args[1], 'dsh'], { timeout: 300_000 })
    process.stdout.write(stdout)
  } else if (mode === '--managed-compose' && root && /^[a-z][a-z-]*$/.test(args[1] ?? '')) {
    process.exitCode = await followCompose(managedTarget(root, args[0]), args.slice(1), { interactive: true })
  } else {
    throw new Error('请使用平台 hep instance 或独立包目录中的 ./dsh-dev')
  }
} catch (error) {
  console.error('dsh-dev: ' + redactText((error as Error).message))
  process.exitCode = error instanceof ExecutionError ? error.exitCode : 1
}
