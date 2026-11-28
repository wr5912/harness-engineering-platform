import { spawn, spawnSync, type SpawnOptions } from 'node:child_process'
import { createInterface } from 'node:readline'
import { composeProcessEnvironment, sdkComposeArgs, webComposeArgs } from './instance-compose.mts'
import { redactText } from '../../../platform/plugin/src/redact.ts'

export class ExecutionError extends Error {
  readonly exitCode: number

  constructor(stage: string, exitCode: number, message: string) {
    super(stage + '（退出码 ' + exitCode + '）：' + redactText(message))
    this.exitCode = exitCode
  }
}

export function execute(command: string, args: string[], options: {
  stage?: string; env?: NodeJS.ProcessEnv; input?: string; unchecked?: boolean; timeout?: number
} = {}) {
  const result = spawnSync(command, args, {
    env: options.env, input: options.input, encoding: 'utf8', timeout: options.timeout ?? 120_000, maxBuffer: 16 * 1024 * 1024,
  })
  const code = result.status ?? 1
  if (code !== 0 && !options.unchecked) throw new ExecutionError(options.stage ?? command, code,
    (result.error?.message || result.stderr || result.stdout || (result.signal ? '收到 ' + result.signal : '命令未完成')).trim().slice(-4000))
  return { code, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
}

export interface ComposeTarget {
  directory: string
  project: string
  file: string
  environment?: NodeJS.ProcessEnv
}

function composeArguments(target: ComposeTarget, args: string[]) {
  return ['compose', '--env-file', '/dev/null', '--project-directory', target.directory, '-p', target.project, '-f', target.file, ...args]
}

export function spawnCompose(target: ComposeTarget, args: string[], options: Pick<SpawnOptions, 'cwd' | 'stdio'>) {
  return spawn('docker', composeArguments(target, args), { ...options, env: composeProcessEnvironment(target.environment) })
}

export function compose(target: ComposeTarget, args: string[], options: { unchecked?: boolean; input?: string; timeout?: number } = {}) {
  return execute('docker', composeArguments(target, args), {
    ...options, stage: 'Docker Compose ' + args[0], env: composeProcessEnvironment(target.environment),
  })
}

export function startWeb(target: ComposeTarget, options: Parameters<typeof webComposeArgs>[0] = {}) {
  return compose(target, webComposeArgs(options), { timeout: 360_000 })
}

export function followCompose(target: ComposeTarget, args: string[], { interactive = false, jsonEvents = false, secrets = [] as string[] } = {}): Promise<number> {
  const child = spawnCompose(target, args, {
    stdio: interactive ? 'inherit' : ['ignore', 'pipe', 'pipe'],
  })
  const streams = interactive ? [] : [[child.stdout!, process.stdout], [child.stderr!, process.stderr]] as const
  for (const [input, output] of streams) {
    createInterface({ input }).on('line', line => {
      const text = redactText(secrets.reduce((safe, secret) => safe.replaceAll(secret, '[REDACTED]'), line))
      if (jsonEvents && output === process.stdout) {
        try { process.stdout.write(JSON.stringify(JSON.parse(text)) + '\n') }
        catch { process.stderr.write(text + '\n') }
      } else output.write(text + '\n')
    })
  }
  const interrupt = () => child.kill('SIGINT')
  const terminate = () => child.kill('SIGTERM')
  process.on('SIGINT', interrupt)
  process.on('SIGTERM', terminate)
  return new Promise<number>((resolve, reject) => {
    child.once('error', reject)
    child.once('close', (code, signal) => resolve(code ?? (signal === 'SIGINT' ? 130 : 143)))
  }).finally(() => {
    process.off('SIGINT', interrupt)
    process.off('SIGTERM', terminate)
  })
}

export function startSdk(target: ComposeTarget, secrets: string[]) {
  return followCompose(target, sdkComposeArgs({ standalone: true }), { jsonEvents: true, secrets })
}
