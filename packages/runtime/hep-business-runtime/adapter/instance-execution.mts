import { execFile, spawn, spawnSync, type SpawnOptions } from 'node:child_process'
import { createInterface } from 'node:readline'
import { promisify } from 'node:util'
import { composeProcessEnvironment } from '../../../host/hep-context/contracts/docker-process-environment.ts'
import { dshCliPath, sdkComposeArgs, webComposeArgs, instanceComposeStartTimeoutMs } from './instance-compose.mts'
import { redactText } from '../../../host/hep-context/contracts/redaction.ts'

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

export type RuntimeProbeScope = 'cli' | 'managed' | 'standalone' | 'standard'

const runtimeCoreProbe = `
const { spawnSync } = require('node:child_process');
const { createRequire } = require('node:module');
function check(command, args, timeout = 10000) {
  const result = spawnSync(command, args, { encoding: 'utf8', timeout });
  if (result.error || result.status !== 0) throw new Error(result.error?.message || result.stderr || result.stdout || command);
  return result.stdout.trim();
}
const version = check(process.execPath, [${JSON.stringify(dshCliPath)}, '--version'], 120000);
createRequire('/opt/dsh/apps/cli/package.json').resolve('@deepseek-ai/dsh-sdk-client');
check('python3', ['--version']);
if (process.argv[1] === 'standalone') {
  for (const entry of ['standalone-bootstrap.js', 'standalone-plugin.js']) {
    check(process.execPath, ['--check', '/opt/dsh-standalone/' + entry]);
  }
}
if (process.argv[1] === 'standalone' || process.argv[1] === 'standard') check('chromium', ['--version']);
console.log(version);
`

export function verifyRuntimeDshVersion(imageId: string, expectedVersion: string,
  environment?: NodeJS.ProcessEnv, scope: RuntimeProbeScope = 'cli') {
  const version = /^\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/
  if (!/^sha256:[a-f0-9]{64}$/.test(imageId)) throw new Error('Runtime 镜像缺少有效的不可变 Image ID')
  if (!version.test(expectedVersion)) throw new Error('运行包缺少锁定的 DSH 版本')
  const probe = scope === 'cli' ? [dshCliPath, '--version'] : ['-e', runtimeCoreProbe, scope]
  const result = execute('docker', ['run', '--rm', '--network', 'none', '--pull', 'never', '--read-only',
    '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--entrypoint', 'node', imageId, ...probe], {
    env: environment, unchecked: true, timeout: scope === 'cli' ? 120_000 : 165_000,
  })
  if (result.code !== 0 && scope !== 'cli') {
    throw new Error(`Runtime 镜像 ${imageId} 基础校验失败：${(result.stderr || result.stdout).trim().slice(-1800) || '无法确认'}`)
  }
  const actual = result.code === 0 ? result.stdout.trim() : ''
  if (actual !== expectedVersion) throw new Error(`Runtime 镜像 ${imageId} 的 DSH 版本不匹配：要求 ${expectedVersion}，实际 ${version.test(actual) ? actual : '无法确认'}；请选择或构建匹配镜像`)
}

export interface ComposeTarget {
  directory: string
  project: string
  file: string
  environment?: NodeJS.ProcessEnv
}

export function composeArguments(target: ComposeTarget, args: string[]) {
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

export function captureCompose(target: ComposeTarget, args: string[], options: { timeout: number; signal?: AbortSignal }) {
  return promisify(execFile)('docker', composeArguments(target, args), {
    ...options, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, env: composeProcessEnvironment(target.environment),
  })
}

export function startWeb(target: ComposeTarget, options: Parameters<typeof webComposeArgs>[0] = {}) {
  return compose(target, webComposeArgs(options), { timeout: instanceComposeStartTimeoutMs })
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
