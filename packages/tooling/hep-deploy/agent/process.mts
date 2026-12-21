import { spawn } from 'node:child_process'
import { basename } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { createLogLineRedactor, redactText } from '../../../../packages/host/hep-context/contracts/redaction.ts'

function publicOutput(text: string, redact = redactText): string {
  return redact(text.replace(/((?:Proxy-)?Authorization["']?\s*[:=]\s*["']?Basic\s+)[^\s"'\\,&}]+/gi, '$1[REDACTED]'))
    .replace(/\b(?:github_pat_|gh[pousr]_)[A-Za-z0-9_]+/g, '[REDACTED]')
    .replace(/(https?:\/\/)[^\s/@]+(?::[^\s/@]*)?@/gi, '$1[REDACTED]@')
    .replace(/([?&](?:access_token|token|password|api[_-]?key)=)[^&\s]+/gi, '$1[REDACTED]')
}

/** 大文件命令不设固定时限；继承导出 Worker 进程组，取消等待子命令实际退出。 */
export async function agentCommand(command: string, args: string[], options: { signal?: AbortSignal; cwd?: string; env?: NodeJS.ProcessEnv; input?: string; capture?: boolean } = {}): Promise<string> {
  options.signal?.throwIfAborted()
  return await new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: options.cwd, env: options.env ?? process.env, stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = '', stderr = '', failed: Error | undefined, force: ReturnType<typeof setTimeout> | undefined
    const startedAt = Date.now()
    const captured = new StringDecoder('utf8')
    let lastVisibleAt = startedAt
    // 按完整 UTF-8 行脱敏，凭据跨 data chunk 时也不能提前输出半个值。
    const streamOutput = (remember?: (text: string) => void) => {
      const decoder = new StringDecoder('utf8')
      const redact = createLogLineRedactor()
      let pending = '', oversized = false
      const emit = (text: string) => {
        const safe = publicOutput(text, redact)
        if (!safe) return
        process.stderr.write(safe); remember?.(safe); lastVisibleAt = Date.now()
      }
      const write = (text: string) => {
        for (const fragment of text.split(/([\r\n]+)/)) {
          if (/^[\r\n]+$/.test(fragment)) {
            emit(oversized ? '[命令输出行过长，已省略]\n' : pending + fragment)
            pending = ''; oversized = false
          } else if (!oversized) {
            pending += fragment
            if (pending.length > 64 * 1024) { pending = ''; oversized = true }
          }
        }
      }
      return { data: (data: Buffer) => write(decoder.write(data)), end: () => {
        write(decoder.end())
        if (oversized) emit('[命令输出行过长，已省略]\n')
        else if (pending) emit(pending + '\n')
      } }
    }
    const visibleStderr = streamOutput(text => { stderr = (stderr + text).slice(-4000) })
    const visibleStdout = options.capture === false ? streamOutput() : undefined
    const heartbeat = setInterval(() => {
      if (Date.now() - lastVisibleAt >= 15_000) {
        process.stderr.write(`hep: ${basename(command)} 仍在执行（已用时 ${Math.floor((Date.now() - startedAt) / 1000)} 秒）\n`)
        lastVisibleAt = Date.now()
      }
    }, 15_000)
    heartbeat.unref()
    const abort = () => {
      child.kill('SIGTERM')
      force = setTimeout(() => { child.kill('SIGKILL') }, 2000)
      force.unref()
    }
    child.stdout.on('data', (data: Buffer) => {
      if (options.capture !== false) stdout = (stdout + captured.write(data)).slice(-16 * 1024 * 1024)
      else visibleStdout?.data(data)
    })
    child.stderr.on('data', (data: Buffer) => visibleStderr.data(data))
    child.once('error', error => { failed = error })
    child.once('close', code => {
      clearInterval(heartbeat)
      visibleStderr.end(); visibleStdout?.end()
      stdout += captured.end()
      if (force) clearTimeout(force)
      options.signal?.removeEventListener('abort', abort)
      if (options.signal?.aborted) reject(options.signal.reason ?? new Error('导出已取消'))
      else if (failed) reject(new Error(`${command} 无法执行：${publicOutput(failed.message)}`))
      else if (code !== 0) { const detail = (stderr.trim() || publicOutput(stdout.trim())).slice(-4000); reject(new Error(`${command} 执行失败（${code}）${detail ? `：${detail}` : ''}`, { cause: { exitCode: code } })) }
      else resolve(stdout)
    })
    child.stdin.on('error', () => {})
    child.stdin.end(options.input)
    options.signal?.addEventListener('abort', abort, { once: true })
    if (options.signal?.aborted) abort()
  })
}
