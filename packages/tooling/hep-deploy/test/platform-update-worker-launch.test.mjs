import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { systemdUserEnvironment } from '../platform-lifecycle.mts'

const env = systemdUserEnvironment()
const command = (tool, ...args) => spawnSync(tool, args, { env, encoding: 'utf8', timeout: 15_000 })
const systemctl = (...args) => command('systemctl', '--user', ...args)
const available = process.platform === 'linux' && systemctl('show-environment').status === 0

async function observe(read) {
  const expires = performance.now() + 10_000
  do {
    const result = read()
    if (result) return result
    await delay(25)
  } while (performance.now() < expires)
  throw new Error('等待隔离更新进程回执超时')
}

test('用户 systemd 终止 Web 服务进程组后，升级执行器仍在独立 scope 保存同一事务',
  { timeout: 30_000, skip: !available && '需要独立的 systemd 用户管理器' }, async t => {
    const work = mkdtempSync(join(tmpdir(), 'platform-update-lifetime-'))
    const id = randomUUID(), service = `hep-test-update-web-${id}.service`, scope = `hep-test-update-worker-${id}.scope`
    const site = join(work, 'web.mjs'), worker = join(work, 'worker.mjs')
    const ready = join(work, 'ready'), started = join(work, 'started'), stopped = join(work, 'stopped'), completed = join(work, 'completed')
    t.after(() => {
      systemctl('stop', service, scope)
      rmSync(work, { recursive: true, force: true })
    })
    writeFileSync(worker, `
      import { existsSync, readFileSync, writeFileSync } from 'node:fs'
      import { setTimeout as delay } from 'node:timers/promises'
      const scope = readFileSync('/proc/self/cgroup','utf8')
      writeFileSync(${JSON.stringify(started)}, JSON.stringify({ scope, id: ${JSON.stringify(id)} }))
      while (!existsSync(${JSON.stringify(stopped)})) await delay(20)
      writeFileSync(${JSON.stringify(completed)}, ${JSON.stringify(id)})
    `)
    writeFileSync(site, `
      import { once } from 'node:events'
      import { closeSync, openSync, readFileSync, writeFileSync } from 'node:fs'
      import { createServer } from 'node:http'
      import { startUpdateWorker } from ${JSON.stringify(new URL('../platform-update-worker-launch.mts', import.meta.url).href)}
      const server=createServer(async () => {
        const log = openSync(${JSON.stringify(join(work, 'worker.log'))}, 'a', 0o600)
        try { await startUpdateWorker([${JSON.stringify(worker)}], { cwd: ${JSON.stringify(work)}, log, env: process.env, scope: ${JSON.stringify(scope)} }) }
        finally { closeSync(log) }
      })
      await once(server.listen(0, '127.0.0.1'), 'listening')
      writeFileSync(${JSON.stringify(ready)}, JSON.stringify({ port: server.address().port, parent: readFileSync('/proc/self/cgroup', 'utf8') }))
    `)
    const launch = command('systemd-run', '--user', '--quiet', '--collect', '--unit', service,
      '--property=KillMode=control-group', '--', process.execPath, site)
    assert.equal(launch.status, 0, launch.stderr)
    const state = await observe(() => existsSync(ready) && JSON.parse(readFileSync(ready, 'utf8')))
    assert.ok(state.parent.endsWith(`/${service}\n`))
    const abort = new AbortController()
    const browser = fetch(`http://127.0.0.1:${state.port}/`, { signal: abort.signal }).catch(error => error)
    const projected = await observe(() => existsSync(started) && JSON.parse(readFileSync(started, 'utf8')))
    assert.equal(projected.id, id)
    assert.ok(projected.scope.endsWith(`/${scope}\n`))
    abort.abort()
    assert.equal((await browser).name, 'AbortError')
    const stop = systemctl('stop', service)
    assert.equal(stop.status, 0, stop.stderr)
    assert.equal(systemctl('is-active', service).status, 3)
    writeFileSync(stopped, id)
    assert.equal(await observe(() => existsSync(completed) && readFileSync(completed, 'utf8')), id)
  })
