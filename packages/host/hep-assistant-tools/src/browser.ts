import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { parseBrowserInput, type BrowserInspectInput } from './browser-input.ts'
import type { ConnectionRpcHandler } from '@deepseek-ai/dsh-client-connection'
import { authenticatedBrowserGrant, type BrowserGrant } from '@harness-engineering-platform/hep-context/authenticated-peer'
import { workspaceLocalPath } from '@harness-engineering-platform/hep-context/paths'
import { programRoot } from '@harness-engineering-platform/hep-context/workspace'
import { platformEntryUrl } from '@harness-engineering-platform/hep-mcp/platform-links'
import { navigationHash } from '@harness-engineering-platform/hep-web/navigation'

export { parseBrowserInput, type BrowserInspectInput } from './browser-input.ts'
export type BrowserInspector = (input: unknown, signal: AbortSignal, peer: Parameters<ConnectionRpcHandler>[3]) => Promise<Record<string, any>>

function targetUrl(root: string, input: BrowserInspectInput, instanceUrl?: string): string {
  if (input.target.kind === 'instance') {
    if (!instanceUrl) throw new Error('未取得已登记实例入口')
    return instanceUrl
  }
  return `${platformEntryUrl(root)}${navigationHash({ page: input.target.page })}`
}

export function platformAuthCookie(peer: Parameters<ConnectionRpcHandler>[3], target: string, signal: AbortSignal): BrowserGrant {
  signal.throwIfAborted()
  const grant = peer?.signal && authenticatedBrowserGrant(peer, new URL(target))
  if (!grant) throw new Error('平台页面核验需要同源的有效登录会话')
  return grant
}

class BrowserFailure extends Error {
  readonly stage: string
  readonly code: string
  constructor(stage: string, code: string, message: string) { super(message); this.stage = stage; this.code = code }
}

type BrowserImage = { id: string; reference: string; selection: 'environment' | 'selected' | 'expected'; arch: string; fingerprint?: string }
type ProcessResult = { code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string; error?: string }
type ProcessEvidence = ProcessResult & { stage: string }

async function imageRef(signal: AbortSignal, processes: ProcessEvidence[]): Promise<BrowserImage> {
  const arch = process.arch === 'arm64' ? 'arm64' : 'amd64'
  const source = join(programRoot(), 'packages/runtime/hep-business-runtime/adapter/browser-tools.mts')
  const result = await runProcess(process.execPath, [source, 'inspect-tools', '--arch', arch, '--json'], AbortSignal.any([signal, AbortSignal.timeout(30_000)]))
  processes.push({ stage: 'image_inspect', ...result })
  signal.throwIfAborted()
  if (result.code !== 0) throw new BrowserFailure('image_verification', 'browser_image_verification', '无法确认锁定的浏览器工具镜像，请检查架构和构建摘要')
  let image: { id?: string | null; tag?: string; fingerprint?: string } | undefined
  try {
    image = JSON.parse(result.stdout)
  } catch {
    throw new Error('浏览器工具镜像检查未返回有效结果')
  }
  if (image?.id === null) throw new BrowserFailure('image_missing', 'browser_image_missing', '请先构建或导入对应架构的浏览器工具镜像')
  if (!image?.id || !/^sha256:[a-f0-9]{64}$/.test(image.id)) throw new BrowserFailure('image_verification', 'browser_image_verification', '浏览器工具镜像 ID 无效')
  return { id: image.id, reference: image.tag ?? image.id, selection: 'expected', arch, fingerprint: image.fingerprint }
}

