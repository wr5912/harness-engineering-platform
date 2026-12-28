import { spawnSync } from 'node:child_process'
import { createServer, isIPv4 } from 'node:net'

const invalidHost = '监听地址必须是 IPv4 地址，例如 0.0.0.0、192.168.1.10 或 127.0.0.1。'

export function isListenIPv4(value: unknown): value is string {
  if (typeof value !== 'string' || !isIPv4(value) || value === '255.255.255.255') return false
  const first = Number(value.split('.')[0])
  return first < 224 || first >= 240
}

export function routeSourceIPv4(): string | undefined {
  const route = spawnSync('ip', ['-j', '-4', 'route', 'get', '1.1.1.1'], {
    encoding: 'utf8', timeout: 5000, killSignal: 'SIGKILL',
  })
  if (route.status !== 0) return
  try {
    const rows = JSON.parse(route.stdout)
    const source = Array.isArray(rows) ? rows[0]?.prefsrc : undefined
    if (typeof source === 'string' && isIPv4(source)) return source
  } catch { return undefined }
}

export function defaultListenIPv4() {
  const address = routeSourceIPv4()
  if (!isListenIPv4(address) || address === '0.0.0.0') {
    throw new Error('无法确定本机局域网 IPv4；请通过 --host 指定监听地址。')
  }
  return address
}

export async function checkListenPort(host: string, port: number): Promise<void> {
  if (!isListenIPv4(host)) throw new Error(invalidHost)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('端口必须是 1 至 65535 的整数。')
  try {
    await new Promise<void>((resolve, reject) => {
      const listener = createServer(socket => socket.destroy())
      listener.once('error', reject)
      listener.listen({ host, port, exclusive: true }, () => {
        listener.close(error => error ? reject(error) : resolve())
      })
    })
  } catch {
    throw new Error(`平台端口不可用：${host}:${port}；请停止占用进程或指定 --port。`)
  }
}

async function main([action, host, port]: string[]) {
  if (action === 'default') return defaultListenIPv4()
  if (action === 'host') {
    if (!isListenIPv4(host)) throw new Error(invalidHost)
    return host
  }
  if (action === 'probe') return checkListenPort(host, Number(port))
  throw new Error('使用 listen-address.ts default | host ADDRESS | probe ADDRESS PORT')
}

if (import.meta.main) {
  try {
    const result = await main(process.argv.slice(2))
    if (result !== undefined) process.stdout.write(result + '\n')
  } catch (error) {
    process.stderr.write((error instanceof Error ? error.message : String(error)) + '\n')
    process.exitCode = 78
  }
}
