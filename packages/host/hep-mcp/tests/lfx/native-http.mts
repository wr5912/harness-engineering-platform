import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { request, type IncomingMessage } from 'node:http'
import { createInterface } from 'node:readline'
import type { TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'

export const lfxFixtureApiKey = 'lfx-loopback-fixture'

export function lfxFixtureEnvironment(): NodeJS.ProcessEnv {
  return { ...process.env, PYTHONHOME: undefined, PYTHONPATH: undefined, PYTHONNOUSERSITE: '1',
    PYTHONDONTWRITEBYTECODE: '1', LANGFLOW_API_KEY: lfxFixtureApiKey, DO_NOT_TRACK: '1', LANGFLOW_DO_NOT_TRACK: 'true' }
}

export async function lfxFixtureRequest(url: string, method = 'GET', headers: Record<string, string> = {}, body?: string) {
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    const call = request(url, { method, headers, signal: AbortSignal.timeout(5000) }, resolve)
    call.once('error', reject)
    call.end(body)
  })
  response.setEncoding('utf8')
  let text = ''
  for await (const chunk of response) text += chunk
  return { status: response.statusCode ?? 0, text }
}

export async function startLfxFixture(t: TestContext, { python, entry, protocol }: { python: string; entry: string; protocol?: '1' }) {
  const child = spawn(python, [entry], {
    env: { ...lfxFixtureEnvironment(), HEP_LFX_COMPONENT_PROTOCOL: protocol },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const closed = new Promise<void>(resolve => { child.once('close', () => resolve()) })
  const lines = createInterface({ input: child.stdout })
  let stderr = ''
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-6000) })
  t.after(async () => {
    lines.close()
    if (child.exitCode === null && child.signalCode === null) child.kill()
    await closed
  })
  const [line] = await Promise.race([
    once(lines, 'line', { signal: AbortSignal.timeout(10_000) }),
    once(child, 'error').then(([error]) => { throw error }),
    closed.then(() => { throw new Error('LFX Worker 未报告端口：' + stderr) }),
  ])
  const { port } = JSON.parse(line)
  assert.ok(Number.isInteger(port) && port > 0 && port <= 65_535)
  const url = 'http://127.0.0.1:' + port
  for (let attempt = 0; attempt < 100; attempt++) {
    if ((await lfxFixtureRequest(url + '/health').catch(() => undefined))?.status === 200) return url
    if (child.exitCode !== null || child.signalCode !== null) break
    await delay(50)
  }
  throw new Error('LFX Worker 未就绪：' + stderr)
}
