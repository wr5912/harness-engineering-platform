import assert from 'node:assert/strict'
import { once } from 'node:events'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { publicFixture } from './fixtures/managed-public-up.mjs'

async function availablePort() {
  const server = createServer().listen({ host: '127.0.0.1', port: 0, exclusive: true })
  await once(server, 'listening')
  const { port } = server.address()
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  return port
}

for (const stopped of [false, true]) {
  test(`公开 up 的 Compose 预检失败保留${stopped ? '已有停止实例' : '尚未创建的实例'}状态`, async t => {
    const fixture = publicFixture(t, { apply: true }), port = await availablePort()
    const args = ['--port', String(port)]
    const directory = dirname(fixture.instance), session = join(directory, 'dsh-home/session.jsonl')
    fixture.setEnvironment('fixed-preflight-fixture')
    if (stopped) {
      const initial = fixture.call(...args)
      assert.equal(initial.status, 0, initial.stderr)
      assert.equal(JSON.parse(initial.stdout).dsh_running, true)
      const registration = JSON.parse(readFileSync(fixture.instance, 'utf8'))
      fixture.json(fixture.instance, { ...registration, status: 'stopped' })
      fixture.file(session, '固定会话应保留\n')
      rmSync(join(fixture.root, 'running'))
    }
    const registration = stopped ? readFileSync(fixture.instance) : undefined
    const unrelated = readFileSync(fixture.existing)
    const offset = fixture.dockerCalls().length
    fixture.setConfiguration('reject')

    const result = fixture.call(...args)

    assert.equal(result.status, 1, result.stderr)
    assert.equal(result.stdout, '')
    assert.match(result.stderr, /fixture Compose config refused/)
    const calls = fixture.dockerCalls().slice(offset)
    const preflight = calls.findIndex(args => args[0] === 'compose' && args.includes('config') && args.includes('--quiet'))
    assert.ok(preflight >= 0, JSON.stringify(calls))
    assert.equal(calls.filter(([command]) => command === 'compose').length, 1)
    assert.ok(calls.slice(0, preflight).some(([command, action]) => command === 'image' && action === 'inspect'))
    assert.deepEqual(readFileSync(fixture.existing), unrelated)
    if (stopped) {
      assert.deepEqual(readFileSync(fixture.instance), registration)
      assert.equal(readFileSync(session, 'utf8'), '固定会话应保留\n')
    } else {
      assert.equal(existsSync(directory), false)
    }
  })
}
