import assert from 'node:assert/strict'
import { execFile, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { promisify } from 'node:util'
import { instanceLoadIsReady, instanceWebResponds } from './instance-healthcheck.mts'
import { standaloneCompose } from './standalone-compose.mts'
import { verifyActivatedEntries } from './standalone/plugin-observation.mts'
import { BUSINESS_TRANSPORT_HEADER, BUSINESS_TRANSPORT_VERSION } from '@harness-engineering-platform/hep-business-control/contract'

function observe(t, dockerOutput) {
  const root = mkdtempSync(join(tmpdir(), 'instance-observation-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const calls = join(root, 'calls.jsonl')
  writeFileSync(join(root, 'docker'), `#!${process.execPath}
const fs=require('node:fs'), args=process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(calls)},JSON.stringify(args)+'\\n');
${dockerOutput}
`, { mode: 0o755 })
  const result = spawnSync(process.execPath, [fileURLToPath(new URL('./instance-observation.mts', import.meta.url))], {
    encoding: 'utf8', env: { HOME: root, PATH: root, DOCKER_HOST: `unix://${join(root, 'blocked.sock')}` }, timeout: 15_000,
  })
  assert.equal(result.status, 0, result.stderr)
  return { value: JSON.parse(result.stdout), commands: readFileSync(calls, 'utf8').trim().split('\n').map(line => JSON.parse(line)) }
}

for (const mode of ['removed', 'truncated', 'unavailable']) test(`批量代次观察隔离 ${mode}，保留其他实例真实结果`, t => {
  const { value, commands } = observe(t, `
if(args[0]==='ps') for(const [ID,Name,Service] of [['good-id','good','dsh'],['gone-id','gone','dsh'],['build-id','builder','']]) console.log(JSON.stringify({ID,Name,Service,Project:'project-'+Name,State:'running'}));
else if(args[0]==='inspect') {
 if(${JSON.stringify(mode)}!=='unavailable') console.log(JSON.stringify({name:'/good',id:'good-id',started_at:'actual-generation',running:true}));
 if(${JSON.stringify(mode)}==='truncated') process.stdout.write('{"name":');
 console.error('No such object: gone-id');process.exitCode=1;
}
`)
  assert.equal(Object.keys(value.projects).length, 3)
  const inspected = commands.find(args => args[0] === 'inspect')
  assert.ok(inspected.includes('good-id') && inspected.includes('gone-id'))
  assert.ok(!inspected.includes('build-id'), '无关临时构建容器不参与业务装载代次观察')
  if (mode === 'unavailable') assert.equal(value.generations, null)
  else {
    assert.deepEqual(value.generations.good, { id: 'good-id', started_at: 'actual-generation', running: true })
    assert.equal(value.generations.gone, undefined)
  }
})

test('百实例的容器、卷和代次各由同一次 Docker 请求核对', t => {
  const { value, commands } = observe(t, `
if (args[0] === 'ps') {
  for (let i = 0; i < 100; i++) {
    console.log(JSON.stringify({ ID: 'id-' + i, Name: 'instance-' + i, Service: 'dsh', Project: 'project-' + i, State: 'running' }))
  }
} else if (args[0] === 'inspect') {
  for (const id of args.slice(3)) {
    console.log(JSON.stringify({ name: '/instance-' + id.slice(3), id, started_at: 'fixture-generation', running: true }))
  }
} else if (args[0] === 'volume' && args[1] === 'ls') {
  console.log(JSON.stringify({ name: 'real-home', project: 'project-1', volume: 'project-1-home' }))
  console.log(JSON.stringify({ name: 'different-data', project: 'project-1', volume: 'data' }))
} else process.exit(99)
`)
  assert.equal(Object.keys(value.projects).length, 100)
  assert.equal(Object.keys(value.generations).length, 100)
  assert.deepEqual(value.homes, { 'project-1': 'real-home' })
  assert.deepEqual(value.generations['instance-1'], { id: 'id-1', started_at: 'fixture-generation', running: true })
  assert.deepEqual(commands.map(args => args[0]).sort(), ['inspect', 'ps', 'volume'])
  assert.equal(commands.find(args => args[0] === 'inspect').slice(3).length, 100)
})

test('停止和运行中的DSH端口来自同一次inspect，端口不进入原装载代次', t => {
  const { value, commands } = observe(t, `
if(args[0]==='ps') for(const [ID,Name,State] of [['a-id','stopped','exited'],['b-id','running','running']]) console.log(JSON.stringify({ID,Name,Service:'dsh',Project:'dsh-dev-'+Name,State,ConfigFiles:'/data/'+Name+'/compose.yaml',WorkingDir:'/data/'+Name}));
else if(args[0]==='inspect') for(const [name,id,running,port] of [['/stopped','a-id',false,'18500'],['/running','b-id',true,'18501']]) console.log(JSON.stringify({name,id,started_at:'actual-generation',running,port_bindings:{'3000/tcp':[{HostIp:'127.0.0.1',HostPort:port}]}}));
`)
  assert.deepEqual(value.generations.stopped, { id: 'a-id', started_at: 'actual-generation', running: false })
  assert.deepEqual(value.generations.running, { id: 'b-id', started_at: 'actual-generation', running: true })
  assert.deepEqual(value.port_bindings.map(row => [row.name, row.State, row.ConfigFiles, row.port_bindings['3000/tcp'][0].HostPort]), [
    ['stopped', 'exited', '/data/stopped/compose.yaml', '18500'], ['running', 'running', '/data/running/compose.yaml', '18501'],
  ])
  assert.equal(commands.length, 3)
  assert.equal(commands.filter(args => args[0] === 'inspect').length, 1)
})

test('Docker容器清单不可用时端口观察为unknown', t => {
  const { value } = observe(t, "if(args[0]==='ps')process.exitCode=1;")
  assert.equal(value.projects, null)
  assert.equal(value.port_bindings, null)
})

test('普通首页与受保护首页各按 HTTP 合同判断，错误地址不能通过', async () => {
  const boundary = { header: BUSINESS_TRANSPORT_HEADER, version: BUSINESS_TRANSPORT_VERSION }
  const server = createServer((request, response) => {
    if (request.url === '/redirect') response.writeHead(302, { location: '/' })
    else if (request.url === '/business') response.writeHead(403, { [boundary.header]: boundary.version })
    else if (request.url === '/old-business') response.writeHead(403, { [boundary.header]: 'another-version' })
    else if (request.url === '/denied') response.writeHead(403)
    else if (request.url === '/unavailable') response.writeHead(503, { [boundary.header]: boundary.version })
    else response.writeHead(200)
    response.end()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address()
  try {
    assert.equal(await instanceWebResponds(port, '/'), true)
    assert.equal(await instanceWebResponds(port, '/redirect'), true)
    assert.equal(await instanceWebResponds(port, '/business'), false)
    assert.equal(await instanceWebResponds(port, '/business', boundary), true)
    for (const path of ['/', '/old-business', '/denied', '/unavailable']) {
      assert.equal(await instanceWebResponds(port, path, boundary), false)
    }
  } finally { await new Promise(resolve => server.close(resolve)) }
  assert.equal(await instanceWebResponds(port, '/business', boundary), false)
})

test('独立 Web 健康检查同时核对浏览器首页和原生 WebSocket 握手', async () => {
  const requests = []
  let upgrade = 'closed'
  const server = createServer((request, response) => {
    requests.push({ path: request.url, host: request.headers.host })
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end('<html></html>')
  })
  server.on('upgrade', (request, socket, head) => {
    requests.push({ path: request.url, host: request.headers.host, origin: request.headers.origin, applicationBytes: head.length })
    if (upgrade === 'closed') return socket.destroy()
    const accept = upgrade === 'invalid' ? 'invalid'
      : createHash('sha1').update(request.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
    socket.end('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address()
  const host = 'agent.example.invalid', authority = host + ':' + port
  const compose = standaloneCompose({ root: '/fixture', harness: '/fixture/harness', project: 'fixture', image: 'fixture',
    uid: 1000, gid: 1000, owner: 'fixture', writable: false, profile: 'web', host, port })
  const [command, executable, flag, probe, ...args] = compose.services.dsh.healthcheck.test
  assert.deepEqual([command, executable, flag], ['CMD', 'node', '-e'])
  const mockBridge = "require('node:os').networkInterfaces = () => ({ bridge: [{ family: 'IPv4', internal: false, address: '127.0.0.1' }] })\n"
  const execute = promisify(execFile)
  const run = () => execute(process.execPath, [flag, mockBridge + probe, ...args], { timeout: 5000 })
  try {
    await assert.rejects(run(), { code: 1, stderr: /\/assistant\/api\/remote\.mux.*socket hang up/u })
    upgrade = 'invalid'
    await assert.rejects(run(), { code: 1, stderr: /WebSocket 101 握手响应无效/u })
    upgrade = 'valid'
    await run()
    assert.deepEqual(requests, Array.from({ length: 3 }, () => [
      { path: '/assistant/', host: authority },
      { path: '/assistant/api/remote.mux', host: authority, origin: 'http://' + authority, applicationBytes: 0 },
    ]).flat())
  } finally { await new Promise(resolve => server.close(resolve)) }
})

test('实例未就绪、回执属于前一次启动或进程不存在时均拒绝', () => {
  const expected = { nonce: 'b'.repeat(32), source_id: 'business:demo', digest: 'fixture-digest', preset_id: 'demo' }
  const observed = { ...expected, ok: true, pid: process.pid, loaded_at: new Date().toISOString() }
  assert.equal(instanceLoadIsReady(expected, observed), true)
  assert.equal(instanceLoadIsReady(expected, undefined), false)
  assert.equal(instanceLoadIsReady(expected, { ...observed, ok: false }), false)
  assert.equal(instanceLoadIsReady(expected, { ...observed, nonce: 'a'.repeat(32) }), false)
  assert.equal(instanceLoadIsReady(expected, { ...observed, pid: 2147483647 }), false)
})

const publishedProfile = { generation: 'release', profile: 'web', bundles: ['dsh-web', '@hep-business/release-info'], roots: [] }
const releaseEntry = (state, disabled = false) => ({ options: { id: 'release-info' }, disabled, fiber: { state } })
const releaseEntries = new Set(['release-info'])

function releaseLoader(entries, { tasks = [{}], bundles = publishedProfile.bundles } = {}) {
  return { get: () => ({ startedBundles: bundles }), loader: { entries: () => entries, getTasks: () => tasks } }
}

test('发布插件已激活时允许其他 Cordis 加载任务继续', () => {
  const loader = releaseLoader([releaseEntry(2), { options: { id: 'background' }, fiber: { state: 1 } }])
  assert.equal(verifyActivatedEntries(loader, publishedProfile, releaseEntries), true)
  assert.equal(verifyActivatedEntries(releaseLoader([releaseEntry(1)]), publishedProfile, releaseEntries), false)
})

test('发布插件继续拒绝错序、重复、停用和失败的条目', () => {
  const wrongOrder = releaseLoader([releaseEntry(2)], { bundles: [...publishedProfile.bundles].reverse() })
  assert.throws(() => verifyActivatedEntries(wrongOrder, publishedProfile, releaseEntries), /Bundle 顺序/)
  for (const entries of [[releaseEntry(2), releaseEntry(2)], [releaseEntry(2, true)], [releaseEntry(3)]]) {
    assert.throws(() => verifyActivatedEntries(releaseLoader(entries), publishedProfile, releaseEntries), /release-info/)
  }
  assert.throws(() => verifyActivatedEntries(releaseLoader([], { tasks: [] }), publishedProfile, releaseEntries), /release-info/)
})
