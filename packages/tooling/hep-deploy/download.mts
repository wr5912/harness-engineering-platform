import { randomUUID } from 'node:crypto'
import { closeSync, openSync, realpathSync, renameSync, rmSync } from 'node:fs'
import { dirname, resolve, sep } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import { agentCommand } from './agent/process.mts'

/** 只下载 GET 资源；兼容系统 curl，完整传输后才发布文件，摘要仍由资源声明核对。 */
export async function downloadFile(url: string, target: string, options: { signal?: AbortSignal; command?: typeof agentCommand } = {}): Promise<void> {
  const command = options.command ?? agentCommand
  const destination = resolve(target)
  const directory = dirname(destination)
  if (!directory.split(sep).includes('.tmp') || realpathSync(directory) !== directory) {
    throw new Error('资源下载须使用已分配的实体 .tmp 目录')
  }
  const partial = `${destination}.${randomUUID()}.partial`
  try {
    for (let attempt = 1; attempt <= 3; attempt++) {
      options.signal?.throwIfAborted()
      rmSync(partial, { force: true })
      closeSync(openSync(partial, 'wx', 0o600))
      try {
        await command('curl', ['--fail', '--location', '--show-error', '--progress-bar', '--retry', '2',
          '--connect-timeout', '15', '--speed-limit', '1024', '--speed-time', '60', '--output', partial, url], { signal: options.signal })
        renameSync(partial, destination)
        return
      } catch (error) {
        options.signal?.throwIfAborted()
        // curl 自行重试 HTTP 临时状态和超时；补上 DNS、连接、截断与 TLS 传输错误。
        const code = (error as Error & { cause?: { exitCode?: number } }).cause?.exitCode
        if (!code || ![5, 6, 7, 18, 35, 52, 55, 56, 92].includes(code) || attempt === 3) throw error
        console.error(`hep: 资源下载遇到临时网络错误（curl ${code}），${attempt} 秒后重试（${attempt + 1}/3）`)
        await setTimeout(attempt * 1000, undefined, { signal: options.signal })
      }
    }
  } finally { rmSync(partial, { force: true }) }
}
