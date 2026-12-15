import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import test, { after } from 'node:test'
import { rollbackRuntimeInstance, updateRuntimeInstance } from '../runtime-image.mts'
import { sha256File, sha256Text } from '../manifest.mts'
import { platformRuntimeArchive } from '../runtime-image-archive.mts'
import { prepareResilienceProgram } from '../../test/resilience-program.mts'

const repo = new URL('../../..', import.meta.url).pathname
const { cli_version: dshVersion } = JSON.parse(readFileSync(join(repo, 'runtime/adapters/dsh-container/source.lock.json'), 'utf8'))
const selectedPython = process.env.HEP_PYTHON
assert.ok(selectedPython, '请通过统一环境入口加载 HEP_PYTHON 后运行测试')
const identityResult = spawnSync(selectedPython, [join(repo, 'runtime/adapters/dsh-container/source_contract.py'), '--image-identity-for', 'linux/amd64'], { encoding: 'utf8' })
assert.equal(identityResult.status, 0, identityResult.stderr)
const identity = JSON.parse(identityResult.stdout)
const fileRegistryProgram = mkdtempSync(join(tmpdir(), 'hep-runtime-image-program-'))
after(() => rmSync(fileRegistryProgram, { recursive: true, force: true }))
prepareResilienceProgram(fileRegistryProgram, repo)
mkdirSync(join(fileRegistryProgram, 'config'))
// 文件登记用例与部署现场的正式 PostgreSQL 配置独立。
writeFileSync(join(fileRegistryProgram, 'config/hep-platform.env'), 'HEP_INSTANCE_PG_ENABLED=false\n')
const id = char => `sha256:${char.repeat(64)}`
function metadata(char, tag, fingerprint = id(char), arch = 'amd64') {
  return { Id: id(char), Architecture: arch, Os: 'linux', Size: 123456, Created: '2026-11-15T00:00:00Z',
    Config: { Labels: { 'org.harness-engineering-platform.dsh.image-build-fingerprint': fingerprint } }, RepoTags: tag ? [tag] : [] }
}
function fixture(t, images, options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'hep-runtime-image-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'bin'))
  const data = join(root, 'docker.json'), calls = join(root, 'calls.jsonl')
  writeFileSync(data, JSON.stringify({ images, containers: options.containers ?? [], load: options.load ?? [], lateReference: options.lateReference }))
  const executable = join(root, 'bin/docker')
  writeFileSync(executable, `#!${process.execPath}
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
const args = process.argv.slice(2), state = JSON.parse(readFileSync(process.env.FIXTURE_DOCKER, 'utf8'))
appendFileSync(process.env.FIXTURE_CALLS, JSON.stringify(args)+'\\n')
if (args[0]==='version') { console.log(JSON.stringify({Os:'linux',Arch:'amd64'})); process.exit(0) }
if (args[0] === 'run' && args.at(-2) === '/opt/dsh/apps/cli/lib/bin.js' && args.at(-1) === '--version'
  && state.images.some(image => image.Id === args.at(-3))) { console.log(${JSON.stringify(dshVersion)}); process.exit(0) }
const probeIndex = args.lastIndexOf('-e');
if (args[0] === 'run' && probeIndex > 0 && state.images.some(image => image.Id === args[probeIndex - 1])) {
  const image = state.images.find(image => image.Id === args[probeIndex - 1]);
  if (image.ProbeError) { console.error(image.ProbeError); process.exit(1) }
  process.exit(0)
}
if (args[0]==='load') { for(const value of state.load) console.log('Loaded image: '+value); process.exit(0) }
if (args[0]==='ps') { console.log(state.containers.map((_,i)=>'container-'+i).join('\\n')); process.exit(0) }
if (args[0]==='inspect') { console.log(JSON.stringify(state.containers.map(Image=>({Image})))); process.exit(0) }
if (args[0]==='image' && args[1]==='ls') { for(const image of state.images) for(const tag of image.RepoTags.length?image.RepoTags:['<none>:<none>']) { const split=tag.lastIndexOf(':'); console.log(JSON.stringify({Repository:tag.slice(0,split),Tag:tag.slice(split+1),ID:image.Id})) }; process.exit(0) }
if (args[0]==='image' && args[1]==='inspect') { const image=state.images.find(image=>image.Id===args[2] || image.RepoTags.includes(args[2])); if(!image) {console.error('No such image: '+args[2]);process.exit(1)}; console.log(JSON.stringify(args.includes('--format')?image:[image])); process.exit(0) }
if (args[0]==='image' && args[1]==='tag') { const image=state.images.find(image=>image.Id===args[2] || image.RepoTags.includes(args[2])); if(!image)process.exit(1); for(const other of state.images)other.RepoTags=other.RepoTags.filter(tag=>tag!==args[3]);image.RepoTags.push(args[3]);if(args[3].startsWith('hep-runtime-prune:')&&state.lateReference===image.Id){image.RepoTags.push('hep-runtime-reference:other-workspace-'+image.Id.slice(7));delete state.lateReference};writeFileSync(process.env.FIXTURE_DOCKER,JSON.stringify(state));process.exit(0) }
if (args[0]==='image' && args[1]==='rm') { if(args.includes('--force')) process.exit(2); const image=state.images.find(image=>image.Id===args[2] || image.RepoTags.includes(args[2])); if(!image)process.exit(1); if(args[2]===image.Id)state.images=state.images.filter(row=>row!==image);else {image.RepoTags=image.RepoTags.filter(tag=>tag!==args[2]);if(!image.RepoTags.length&&!state.containers.includes(image.Id))state.images=state.images.filter(row=>row!==image)};writeFileSync(process.env.FIXTURE_DOCKER,JSON.stringify(state));console.log('Deleted: '+args[2]);process.exit(0) }
process.exit(2)
`, { mode: 0o755 })
  const registry = join(root, '.hep/state/runtime-images/registry.json')
  const environment = { ...process.env, PATH: `${join(root, 'bin')}:${process.env.PATH}`, FIXTURE_DOCKER: data, FIXTURE_CALLS: calls,
    HEP_ROOT: fileRegistryProgram, HARNESS_PROGRAM_ROOT: fileRegistryProgram, HEP_DATA_ROOT: root, HARNESS_ASSET_ROOT: root }
  const python = join(root, 'bin/switch-python')
  if (options.previous) writeFileSync(python, `#!${process.execPath}
import {readFileSync,writeFileSync} from 'node:fs'; import {join} from 'node:path'; import {execFileSync} from 'node:child_process';
const args=process.argv.slice(2);
if(!args.includes('image-switch')) { process.stdout.write(execFileSync(${JSON.stringify(selectedPython)},args)); process.exit(0) }
const root=args[args.indexOf('--repo')+1],name=args[args.indexOf('image-switch')+1],target=args[args.indexOf('--image-id')+1],alias=args[args.indexOf('--image-tag')+1];
const previous=${JSON.stringify(options.previous)};
if (${JSON.stringify(options.expectedTarget)} && target!==${JSON.stringify(options.expectedTarget)}) throw new Error('回退目标错误：'+target);
if (${JSON.stringify(options.idOnly)} && alias!==target) throw new Error('无tag镜像没有使用ID引用');
const path=join(root,'.hep/state/runtime-images/registry.json'),state=JSON.parse(readFileSync(path,'utf8'));
if(previous.image_id)state.previousByInstance[name]={id:previous.image_id,tag:previous.image_tag,...(previous.image_platform?{arch:previous.image_platform.replace(/^linux\\//,'')}:{}),fingerprint:previous.image_build_fingerprint};writeFileSync(path,JSON.stringify(state));
const receipt={name,status:'updated',changed:true,previous,image:{image_id:target},image_verified:true};
writeFileSync(join(root,'.hep/state/instances',name,'runtime-image-switch.json'),JSON.stringify(receipt));
console.log(JSON.stringify(receipt));
`, { mode: 0o755 })
  function state(value) { mkdirSync(join(root, '.hep/state/runtime-images'), { recursive: true }); writeFileSync(registry, JSON.stringify({ schemaVersion: 1, environment: 'lab', previousByInstance: {}, ...value })) }
  function call(command, args = [], targetRoot = root) {
    const programIndex = args.indexOf('--program-root')
    const program = programIndex < 0 ? fileRegistryProgram : args[programIndex + 1]
    const programArgs = programIndex < 0 ? ['--program-root', program] : []
    const result = spawnSync(process.execPath, ['--experimental-strip-types', join(repo, 'platform/deploy/cli.mts'), command, ...programArgs, '--data-root', targetRoot, ...args], {
      cwd: repo, encoding: 'utf8', env: { ...environment, HEP_ROOT: program, HARNESS_PROGRAM_ROOT: program,
        HEP_DATA_ROOT: targetRoot, HARNESS_ASSET_ROOT: targetRoot,
        ...(options.previous ? { HEP_PYTHON: python } : {}) },
    })
    assert.equal(result.status, 0, result.stderr)
    return JSON.parse(result.stdout)
  }
  return { root, state, call, calls: () => readFileSync(calls, 'utf8').trim().split('\n').map(JSON.parse), registry, docker: data, environment }
}