function runProcess(command: string, args: string[], signal: AbortSignal, input?: string): Promise<ProcessResult> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'], env: process.env, signal, killSignal: 'SIGKILL' })
    let stdout = '', stderr = '', size = 0, error: string | undefined
    const collect = (part: 'stdout' | 'stderr') => (chunk: Buffer) => {
      size += chunk.byteLength
      if (size > 4 * 1024 * 1024) { error = '浏览器驱动输出超过限制'; child.kill('SIGKILL'); return }
      if (part === 'stdout') stdout += chunk.toString()
      else stderr += chunk.toString()
    }
    child.stdout?.on('data', collect('stdout'))
    child.stderr?.on('data', collect('stderr'))
    child.stdin?.on('error', () => {   })
    if (input !== undefined) child.stdin?.end(input)
    child.once('error', failure => { error = failure.message })
    child.once('close', (code, childSignal) => {
      resolve({ code, signal: childSignal, stdout, stderr, ...(error ? { error } : {}) })
    })
  })
}

function driverCommand(image: string, evidenceRoot: string, containerName: string, deadlineAt: number): string[] {
  const containerDriver = '/opt/dsh/apps/web/dsh-browser-inspect.mjs'
  const bootstrap = `
    import { createRequire } from 'node:module';
    import { pathToFileURL } from 'node:url';
    import { access } from 'node:fs/promises';
    import { constants, writeSync } from 'node:fs';
    const driver = ${JSON.stringify(containerDriver)};
    const deadline = () => { writeSync(2, 'hep-browser-deadline\\n'); process.exit(124); };
    const remaining = ${deadlineAt} - Date.now();
    if (remaining <= 0) deadline();
    const watchdog = setTimeout(deadline, remaining);
    watchdog.unref();
    try {
      await import(pathToFileURL(createRequire(driver).resolve('playwright')).href);
      await access('/usr/bin/chromium', constants.X_OK);
    } catch (error) {
      process.stdout.write(JSON.stringify({ ok: false, stage: 'browser_dependencies', error: {
        code: 'browser_dependencies', message: '浏览器依赖不可用：' + String(error.message).slice(0, 500)
      } }) + '\\n');
      process.exit(2);
    }
    await import(driver);
  `
  return [
    'run', '--pull=never', '--rm', '--name', containerName, '-i', '--network', 'host', '--read-only',
    '--tmpfs', '/tmp:rw,nosuid,nodev,size=256m', '--shm-size', '256m',
    '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges:true', '--env', 'HOME=/tmp',
    '--user', `${process.getuid?.() ?? 0}:${process.getgid?.() ?? 0}`,
    '--entrypoint', 'node',
    '--mount', `type=bind,src=${evidenceRoot},dst=/work/evidence`,
    image, '--input-type=module', '-e', bootstrap,
  ]
}

async function resolveBrowserTarget(root: string, input: BrowserInspectInput, platform: ConnectionRpcHandler,
  signal: AbortSignal, peer: Parameters<ConnectionRpcHandler>[3]) {
  if (input.target.kind !== 'instance') return targetUrl(root, input)
  const receipt = await platform('instances/url', { name: input.target.name }, signal, peer)
  signal.throwIfAborted()
  if (!receipt.ok) throw new Error(receipt.error.message)
  const value = receipt.value as { url?: unknown } | undefined
  if (typeof value?.url !== 'string') throw new Error('已登记实例没有可浏览入口')
  return targetUrl(root, input, value.url)
}

async function saveBrowserEvidence(valueResult: Record<string, any>, evidenceRoot: string,
  timings: Record<string, number>, processes: ProcessEvidence[], image: BrowserImage | undefined, secrets: (string | undefined)[]) {
  const redact = (text: string) => {
    for (const secret of secrets) if (secret) text = text.replaceAll(secret, '<已隐藏>')
    return text
  }
  const process = processes.at(processes.at(-1)?.stage === 'cleanup' ? -2 : -1)
  const recorded: Record<string, any> = { ...valueResult, timings_ms: timings, ...(image ? { image } : {}),
    ...(process ? { process_stage: process.stage, exit_code: process.code, process_signal: process.signal } : {}),
    evidence: { ...valueResult.evidence, path: evidenceRoot, files: [...new Set([...(valueResult.evidence?.files ?? []), 'process.json', 'host-result.json'])] } }
  if (typeof valueResult.error?.message === 'string') recorded.error = { ...valueResult.error, message: redact(valueResult.error.message) }
  const diagnostics = processes.map(({ stage, code, signal, stderr, error, stdout }) => ({
    stage, exit_code: code, signal, stderr: redact(stderr).slice(0, 4000),
    ...(error ? { error: redact(error).slice(0, 500) } : {}), stdout_bytes: Buffer.byteLength(stdout),
  }))
  await writeFile(join(evidenceRoot, 'process.json'), JSON.stringify({ image, processes: diagnostics }, null, 2), { mode: 0o600 })
  await writeFile(join(evidenceRoot, 'host-result.json'), JSON.stringify(recorded, null, 2), { mode: 0o600 })
  return recorded
}

