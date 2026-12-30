import { readFileSync } from 'node:fs'
import { redactInstanceText } from '../../../host/hep-context/contracts/redaction.ts'
import { managedInstanceDataRoot } from './managed-instance-target.mts'

export function managedInstanceCommandArgs(argv: string[], command: string, help: string) {
  const repo = argv[0] === '--repo' ? argv[1] : argv[0]?.startsWith('--repo=') ? argv[0].slice('--repo='.length) : undefined
  const start = argv[0] === '--repo' ? 2 : repo !== undefined ? 1 : 0
  if (argv[start] !== command) throw new Error(help)
  return { repo, args: argv.slice(start + 1) }
}

type ManagedInstanceCli<T extends { repo?: string }> = {
  help: string
  parse: (argv: string[]) => T | null
  execute: (dataRoot: string, options: T, signal: AbortSignal) => Promise<string | number>
  failureReport?: (error: unknown) => string | undefined
}

function printFailure(error: unknown, failureReport?: ManagedInstanceCli<{ repo?: string }>['failureReport']) {
  const report = failureReport?.(error)
  if (report !== undefined) console.error(report)
  const message = (error as Error).message
  if (message || !failureReport) console.error('dsh-dev failed: ' + redactInstanceText(message))
}

export async function runManagedInstanceCli<T extends { repo?: string }>({
  help, parse, execute, failureReport,
}: ManagedInstanceCli<T>) {
  let options: T | null
  try {
    options = parse(process.argv.slice(2))
  } catch (error) {
    console.error('dsh-dev: ' + (error as Error).message)
    process.exitCode = 2
    return
  }
  if (!options) {
    console.log(help)
    return
  }
  const cancellation = new AbortController()
  const { signal } = cancellation
  const interrupt = () => cancellation.abort(130)
  const terminate = () => cancellation.abort(143)
  process.on('SIGINT', interrupt)
  process.on('SIGTERM', terminate)
  try {
    const result = await execute(managedInstanceDataRoot(options.repo), options, signal)
    if (typeof result === 'number') {
      signal.throwIfAborted()
      process.exitCode = result
    } else {
      // 委托命令返回回执时，已完成的变更仍需交付给调用者。
      console.log(result)
    }
  } catch (error) {
    if (!signal.aborted) printFailure(error, failureReport)
    process.exitCode = signal.reason ?? 1
  } finally {
    process.off('SIGINT', interrupt)
    process.off('SIGTERM', terminate)
  }
}

export type ManagedInstanceWorkerRequest = { name: string; dataRoot: string; descriptor: number }

export async function runManagedInstanceWorker<T extends ManagedInstanceWorkerRequest>(
  execute: (request: T, signal: AbortSignal) => Promise<void>,
  printFailure: (error: unknown) => void,
) {
  const controller = new AbortController()
  const cancel = () => controller.abort()
  process.on('SIGTERM', cancel)
  process.on('SIGINT', cancel)
  try {
    const request = JSON.parse(readFileSync(0, 'utf8')) as T
    await execute(request, controller.signal)
  } catch (error) {
    printFailure(error)
    process.exitCode = 1
  } finally {
    process.off('SIGTERM', cancel)
    process.off('SIGINT', cancel)
  }
}
