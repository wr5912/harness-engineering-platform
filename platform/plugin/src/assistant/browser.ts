import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { parseBrowserInput, type BrowserInspectInput } from './browser-input.ts'
import type { ConnectionRpcHandler } from '@deepseek-ai/dsh-client-connection'
import { platformEntryUrl } from '../business-control/group-link.ts'
import { navigationHash } from '../navigation.ts'
import { programRoot, workspaceLocalPath } from '../workspace.ts'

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
  try { account = JSON.parse(await readFile(workspaceLocalPath(root, 'credentials', 'admin.json'), 'utf8')) }
  catch { throw new Error('无法读取平台账号配置，页面核验无法建立登录态') }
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

async function imageRef(platform: ConnectionRpcHandler, signal: AbortSignal, processes: ProcessEvidence[]): Promise<BrowserImage> {
  const arch = process.arch === 'arm64' ? 'arm64' : 'amd64'
  const read = async (action: string, input: Record<string, unknown>) => {
    const receipt = await platform(`instances/runtime-images/${action}`, { ...input, arch }, signal, { principal: { kind: 'owner' } } as any)
    if (!receipt.ok) throw new BrowserFailure('image_verification', 'browser_image_verification', (receipt as any).error?.message ?? '无法读取 Runtime 镜像校验结果')
    return (receipt as any).value
  }
  let reference = process.env.DSH_IMAGE_TAG?.trim()
  let selection: BrowserImage['selection'] = 'environment'
  if (!reference) {
    const inventory = await read('list', {})
    selection = inventory?.selected == null ? 'expected' : 'selected'
    reference = selection === 'selected' ? inventory.selected.id : inventory?.expected?.tag
    if (typeof reference !== 'string' || !reference.trim()) throw new BrowserFailure('image_verification', 'browser_image_verification', `Runtime ${selection} 镜像身份无效`)
  }
  const result = await runProcess('docker', ['image', 'inspect', reference], signal, 30000)
  processes.push({ stage: 'image_inspect', ...result })
  signal.throwIfAborted()
  if (result.code !== 0 || result.error) {
    const missing = /(?:No such image|No such object|image[^\n]*not found)/i.test(result.stderr)
    throw new BrowserFailure(missing ? 'image_missing' : 'image_inspect', missing ? 'browser_image_missing' : 'browser_image_inspect',
      `${selection} 镜像 ${reference} ${missing ? '在本机不存在；不会自动准备或拉取镜像' : '无法在本机读取'}`)
  }
  let actual: any
  try { const values = JSON.parse(result.stdout); if (Array.isArray(values) && values.length === 1) actual = values[0] } catch { /* 下方统一报告元数据错误。 */ }
  if (!actual || !/^sha256:[a-f0-9]{64}$/.test(actual.Id ?? '')) throw new BrowserFailure('image_verification', 'browser_image_verification', '本机 Runtime 镜像没有有效的 immutable image ID')
  if (actual.Os !== 'linux' || actual.Architecture !== arch) throw new BrowserFailure('image_architecture', 'browser_image_architecture',
    `Runtime 镜像架构不符：需要 linux/${arch}，实际 ${actual.Os ?? '未知'}/${actual.Architecture ?? '未知'}`)
  // 按实际 ID 复用公开校验；历史标准镜像由已有 proof 合同验证，不强制匹配当前 expected。
  const checked = (await read('inspect', { image: actual.Id }))?.image
  if (checked?.id !== actual.Id || checked.standard !== true || !Array.isArray(checked.warnings) || checked.warnings.length) {
    throw new BrowserFailure('image_verification', 'browser_image_verification', `Runtime 镜像来源未通过验证：${checked?.warnings?.join('；') || '校验回执无效'}`)
  }
  return { id: actual.Id, reference, selection, arch, fingerprint: checked.fingerprint }
}

function runProcess(command: string, args: string[], signal: AbortSignal, timeout: number, input?: string): Promise<ProcessResult> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'], env: process.env, signal })
    let stdout = '', stderr = '', size = 0, error: string | undefined
    const collect = (part: 'stdout' | 'stderr') => (chunk: Buffer) => {
      size += chunk.byteLength
      if (size > 4 * 1024 * 1024) { error = '浏览器驱动输出超过限制'; child.kill('SIGKILL'); return }
      if (part === 'stdout') stdout += chunk.toString()
      else stderr += chunk.toString()
    }
    child.stdout?.on('data', collect('stdout'))
    child.stderr?.on('data', collect('stderr'))
    child.stdin?.on('error', () => { /* 提前退出产生的 EPIPE 由 close 退出码与输出说明。 */ })
    if (input !== undefined) child.stdin?.end(input)
    const timer = setTimeout(() => { error = '浏览器驱动超时'; child.kill('SIGKILL') }, timeout)
    child.once('error', failure => { error = failure.message })
    child.once('close', (code, childSignal) => {
      clearTimeout(timer)
      resolve({ code, signal: childSignal, stdout, stderr, ...(error ? { error } : {}) })
    })
  })
}

