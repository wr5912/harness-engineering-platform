import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { parseBrowserInput, type BrowserInspectInput } from './browser-input.ts'
import type { ConnectionRpcHandler } from '@deepseek-ai/dsh-client-connection'
import { workspaceLocalPath } from '@harness-engineering-platform/hep-context/paths'
import { programRoot } from '@harness-engineering-platform/hep-context/workspace'
import { platformEntryUrl } from '@harness-engineering-platform/hep-mcp/platform-links'
import { navigationHash } from '@harness-engineering-platform/hep-web/navigation'

export { parseBrowserInput, type BrowserInspectInput } from './browser-input.ts'
export type BrowserInspector = (input: unknown, signal: AbortSignal) => Promise<Record<string, any>>

function targetUrl(root: string, input: BrowserInspectInput, instanceUrl?: string): string {
  if (input.target.kind === 'instance') {
    if (!instanceUrl) throw new Error('未取得已登记实例入口')
    return instanceUrl
  }
  return `${platformEntryUrl(root)}${navigationHash({ page: input.target.page })}`
}

export async function platformAuthCookie(root: string, target: string, signal: AbortSignal): Promise<{ name: string; value: string; url: string }> {
  let account: any
  try { account = JSON.parse(await readFile(workspaceLocalPath(root, 'credentials', 'admin.json'), { encoding: 'utf8', signal })) }
  catch {
    signal.throwIfAborted()
    throw new Error('无法读取平台账号配置，页面核验无法建立登录态')
  }
  if (typeof account?.username !== 'string' || !account.username.trim()
    || typeof account?.password !== 'string' || !account.password) throw new Error('平台账号配置无效，页面核验无法建立登录态')
  const base = new URL(target)
  base.hash = ''
  base.search = ''
  const response = await fetch(new URL('login', base), {
    method: 'POST', redirect: 'manual', headers: { origin: base.origin, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ username: account.username, password: account.password }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]),
  })
  await response.body?.cancel()
  if (response.status !== 303) throw new Error(`平台登录失败（HTTP ${response.status}），页面核验未建立登录态`)
  const raw = response.headers.getSetCookie().find(cookie => /^dsh-auth-[A-Za-z0-9_-]+=/.test(cookie) && !/Max-Age=0(?:;|$)/i.test(cookie)) ?? ''
  const pair = raw.split(';', 1)[0]
  const separator = pair.indexOf('=')
  if (separator < 1 || separator === pair.length - 1) throw new Error('平台登录未返回有效会话 Cookie')
  return { name: pair.slice(0, separator), value: pair.slice(separator + 1), url: base.origin }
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

