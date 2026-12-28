import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { managedInstanceCommandArgs, runManagedInstanceCli } from './managed-instance-cli.mts'

const help = '用法：hep instance [--repo 数据根] image build [--source 来源]\n构建锁定 DSH 镜像。'

function imageArguments(argv: string[]) {
  const { repo, args: [operation, ...options] } = managedInstanceCommandArgs(argv, 'image', help)
  if (operation === '-h' || operation === '--help') return null
  if (operation !== 'build') throw new Error(help)
  if (options.includes('-h') || options.includes('--help')) return null
  const { values } = parseArgs({ args: options, options: { source: { type: 'string', default: '' } } })
  return { repo, source: values.source }
}

async function buildImage(dataRoot: string, source: string, signal: AbortSignal) {
  const script = join(import.meta.dirname, 'build-image.sh')
  const child = spawn('bash', [script, '--source', source], {
    env: { ...process.env, HARNESS_ASSET_ROOT: dataRoot },
    stdio: 'inherit', signal,
  })
  const [code] = await once(child, 'close').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') throw new Error('缺少 bash，无法调用 build-image.sh', { cause: error })
    throw error
  })
  if (code !== 0) throw new Error('命令失败（bash）：')
  return JSON.stringify({ built: true, source })
}

if (import.meta.main) await runManagedInstanceCli({
  help,
  parse: imageArguments,
  execute: (dataRoot, options, signal) => buildImage(dataRoot, options.source, signal),
})