function driverCommand(image: string, evidenceRoot: string): string[] {
  const driver = join(programRoot(), 'runtime/adapters/dsh-container/dsh-browser-inspect.mjs')
  const containerDriver = '/opt/dsh/apps/web/dsh-browser-inspect.mjs'
  const bootstrap = `
    import { createRequire } from 'node:module';
    import { pathToFileURL } from 'node:url';
    import { access } from 'node:fs/promises';
    import { constants } from 'node:fs';
    const driver = ${JSON.stringify(containerDriver)};
    try {
      await import(pathToFileURL(createRequire(driver).resolve('playwright')).href);
      await access('/usr/bin/chromium', constants.X_OK);
      // 实际 launch 才是运行能力验证，不另做可能冷启动误超时的 --version 探测。
    } catch (error) {
      process.stdout.write(JSON.stringify({ ok: false, stage: 'browser_dependencies', error: {
        code: 'browser_dependencies', message: '浏览器依赖不可用：' + String(error.message).slice(0, 500)
      } }) + '\\n');
      process.exit(2);
    }
    await import(driver);
  `
  return [
    'run', '--pull=never', '--rm', '-i', '--network', 'host', '--read-only',
    '--tmpfs', '/tmp:rw,nosuid,nodev,size=256m', '--shm-size', '256m',
    '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges:true', '--env', 'HOME=/tmp',
    '--user', `${process.getuid?.() ?? 0}:${process.getgid?.() ?? 0}`,
    '--entrypoint', 'node',
    '--mount', `type=bind,src=${driver},dst=${containerDriver},readonly`,
    '--mount', 'type=bind,src=/usr/share/fonts,dst=/usr/local/share/fonts/host,readonly',
    '--mount', `type=bind,src=${evidenceRoot},dst=/work/evidence`,
    image, '--input-type=module', '-e', bootstrap,
  ]
}

export function createBrowserInspector(root: string, platform: ConnectionRpcHandler): BrowserInspector {
  return async (value, signal) => {
    const input = parseBrowserInput(value)
    signal.throwIfAborted()
    let instanceUrl: string | undefined
    if (input.target.kind === 'instance') {
      const receipt = await platform('instances/url', { name: input.target.name }, signal, { principal: { kind: 'owner' } } as any)
      const returnedUrl = (receipt as any).value?.url
      if (!receipt.ok || typeof returnedUrl !== 'string') throw new Error(receipt.ok ? '已登记实例没有可浏览入口' : (receipt as any).error?.message ?? '无法读取已登记实例入口')
      instanceUrl = returnedUrl
    }
    const target = targetUrl(root, input, instanceUrl)
    const evidenceRoot = workspaceLocalPath(root, 'browser-inspections', randomUUID())
    await mkdir(evidenceRoot, { recursive: true, mode: 0o700 })
    const processes: ProcessEvidence[] = []
    let image: BrowserImage | undefined, authCookie: Awaited<ReturnType<typeof platformAuthCookie>> | undefined
    let stage = 'image_verification'
    const redact = (text: string) => {
      for (const secret of [authCookie?.value, ...input.actions.filter(item => item.action === 'fill').map(item => item.value)]) {
        if (secret) text = text.replaceAll(secret, '<已隐藏>')
      }
      return text
    }
    const save = async (valueResult: Record<string, any>) => {
      const process = processes.at(-1)
      valueResult = { ...valueResult, ...(image ? { image } : {}),
        ...(process ? { process_stage: process.stage, exit_code: process.code, process_signal: process.signal } : {}),
        evidence: { ...valueResult.evidence, path: evidenceRoot, files: [...new Set([...(valueResult.evidence?.files ?? []), 'process.json', 'host-result.json'])] } }
      if (typeof valueResult.error?.message === 'string') valueResult.error = { ...valueResult.error, message: redact(valueResult.error.message) }
      // inspect stdout 可能含 Config.Env，驱动 stdin 含 Cookie/填写值；证据只保存必要进程诊断。
      const diagnostics = processes.map(({ stage, code, signal, stderr, error, stdout }) => ({
        stage, exit_code: code, signal, stderr: redact(stderr).slice(0, 4000), ...(error ? { error: redact(error).slice(0, 500) } : {}), stdout_bytes: Buffer.byteLength(stdout),
      }))
      await writeFile(join(evidenceRoot, 'process.json'), JSON.stringify({ image, processes: diagnostics }, null, 2), { mode: 0o600 })
      await writeFile(join(evidenceRoot, 'host-result.json'), JSON.stringify(valueResult, null, 2), { mode: 0o600 })
      return valueResult
    }
    try {
      image = await imageRef(platform, signal, processes)
      stage = 'authentication'
      authCookie = input.target.kind === 'platform' ? await platformAuthCookie(root, target, signal) : undefined
      const payload = { ...input, target_url: target, evidence_root: '/work/evidence', ...(authCookie ? { auth_cookie: authCookie } : {}) }
      stage = 'browser_startup'
      const result = await runProcess('docker', driverCommand(image.id, evidenceRoot), signal, input.timeout_ms + 30000, JSON.stringify(payload))
      processes.push({ stage, ...result })
      signal.throwIfAborted()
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
      stage = 'screenshot'
      let captured: { path: string; bytes: Buffer } | undefined
      if (valueResult.ok && valueResult.screenshot_file) {
        if (valueResult.screenshot_file !== 'screenshot.png') throw new BrowserFailure(stage, 'browser_screenshot', '浏览器驱动返回了无效的截图路径')
        const path = join(evidenceRoot, valueResult.screenshot_file)
        captured = { path, bytes: await readFile(path) }
      }
      const saved = await save(valueResult)
      return captured ? { ...saved, _screenshot: captured } : saved
    } catch (error) {
      const failure = error instanceof BrowserFailure ? error : new BrowserFailure(stage, `browser_${stage}`, error instanceof Error ? error.message : String(error))
      const result = await save({ ok: false, stage: failure.stage, error: { code: failure.code, message: redact(failure.message) } })
      signal.throwIfAborted()
      return result
    }
  }
}
