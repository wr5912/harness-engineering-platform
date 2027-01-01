import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { installInstanceIoFixture } from './fixtures/managed-instance.mts'
import { acquireManagedInstanceLock } from './managed-instance-host-lock.mts'
import { tcpPortAvailable } from './tcp-port-probe.mts'

const imp = name => JSON.stringify(new URL(`./${name}.mts`, import.meta.url).href)

function setup(t) {
  const directory = mkdtempSync(join(tmpdir(), 'hep-managed-lock-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  return { directory, lock: join(directory, 'startup.lock') }
}

function worker(t, code, args, env = process.env) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', code, ...args], {
    env, stdio: ['pipe', 'pipe', 'pipe'], signal: AbortSignal.timeout(20_000),
  })
  const output = createInterface({ input: child.stdout })
  let details = ''
  child.stderr.setEncoding('utf8').on('data', value => { details += value })
  const closed = once(child, 'close').then(([status]) => { assert.equal(status, 0, details) })
  closed.catch(() => {})
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.stdin.end()
    await closed
  })
  const message = Promise.race([once(output, 'line').then(([line]) => JSON.parse(line)), closed.then(() => {
    throw new Error('持锁进程未返回就绪信息')
  })])
  return { child, message, closed }
}

async function adjacentPorts() {
  for (let attempt = 0; attempt < 15; attempt++) {
    const server = createServer().listen(0, '127.0.0.1')
    await once(server, 'listening')
    const { port } = server.address()
    await new Promise(resolve => server.close(resolve))
    if (port < 65535 && await tcpPortAvailable(port + 1, '0.0.0.0')) return port
  }
  throw new Error('无法找到相邻的测试端口')
}

test('不同数据根在同一宿主锁下选端口，直到本进程持有真实监听', async t => {
  const { directory, lock } = setup(t), port = await adjacentPorts(), bin = join(directory, 'bin')
  mkdirSync(bin)
  writeFileSync(join(bin, 'docker'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  const environment = { ...process.env, PATH: bin + ':' + process.env.PATH }
  const code = `
    import { once } from 'node:events'
    import { createServer } from 'node:net'
    import { setTimeout as delay } from 'node:timers/promises'
    import { acquireManagedInstanceLock } from ${imp('managed-instance-host-lock')}
    import { chooseManagedInstancePort } from ${imp('managed-instance-ports')}
    const [program, data, name, lock] = process.argv.slice(1)
    const release = await acquireManagedInstanceLock(10000, AbortSignal.timeout(12000), lock)
    let server
    try {
      const port = await chooseManagedInstancePort(program, data, name)
      await delay(150)
      server = createServer().listen(port, '0.0.0.0')
      await once(server, 'listening')
      console.log(JSON.stringify({ name, port: server.address().port }))
    } finally { release() }
    process.stdin.resume()
    await once(process.stdin, 'end')
    server.close()
  `
  const states = ['zz-test-lock-a', 'zz-test-lock-b'].map(name => {
    const program = join(directory, name, 'program'), data = join(directory, name, 'data')
    installInstanceIoFixture(program)
    mkdirSync(data, { recursive: true })
    writeFileSync(join(program, '.hep/state/config/hep-platform.env'), `HEP_INSTANCE_PG_ENABLED=false\nHEP_INSTANCE_PORT_RANGE=${port}-${port + 1}\n`)
    return worker(t, code, [program, data, name, lock], { ...environment, HARNESS_PLATFORM_SERVICE_ROOT: program })
  })
  const results = await Promise.all(states.map(state => state.message))
  assert.deepEqual(results.map(row => row.port).sort((a, b) => a - b), [port, port + 1])
  for (const { child } of states) child.stdin.end()
  await Promise.all(states.map(state => state.closed))
})

test('等待启动锁超时保持有界，锁持有进程退出后可取得原文件锁', async t => {
  const { lock } = setup(t)
  const holder = worker(t, `
    import { once } from 'node:events'
    import { acquireManagedInstanceLock } from ${imp('managed-instance-host-lock')}
    const release = await acquireManagedInstanceLock(5000, AbortSignal.timeout(10000), process.argv[1])
    console.log(JSON.stringify({ locked: true }))
    process.stdin.resume()
    await once(process.stdin, 'end')
    release()
  `, [lock])
  assert.deepEqual(await holder.message, { locked: true })
  const started = performance.now()
  await assert.rejects(acquireManagedInstanceLock(50, AbortSignal.timeout(5000), lock), /等待其它实例完成启动超时/)
  assert.ok(performance.now() - started < 1000)
  holder.child.stdin.end()
  await holder.closed
  const release = await acquireManagedInstanceLock(50, AbortSignal.timeout(5000), lock)
  release()
})
