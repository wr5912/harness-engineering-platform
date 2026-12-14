import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { connect, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { checkListenPort, isListenIPv4 } from '@harness-engineering-platform/hep-context/listen-address'

const host = '127.0.0.1'
const entry = fileURLToPath(import.meta.resolve('@harness-engineering-platform/hep-context/listen-address'))

test('IPv4 监听语法接受通配和回环，拒绝组播、广播与地址歧义', () => {
  for (const address of ['0.0.0.0', '127.0.0.1', '192.168.10.1', '240.0.0.1']) assert.equal(isListenIPv4(address), true)
  for (const address of ['::1', 'localhost', '010.0.0.1', '224.0.0.1', '239.1.1.1', '255.255.255.255', 2130706433]) {
    assert.equal(isListenIPv4(address), false)
  }
})

test('默认 IPv4 从固定路由查询读取，不合格结果保留启动诊断', t => {
  const directory = mkdtempSync(join(tmpdir(), 'hep-listen-route-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  writeFileSync(join(directory, 'ip'),
    '#!/bin/sh\n[ "$*" = "-j -4 route get 1.1.1.1" ] || exit 15\nprintf "%s\\n" "$FAKE_ROUTE"\n', { mode: 0o700 })
  const invoke = FAKE_ROUTE => spawnSync(process.execPath, [entry, 'default'], {
    env: { PATH: directory, FAKE_ROUTE }, encoding: 'utf8',
  })
  const route = invoke('[{"prefsrc":"127.0.0.2"}]')
  assert.equal(route.status, 0, route.stderr)
  assert.equal(route.stdout.trim(), '127.0.0.2')
  for (const input of ['[]', '{', '[{}]', '[{"prefsrc":"0.0.0.0"}]', '[{"prefsrc":"224.0.0.1"}]']) {
    const failure = invoke(input)
    assert.equal(failure.status, 78)
    assert.match(failure.stderr, /请通过 --host 指定监听地址/)
  }
})

test('端口探测拒绝已有占用，及时关闭监听并允许 TIME_WAIT 端口复用', async t => {
  const server = createServer(socket => socket.end())
  t.after(() => { if (server.listening) server.close() })
  server.listen({ host, port: 0 })
  await once(server, 'listening')
  const { port } = server.address()
  await assert.rejects(checkListenPort(host, port), new RegExp(`平台端口不可用：${host}:${port}`))
  await assert.rejects(checkListenPort('0.0.0.0', port), /平台端口不可用/)

  const client = connect({ host, port })
  await once(client, 'close')
  const closed = once(server, 'close')
  server.close()
  await closed
  if (process.platform === 'linux') {
    const listeningPort = '0100007F:' + port.toString(16).toUpperCase().padStart(4, '0')
    const rows = readFileSync('/proc/net/tcp', 'utf8').trim().split('\n').map(row => row.trim().split(/\s+/))
    assert.ok(rows.some(row => row[1] === listeningPort && row[3] === '06'))
  }
  await checkListenPort(host, port)
  await checkListenPort(host, port)
})
