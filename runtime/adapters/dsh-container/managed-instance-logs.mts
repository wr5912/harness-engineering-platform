import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { redactInstanceText } from '../../../packages/host/hep-context/contracts/redaction.ts'
import { captureCompose } from './instance-execution.mts'
import { managedInstanceEnvironment } from './managed-instance-environment.mts'
import { managedInstanceDataRoot, managedInstanceTarget } from './managed-instance-target.mts'

const program = resolve(import.meta.dirname, '../../..')
const integer = /^[+-]?\d(?:_?\d)*$/
const tailOption = /^--t(?:a(?:i(?:l)?)?)?(?=$|=)/
const help = '用法：hep instance [--repo 数据根] logs <实例> [--tail 行数]'

function normalizeTailArgument(args: string[], index: number) {
  const arg = args[index], following = args[index + 1]
  if (!arg.includes('=') && /^-\d/.test(following ?? '') && integer.test(following)) {
    args.splice(index, 2, '--tail=' + following)
  } else {
    args[index] = arg.replace(tailOption, '--tail')
  }
}

function logArguments(argv: string[]) {
  const repo = argv[0] === '--repo' ? argv[1] : argv[0]?.startsWith('--repo=') ? argv[0].slice('--repo='.length) : undefined
  const start = argv[0] === '--repo' ? 2 : repo !== undefined ? 1 : 0
  const args = argv.slice(start + 1)
  if (argv[start] !== 'logs') throw new Error(help)
  for (const [index, arg] of args.entries()) {
    if (arg === '--') break
    if (arg === '-h' || arg === '--help') return null
    if (tailOption.test(arg)) normalizeTailArgument(args, index)
  }
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { tail: { type: 'string' } } })
  const tail = values.tail ?? '200'
  if (positionals.length !== 1 || !integer.test(tail)) throw new Error(help)
  return { name: positionals[0], repo, tail: String(BigInt(tail.replaceAll('_', ''))) }
}

async function managedLogs(dataRoot: string, name: string, tail: string, signal: AbortSignal) {
  const target = await managedInstanceTarget(program, dataRoot, name, signal)
  const environment = managedInstanceEnvironment(program, target)
  try {
    const { stdout } = await captureCompose({ ...target, environment }, ['logs', '--no-color', '--tail', tail, 'dsh'], { timeout: 300_000, signal })
    return redactInstanceText(stdout)
  } catch (error) {
    signal.throwIfAborted()
    const child = error as NodeJS.ErrnoException & { stdout?: string; stderr?: string }
    if (child.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw new Error('实例命令输出超过读取上限，请检查实例响应规模。')
    const detail = redactInstanceText((child.stderr || child.stdout || child.message).trim()).slice(-400)
    throw new Error('命令失败（docker compose logs）：' + detail)
  }
}

let options: ReturnType<typeof logArguments> | undefined
try {
  options = logArguments(process.argv.slice(2))
} catch (error) {
  console.error('dsh-dev: ' + (error as Error).message)
  process.exitCode = 2
}
if (options === null) console.log(help)
if (options) {
  const cancellation = new AbortController()
  let exitCode = 0
  const interrupt = () => { exitCode = 130; cancellation.abort() }
  const terminate = () => { exitCode = 143; cancellation.abort() }
  process.on('SIGINT', interrupt)
  process.on('SIGTERM', terminate)
  try {
    const dataRoot = managedInstanceDataRoot(options.repo)
    process.stdout.write(await managedLogs(dataRoot, options.name, options.tail, cancellation.signal))
  } catch (error) {
    if (!cancellation.signal.aborted) console.error('dsh-dev failed: ' + redactInstanceText((error as Error).message))
    process.exitCode = exitCode || 1
  } finally {
    process.off('SIGINT', interrupt)
    process.off('SIGTERM', terminate)
  }
}