function readDriverReceipt(result: ProcessResult, stage: string): Record<string, any> {
  const line = result.stdout.trim().split('\n').filter(Boolean).at(-1)
  if (!line) {
    const missing = /(?:No such image|No such object|image[^\n]*not found)/i.test(result.stderr)
    throw new BrowserFailure(missing ? 'image_missing' : stage, missing ? 'browser_image_missing' : 'browser_startup',
      missing ? '已验证镜像在启动前从本机移除；不会自动拉取镜像' : '浏览器容器未返回检查结果；请查看进程证据')
  }
  let value: Record<string, any>
  try { value = JSON.parse(line) } catch { throw new BrowserFailure(stage, 'browser_startup', '浏览器驱动返回了无法解析的检查结果') }
  if (!value || typeof value !== 'object' || typeof value.ok !== 'boolean') throw new BrowserFailure(stage, 'browser_startup', '浏览器驱动返回格式无效')
  if (value.ok && (result.code !== 0 || result.error)) throw new BrowserFailure(stage, 'browser_startup', '浏览器驱动返回成功，但进程未正常退出；请查看进程证据')
  if (!value.ok && value.stage === 'input' && /browserType\.launch|chromium\.launch/i.test(value.error?.message ?? '')) {
    return { ...value, stage, error: { ...value.error, code: 'browser_startup' } }
  }
  return value
}

async function readBrowserScreenshot(receipt: Record<string, any>, evidenceRoot: string, signal: AbortSignal) {
  if (!receipt.ok || !receipt.screenshot_file) return
  if (receipt.screenshot_file !== 'screenshot.png') throw new BrowserFailure('screenshot', 'browser_screenshot', '浏览器驱动返回了无效的截图路径')
  const path = join(evidenceRoot, receipt.screenshot_file)
  return { path, bytes: await readFile(path, { signal }) }
}

function browserFailure(error: unknown, stage: string, input: BrowserInspectInput, cancelled: boolean, timedOut: boolean) {
  if (cancelled) return new BrowserFailure(stage, 'browser_cancelled', '页面核验已取消')
  if (timedOut) return new BrowserFailure(stage, 'browser_deadline', `页面核验已达到 ${input.timeout_ms} 毫秒总时限，请按阶段查看证据`)
  return error instanceof BrowserFailure ? error : new BrowserFailure(stage, `browser_${stage}`, error instanceof Error ? error.message : String(error))
}

async function cleanupBrowser(containerName: string, processes: ProcessEvidence[]) {
  const cleanup = await runProcess('docker', ['rm', '-f', containerName], AbortSignal.timeout(5000))
  processes.push({ stage: 'cleanup', ...cleanup })
  return cleanup.code === 0 ? 'removed' : /No such container/i.test(cleanup.stderr) ? 'already_removed' : 'unknown'
}

function browserAttemptOutcome(stage: string, result: ProcessResult | undefined, signal: AbortSignal, deadline: AbortSignal, deadlineAt: number) {
  const watchdog = result?.code === 124 && result.stderr.includes('hep-browser-deadline\n')
  const timedOut = deadline.aborted || Date.now() >= deadlineAt || watchdog
  const driverStage = stage === 'browser_startup'
    ? Array.from((result?.stderr ?? '').matchAll(/^hep-browser-stage: (navigation|action|screenshot|evidence)$/gm)).at(-1)?.[1]
    : undefined
  return { timedOut, phase: driverStage ?? stage, interrupted: signal.aborted || timedOut || Boolean(result?.signal) || !result }
}