test('镜像目录只列本机 Runtime 候选，显示大小、时间与校验状态', t => {
  const f = fixture(t, [metadata('a', identity.tag, identity.fingerprint), metadata('b', 'other/runtime:v1', identity.fingerprint, 'arm64'), metadata('c')])
  const report = f.call('runtime-image-list', ['--arch', 'amd64'])
  assert.equal(report.items.length, 1)
  const [standard] = report.items
  assert.equal(standard.standard, true)
  assert.equal(standard.exportable, false)
  assert.equal(standard.size, 123456)
  assert.equal(standard.created, '2026-11-15T00:00:00Z')
  assert.equal(standard.source.kind, 'current-build')
  assert.equal(report.selected, null)
})

test('服务器 Runtime 候选与登记预检使用同一资格条件', t => {
  const role = (image, name) => {
    image.Config.Labels['io.hep.runtime-role'] = name
    return image
  }
  const images = [
    metadata('a', identity.tag, identity.fingerprint),
    role(metadata('b', 'runtime:historical'), 'managed'),
    metadata('c', 'runtime:arm', id('c'), 'arm64'),
    { ...metadata('d', 'runtime:windows'), Os: 'windows' },
    role(metadata('e', 'runtime:invalid-role'), 'tool'),
    metadata('f', 'runtime:invalid-fingerprint', 'not-a-digest'),
    metadata('1', 'postgres:fixture', null),
  ]
  const f = fixture(t, images)
  const { items } = f.call('runtime-image-list', ['--arch', 'amd64'])
  assert.deepEqual(items.filter(item => item.registrable).map(item => item.id), [id('a'), id('b')])
  assert.deepEqual(items.filter(item => item.standard).map(item => item.id), [id('a')])
  for (const { id: target, registrable } of items) {
    const { image } = f.call('runtime-image-register', ['--image', target, '--arch', 'amd64'])
    assert.equal(Boolean(image.compatibility?.checkedAt), registrable, target)
  }
})

