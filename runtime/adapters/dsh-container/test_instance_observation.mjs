import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { instanceLoadIsReady, instanceWebResponds } from './instance-healthcheck.mts'
import { BUSINESS_TRANSPORT_HEADER, BUSINESS_TRANSPORT_VERSION } from '../../../platform/plugin/src/business-control/contracts.ts'

for (const mode of ['removed', 'truncated', 'unavailable']) test(`批量代次观察隔离 ${mode}，保留其他实例真实结果`, t => {
  const root = mkdtempSync(join(tmpdir(), 'instance-observation-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const calls = join(root, 'calls.jsonl')
  writeFileSync(join(root, 'docker'), `#!${process.execPath}
const fs=require('node:fs'), args=process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(calls)},JSON.stringify(args)+'\\n');
if(args[0]==='ps') for(const [ID,Name,Service] of [['good-id','good','dsh'],['gone-id','gone','dsh'],['build-id','builder','']]) console.log(JSON.stringify({ID,Name,Service,Project:'project-'+Name,State:'running'}));
else if(args[0]==='inspect') {
 if(${JSON.stringify(mode)}!=='unavailable') console.log(JSON.stringify({name:'/good',id:'good-id',started_at:'actual-generation',running:true}));
 if(${JSON.stringify(mode)}==='truncated') process.stdout.write('{"name":');
 console.error('No such object: gone-id');process.exitCode=1;
}
`, { mode: 0o755 })
  const result = spawnSync(process.execPath, [fileURLToPath(new URL('./instance-observation.ts', import.meta.url))], {
    encoding: 'utf8', env: { ...process.env, PATH: `${root}:${process.env.PATH}` }, timeout: 15000,
  })
  assert.equal(result.status, 0, result.stderr)
  const value = JSON.parse(result.stdout)
  assert.equal(Object.keys(value.projects).length, 3)
  const inspected = readFileSync(calls, 'utf8').trim().split('\n').map(line => JSON.parse(line)).find(args => args[0] === 'inspect')
  assert.ok(inspected.includes('good-id') && inspected.includes('gone-id'))
  assert.ok(!inspected.includes('build-id'), '无关临时构建容器不参与业务装载代次观察')
  if (mode === 'unavailable') assert.equal(value.generations, null)
  else {
    assert.deepEqual(value.generations.good, { id: 'good-id', started_at: 'actual-generation', running: true })
    assert.equal(value.generations.gone, undefined)
  }
})

test('停止和运行中的DSH端口来自同一次inspect，端口不进入原装载代次', t => {
  const root = mkdtempSync(join(tmpdir(), 'instance-observation-ports-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const calls = join(root, 'calls.jsonl')
  writeFileSync(join(root, 'docker'), `#!${process.execPath}
const fs=require('node:fs'), args=process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(calls)},JSON.stringify(args)+'\\n');
if(args[0]==='ps') for(const [ID,Name,State] of [['a-id','stopped','exited'],['b-id','running','running']]) console.log(JSON.stringify({ID,Name,Service:'dsh',Project:'dsh-dev-'+Name,State,ConfigFiles:'/data/'+Name+'/compose.yaml',WorkingDir:'/data/'+Name}));
else if(args[0]==='inspect') for(const [name,id,running,port] of [['/stopped','a-id',false,'18500'],['/running','b-id',true,'18501']]) console.log(JSON.stringify({name,id,started_at:'actual-generation',running,port_bindings:{'3000/tcp':[{HostIp:'127.0.0.1',HostPort:port}]}}));
`, { mode: 0o755 })
  const result = spawnSync(process.execPath, [fileURLToPath(new URL('./instance-observation.ts', import.meta.url))], {
    encoding: 'utf8', env: { ...process.env, PATH: `${root}:${process.env.PATH}` }, timeout: 15000,
  })
  assert.equal(result.status, 0, result.stderr)
  const value = JSON.parse(result.stdout)
  assert.deepEqual(value.generations.stopped, { id: 'a-id', started_at: 'actual-generation', running: false })
  assert.deepEqual(value.generations.running, { id: 'b-id', started_at: 'actual-generation', running: true })
  assert.deepEqual(value.port_bindings.map(row => [row.name, row.State, row.ConfigFiles, row.port_bindings['3000/tcp'][0].HostPort]), [
    ['stopped', 'exited', '/data/stopped/compose.yaml', '18500'], ['running', 'running', '/data/running/compose.yaml', '18501'],
  ])
  const commands = readFileSync(calls, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.equal(commands.length, 3); assert.equal(commands.filter(args => args[0] === 'inspect').length, 1)
})

test('Docker容器清单不可用时端口观察为unknown', t => {
  const root = mkdtempSync(join(tmpdir(), 'instance-observation-unavailable-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  writeFileSync(join(root, 'docker'), `#!${process.execPath}\nif(process.argv[2]==='ps')process.exitCode=1;\n`, { mode: 0o755 })
  const result = spawnSync(process.execPath, [fileURLToPath(new URL('./instance-observation.ts', import.meta.url))], {
    encoding: 'utf8', env: { ...process.env, PATH: `${root}:${process.env.PATH}` }, timeout: 15000,
  })
  assert.equal(result.status, 0, result.stderr)
  const value = JSON.parse(result.stdout)
  assert.equal(value.projects, null); assert.equal(value.port_bindings, null)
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

test('实例未就绪、回执属于前一次启动或进程不存在时均拒绝', () => {
  const expected = { nonce: 'b'.repeat(32), source_id: 'business:demo', digest: 'fixture-digest', preset_id: 'demo' }
  const observed = { ...expected, ok: true, pid: process.pid, loaded_at: new Date().toISOString() }
  assert.equal(instanceLoadIsReady(expected, observed), true)
  assert.equal(instanceLoadIsReady(expected, undefined), false)
  assert.equal(instanceLoadIsReady(expected, { ...observed, ok: false }), false)
  assert.equal(instanceLoadIsReady(expected, { ...observed, nonce: 'a'.repeat(32) }), false)
  assert.equal(instanceLoadIsReady(expected, { ...observed, pid: 2147483647 }), false)
})
