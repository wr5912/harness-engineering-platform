import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { promisify } from 'node:util'
import startupPolicy from './instance-startup.json' with { type: 'json' }

const exec = promisify(execFile)
const ready = startupPolicy.stagePrefix + 'prepare'

export class ProcessCleanupError extends Error {}
export class ProcessTimeoutError extends Error {
  readonly stderr: string
  constructor(stderr: string) {
    super('timed out')
    this.stderr = stderr
  }
}

type ProcessOptions = {
  timeout: number
  inputText?: string
  cwd?: string
  env?: NodeJS.ProcessEnv
  signal?: AbortSignal
  onPoll?: () => void | Promise<void>
  startupQueueSeconds?: number
}

function killGroup(id: number | undefined, signal: NodeJS.Signals) {
  if (!id) return
  try { process.kill(-id, signal) }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error }
}

function waitForClose(exit: Promise<unknown>, timeout: number) {
  let timer: NodeJS.Timeout | undefined
  return Promise.race([
    exit.then(() => true, () => true),
    new Promise<boolean>(resolve => { timer = setTimeout(resolve, timeout, false) }),
  ]).finally(() => clearTimeout(timer))
}

function drainOutput(child: ReturnType<typeof spawn>, waiting: boolean, onReady: () => void) {
  const output: string[] = [], errors: string[] = []
  let trailingLine = ''
  child.stdout!.setEncoding('utf8').on('data', (chunk: string) => output.push(chunk))
  child.stderr!.setEncoding('utf8').on('data', (chunk: string) => {
    errors.push(chunk)
    if (!waiting) return
    const lines = (trailingLine + chunk).split('\n')
    trailingLine = (lines.pop() ?? '').slice(-ready.length)
    if (!lines.includes(ready)) return
    waiting = false
    onReady()
  })
  return { output, errors }
}

async function terminateDriver(exit: Promise<unknown>, pid: number | undefined, cause: unknown) {
  killGroup(pid, 'SIGTERM')
  if (await waitForClose(exit, 5_000)) return
  killGroup(pid, 'SIGKILL')
  if (!await waitForClose(exit, 5_000)) throw new ProcessCleanupError('driver-process-stop-unconfirmed', { cause })
}

async function removeDriverContainer(name: string | null) {
  if (!name) return
  try { await exec('docker', ['rm', '-f', name], { timeout: 30_000 }) }
  catch (error) {
    if (!String((error as { stderr?: unknown }).stderr ?? '').includes('No such container')) {
      throw new ProcessCleanupError('driver-container-stop-unconfirmed', { cause: error })
    }
  }
}