export function createBrowserInspector(root: string, platform: ConnectionRpcHandler): BrowserInspector {
  return async (value, signal, peer) => {
    const input = parseBrowserInput(value)
    signal.throwIfAborted()
    const deadlineAt = Date.now() + input.timeout_ms
    const deadline = AbortSignal.timeout(input.timeout_ms)
    const attempt = AbortSignal.any([signal, deadline])
    const checkDeadline = () => {
      attempt.throwIfAborted()
      if (Date.now() >= deadlineAt) throw new Error('页面核验已达到总时限')
    }
    const id = randomUUID()
    const containerName = `hep-browser-${id}`
    const evidenceRoot = workspaceLocalPath(root, 'browser-inspections', id)
    let stage = 'target_resolution'
    let stageStarted = performance.now()
    const timings: Record<string, number> = {}
    const nextStage = (next: string) => {
      const now = performance.now()
      timings[stage === 'browser_startup' ? 'browser_driver' : stage] = Math.round(now - stageStarted)
      stage = next
      stageStarted = now
    }
    await mkdir(evidenceRoot, { recursive: true, mode: 0o700 })
    const processes: ProcessEvidence[] = []
    let image: BrowserImage | undefined, authCookie: BrowserGrant | undefined
    let driverDispatched = false
    let driverResult: ProcessResult | undefined
    const filled = input.actions.filter(item => item.action === 'fill').map(item => item.value)
    const save = (receipt: Record<string, any>) =>
      saveBrowserEvidence(receipt, evidenceRoot, timings, processes, image, [authCookie?.value, ...filled])
    try {
      checkDeadline()
      const target = await resolveBrowserTarget(root, input, platform, attempt, peer)
      nextStage('image_verification')
      image = await imageRef(attempt, processes)
      nextStage('authentication')
      authCookie = input.target.kind === 'platform' ? platformAuthCookie(peer, target, attempt) : undefined
      const payload = { ...input, target_url: target, evidence_root: '/work/evidence', ...(authCookie ? { auth_cookie: { name: authCookie.name, value: authCookie.value, url: authCookie.url } } : {}) }
      const args = driverCommand(image.id, evidenceRoot, containerName, deadlineAt)
      checkDeadline()
      nextStage('browser_startup')
      driverDispatched = true
      const result = await runProcess('docker', args, attempt, JSON.stringify(payload))
      driverResult = result
      processes.push({ stage, ...result })
      checkDeadline()
      const valueResult = readDriverReceipt(result, stage)
      nextStage('screenshot')
      const captured = await readBrowserScreenshot(valueResult, evidenceRoot, attempt)
      checkDeadline()
      nextStage('completed')
      const saved = await save(valueResult)
      return captured ? { ...saved, _screenshot: captured } : saved
    } catch (error) {
      const { timedOut, phase, interrupted: interruptedDriver } = browserAttemptOutcome(stage, driverResult, signal, deadline, deadlineAt)
      nextStage('failed')
      const failure = browserFailure(error, phase, input, signal.aborted, timedOut)
      const interrupted = driverDispatched && interruptedDriver
      const cleanupStatus = interrupted && phase !== 'completed' ? await cleanupBrowser(containerName, processes) : undefined
      const outcomeUnknown = interrupted && input.actions.some(item => item.action !== 'wait_for')
      const result = await save({ ok: false, stage: failure.stage, error: { code: failure.code, message: failure.message },
        ...(cleanupStatus ? { cleanup_status: cleanupStatus } : {}),
        ...(outcomeUnknown ? { action_outcome: 'unknown', next_step: '先只读核对页面和业务状态，再决定是否重新执行动作。' } : {}) })
      signal.throwIfAborted()
      return result
    } finally {
      await authCookie?.revoke()
    }
  }
}