test('登记保留基础校验与可选来源证据，按完整 ID 刷新', t => {
  const f = fixture(t, [metadata('a', identity.tag, identity.fingerprint), metadata('b', 'hep_standard_image:historical')])
  f.state({ selected: { id: id('a') }, previousByInstance: { example: { id: id('a') } } })
  const before = readFileSync(f.registry, 'utf8')
  const evidence = join(f.root, 'build.json')
  const args = ['--image', id('b'), '--arch', 'amd64']
  const register = (...extra) => f.call('runtime-image-register', [...args, ...extra])
  const proof = join(f.root, '.hep/state/runtime-images/proofs', 'b'.repeat(64) + '.json')
  const build = { build_status: 'pass', platform: 'linux/amd64', image_build_fingerprint: id('b'),
    source_commit: '1'.repeat(40), source_tree: '2'.repeat(40), image_input_digests: { Dockerfile: id('b') } }
  const missing = register()
  assert.equal(missing.image.standard, false)
  assert.ok(missing.image.compatibility.checkedAt)
  writeFileSync(evidence, JSON.stringify({ ...build, local_image_id: id('a') }))
  assert.equal(register('--evidence', evidence).image.standard, false)
  assert.ok(existsSync(proof))
  writeFileSync(evidence, JSON.stringify({ ...build, local_image_id: id('b') }))
  assert.equal(register('--evidence', evidence).image.standard, true)
  assert.equal(register().image.standard, true)
  assert.equal(JSON.parse(readFileSync(proof, 'utf8')).id, id('b'))
  assert.equal(f.call('runtime-image-list', ['--arch', 'amd64']).items.find(image => image.id === id('b')).standard, true)
  assert.equal(readFileSync(f.registry, 'utf8'), before)
  assert.ok(f.calls().some(args => args[0] === 'run' && args.includes('--network') && args.includes('none') && args.includes(id('b'))))
})

test('登记拒绝短 ID、已消失镜像、通用镜像和错误架构，来源写入失败不得报告成功', t => {
  const other = metadata('b', 'postgres:fixture')
  other.Config.Labels = {}
  const f = fixture(t, [metadata('a', identity.tag, identity.fingerprint), other, metadata('c', 'runtime:other', id('c'), 'arm64')])
  const register = image => f.call('runtime-image-register', ['--image', image, '--arch', 'amd64'])
  assert.throws(() => register(identity.tag), /完整 Image ID/)
  assert.throws(() => register(id('d')), /重新读取镜像列表/)
  for (const char of ['b', 'c']) {
    const result = register(id(char))
    assert.equal(result.image.standard, false)
    assert.equal(result.image.compatibility, undefined)
    assert.ok(result.image.warnings.length > 0)
  }
  f.state({})
  writeFileSync(join(f.root, '.hep/state/runtime-images/proofs'), 'blocked')
  assert.throws(() => register(id('a')), /Runtime 来源记录未保存/)
})

test('默认登记的镜像字节缺失时显示不可用，即使同名 tag 指向其他镜像', t => {
  const f = fixture(t, [metadata('b', identity.tag, identity.fingerprint)])
  f.state({ selected: { id: id('a'), tag: identity.tag, arch: 'amd64', fingerprint: identity.fingerprint } })
  const report = f.call('runtime-image-list', ['--arch', 'amd64'])
  assert.equal(report.selected.id, id('a'))
  assert.equal(report.selected.local, false)
  assert.equal(report.selected.exportable, false)
  assert.equal(report.items[0].local, true)
})

test('部署命令按新实例实际使用的默认 ID 检查镜像，不扫描目录或改写登记', t => {
  const f = fixture(t, [metadata('b', identity.tag, identity.fingerprint)])
  const selection = { id: id('a'), tag: identity.tag, arch: 'amd64', fingerprint: identity.fingerprint }
  f.state({ selected: selection })
  const before = readFileSync(f.registry, 'utf8')

  const missing = f.call('runtime-image-readiness')
  assert.equal(missing.state, 'missing')
  assert.equal(missing.reference, id('a'))
  assert.equal(readFileSync(f.registry, 'utf8'), before)
  assert.deepEqual(f.calls().filter(args => args[0] === 'image').map(args => args.slice(1, 3)), [['inspect', id('a')]])

  f.state({ selected: { ...selection, id: id('b') } })
  const ready = f.call('runtime-image-readiness')
  assert.equal(ready.state, 'ready')
  assert.equal(ready.image_id, id('b'))
})

