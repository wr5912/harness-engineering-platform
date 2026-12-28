import { execFile } from 'node:child_process'
import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const execute = promisify(execFile)

export async function verifyBusinessCheckout(data: string, checkout: string) {
  const artifact = new URL('../../../host/hep-assets/lib/source.js', import.meta.url)
  if (!lstatSync(artifact, { throwIfNoEntry: false })?.isFile()) {
    const builder = fileURLToPath(new URL('../build/source-build.mts', import.meta.url))
    try { await execute(process.execPath, [builder, '--platform-only'], { timeout: 300_000, maxBuffer: 2 * 1024 * 1024 }) }
    catch { throw new Error('业务资产校验依赖未准备成功，请核对平台程序依赖和构建工具后重试') }
  }
  const { verifyBusinessCatalog, verifyBusinessImports } = await import('@harness-engineering-platform/hep-assets/source')
  verifyBusinessCatalog(data, checkout)
  if (lstatSync(join(data, 'workspace.json'), { throwIfNoEntry: false })) verifyBusinessImports(data, checkout)
}
