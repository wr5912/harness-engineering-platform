import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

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
