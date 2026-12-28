import { readFileSync } from 'node:fs'
import { Agent, get } from 'node:http'
import { fileURLToPath } from 'node:url'

const loadExpectation = '/opt/harness-asset-load/expected.json'
const loadReceipt = '/tmp/hep-asset-load.json'

type LoadIdentity = { nonce: string; source_id: string; digest: string; preset_id: string }
type LoadReceipt = LoadIdentity & { ok: boolean; pid: number; loaded_at: string }
type BusinessBoundary = { header: string; version: string }

/** 匹配本次启动且仍在运行的 DSH 进程，避免把旧回执或只有监听端口视为就绪。 */
export function instanceLoadIsReady(expected: LoadIdentity | undefined, receipt: LoadReceipt | undefined) {
  if (receipt?.ok !== true || !expected || !/^[a-f0-9]{32}$/.test(expected.nonce)
    || !Number.isInteger(receipt.pid) || receipt.pid <= 1 || !receipt.loaded_at
    || !(['nonce', 'source_id', 'digest', 'preset_id'] as const).every(key => receipt[key] === expected[key])) return false
  try {
    process.kill(receipt.pid, 0)
    return true
  } catch { return false }
}

export function instanceWebResponds(port: number, path: string, boundary?: BusinessBoundary, timeout = 2500) {
  const agent = new Agent()
  return new Promise<boolean>(resolve => {
    const request = get({ hostname: '127.0.0.1', port, path, timeout, agent }, response => {
      response.resume()
      const status = response.statusCode ?? 0
      resolve(boundary ? status === 403 && response.headers[boundary.header] === boundary.version
        : status >= 200 && status < 400)
    })
    request.on('timeout', () => request.destroy())
    request.on('error', () => resolve(false))
  }).finally(() => agent.destroy())
}

async function ready() {
  try {
    const [port, path, header, version] = process.argv.slice(2)
    if (!instanceLoadIsReady(JSON.parse(readFileSync(loadExpectation, 'utf8')),
      JSON.parse(readFileSync(loadReceipt, 'utf8')))) return false
    return await instanceWebResponds(Number(port), path, header && version ? { header, version } : undefined)
  } catch { return false }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = await ready() ? 0 : 1
