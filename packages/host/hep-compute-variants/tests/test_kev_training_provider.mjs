import assert from 'node:assert/strict'
import test, { after, before } from 'node:test'
import { mkdtempSync, mkdirSync, existsSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash, randomUUID } from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import { KEV_COMMIT } from '../contracts/kev-revision.ts'
import { workspaceIdentity } from '@harness-engineering-platform/hep-context/workspace'
import { corePostgresPaths, initializeCorePostgres, purgeCorePostgres } from '@harness-engineering-platform/hep-deploy/postgres-core'
import { createStore, readDatabaseUrl } from '@harness-engineering-platform/hep-persistence-postgres/postgres-store'
const image = process.env.HEP_TEST_POSTGRES_IMAGE ?? 'postgres:17-alpine'
const cached = spawnSync('docker', ['image', 'inspect', image], { stdio:'ignore' }).status === 0
const options = { skip: !cached && '本机没有 PostgreSQL 测试镜像' }
let isolation, program, pg, db
before(async () => {
  if (!cached) return
  isolation = mkdtempSync(join(tmpdir(), 'kev-provider-pg-'))
  program = join(isolation, 'program'); const root = join(isolation, 'data')
  mkdirSync(join(program,'packages/tooling/hep-deploy/platform-support'), {recursive:true}); mkdirSync(root)
  symlinkSync(fileURLToPath(new URL('../../../tooling/hep-deploy/platform-support/plugin',import.meta.url)),join(program,'packages/tooling/hep-deploy/platform-support/plugin'),'dir')
  file(join(root,'workspace.json'),JSON.stringify({schemaVersion:1,id:'workspace-kt-'+randomUUID()}))
  pg = corePostgresPaths(root)
  const initialized = await initializeCorePostgres(program, root, image)
  assert.equal(initialized.status.state,'ready')
  db = createStore(readDatabaseUrl(pg.adminUrlFile))
})
after(async () => {
  try { await db?.destroy(); if(pg) purgeCorePostgres(pg,image) }
  finally { if(isolation) rmSync(isolation,{recursive:true,force:true}) }
})

