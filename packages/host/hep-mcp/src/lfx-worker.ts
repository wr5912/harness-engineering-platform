import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { Socket } from 'node:net'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { background } from '@harness-engineering-platform/hep-context/background'
import { programRoot } from '@harness-engineering-platform/hep-context/workspace'
import { lfxRuntimeDirectory } from '../contracts/lfx-runtime-layout.ts'
import { serverFetch } from './http.ts'

type Launch = { python: string; entry: string }
type Worker = { process: ChildProcess; url: string; key: string }

function running(child: ChildProcess) {
  return child.pid !== undefined && child.exitCode === null && child.signalCode === null && !child.killed
}

async function waitForHealth(url: string, startup: AbortSignal) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const signal = AbortSignal.any([startup, AbortSignal.timeout(1_000)])
    try {
      const response = await serverFetch(url + '/health', { signal })
      await response.body?.cancel()
      if (response.ok) return true
    } catch { startup.throwIfAborted() }
    await delay(50, undefined, { signal: startup })
  }
  return false
}

function startWorker(resolveLaunch: () => Launch, released: (child: ChildProcess) => void): Promise<Worker> {
  return new Promise((resolve, reject) => {
    const { python, entry } = resolveLaunch()
    const key = randomUUID()
    const child = spawn(python, ['-B', entry], { stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, PYTHONHOME: undefined, PYTHONPATH: undefined, PYTHONNOUSERSITE: '1', LANGFLOW_API_KEY: key,
        DO_NOT_TRACK: '1', LANGFLOW_DO_NOT_TRACK: 'true', HEP_LFX_COMPONENT_PROTOCOL: '1' } })
    const startup = new AbortController()
    const lines = createInterface({ input: child.stdout })
    const timer = setTimeout(() => fail(new Error('LFX 启动超时')), 60_000)
    let settled = false
    let checking = false
    child.stderr.resume()

    function settleStartup() {
      if (settled) return false
      settled = true
      clearTimeout(timer)
      return true
    }
    function stopAtHostExit() {
      if (running(child)) child.kill()
    }
    function fail(error: Error) {
      if (!settleStartup()) return
      startup.abort(error)
      stopAtHostExit()
      reject(error)
    }
    function releaseWorker() {
      child.off('exit', workerClosed)
      child.off('close', workerClosed)
      process.off('exit', stopAtHostExit)
      lines.close()
      released(child)
    }
    function workerClosed() {
      releaseWorker()
      fail(new Error('LFX 进程已退出'))
    }

    process.once('exit', stopAtHostExit)
    child.once('error', error => {
      if (child.pid === undefined) releaseWorker()
      fail(error)
    })
    child.once('exit', workerClosed)
    child.once('close', workerClosed)
    lines.on('line', line => {
      if (settled || checking) return
      let port: number
      try { port = JSON.parse(line)?.port } catch { return }
      if (!Number.isInteger(port) || port < 1 || port > 65_535) return
      checking = true
      const url = `http://127.0.0.1:${port}`
      background('核对 LFX Worker 就绪', async () => {
        if (!await waitForHealth(url, startup.signal)) { fail(new Error('LFX 尚未就绪')); return }
        if (!running(child)) { fail(new Error('LFX 进程已退出')); return }
        if (!settleStartup()) return
        lines.close()
        child.stdout.resume()
        child.unref()
        for (const stream of [child.stdout, child.stderr]) if (stream instanceof Socket) stream.unref()
        resolve({ process: child, url, key })
      }, { signal: startup.signal, onError(type) { fail(new Error(`LFX 就绪检查失败（${type}）`)) } })
    })
  })
}

export function createLfxWorker(resolveLaunch: () => Launch) {
  let active: Worker | undefined
  let starting: Promise<Worker> | undefined
  function ensure(): Promise<Worker> {
    if (active && running(active.process)) return Promise.resolve(active)
    if (starting) return starting
    starting = startWorker(resolveLaunch, child => {
      if (active?.process === child) active = undefined
    }).then(worker => { active = worker; return worker }).finally(() => { starting = undefined })
    return starting
  }
  return { ensure }
}

export const lfxWorker = createLfxWorker(() => {
  const python = process.env.HEP_LFX_PYTHON
  if (!python || !existsSync(python)) {
    throw new Error('LFX 运行环境未准备；请执行 ./packages/tooling/hep-deploy/platform-support/hep platform prepare，启动入口会统一加载 HEP_LFX_PYTHON')
  }
  return { python, entry: join(lfxRuntimeDirectory(programRoot()), 'server.py') }
})
