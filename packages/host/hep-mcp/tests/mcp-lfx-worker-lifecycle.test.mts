import assert from 'node:assert/strict'
import type { ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { createLfxWorker } from '../src/lfx-worker.ts'

type Worker = Awaited<ReturnType<ReturnType<typeof createLfxWorker>['ensure']>>

const healthWorker = `
import json
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

class Health(BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200 if self.path == '/health' else 404)
        self.send_header('Content-Length', '0')
        self.end_headers()

    def log_message(self, *args):
        pass

with HTTPServer(('127.0.0.1', 0), Health) as server:
    server.timeout = 0.05
    print(json.dumps({'port': server.server_port}), flush=True)
    script = Path(__file__)
    while script.is_file() and not script.with_suffix('.stop').exists():
        server.handle_request()
`

function running(child: ChildProcess): boolean {
  return child.exitCode === null && child.signalCode === null
}

async function waitForExit(child: ChildProcess) {
  if (!running(child)) return [child.exitCode, child.signalCode]
  child.ref()
  return once(child, 'exit', { signal: AbortSignal.timeout(5000) })
}

async function fixture(t: TestContext) {
  const python = process.env.HEP_LFX_PYTHON
  assert.ok(python, '请通过统一环境入口准备锁定的 LFX Python')
  const root = await mkdtemp(join(tmpdir(), 'hep-lfx-worker-lifecycle-'))
  const children = new Set<ChildProcess>()
  const stopFiles: string[] = []
  t.after(async () => {
    try {
      await Promise.all(stopFiles.map(file => writeFile(file, '')))
      await Promise.all([...children].map(async child => {
        if (!running(child)) return
        const exited = waitForExit(child)
        child.kill()
        await exited
      }))
    } finally { await rm(root, { recursive: true }) }
  })
  return {
    python,
    async launchFile(name: string, source = healthWorker) {
      const entry = join(root, name + '.py'), stop = join(root, name + '.stop')
      await writeFile(entry, source)
      stopFiles.push(stop)
      return { entry, stop }
    },
    async track(result: Promise<Worker>) {
      const worker = await result
      children.add(worker.process)
      assert.ok(worker.process.pid)
      assert.match(worker.url, /^http:\/\/127\.0\.0\.1:\d+$/)
      return worker
    },
  }
}

test('并发启动复用 Worker，正常退出和 SIGTERM 都释放父进程监听器', { timeout: 15_000 }, async t => {
  const run = await fixture(t)
  const firstEntry = await run.launchFile('first')
  const secondEntry = await run.launchFile('second')
  let selected = firstEntry.entry
  const { ensure } = createLfxWorker(() => ({ python: run.python, entry: selected }))
  const listeners = process.listeners('exit')
  const [first, ...concurrent] = await Promise.all([ensure(), ensure(), ensure()].map(run.track))
  for (const peer of concurrent) {
    assert.equal(first.process, peer.process)
    assert.equal(first.url, peer.url)
  }
  assert.equal(process.listenerCount('exit'), listeners.length + 1)
  assert.equal((await ensure()).process, first.process)
  assert.equal(process.listenerCount('exit'), listeners.length + 1)

  const gracefulExit = waitForExit(first.process)
  await writeFile(firstEntry.stop, '')
  assert.deepEqual(await gracefulExit, [0, null])
  assert.deepEqual(process.listeners('exit'), listeners)

  selected = secondEntry.entry
  const second = await run.track(ensure())
  assert.notEqual(second.process.pid, first.process.pid)
  assert.equal(process.listenerCount('exit'), listeners.length + 1)
  const signalExit = waitForExit(second.process)
  assert.equal(second.process.kill('SIGTERM'), true)
  assert.deepEqual(await signalExit, [null, 'SIGTERM'])
  assert.deepEqual(process.listeners('exit'), listeners)

  const third = await run.track(ensure())
  assert.notEqual(third.process.pid, second.process.pid)
  assert.equal(process.listenerCount('exit'), listeners.length + 1)
  const finalExit = waitForExit(third.process)
  await writeFile(secondEntry.stop, '')
  assert.deepEqual(await finalExit, [0, null])
  assert.deepEqual(process.listeners('exit'), listeners)
})

test('解释器启动错误或 Worker 提前退出均清理监听器并可重试', { timeout: 15_000 }, async t => {
  const run = await fixture(t)
  const failed = await run.launchFile('failed', 'raise SystemExit(23)\n')
  const healthy = await run.launchFile('healthy')
  let python = failed.entry + '.missing'
  let selected = failed.entry
  const { ensure } = createLfxWorker(() => ({ python, entry: selected }))
  const listeners = process.listeners('exit')
  await assert.rejects(ensure(), { code: 'ENOENT' })
  assert.deepEqual(process.listeners('exit'), listeners)

  python = run.python
  await assert.rejects(ensure(), /LFX.*退出/)
  assert.deepEqual(process.listeners('exit'), listeners)

  selected = healthy.entry
  const recovered = await run.track(ensure())
  assert.equal((await ensure()).process, recovered.process)
  assert.equal(process.listenerCount('exit'), listeners.length + 1)
  const recoveredExit = waitForExit(recovered.process)
  await writeFile(healthy.stop, '')
  assert.deepEqual(await recoveredExit, [0, null])
  assert.deepEqual(process.listeners('exit'), listeners)
})