test('其他dataRoot无容器的默认、登记、pending和回退引用保护同宿主镜像', t => {
  for (const mode of ['default', 'registered', 'pending', 'rollback']) {
    const images = 'abc'.split('').map(char => metadata(char, `hep_standard_image:${char}`, identity.fingerprint))
    const f = fixture(t, images), other = join(f.root, 'workspace-b'), directory = join(other, '.hep/state/instances/other-instance')
    mkdirSync(join(other, '.hep/state/runtime-images'), { recursive: true })
    const registry = { schemaVersion: 1, environment: 'lab', previousByInstance: {} }
    if (mode === 'default') registry.selected = { id: id('b') }
    else {
      mkdirSync(directory, { recursive: true })
      writeFileSync(join(directory, 'instance.json'), JSON.stringify({ name: 'other-instance', asset_root: other, source_id: 'business:test01', image_id: mode === 'registered' ? id('b') : id('a') }))
      if (mode === 'rollback') registry.previousByInstance['other-instance'] = { id: id('b') }
      if (mode === 'pending') writeFileSync(join(directory, 'runtime-image-switch.json'), JSON.stringify({ status: 'switching', previous: { image_id: id('a') }, image: { image_id: id('b') } }))
    }
    writeFileSync(join(other, '.hep/state/runtime-images/registry.json'), JSON.stringify(registry))
    f.state({ selected: { id: id('a') }, verifiedById: Object.fromEntries(images.map(image => [image.Id, { id: image.Id, arch: 'amd64', fingerprint: identity.fingerprint, source: { kind: 'build-evidence' } }])) })
    const synced = f.call('runtime-image-sync', [], other)
    assert.deepEqual(synced.warnings, [])
    const preview = f.call('runtime-image-prune', ['--dry-run'])
    assert.ok(preview.protected_image_ids.includes(id('b')), mode)
    assert.ok(!preview.candidates.some(image => image.id === id('b')), mode)
    const pruned = f.call('runtime-image-prune')
    assert.ok(!pruned.deleted.includes(id('b')), mode)
    assert.ok(JSON.parse(readFileSync(f.docker)).images.some(image => image.Id === id('b')), mode)
  }
})

test('切换无tag默认先保留旧镜像，显式prune才删除；内部引用不作为显示别名', t => {
  const images = ['b', 'c'].map(char => metadata(char, undefined, identity.fingerprint)), f = fixture(t, images)
  f.state({ verifiedById: Object.fromEntries(images.map(image => [image.Id, { id: image.Id, arch: 'amd64', fingerprint: identity.fingerprint, source: { kind: 'build-evidence' } }])) })
  f.call('runtime-image-select', ['--image', id('b')])
  f.call('runtime-image-select', ['--image', id('c')])
  const kept = JSON.parse(readFileSync(f.docker)).images.find(image => image.Id === id('b'))
  assert.ok(kept)
  assert.ok(kept.RepoTags.some(tag => tag.startsWith('hep-runtime-cache:')))
  const listed = f.call('runtime-image-list').items.find(image => image.id === id('b'))
  assert.equal(listed.tag, undefined)
  assert.deepEqual(listed.tags, [])
  const pruned = f.call('runtime-image-prune')
  assert.deepEqual(pruned.deleted, [id('b')])
  assert.ok(JSON.parse(readFileSync(f.docker)).images.some(image => image.Id === id('c')))
})

test('清理快照后新增其他工作区引用仍保留镜像，禁止按Image ID抹去新tag', t => {
  const image = metadata('b', undefined, identity.fingerprint), f = fixture(t, [image], { lateReference: id('b') })
  f.state({ verifiedById: { [id('b')]: { id: id('b'), arch: 'amd64', fingerprint: identity.fingerprint, source: { kind: 'build-evidence' } } } })
  const report = f.call('runtime-image-prune', ['--image-ids-json', JSON.stringify([id('b')])])
  assert.deepEqual(report.deleted, [])
  assert.deepEqual(report.failed, [])
  assert.ok(report.protected_image_ids.includes(id('b')))
  assert.ok(JSON.parse(readFileSync(f.docker)).images[0].RepoTags.some(tag => tag.startsWith('hep-runtime-reference:other-workspace-')))
  assert.ok(f.calls().filter(args => args[0] === 'image' && args[1] === 'rm').every(args => !args[2].startsWith('sha256:')))
})

