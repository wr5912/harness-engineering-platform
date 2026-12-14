import type {} from '@deepseek-ai/dsh-host-webserver'

declare module '@deepseek-ai/dsh-host-webserver' {
  interface WebServer {
    readonly basePath: string
    publicPath(path: string): string
  }
}
