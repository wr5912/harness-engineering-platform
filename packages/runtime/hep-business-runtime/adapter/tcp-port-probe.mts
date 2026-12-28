import { createServer } from 'node:net'

export function tcpPortAvailable(port: number, host: '0.0.0.0' | '127.0.0.1') {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('--port 必须是合法 TCP 端口')
  const server = createServer()
  return new Promise<boolean>((resolve, reject) => {
    server.once('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'EADDRINUSE') resolve(false)
      else reject(error)
    })
    server.listen({ port, host, exclusive: true }, () => server.close(error => error ? reject(error) : resolve(true)))
  })
}