test('独立proof并发验证保留全部镜像，且不覆写期间Python更新的回退登记', async t => {
  const images = 'abc'.split('').map(char => metadata(char, `hep_standard_image:${char}`, identity.fingerprint))
  const f = fixture(t, images), barrier = join(f.root, 'barrier'), node = join(f.root, 'bin/barrier-node')
  mkdirSync(barrier)
  f.state({ previousByInstance: { instance: { id: id('a') } } })
  writeFileSync(node, `#!${process.execPath}
import {existsSync,writeFileSync} from 'node:fs';import {join} from 'node:path';import {execFileSync} from 'node:child_process';import {setTimeout} from 'node:timers/promises';
const args=process.argv.slice(2);
const root=process.env.FIXTURE_BARRIER,marker=join(root,String(process.ppid));
if(args.includes('--image-identity-for')&&!existsSync(marker)){writeFileSync(marker,'ready');const end=Date.now()+10000;while(!existsSync(join(root,'release'))){if(Date.now()>end)throw Error('barrier timeout');await setTimeout(10)}}
process.stdout.write(execFileSync(${JSON.stringify(process.execPath)},args));
`, { mode: 0o755 })
  const pending = ['b', 'c'].map(char => {
    const evidence = join(f.root, `evidence-${char}.json`)
    writeFileSync(evidence, JSON.stringify({ build_status: 'pass', local_image_id: id(char), platform: 'linux/amd64', image_build_fingerprint: identity.fingerprint,
      source_commit: char.repeat(40), source_tree: '2'.repeat(40), image_input_digests: { Dockerfile: id(char) } }))
    return new Promise(resolveDone => {
      const child = spawn(process.execPath, [join(repo, 'platform/deploy/cli.mts'), 'runtime-image-validate', '--data-root', f.root, '--image', id(char), '--evidence', evidence],
        { env: { ...f.environment, HEP_NODE: node, FIXTURE_BARRIER: barrier } })
      let error = ''; child.stderr.on('data', bytes => { error += bytes }); child.stdout.resume()
      child.on('error', error => resolveDone({ code: 1, error: error.message })); child.on('close', code => resolveDone({ code, error }))
    })
  })
  const deadline = Date.now() + 10000
  while (readdirSync(barrier).filter(name => /^\d+$/.test(name)).length < 2 && Date.now() < deadline) await new Promise(done => setTimeout(done, 10))
  assert.equal(readdirSync(barrier).filter(name => /^\d+$/.test(name)).length, 2)
  f.state({ previousByInstance: { instance: { id: id('b') } } })
  writeFileSync(join(barrier, 'release'), 'go')
  for (const result of await Promise.all(pending)) assert.equal(result.code, 0, result.error)
  const proofs = join(f.root, '.hep/state/runtime-images/proofs')
  assert.ok(existsSync(join(proofs, 'b'.repeat(64) + '.json')))
  assert.ok(existsSync(join(proofs, 'c'.repeat(64) + '.json')))
  assert.equal(JSON.parse(readFileSync(f.registry)).previousByInstance.instance.id, id('b'))
  const listed = f.call('runtime-image-list')
  for (const char of ['b', 'c']) assert.equal(listed.items.find(image => image.id === id(char)).standard, true)
})

test('显式构建证据固定旧标准版本，选择不受当前源码指纹变化影响', t => {
  const old = metadata('b', 'hep_standard_image:old')
  const configuration = JSON.stringify({ architecture: old.Architecture, os: old.Os, config: old.Config })
  old.Id = 'sha256:' + sha256Text(configuration)
  const f = fixture(t, [old], { load: old.RepoTags })
  const archive = join(f.root, 'runtime.tar')
  const files = join(f.root, 'runtime')
  const configPath = old.Id.slice(7) + '.json'
  mkdirSync(files)
  writeFileSync(join(files, configPath), configuration)
  writeFileSync(join(files, 'manifest.json'), JSON.stringify([{ Config: configPath, RepoTags: old.RepoTags, Layers: [] }]))
  execFileSync('tar', ['-C', files, '-cf', archive, 'manifest.json', configPath])
  const evidence = join(f.root, 'build.json')
  writeFileSync(evidence, JSON.stringify({ build_status: 'pass', local_image_id: old.Id, platform: 'linux/amd64', image_build_fingerprint: id('b'),
    source_commit: '1'.repeat(40), source_tree: '2'.repeat(40), image_input_digests: { Dockerfile: id('c') } }))
  const imported = f.call('runtime-image-import', ['--archive', archive, '--evidence', evidence, '--arch', 'amd64'])
  assert.equal(imported.imported.id, old.Id)
  assert.equal(imported.imported.source.kind, 'build-evidence')
  const retained = platformRuntimeArchive(f.root, { id: old.Id, arch: 'amd64', fingerprint: id('b') })
  assert.equal(sha256File(retained.path), sha256File(archive))
  const selected = f.call('runtime-image-select', ['--image', old.Id, '--arch', 'amd64'])
  assert.equal(selected.selected.id, old.Id)
  const report = f.call('runtime-image-list', ['--arch', 'amd64'])
  assert.equal(report.selected.id, old.Id)
  assert.equal(report.items[0].standard, true)
  assert.equal(report.items[0].exportable, true)
  assert.equal(report.items[0].source.commit, '1'.repeat(40))
  assert.equal(JSON.parse(readFileSync(f.registry)).selected.id, old.Id)
})

test('错误架构和缺少基础物件都拒绝替换既有默认值', t => {
  const f = fixture(t, [metadata('a', identity.tag, identity.fingerprint, 'arm64'),
    { ...metadata('b', 'hep_standard_image:no-browser'), ProbeError: 'chromium missing' }])
  f.state({ selected: { id: id('c'), arch: 'amd64' } })
  const before = readFileSync(f.registry, 'utf8')
  assert.throws(() => f.call('runtime-image-select', ['--image', id('a'), '--arch', 'amd64']), /架构不符/)
  assert.throws(() => f.call('runtime-image-select', ['--image', id('b')]), /chromium missing/)
  assert.equal(readFileSync(f.registry, 'utf8'), before)
  assert.equal(f.calls().some(args => args[0] === 'image' && args[1] === 'tag'), false)
})