export async function runCancellableProcess(command: string[], options: ProcessOptions) {
  const { timeout, inputText, cwd, env, signal, onPoll } = options
  signal?.throwIfAborted()
  if (!command[0] || !Number.isFinite(timeout) || timeout <= 0) throw new Error('评测进程参数无效')
  const driverName = command[0] === 'docker' && command[1] === 'run'
    ? 'dsh-eval-driver-' + randomUUID().replaceAll('-', '') : null
  const args = driverName ? [...command.slice(0, 2), '--name', driverName, ...command.slice(2)] : command
  const child = spawn(args[0], args.slice(1), { cwd, env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] })
  let deadline: NodeJS.Timeout | undefined
  let poll: NodeJS.Timeout | undefined
  let abort: (() => void) | undefined
  const queue = options.startupQueueSeconds || 0
  let rejectExecution!: (error: unknown) => void
  let polling: Promise<void> | undefined
  let timedOut = false
  let active = true
  const interruption = new Promise<never>((_, reject) => { rejectExecution = reject })
  function startDeadline(seconds: number) {
    clearTimeout(deadline)
    deadline = setTimeout(() => {
      timedOut = true
      rejectExecution(new ProcessTimeoutError(errors.join('')))
    }, 1000 * seconds)
  }
  const exit = new Promise<{ code: number | null, signal: NodeJS.Signals | null }>((resolve, reject) => {
    child.once('error', reject)
    child.once('close', (code, signal) => resolve({ code, signal }))
  })
  const { output, errors } = drainOutput(child, Boolean(queue), () => startDeadline(timeout))
  child.stdin.on('error', error => {
    if ((error as NodeJS.ErrnoException).code !== 'EPIPE') rejectExecution(error)
  })
  function pollOnce(reschedule: boolean) {
    if (!onPoll || reschedule && !active) return
    polling = Promise.resolve().then(onPoll)
    void polling.then(() => {
      if (active && reschedule) poll = setTimeout(() => { pollOnce(true) }, 200)
    }, rejectExecution)
  }
  try {
    abort = () => rejectExecution(signal?.reason ?? new Error('评测操作已取消'))
    signal?.addEventListener('abort', abort, { once: true })
    if (signal?.aborted) abort()
    child.stdin.end(inputText)
    startDeadline(queue || timeout)
    pollOnce(true)
    const completed = await Promise.race([exit, interruption])
    active = false
    clearTimeout(poll)
    if (onPoll) {
      if (polling) await Promise.race([polling, interruption])
      pollOnce(false)
      await Promise.race([polling!, interruption])
    }
    return { args, returncode: completed.code ?? -(signalNumbers[completed.signal ?? ''] ?? 1),
      stdout: output.join(''), stderr: errors.join('') }
  } catch (error) {
    active = false
    clearTimeout(poll)
    await terminateDriver(exit, child.pid, error)
    if (timedOut && error instanceof ProcessTimeoutError) throw new ProcessTimeoutError(errors.join(''))
    throw error
  } finally {
    active = false
    clearTimeout(deadline)
    clearTimeout(poll)
    if (abort) signal?.removeEventListener('abort', abort)
    try { await removeDriverContainer(driverName) }
    finally { await polling?.catch(() => {}) }
  }
}

const signalNumbers: Record<string, number> = { SIGINT: 2, SIGTERM: 15, SIGKILL: 9, SIGHUP: 1 }

export function processErrorDetail(stderr: string | null | undefined, fallback: string) {
  const lines = (stderr ?? '').trim().split(/\r?\n/).filter(Boolean)
  let detail = [...lines].reverse().find(line => /(?:error|exception)(?:\b|\[|:)|failed|failure|fatal|错误|失败/i.test(line))
    ?? lines.at(-1) ?? fallback
  for (const [key, value] of Object.entries(process.env)) {
    if (value && /KEY|TOKEN|PASSWORD|SECRET/i.test(key)) detail = detail.replaceAll(value, '<redacted>')
  }
  return detail.replace(/(Bearer\s+|(?:api[_-]?key|token|password|secret)["']?\s*[:=]\s*["']?)[^\s"'&]+/gi, '$1<redacted>').slice(0, 500)
}

const startupStages: Record<string, string> = {
  'model-policy-lock': '等待业务模型配置锁',
  'host-startup-lock': '等待宿主机启动锁',
  prepare: '准备实例配置',
  'compose-up': '启动 Docker 服务',
  'service-readiness': '等待容器运行',
  'listener-verify': '核验实例监听',
  'gateway-registration': '登记业务网关',
  'asset-verification': '核验实际装载的资产',
  'image-references': '维护运行镜像引用',
}

export function startupTimeoutDetail(stderr: Uint8Array | string | null | undefined) {
  if (!stderr) return ''
  const tail = typeof stderr === 'string' ? stderr.slice(-8192) : Buffer.from(stderr.subarray(-8192)).toString('utf8')
  const lines = tail.split(/\r?\n/).slice(stderr.length > 8192 ? 1 : 0)
  const prefix = startupPolicy.stagePrefix
  const stage = lines.reverse().map(line => line.startsWith(prefix) ? startupStages[line.slice(prefix.length)] : undefined).find(Boolean)
  return stage ? `（阶段：${stage}）` : ''
}

export function instanceWorkspaceEnvironment(repo: string): NodeJS.ProcessEnv {
  return { ...process.env, HEP_DATA_ROOT: repo, HARNESS_ASSET_ROOT: repo }
}
