import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createWorkspaceOperation } from '../../../host/hep-context/contracts/paths.ts'
import { downloadFile } from '../download.mts'
import { agentCommand } from '../agent/process.mts'

const curl = execFileSync('sh', ['-c', 'command -v curl'], { encoding: 'utf8' }).trim()
function fixture(t) {
  const workspace = mkdtempSync(join(tmpdir(), 'hep-download-'))
  t.after(() => rmSync(workspace, { recursive: true, force: true }))
  const root = createWorkspaceOperation(workspace, 'download-test')
  return { root, target: join(root, 'resource') }
}
async function serve(t, listener) {
  const server = createServer(listener)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.closeAllConnections(); server.close() })
  return `http://127.0.0.1:${server.address().port}`
}
const oldCurl = async (command, args, options) => {
  assert.equal(command, 'curl')
  assert.equal(args.includes('--retry-all-errors'), false, '系统 curl 7.68 不支持此参数')
  return agentCommand(curl, ['--noproxy', '127.0.0.1', ...args], options)
}

test('系统旧 curl 参数完成真实 HTTP 重定向与临时状态重试，文件完整后原子发布', async t => {
  const f = fixture(t), payload = Buffer.from('完整二进制资源\0\xff\x01'), previous = Buffer.from('原缓存')
  writeFileSync(f.target, previous)
  let requests = 0, receiving
  const started = new Promise(resolve => { receiving = resolve })
  const url = await serve(t, (request, response) => {
    if (request.url === '/redirect') { response.writeHead(302, { location: '/resource' }); response.end(); return }
    requests++
    if (requests === 1) { response.writeHead(503); response.end('temporary'); return }
    response.writeHead(200, { 'content-length': payload.length })
    response.write(payload.subarray(0, 4)); receiving()
    setTimeout(() => response.end(payload.subarray(4)), 60)
  })
  const operation = downloadFile(url + '/redirect', f.target, { command: oldCurl })
  await started
  assert.deepEqual(readFileSync(f.target), previous, '传输进行中不能覆盖已有缓存')
  await operation
  assert.equal(requests, 2)
  assert.deepEqual(readFileSync(f.target), payload)
  assert.deepEqual(readdirSync(f.root), ['resource'])
})

test('curl 截断或连接重置可恢复且有界重试，每次重建半文件，永久失败保留原退出码', async t => {
  const f = fixture(t)
  writeFileSync(f.target, 'original')
  let calls = 0
  const command = async (name, args) => {
    calls++
    assert.equal(name, 'curl')
    const partial = args[args.indexOf('--output') + 1]
    assert.equal(readFileSync(partial, 'utf8'), '', '不能复用损坏的上轮部分数据')
    writeFileSync(partial, 'partial-' + calls)
    assert.equal(readFileSync(f.target, 'utf8'), 'original')
    throw new Error('curl: (56) connection reset', { cause: { exitCode: 56 } })
  }
  await assert.rejects(downloadFile('https://example.invalid/file', f.target, { command }), error => error.cause?.exitCode === 56)
  assert.equal(calls, 3)
  assert.deepEqual(readdirSync(f.root), ['resource'])
  assert.equal(readFileSync(f.target, 'utf8'), 'original')
  let recovered = 0
  await downloadFile('https://example.invalid/file', f.target, { command: async (_name, args) => {
    const partial = args[args.indexOf('--output') + 1]
    writeFileSync(partial, ++recovered === 1 ? 'truncated' : 'complete')
    if (recovered === 1) throw new Error('curl: (18) partial file', { cause: { exitCode: 18 } })
    return ''
  } })
  assert.equal(recovered, 2)
  assert.equal(readFileSync(f.target, 'utf8'), 'complete')
  assert.deepEqual(readdirSync(f.root), ['resource'])
})

test('HTTP 认证失败不重试、不发布半包，保留已有缓存和真实 curl 退出码', async t => {
  const f = fixture(t); writeFileSync(f.target, 'original')
  let requests = 0
  const url = await serve(t, (_request, response) => { requests++; response.writeHead(401); response.end('unauthorized') })
  await assert.rejects(downloadFile(url, f.target, { command: oldCurl }), error => error.cause?.exitCode === 22)
  assert.equal(requests, 1)
  assert.equal(readFileSync(f.target, 'utf8'), 'original')
  assert.deepEqual(readdirSync(f.root), ['resource'])
})

test('DNS 与连接失败允许恢复，参数、认证和证书错误不进行外层重试', async t => {
  const f = fixture(t)
  await Promise.all([5, 6, 7].map(async code => {
    let calls = 0
    const target = join(f.root, 'recovered-' + code)
    await downloadFile('https://example.invalid/file', target, { command: async (_name, args) => {
      if (++calls === 1) throw new Error('temporary connection error', { cause: { exitCode: code } })
      writeFileSync(args[args.indexOf('--output') + 1], 'complete')
      return ''
    } })
    assert.equal(calls, 2)
    assert.equal(readFileSync(target, 'utf8'), 'complete')
  }))
  for (const code of [2, 22, 60]) {
    let calls = 0
    await assert.rejects(downloadFile('https://example.invalid/file', f.target, { command: async () => {
      calls++; throw new Error('permanent error', { cause: { exitCode: code } })
    } }), error => error.cause?.exitCode === code)
    assert.equal(calls, 1)
    assert.equal(existsSync(f.target), false)
  }
  assert.deepEqual(readdirSync(f.root).sort(), ['recovered-5', 'recovered-6', 'recovered-7'])
})

test('取消实际传输会停止 curl、清理半文件且不重试', async t => {
  const f = fixture(t), controller = new AbortController()
  let requests = 0, receiving
  const started = new Promise(resolve => { receiving = resolve })
  const url = await serve(t, (_request, response) => {
    requests++; response.writeHead(200, { 'content-length': 1_000_000 }); response.write('partial'); receiving()
  })
  const operation = downloadFile(url, f.target, { command: oldCurl, signal: controller.signal })
  await started; controller.abort()
  await assert.rejects(operation, error => error.name === 'AbortError')
  assert.equal(requests, 1)
  assert.equal(existsSync(f.target), false)
  assert.deepEqual(readdirSync(f.root), [])
})