export function createBrowserInspector(root: string, platform: ConnectionRpcHandler): BrowserInspector {
  return async (value, signal) => {
    const input = parseBrowserInput(value)
    signal.throwIfAborted()
    const deadlineAt = Date.now() + input.timeout_ms
    const deadline = AbortSignal.timeout(input.timeout_ms)
    const attempt = AbortSignal.any([signal, deadline])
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
    let image: BrowserImage | undefined, authCookie: Awaited<ReturnType<typeof platformAuthCookie>> | undefined
    let driverDispatched = false
    let driverResult: ProcessResult | undefined
    const redact = (text: string) => {
      for (const secret of [authCookie?.value, ...input.actions.filter(item => item.action === 'fill').map(item => item.value)]) {
        if (secret) text = text.replaceAll(secret, '<已隐藏>')
      }
      return text
    }
    const save = async (valueResult: Record<string, any>) => {
      const process = processes.at(processes.at(-1)?.stage === 'cleanup' ? -2 : -1)
      valueResult = { ...valueResult, timings_ms: timings, ...(image ? { image } : {}),
        ...(process ? { process_stage: process.stage, exit_code: process.code, process_signal: process.signal } : {}),
        evidence: { ...valueResult.evidence, path: evidenceRoot, files: [...new Set([...(valueResult.evidence?.files ?? []), 'process.json', 'host-result.json'])] } }
      if (typeof valueResult.error?.message === 'string') valueResult.error = { ...valueResult.error, message: redact(valueResult.error.message) }
      const diagnostics = processes.map(({ stage, code, signal, stderr, error, stdout }) => ({
        stage, exit_code: code, signal, stderr: redact(stderr).slice(0, 4000), ...(error ? { error: redact(error).slice(0, 500) } : {}), stdout_bytes: Buffer.byteLength(stdout),
      }))
      await writeFile(join(evidenceRoot, 'process.json'), JSON.stringify({ image, processes: diagnostics }, null, 2), { mode: 0o600 })
      await writeFile(join(evidenceRoot, 'host-result.json'), JSON.stringify(valueResult, null, 2), { mode: 0o600 })
      return valueResult
    }
    try {
      attempt.throwIfAborted()
      let instanceUrl: string | undefined
      if (input.target.kind === 'instance') {
        const receipt = await platform('instances/url', { name: input.target.name }, attempt, { principal: { kind: 'owner' } } as any)
        attempt.throwIfAborted()
        const returnedUrl = (receipt as any).value?.url
        if (!receipt.ok || typeof returnedUrl !== 'string') throw new Error(receipt.ok ? '已登记实例没有可浏览入口' : (receipt as any).error?.message ?? '无法读取已登记实例入口')
        instanceUrl = returnedUrl
      }
      const target = targetUrl(root, input, instanceUrl)
      nextStage('image_verification')
      image = await imageRef(attempt, processes)
      nextStage('authentication')
      authCookie = input.target.kind === 'platform' ? await platformAuthCookie(root, target, attempt) : undefined
      const payload = { ...input, target_url: target, evidence_root: '/work/evidence', ...(authCookie ? { auth_cookie: authCookie } : {}) }
      const args = driverCommand(image.id, evidenceRoot, containerName, deadlineAt)
      attempt.throwIfAborted()
      nextStage('browser_startup')
      driverDispatched = true
      const result = await runProcess('docker', args, attempt, JSON.stringify(payload))
      driverResult = result
      processes.push({ stage, ...result })
      attempt.throwIfAborted()
      const line = result.stdout.trim().split('\n').filter(Boolean).at(-1)
      if (!line) {
        const missing = /(?:No such image|No such object|image[^\n]*not found)/i.test(result.stderr)
        throw new BrowserFailure(missing ? 'image_missing' : stage, missing ? 'browser_image_missing' : 'browser_startup',
          missing ? '已验证镜像在启动前从本机移除；不会自动拉取镜像' : '浏览器容器未返回检查结果；请查看进程证据')
      }
      let valueResult: Record<string, any>
      try { valueResult = JSON.parse(line) } catch { throw new BrowserFailure(stage, 'browser_startup', '浏览器驱动返回了无法解析的检查结果') }
      if (!valueResult || typeof valueResult !== 'object' || typeof valueResult.ok !== 'boolean') throw new BrowserFailure(stage, 'browser_startup', '浏览器驱动返回格式无效')
      if (valueResult.ok && (result.code !== 0 || result.error)) throw new BrowserFailure(stage, 'browser_startup', '浏览器驱动返回成功，但进程未正常退出；请查看进程证据')
      if (!valueResult.ok && valueResult.stage === 'input' && /browserType\.launch|chromium\.launch/i.test(valueResult.error?.message ?? '')) {
        valueResult = { ...valueResult, stage, error: { ...valueResult.error, code: 'browser_startup' } }
      }
      nextStage('screenshot')
      let captured: { path: string; bytes: Buffer } | undefined
      if (valueResult.ok && valueResult.screenshot_file) {
        if (valueResult.screenshot_file !== 'screenshot.png') throw new BrowserFailure(stage, 'browser_screenshot', '浏览器驱动返回了无效的截图路径')
        const path = join(evidenceRoot, valueResult.screenshot_file)
        captured = { path, bytes: await readFile(path, { signal: attempt }) }
      }
      attempt.throwIfAborted()
      nextStage('completed')
      const saved = await save(valueResult)
      return captured ? { ...saved, _screenshot: captured } : saved
    } catch (error) {
      const watchdog = driverResult?.code === 124 && driverResult.stderr.includes('hep-browser-deadline\n')
      const timedOut = deadline.aborted || watchdog
      const driverStage = stage === 'browser_startup' ? Array.from((driverResult?.stderr ?? '').matchAll(/^hep-browser-stage: (navigation|action|screenshot|evidence)$/gm)).at(-1)?.[1] : undefined
      const phase = driverStage ?? stage
      nextStage('failed')
      const failure = signal.aborted ? new BrowserFailure(phase, 'browser_cancelled', '页面核验已取消')
        : timedOut ? new BrowserFailure(phase, 'browser_deadline', `页面核验已达到 ${input.timeout_ms} 毫秒总时限，请按阶段查看证据`)
        : error instanceof BrowserFailure ? error : new BrowserFailure(phase, `browser_${phase}`, error instanceof Error ? error.message : String(error))
      const interrupted = driverDispatched && (signal.aborted || timedOut || driverResult?.signal || !driverResult)
      let cleanupStatus: string | undefined
      if (interrupted && phase !== 'completed') {
        const cleanup = await runProcess('docker', ['rm', '-f', containerName], AbortSignal.timeout(5000))
        processes.push({ stage: 'cleanup', ...cleanup })
        cleanupStatus = cleanup.code === 0 ? 'removed' : /No such container/i.test(cleanup.stderr) ? 'already_removed' : 'unknown'
      }
      const outcomeUnknown = interrupted && input.actions.some(item => item.action !== 'wait_for')
      const result = await save({ ok: false, stage: failure.stage, error: { code: failure.code, message: failure.message },
        ...(cleanupStatus ? { cleanup_status: cleanupStatus } : {}),
        ...(outcomeUnknown ? { action_outcome: 'unknown', next_step: '先只读核对页面和业务状态，再决定是否重新执行动作。' } : {}) })
      signal.throwIfAborted()
      return result
    }
  }
}