test('无proof和构建指纹的镜像仍可设为默认，列表保留选择并报告差异', t => {
  const image = metadata('a', 'local/hep_standard_image:editable'); image.Config.Labels = {}
  const f = fixture(t, [image])
  const selected = f.call('runtime-image-select', ['--image', image.Id])
  assert.equal(selected.selected.id, image.Id)
  assert.equal(selected.selected.fingerprint, '')
  assert.ok(selected.warnings.some(value => value.includes('指纹不符')))
  const listed = f.call('runtime-image-list')
  assert.equal(listed.selected.id, image.Id)
  assert.equal(listed.items[0].standard, false)
  assert.ok(listed.items[0].compatibility.checkedAt)
})

test('构建证据错误只提醒，实际镜像可选择且不伪造已验证来源', t => {
  const image = metadata('b', 'local/hep_standard_image:changed'), f = fixture(t, [image]), evidence = join(f.root, 'evidence.json')
  writeFileSync(evidence, JSON.stringify({ build_status: 'pass', local_image_id: id('c'), source_commit: 'wrong' }))
  const selected = f.call('runtime-image-select', ['--image', image.Id, '--evidence', evidence])
  assert.equal(selected.selected.id, image.Id)
  assert.equal(selected.selected.source, undefined)
  assert.ok(selected.warnings.some(value => value.includes('构建证据与镜像')))
  const record = JSON.parse(readFileSync(join(f.root, '.hep/state/runtime-images/proofs', 'b'.repeat(64) + '.json'), 'utf8'))
  assert.equal(record.source, undefined)
  assert.ok(record.compatibility.checkedAt)
})

test('可选来源记录目录不可用时只提醒，仍保存用户默认镜像选择', t => {
  const image = metadata('a', identity.tag, identity.fingerprint), f = fixture(t, [image])
  f.state({})
  const proofs = join(f.root, '.hep/state/runtime-images/proofs')
  writeFileSync(proofs, '保留已有文件\n')
  const result = f.call('runtime-image-select', ['--image', image.Id])
  assert.equal(result.selected.id, image.Id)
  assert.equal(readFileSync(proofs, 'utf8'), '保留已有文件\n')
})

test('清理派生真实候选，保护默认/回退/停止容器/登记引用，实际删除不使用force', t => {
  const images = 'abcdef'.split('').map(char => metadata(char, `hep_standard_image:${char}`))
  const f = fixture(t, images, { containers: [id('c')] })
  const proof = Object.fromEntries(images.slice(0,5).map(image => [image.Id, { id: image.Id, arch: 'amd64', fingerprint: image.Config.Labels['org.harness-engineering-platform.dsh.image-build-fingerprint'], source: { kind: 'build-evidence' } }]))
  f.state({ selected: { id: id('a') }, previousByInstance: { previous: { id: id('b') } }, verifiedById: proof })
  const instance = join(f.root, '.hep/state/instances/stopped')
  mkdirSync(instance, { recursive: true }); writeFileSync(join(instance, 'instance.json'), JSON.stringify({ image_id: id('d') }))
  const prior = join(f.root, '.hep/state/instances/previous')
  mkdirSync(prior, { recursive: true }); writeFileSync(join(prior, 'instance.json'), JSON.stringify({ image_id: id('a') }))
  const preview = f.call('runtime-image-prune', ['--dry-run'])
  assert.deepEqual(preview.candidates.map(item => item.id), [id('e')])
  assert.equal(preview.dry_run, true)
  assert.deepEqual(preview.deleted, [])
  assert.ok(!f.calls().some(args => args[0] === 'image' && args[1] === 'rm'))
  const actual = f.call('runtime-image-prune')
  assert.deepEqual(actual.deleted, [id('e')])
  assert.equal(actual.dry_run, false)
  assert.ok(f.calls().filter(args => args[0] === 'image' && args[1] === 'rm').every(args => !args[2].startsWith('sha256:')), '只删除精确别名，不用ID抹掉并发引用')
  assert.deepEqual(actual.protected_image_ids.sort(), ['a','b','c','d'].map(id).sort())
})

test('启用 PostgreSQL 登记后镜像引用采用登记查询，查询失败不回退到旧文件或删除镜像', t => {
  const images = ['a', 'b'].map(char => metadata(char, `hep_standard_image:${char}`))
  const f = fixture(t, images)
  const program = join(f.root, 'program')
  mkdirSync(join(program, 'config'), { recursive: true })
  mkdirSync(join(program, 'platform/store'), { recursive: true })
  symlinkSync(join(repo, 'platform/plugin'), join(program, 'platform/plugin'), 'dir')
  const database = join(program, 'config/database-url')
  writeFileSync(database, 'postgres://fixture@127.0.0.1:1/fixture\n', { mode: 0o600 })
  writeFileSync(join(program, 'config/hep-platform.env'), `HEP_INSTANCE_PG_ENABLED=true\nHEP_DATABASE_URL_FILE=${database}\n`)
  const legacy = join(f.root, '.hep/state/instances/legacy')
  mkdirSync(legacy, { recursive: true })
  writeFileSync(join(legacy, 'instance.json'), JSON.stringify({ name: 'legacy', image_id: id('b') }))
  const registry = join(program, 'platform/store/instances.mts')
  writeFileSync(registry, `export async function listInstances() { return ${JSON.stringify([{ payload: { name: 'registered', image_id: id('b') } }])} }\n`)
  const usage = f.call('runtime-image-usage', ['--program-root', program, '--image-id', id('b')])
  assert.equal(usage.registry, 'postgres')
  assert.deepEqual(usage.instances, [{ name: 'registered', image_id: id('b') }])
  f.state({ verifiedById: { [id('a')]: { id: id('a'), source: { kind: 'build-evidence' } } } })
  writeFileSync(registry, 'export async function listInstances() { throw new Error("模拟登记不可达") }\n')
  assert.throws(() => f.call('runtime-image-usage', ['--program-root', program, '--image-id', id('b')]), /模拟登记不可达/)
  const preview = f.call('runtime-image-prune', ['--program-root', program])
  assert.deepEqual(preview.deleted, [])
  assert.match(preview.warnings[0], /模拟登记不可达/)
  assert.ok(!f.calls().some(([kind, operation]) => kind === 'image' && operation === 'rm'))
})

