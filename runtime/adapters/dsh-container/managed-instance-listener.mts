import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { platformServiceRoot } from '../../../packages/host/hep-context/contracts/paths.ts'
import { composeProcessEnvironment } from '../../../packages/host/hep-context/contracts/docker-process-environment.ts'
import { managedInstanceContainers } from './managed-instance-stop.mts'
import { observeSwitchedContainer, type SwitchTarget } from './managed-instance-switch-runtime.mts'
import { readManagedInstanceTarget } from './managed-instance-target.mts'

const docker = promisify(execFile)
const listenerProbe = String.raw`
const fs = require('node:fs')
const port = Number(process.argv[1])
const inodes = new Set()
for (const file of ['/proc/net/tcp', '/proc/net/tcp6']) {
  if (!fs.existsSync(file)) continue
  for (const row of fs.readFileSync(file, 'utf8').trim().split('\n').slice(1)) {
    const fields = row.trim().split(/\s+/)
    const [address, hexPort] = fields[1].split(':')
    if (fields[3] === '0A' && parseInt(hexPort, 16) === port &&
        ['00000000', '0100007F', '00000000000000000000000000000000'].includes(address)) inodes.add(fields[9])
  }
}
for (const pid of fs.readdirSync('/proc').filter(value => /^\d+$/.test(value))) {
  try {
    for (const fd of fs.readdirSync('/proc/' + pid + '/fd')) {
      try {
        const match = /^socket:\[(\d+)\]$/.exec(fs.readlinkSync('/proc/' + pid + '/fd/' + fd))
        if (match && inodes.has(match[1])) process.exit(0)
      } catch {}
    }
  } catch {}
}
process.exitCode = 1
`

async function ownsListener(id: string, port: number, signal: AbortSignal) {
  try {
    await docker('docker', ['exec', id, 'node', '-e', listenerProbe, String(port)],
      { timeout: 5_000, signal, env: composeProcessEnvironment() })
    return true
  } catch {
    signal.throwIfAborted()
    return false
  }
}

export async function waitForManagedInstanceListener(target: SwitchTarget, port: number, previous: string, signal: AbortSignal, timeout = 120_000) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('实例登记的端口无效')
  const deadline = AbortSignal.timeout(timeout)
  const probe = AbortSignal.any([signal, deadline])
  try {
    while (!probe.aborted) {
      const running = await observeSwitchedContainer(target, probe)
      if (!running?.running) break
      if (running.id === previous || running.image !== target.manifest.image_id) throw new Error('未核对到复启后的运行代次和原实例镜像')
      if (!await ownsListener(running.id, port, probe)) {
        await delay(250, undefined, { signal: probe })
        continue
      }
      const current = await observeSwitchedContainer(target, probe)
      if (current?.running && current.id === running.id && current.startedAt === running.startedAt && current.image === running.image) return current
      break
    }
  } catch (error) {
    signal.throwIfAborted()
    if (!deadline.aborted) throw error
  }
  throw new Error('复启后尚未核对到原实例监听，先查看状态和日志，不要重放')
}

export async function waitForManagedInstanceService(target: SwitchTarget, signal: AbortSignal, timeout = 20_000) {
  const deadline = performance.now() + timeout
  let containers = null as Awaited<ReturnType<typeof managedInstanceContainers>>
  for (;;) {
    const budget = Math.ceil(deadline - performance.now())
    if (budget <= 0) return containers
    containers = await managedInstanceContainers(target, signal, Math.min(5_000, budget))
    if (!containers || containers.some(item => item.service === 'dsh' && item.state === 'running')) return containers
    const remainder = Math.ceil(deadline - performance.now())
    if (remainder > 0) await delay(Math.min(1000, remainder), undefined, { signal })
  }
}

async function probeStartedInstance(request: { action: string; dataRoot: string; name: string; port?: number }) {
  const program = platformServiceRoot(resolve(import.meta.dirname, '../../..'))
  const signal = new AbortController().signal
  const target = readManagedInstanceTarget(program, request.dataRoot, request.name, signal)
  if (request.action === 'service') return waitForManagedInstanceService(target, signal)
  if (request.action === 'listener' && request.port !== undefined) {
    await waitForManagedInstanceListener(target, request.port, '', signal)
    return true
  }
  throw new Error('未知的实例启动就绪检查')
}

if (import.meta.main) {
  try { console.log(JSON.stringify(await probeStartedInstance(JSON.parse(readFileSync(0, 'utf8'))))) }
  catch { process.exitCode = 1 }
}
