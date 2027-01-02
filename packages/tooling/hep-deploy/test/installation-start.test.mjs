import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { processBirth } from '../../../host/hep-context/contracts/platform-entry.ts'
import { workspaceLocalPath } from '../../../host/hep-context/contracts/paths.ts'
import { setEnvironment } from '../../../host/hep-context/contracts/environment.ts'
import { startInstalledPlatform } from '../installation-start.mts'

async function site(t, pid = process.pid) {
  const root = mkdtempSync(join(tmpdir(), 'hep-install-start-'))
  const prefix = join(root, 'program'), dataRoot = join(root, 'data'), trace = join(root, 'trace')
  const unit = join(root, 'unit')
  let requests = 0
  const server = createServer((request, response) => {
    assert.equal(request.url, '/hep/readyz')
    const ready = ++requests >= 2
    response.writeHead(ready ? 200 : 503, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ ready }))
  }).listen(0, '127.0.0.1')
  t.after(() => { server.close(); rmSync(root, { recursive: true, force: true }) })
  await once(server, 'listening')
  const port = server.address().port
  const state = workspaceLocalPath(dataRoot, 'platform-service', 'state.json')
  mkdirSync(dirname(state), { recursive: true })
  writeFileSync(state, JSON.stringify({ pid, birth: processBirth(pid), programRoot: prefix, dataRoot,
    phase: 'starting', host: '127.0.0.1', port, url: `http://127.0.0.1:${port}/hep/`, log: join(root, 'log') }))
  setEnvironment({ root: prefix, entries: ['HEP_PLATFORM_HOST=127.0.0.1', `HEP_PLATFORM_PORT=${port}`] })
  const launcher = join(prefix, 'packages/tooling/hep-deploy/platform-support/dsh-platform')
  mkdirSync(dirname(launcher), { recursive: true })
  writeFileSync(launcher, `#!${process.execPath}
const fs = require('node:fs'), args = process.argv.slice(2), log = ${JSON.stringify(trace)}, unit = ${JSON.stringify(unit)}
fs.appendFileSync(log, JSON.stringify(args) + '\\n')
if (args[0] === 'start') process.exit(args.includes('--ready-timeout-ms') && fs.readFileSync(log, 'utf8').trim().split('\\n').length === 1 ? 124 : 0)
if (args[1] === 'enable') {
  if (process.env.FIXTURE_UNIT_FAILURE) process.exit(1)
  fs.writeFileSync(unit, '')
  if (process.env.FIXTURE_STATE_LOST) fs.writeFileSync(${JSON.stringify(state)}, JSON.stringify({pid:0,phase:'stopped'}))
}
if (args[1] === 'status') console.log(JSON.stringify({ service:'hep-platform-fixture.service',
  unitOwned: fs.existsSync(unit), enabled: fs.existsSync(unit) ? 'enabled' : 'not-installed',
  linger: 'Linger=yes', dataRoot: ${JSON.stringify(dataRoot)}, programRoot: ${JSON.stringify(prefix)} }))
`, { mode: 0o700 })
  return { report: { prefix, dataRoot, warnings: [], autostart: 'skipped' }, commands: () => readFileSync(trace, 'utf8').trim().split('\n').map(JSON.parse) }
}

test('默认等待过后核对同一进程的就绪，自启动失败后可续做并回读', async t => {
  const { report, commands } = await site(t)
  await assert.rejects(startInstalledPlatform({}, report, { ...process.env, FIXTURE_UNIT_FAILURE: '1' }), /autostart enable 失败/)
  assert.equal(report.autostart, 'skipped')
  assert.deepEqual(commands().map(args => args.slice(0, 2)), [
    ['start', '--ready-timeout-ms'], ['start', '--ready-timeout-ms'], ['autostart', 'status'], ['autostart', 'enable'],
  ])
  await startInstalledPlatform({}, report, process.env)
  assert.equal(report.autostart, 'enabled')
  assert.equal(report.readiness.pid, process.pid)
  assert.equal(report.readiness.service, 'hep-platform-fixture.service')
  const count = commands().length
  await startInstalledPlatform({}, report, process.env)
  assert.deepEqual(commands().slice(count).map(args => args.slice(0, 2)), [['start', '--ready-timeout-ms'], ['autostart', 'status']])
})

test('自启动启用后丢失受管进程时不发布成功回执', async t => {
  const { report } = await site(t)
  await assert.rejects(startInstalledPlatform({}, report, { ...process.env, FIXTURE_STATE_LOST: '1' }), /受管平台进程已退出/)
  assert.equal(report.autostart, 'skipped')
  assert.equal(report.readiness, undefined)
})

test('其它进程的 HTTP 端口不能完成安装', async t => {
  const child = spawn('/bin/sleep', ['30'], { stdio: 'ignore' })
  t.after(() => { child.kill() })
  await once(child, 'spawn')
  const { report, commands } = await site(t, child.pid)
  await assert.rejects(startInstalledPlatform({}, report, process.env), /监听不属于当前平台进程/)
  assert.equal(report.autostart, 'skipped')
  assert.equal(commands().length, 1)
})