test('Runtime 实例切换拒绝路径穿越名称', async () => {
  await assert.rejects(updateRuntimeInstance(repo, '/tmp/runtime-image-test', '../outside', { id: id('a'), tag: 'fixture/runtime:v1', fingerprint: id('b'), arch: 'amd64' }), /实例名无效/)
})

function switchState(f, before, images) {
  const directory = join(f.root, '.hep/state/instances/runtime-fixture')
  mkdirSync(directory, { recursive: true })
  writeFileSync(join(directory, 'instance.json'), JSON.stringify({ name: 'runtime-fixture', source_id: 'business:runtime-fixture', port: 23841,
    image_id: id(before), image_tag: `hep_standard_image:${before}`, image_platform: 'linux/amd64', image_build_fingerprint: identity.fingerprint }))
  f.state({ previousByInstance: { 'runtime-fixture': { id: id('a'), tag: 'hep_standard_image:a', arch: 'amd64', fingerprint: identity.fingerprint } },
    verifiedById: Object.fromEntries(images.map(image => [image.Id, { id: image.Id, arch: 'amd64', fingerprint: identity.fingerprint,
      source: { kind: 'build-evidence', commit: '1'.repeat(40), tree: '2'.repeat(40) } }])) })
  return directory
}
const snapshot = char => ({ image_id: id(char), image_tag: `hep_standard_image:${char}`, image_platform: 'linux/amd64', image_build_fingerprint: identity.fingerprint })

test('并发等待后回执previous来自Python锁内真实前态，Node不覆盖Python登记', t => {
  const images = 'abc'.split('').map(char => metadata(char, `hep_standard_image:${char}`, identity.fingerprint))
  // Node 预检时仍看到 A；Python 获锁时另一个切换已完成 A→B。
  const f = fixture(t, images, { previous: snapshot('b'), expectedTarget: id('c') })
  switchState(f, 'a', images)
  const report = f.call('runtime-image-update-instance', ['--instance', 'runtime-fixture', '--image-id', id('c'), '--image-tag', 'hep_standard_image:c', '--fingerprint', identity.fingerprint])
  assert.equal(report.previous.id, id('b'))
  assert.equal(JSON.parse(readFileSync(f.registry)).previousByInstance['runtime-fixture'].id, id('b'))
})

test('已完成切换缺少前一镜像元信息时仅提醒，不补造回退记录；无目标的回退仍明确失败', async t => {
  const images = ['a', 'b'].map(char => metadata(char, `hep_standard_image:${char}`, identity.fingerprint))
  const f = fixture(t, images, { previous: {}, expectedTarget: id('b') })
  switchState(f, 'a', images)
  f.state({ previousByInstance: {} })
  const report = f.call('runtime-image-update-instance', ['--instance', 'runtime-fixture', '--image-id', id('b'), '--fingerprint', identity.fingerprint])
  assert.equal(report.result.status, 'updated')
  assert.equal(report.target.id, id('b'))
  assert.equal(report.previous, undefined)
  assert.ok(report.warnings.some(value => value.includes('未补写回退目标')))
  assert.deepEqual(JSON.parse(readFileSync(f.registry, 'utf8')).previousByInstance, {})
  await assert.rejects(rollbackRuntimeInstance(fileRegistryProgram, f.root, 'runtime-fixture'), /没有可回退的 Runtime 镜像记录/)
})

test('已完成切换的前一镜像已删除且无架构登记时只提醒，回执不伪造架构', t => {
  const images = ['a', 'b'].map(char => metadata(char, `hep_standard_image:${char}`, identity.fingerprint))
  const f = fixture(t, images, { previous: { image_id: id('c') }, expectedTarget: id('b') })
  switchState(f, 'a', images)
  f.state({ previousByInstance: {} })
  const report = f.call('runtime-image-update-instance', ['--instance', 'runtime-fixture', '--image-id', id('b'), '--fingerprint', identity.fingerprint])
  assert.equal(report.result.status, 'updated')
  assert.equal(report.previous.id, id('c'))
  assert.equal(report.previous.arch, undefined)
  assert.equal(report.previous.os, undefined)
  assert.ok(report.warnings.some(value => value.includes('前一镜像架构未取得')))
  assert.equal(JSON.parse(readFileSync(f.registry, 'utf8')).previousByInstance['runtime-fixture'].arch, undefined)
  assert.throws(() => f.call('runtime-image-rollback', ['--instance', 'runtime-fixture']), /No such image/)
})