const cli = fileURLToPath(new URL('../contracts/training-provider.ts', import.meta.url))
function file(path, text, executable = false) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text, { mode: executable ? 0o700 : 0o600 })
}
function tensor(value) {
  const json = JSON.stringify({ w: { dtype: 'F32', shape: [1], data_offsets: [0, 4] } })
  const header = Buffer.from(json.padEnd(Math.ceil(json.length / 8) * 8, ' '))
  const prefix = Buffer.alloc(8), data = Buffer.alloc(4)
  prefix.writeBigUInt64LE(BigInt(header.length))
  data.writeFloatLE(value)
  return Buffer.concat([prefix, header, data])
}
async function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'kev-provider-test-')), data = join(directory, 'data')
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const remote = join(directory, 'remote'), cwd = join(remote, 'kev'), output = join(remote, 'run')
  mkdirSync(cwd, { recursive: true })
  const tools = join(directory, 'tools'), inputs = join(remote, 'train.json'), plan = join(directory, 'plan.json'), report = join(directory, 'encoding.json')
  file(inputs, '[1,2,3]')
  file(join(tools, 'ssh'), '#!/bin/sh\nexec /bin/sh -s\n', true)
  file(join(tools, 'git'), '#!/bin/sh\ncase "$1" in rev-parse) echo '+KEV_COMMIT+';; status) :;; *) exit 2;; esac\n', true)
  file(join(tools, 'uv'), `#!${process.execPath}
const fs=require('fs'),p=require('path'),args=process.argv.slice(2);
if(args.includes('-c')){
   const body=args[args.indexOf('-c')+1]
   if(body.includes('safe_open')) {
      const bytes=fs.readFileSync(args.at(-1))
      if(bytes.length<12) process.exit(3)
      const length=Number(bytes.readBigUInt64LE())
      if(length+12!==bytes.length || !JSON.parse(bytes.subarray(8,8+length)).w) process.exit(4)
      process.exit(0)
   }
   if(body.includes('snapshot_download'))return console.log(${JSON.stringify(cwd)})
   return console.log(JSON.stringify({gpu:'boundary fixture',free_vram_mib:4096,bf16:true,cuda:'fixture'}))
}
const dest=args[args.indexOf('--out')+1];
if(!dest || !args.includes('kev.train')) process.exit(2)
fs.mkdirSync(dest);fs.writeFileSync(p.join(dest,'adapter_model.safetensors'),Buffer.from(${JSON.stringify(tensor(1).toString('base64'))},'base64'));
setTimeout(()=>{},fs.existsSync(${JSON.stringify(join(remote,'slow'))})?30000:200);
`, true)
  for (const name of ['adapter_model.safetensors','head.pt','adapter_config.json','training_config.json']) file(join(cwd,name),'fixture')
  const server = { id: 'train-000000000001', name: 'unit', host: 'fixture.invalid', port: 22, user: 'fixture', workDir: remote, auth: 'ssh_key', credentialRef: '' }
  file(join(data, 'config/compute-training-servers.json'), JSON.stringify({ schemaVersion: 1, servers: [server] }))
  const hash = path => createHash('sha256').update(readFileSync(path)).digest('hex')
  const metadata_path = join(cwd, 'training_config.json'), manifest = join(remote, 'manifest.json')
  file(manifest, '{}')
  const checkpoint = { init_from: 'acme/fixture@'+'1'.repeat(40), base:'acme/base', base_revision:'2'.repeat(40),
    lora: 16, head_dim: 256, lora_targets: 'all', option_isolation: 0, special_embeddings: 0, weights_dtype: 'fp32',
    metadata_path, metadata_sha256: hash(metadata_path) }
  const dataset = { files: { train: { path: inputs, sha256: hash(inputs), records: 3 } }, manifest: { path: manifest, sha256: hash(manifest) } }
  const training = { recipe: 'cuda-bf16-lora', epochs: 1, lr: 2e-5, batch: 1, accum: 8, seed: 0 }
  const argv = ['uv', 'run', 'python', '-m', 'kev.train', '--data', inputs, '--init_from', checkpoint.init_from,
    '--base', checkpoint.base, '--base_revision', checkpoint.base_revision, '--lora', '16', '--head_dim', '256',
    '--lora_targets', 'all', '--option_isolation', '0', '--special_embeddings', '0', '--weights_dtype', 'fp32',
    '--epochs', '1', '--lr', '2e-05', '--batch', '1', '--accum', '8', '--seed', '0', '--checkpointing', '1',
    '--dtype', 'bf16', '--device', 'cuda', '--max_state', '384', '--p_none', '0', '--p_none_distract', '0',
    '--p_distract', '0', '--p_none_pair', '0', '--out', join(output, 'checkpoint')]
  const command = { cwd, argv, env: {}, unset_env: [], requires: ['CUDA/bf16/VRAM-checked'] }
  const spec = { schema_version: 'kev-training-plan/v1', status: 'prepared', kev_commit: KEV_COMMIT, request_sha256: '1'.repeat(64),
    environment: { kev_root: cwd, server_id: server.id, run_root: output }, dataset, checkpoint, training, commands: { train: command } }
  file(plan, JSON.stringify(spec))
  const checks = ['metadata', 'native_imports', 'tokenizer', 'native_loader', 'native_materialize', 'strict_encoding',
    'native_fits', 'target_mapping', 'choice_shuffle', 'final_identity_recheck']
  file(report, JSON.stringify({ schema_version: 'kev-encoding-report/v1', status: 'ready', plan_sha256: hash(plan),
    training_recipe: training.recipe, kev_commit: KEV_COMMIT, base: checkpoint.base, base_revision: checkpoint.base_revision,
    failures: [], checks: Object.fromEntries(checks.map(name => [name, 'passed'])), checked_records: 3, files: dataset.files,
    tokenstats: { limits: { max_state: 384, max_branch: 1024, max_packed: 2048 }, partitions: { train: { checked_records: 3 } } } }))
  const workspace = workspaceIdentity(data)
  await db.insertInto('hep.workspaces').values({ id: workspace.id, root: workspace.root, host: hostname() }).execute()
  const env = { ...process.env, HEP_ROOT: program, HARNESS_PROGRAM_ROOT: program, PATH: tools+':'+process.env.PATH }
  const id='unit-training'
  const args=(op, more=[])=>[cli,op,'--asset-root',data,'--request-id',id,...more]
  const run=(op, more=[])=>{
    const p=spawnSync(process.execPath,args(op,more),{env,encoding:'utf8',timeout:15000})
    return {code:p.status,body:JSON.parse((p.stdout.trim()||p.stderr.trim()).split('\n').at(-1))}
  }
  const prepare=['--plan',plan,'--encoding-report',report,'--server-id',server.id,'--min-vram-mib','1024','--max-seconds','60']
  const submit=()=>new Promise((done,fail)=>{
    const p=spawn(process.execPath,args('submit'),{env,stdio:['ignore','pipe','pipe']})
    let output='';p.stdout.on('data',chunk=>output+=chunk);p.stderr.on('data',chunk=>output+=chunk);p.on('error',fail)
    p.on('close',code=>{if(code!==0)fail(new Error(output));else done(JSON.parse(output.trim().split('\n').at(-1)))})
  })
  return {data,remote,output,inputs,prepare,run,submit,plan,spec}
}
test('准备校验真实分区字节、CUDA 预算与原请求冲突；准备和恢复均不派发', options, async t => {
  const f=await fixture(t)
  const over=[...f.prepare];over[over.indexOf('--min-vram-mib')+1]='8192'
  assert.deepEqual(f.run('prepare',over).body,{status:'blocked',missing:'free_vram'})
  writeFileSync(f.inputs,'different'); assert.equal(f.run('prepare',f.prepare).body.error,'KEV_NATIVE_PLAN_OR_ENCODING_REJECTED')
  writeFileSync(f.inputs,'[1,2,3]');assert.equal(f.run('prepare',f.prepare).body.status,'prepared')
  assert.equal(f.run('prepare',f.prepare).body.reused,true)
  assert.equal(f.run('prepare',over).body.error,'TRAINING_REQUEST_INPUT_CONFLICT')
  assert.equal(f.run('restore').body.status,'not_submitted'); assert.equal(existsSync(f.output),false)
})
test('原请求并发提交只有一个远端作业，恢复只观察，回读产物固定字节与依赖', options, async t => {
  const f=await fixture(t);assert.equal(f.run('prepare',f.prepare).body.status,'prepared')
  const first=await Promise.all([f.submit(),f.submit()]); assert.equal(first[0].job_id,first[1].job_id)
  let final
  for(let i=0;i<10;i++){final=f.run('restore').body;if(final.status==='completed')break;await new Promise(done=>setTimeout(done,80))}
  assert.equal(final.status,'completed');assert.equal(final.job_id,first[0].job_id)
  assert.equal(readdirSync(join(f.remote,'.harness-training-ssh')).length,1)
  rmSync(join(f.data,'.hep/state/training-ssh/requests/unit-training'), {recursive:true})
  assert.equal(f.run('restore').body.job_id,final.job_id)

  const artifact=f.run('readArtifact',['--name','adapter_model.safetensors']).body
  assert.equal(artifact.size_bytes,tensor(1).length);assert.equal(artifact.sha256,createHash('sha256').update(tensor(1)).digest('hex'))
  assert.equal(artifact.dependencies.kev_revision,KEV_COMMIT)
  writeFileSync(artifact.location,'not a tensor');assert.equal(f.run('readArtifact',['--name','adapter_model.safetensors']).body.error,'KEV_ARTIFACT_FORMAT_INVALID')
  writeFileSync(artifact.location,tensor(2));assert.equal(f.run('readArtifact',['--name','adapter_model.safetensors']).body.error,'TRAINING_ARTIFACT_CHANGED')
  assert.equal(f.run('readArtifact',['--name','../../outside']).body.error,'KEV_ARTIFACT_NAME_UNSUPPORTED')
  assert.equal(f.run('submit').body.job_id,final.job_id)
})
test('运行中恢复与取消绑定原 PID 和请求；未完成作业不能取产物', options, async t => {
  const f=await fixture(t);file(join(f.remote,'slow'),'1')
  assert.equal(f.run('prepare',f.prepare).body.status,'prepared')
  const job=f.run('submit').body
  try {
    assert.equal(job.status,'running');const restored=f.run('restore').body;assert.equal(restored.pid,job.pid)
    assert.equal(f.run('readArtifact',['--name','head.pt']).body.error,'TRAINING_JOB_NOT_COMPLETED')
  } finally {
    assert.equal(f.run('cancel').body.status,'cancelled')
  }
  assert.equal(f.run('status').body.status,'cancelled')
})