test('实例更新的来源、指纹与proof差异只提醒，执行时使用实际镜像身份', t => {
  const target = metadata('b', 'local/runtime:editable'); target.Config.Labels = {}
  const images = [metadata('a', 'hep_standard_image:a', identity.fingerprint), target]
  const f = fixture(t, images, { previous: snapshot('a'), expectedTarget: id('b') })
  switchState(f, 'a', images)
  f.state({ previousByInstance: {} })
  const report = f.call('runtime-image-update-instance', ['--instance', 'runtime-fixture', '--image-id', id('b'), '--image-tag', 'source:outdated', '--fingerprint', id('c')])
  assert.equal(report.target.id, id('b'))
  assert.equal(report.target.tag, 'local/runtime:editable')
  assert.equal(report.target.fingerprint, undefined)
  assert.equal(report.result.status, 'updated')
  assert.ok(report.warnings.some(value => value.includes('指纹不符')))
})

test('B到C中断时pending的previous B优先于registry里A，已完成回执也优先于旧缓存', t => {
  for (const status of ['switching', 'recovering', 'recovery_required', 'updated']) {
    const images = 'abc'.split('').map(char => metadata(char, `hep_standard_image:${char}`, identity.fingerprint))
    const f = fixture(t, images, { previous: snapshot('b'), expectedTarget: id('b') })
    const directory = switchState(f, 'c', images)
    writeFileSync(join(directory, 'runtime-image-switch.json'), JSON.stringify({ name: 'runtime-fixture', status, previous: snapshot('b') }))
    const report = f.call('runtime-image-rollback', ['--instance', 'runtime-fixture'])
    assert.equal(report.target.id, id('b'), status)
  }
})

test('无tag已验证标准镜像可选作默认并用ID执行已有实例切换', t => {
  const images = [metadata('a', 'hep_standard_image:a', identity.fingerprint), metadata('b', undefined, identity.fingerprint)]
  const f = fixture(t, images, { previous: snapshot('a'), expectedTarget: id('b'), idOnly: true })
  switchState(f, 'a', images)
  const listed = f.call('runtime-image-list', ['--arch', 'amd64']).items.find(image => image.id === id('b'))
  assert.equal(listed.standard, true)
  const selected = f.call('runtime-image-select', ['--image', id('b')]).selected
  assert.equal(selected.id, id('b'))
  assert.equal(selected.tag, id('b'))
  const switched = f.call('runtime-image-update-instance', ['--instance', 'runtime-fixture', '--image-id', id('b'), '--fingerprint', identity.fingerprint])
  assert.equal(switched.target.id, id('b'))
})


test('显式清理范围不包含预览之后的其他候选，受保护ID仅跳过', t => {
  const images = 'abc'.split('').map(char => metadata(char, `hep_standard_image:${char}`, identity.fingerprint))
  const f = fixture(t, images)
  f.state({ selected: { id: id('a') }, verifiedById: Object.fromEntries(images.map(image => [image.Id, { id: image.Id, arch: 'amd64', fingerprint: identity.fingerprint, source: { kind: 'fixture' } }])) })
  const result = f.call('runtime-image-prune', ['--image-ids-json', JSON.stringify([id('a'), id('b')])])
  assert.deepEqual(result.deleted, [id('b')]); assert.deepEqual(result.skipped_image_ids, [id('a')])
  assert.equal(JSON.parse(readFileSync(f.docker, 'utf8')).images.some(image => image.Id === id('c')), true)
})


test('同一dataRoot跨environment上下文仍可list/select/update/rollback，只有显式选择更新标签', t => {
  const images = [metadata('a', 'hep_standard_image:a', identity.fingerprint), metadata('b', 'hep_standard_image:b', identity.fingerprint)]
  const f = fixture(t, images, { previous: snapshot('a') })
  switchState(f, 'a', images)
  const before = JSON.parse(readFileSync(f.registry, 'utf8')), previous = before.previousByInstance
  f.state({ ...before, selected: { id: id('a'), tag: 'hep_standard_image:a', arch: 'amd64', fingerprint: identity.fingerprint } })
  const listed = f.call('runtime-image-list', ['--environment', 'acceptance-amd64', '--arch', 'amd64'])
  assert.equal(listed.selected.id, id('a')); assert.equal(listed.registry_environment, 'lab')
  assert.equal(JSON.parse(readFileSync(f.registry, 'utf8')).environment, 'lab', 'list不改来源标签')
  const selected = f.call('runtime-image-select', ['--environment', 'acceptance-amd64', '--image', id('b')])
  assert.equal(selected.selected.id, id('b'))
  const state = JSON.parse(readFileSync(f.registry, 'utf8'))
  assert.equal(state.environment, 'acceptance-amd64'); assert.deepEqual(state.previousByInstance, previous)
  const switched = f.call('runtime-image-update-instance', ['--environment', 'display-context', '--instance', 'runtime-fixture', '--image-id', id('b'), '--fingerprint', identity.fingerprint])
  assert.equal(switched.target.id, id('b'))
  const rolled = f.call('runtime-image-rollback', ['--environment', 'lab', '--instance', 'runtime-fixture'])
  assert.equal(rolled.target.id, id('a'))
  assert.equal(JSON.parse(readFileSync(f.registry, 'utf8')).environment, 'acceptance-amd64', '实例切换不改默认选择标签')
})
