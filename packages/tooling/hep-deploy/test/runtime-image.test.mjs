import assert from 'node:assert/strict'
import { runtimeArchiveFixture } from './base-image-fixture.mjs'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import test, { after } from 'node:test'
import { rollbackRuntimeInstance, updateRuntimeInstance } from '../runtime-image.mts'
import { retainPlatformRuntimeArchive } from '../runtime-image-archive.mts'
import { prepareResilienceProgram } from '../../../../tests/support/resilience-program.mts'
import { writeNativeHarnessFixture } from '../../../../tests/support/business-workspace.mjs'
import { standardImage } from '../../../runtime/hep-business-runtime/adapter/image-identity.mts'
import { managedRuntimeFileRoot } from '../../../runtime/hep-business-runtime/adapter/instance-assets.ts'

const repo = new URL('../../../..', import.meta.url).pathname
const standardBuild = standardImage({ platform: 'linux/amd64' })
const identity = { tag: standardBuild.local_image_tag, fingerprint: standardBuild.build_fingerprint }
const fileRegistryProgram = mkdtempSync(join(tmpdir(), 'hep-runtime-image-program-'))
after(() => rmSync(fileRegistryProgram, { recursive: true, force: true }))
function prepareFileRegistryProgram(program) {
  prepareResilienceProgram(program, repo)
  symlinkSync(join(repo, 'node_modules'), join(program, 'node_modules'), 'dir')
  mkdirSync(join(program, 'config'))
  // 文件登记用例与部署现场的正式 PostgreSQL 配置独立。
  mkdirSync(join(program, '.hep/state/config'), { recursive: true })
  writeFileSync(join(program, '.hep/state/config/hep-platform.env'), 'HEP_INSTANCE_PG_ENABLED=false\nHEP_EVALUATION_PG_ENABLED=false\n')
}
prepareFileRegistryProgram(fileRegistryProgram)
const id = char => `sha256:${char.repeat(64)}`
function workspaceTag(root, imageId) {
  const identity = createHash('sha256').update(root).digest('hex').slice(0, 20)
  return 'hep-runtime-reference:' + identity + '-' + imageId.slice(7)
}
function metadata(char, tag, fingerprint = id(char), arch = 'amd64') {
  return { Id: id(char), Architecture: arch, Os: 'linux', Size: 123456, Created: '2026-11-15T00:00:00Z',
    Config: { Labels: { 'org.harness-engineering-platform.dsh.image-build-fingerprint': fingerprint } }, RepoTags: tag ? [tag] : [] }
}
function fixture(t, images, options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'hep-runtime-image-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'bin'))
  const data = join(root, 'docker.json'), calls = join(root, 'calls.jsonl')
  writeFileSync(data, JSON.stringify({ images, containers: options.containers ?? [], load: options.load ?? [], checkLock: options.checkLock,
    failCacheFor: options.failCacheFor, missingImageErrors: options.missingImageErrors, pruneAliasMove: options.pruneAliasMove,
    lateReference: options.lateReference, inspectError: options.inspectError, inspectDelay: options.inspectDelay }))
  const executable = join(root, 'bin/docker')
  writeFileSync(executable, `#!${process.execPath}
import { appendFileSync, existsSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
const stateFile = ${JSON.stringify(data)}
const args = process.argv.slice(2), state = JSON.parse(readFileSync(stateFile, 'utf8'))
appendFileSync(${JSON.stringify(calls)}, JSON.stringify(args)+'\\n')
const expectLock = state.checkLock === 'after-acquire' ? existsSync(process.env.FIXTURE_LOCK_ACQUISITIONS) : state.checkLock
if (expectLock) {
  const lock = openSync('/run/lock/harness-engineering-platform-dsh-dev-startup.lock', 'r')
  const probe = spawnSync('/usr/bin/flock', ['--nonblock', '3'], { stdio: ['ignore', 'ignore', 'ignore', lock] })
  if (probe.status !== 1) { console.error('Docker fixture expected the existing host instance lock'); process.exit(1) }
}
if (args[0]==='version') { console.log(JSON.stringify({Os:'linux',Arch:'amd64'})); process.exit(0) }
const version = ${JSON.stringify(standardBuild.cli_version)}
if (args[0] === 'run' && args.at(-2) === '/opt/dsh/apps/cli/lib/bin.js' && args.at(-1) === '--version') {
  const image = state.images.find(image => image.Id === args.at(-3));
  if (!image || image.ProbeError) { console.error(image?.ProbeError ?? '镜像不可用'); process.exit(1); }
  console.log(image.ProbeVersion ?? version); process.exit(0);
}
const probeIndex = args.lastIndexOf('-e');
if (args[0] === 'run' && probeIndex > 0 && state.images.some(image => image.Id === args[probeIndex - 1])) {
  const image = state.images.find(image => image.Id === args[probeIndex - 1]);
  if (image.ProbeError) { console.error(image.ProbeError); process.exit(1) }
  if (['managed', 'standalone', 'standard'].includes(args[probeIndex + 2]) &&
      args[probeIndex + 1].includes('/opt/dsh/apps/cli/lib/bin.js')) console.log(image.ProbeVersion ?? version)
  process.exit(0)
}
if (args[0]==='load') { for(const value of state.load) console.log('Loaded image: '+value); process.exit(0) }
if (state.instance && args[0] === 'ps' && args.some(value => value.startsWith('label=com.docker.compose.project='))) {
  const instance = state.instance;
  if (instance.running) console.log(JSON.stringify({ID:instance.container,ConfigFiles:instance.foreignConfig ?? instance.directory+'/compose.yaml',WorkingDir:instance.directory}));
  process.exit(0);
}
if (state.instance && args[0] === 'inspect' && args[1] === state.instance.container) {
  const instance = state.instance;
  console.log(JSON.stringify([{Id:instance.container,Image:instance.running,State:{Running:true,StartedAt:instance.startedAt},Mounts:[{Destination:'/var/lib/dsh',Source:instance.home}]}]));
  process.exit(0);
}
if (state.instance && args[0] === 'compose') {
  if (args.includes('config')) process.exit(0);
  const instance = state.instance, selected = process.env.DSH_IMAGE_TAG;
  if (args.includes('up') && args.includes('--force-recreate') && !args.includes('--always-recreate-deps') && selected) {
    const expectedFile = instance.expectedLoad;
    const expected = existsSync(expectedFile) && JSON.parse(readFileSync(expectedFile, 'utf8'));
    instance.boots.push({id:selected,nonce:expected?.nonce,digest:expected?.configuration_digest,fallback:process.env.DSH_FALLBACK_VOLUME,home:process.env.DSH_HOME_HOST});
    if (!instance.rebuildFailures?.includes(selected)) {
      instance.running=selected;
      instance.container=(String(instance.boots.length % 10)).repeat(64);
      instance.startedAt='2026-11-15T00:00:0'+(instance.boots.length%10)+'Z';
    }
    writeFileSync(stateFile, JSON.stringify(state));
    if (instance.rebuildFailures?.includes(selected)) { console.error('模拟重建失败'); process.exit(2); }
    process.exit(0);
  }
  process.exit(2);
}
if (state.instance && args[0] === 'exec' && args.at(-1) === '/tmp/hep-asset-load.json') {
  const instance = state.instance, expected = JSON.parse(readFileSync(instance.expectedLoad,'utf8'));
  if (instance.loadFailures?.includes(instance.running)) console.log(JSON.stringify({ok:false,nonce:expected.nonce,error:'模拟目标原生装载失败'}));
  else console.log(JSON.stringify({ok:true,nonce:expected.nonce,source_id:expected.source_id,digest:expected.digest,preset_id:expected.preset_id,
    files_digest:'sha256:'+createHash('sha256').update(JSON.stringify(expected.files)).digest('hex'),loaded_at:instance.startedAt,pid:123}));
  process.exit(0);
}
if (args[0]==='ps') { console.log(state.containers.map((_,i)=>'container-'+i).join('\\n')); process.exit(0) }
if (args[0]==='inspect') { console.log(JSON.stringify(state.containers.map(Image=>({Image})))); process.exit(0) }
if (args[0]==='image' && args[1]==='ls') { for(const image of state.images) for(const tag of image.RepoTags.length?image.RepoTags:['<none>:<none>']) { const split=tag.lastIndexOf(':'); console.log(JSON.stringify({Repository:tag.slice(0,split),Tag:tag.slice(split+1),ID:image.Id})) }; process.exit(0) }
if (args[0]==='image' && args[1]==='inspect') {
  if (state.inspectDelay) await new Promise(resolve => setTimeout(resolve, state.inspectDelay))
  if (state.inspectError) { console.error(state.inspectError); process.exit(1) }
  const image=state.images.find(image=>image.Id===args[2] || image.RepoTags.includes(args[2]));
  if (!image) { console.error(state.missingImageErrors?.[args[2]] ?? 'No such image: ' + args[2]); process.exit(1) }
  console.log(args.includes('{{.Id}}') ? image.Id : JSON.stringify(args.includes('--format') ? image : [image])); process.exit(0)
}
if (args[0] === 'image' && args[1] === 'tag' && args[2] === state.failCacheFor && args[3].startsWith('hep-runtime-cache:')) {
  console.error('fixture cannot cache old reference'); process.exit(1);
}
if (args[0] === 'image' && args[1] === 'tag') {
  const image = state.images.find(image => image.Id === args[2] || image.RepoTags.includes(args[2]));
  if (!image) process.exit(1);
  const target = args[3];
  for (const other of state.images) other.RepoTags = other.RepoTags.filter(tag => tag !== target);
  image.RepoTags.push(target);
  if (target.startsWith('hep-runtime-prune:') && state.lateReference === image.Id) {
    image.RepoTags.push('hep-runtime-reference:other-workspace-' + image.Id.slice(7));
    delete state.lateReference;
  }
  if (target.startsWith('hep-runtime-prune:') && state.pruneAliasMove?.from === image.Id) {
    const { alias, to } = state.pruneAliasMove;
    image.RepoTags = image.RepoTags.filter(tag => tag !== alias);
    state.images.find(item => item.Id === to).RepoTags.push(alias);
    delete state.pruneAliasMove;
  }
  writeFileSync(stateFile, JSON.stringify(state)); process.exit(0);
}
if (args[0]==='image' && args[1]==='rm') { if(args.includes('--force')) process.exit(2); const image=state.images.find(image=>image.Id===args[2] || image.RepoTags.includes(args[2])); if(!image)process.exit(1); if(args[2]===image.Id)state.images=state.images.filter(row=>row!==image);else {image.RepoTags=image.RepoTags.filter(tag=>tag!==args[2]);if(!image.RepoTags.length&&!state.containers.includes(image.Id))state.images=state.images.filter(row=>row!==image)};writeFileSync(stateFile,JSON.stringify(state));console.log('Deleted: '+args[2]);process.exit(0) }
process.exit(2)
`, { mode: 0o755 })
  const registry = join(root, '.hep/state/artifacts/runtime-images/registry.json')
  const environment = { ...process.env, PATH: `${join(root, 'bin')}:${process.env.PATH}`, FIXTURE_DOCKER: data, FIXTURE_CALLS: calls,
    HEP_ROOT: fileRegistryProgram, HARNESS_PROGRAM_ROOT: fileRegistryProgram, HEP_DATA_ROOT: root, HARNESS_ASSET_ROOT: root }
  function state(value) { mkdirSync(join(root, '.hep/state/artifacts/runtime-images'), { recursive: true }); writeFileSync(registry, JSON.stringify({ schemaVersion: 1, environment: 'lab', previousByInstance: {}, ...value })) }
  function call(command, args = [], targetRoot = root) {
    const programIndex = args.indexOf('--program-root')
    const program = programIndex < 0 ? fileRegistryProgram : args[programIndex + 1]
    const programArgs = programIndex < 0 ? ['--program-root', program] : []
    const result = spawnSync(process.execPath, ['--experimental-strip-types', join(repo, 'packages/tooling/hep-deploy/cli.mts'), command, ...programArgs, '--data-root', targetRoot, ...args], {
      cwd: repo, encoding: 'utf8', env: { ...environment, HEP_ROOT: program, HARNESS_PROGRAM_ROOT: program,
        HEP_DATA_ROOT: targetRoot, HARNESS_ASSET_ROOT: targetRoot,
        ...(options.noPython ? { HEP_PYTHON: join(root, 'missing-python'), HARNESS_PYTHON: join(root, 'missing-python') } : {}) },
    })
    assert.equal(result.status, 0, result.stderr)
    return JSON.parse(result.stdout)
  }
  return { root, state, call, calls: () => readFileSync(calls, 'utf8').trim().split('\n').map(JSON.parse), registry, docker: data, environment, options }
}

test('镜像目录只列本机 Runtime 候选，显示大小、时间与校验状态', t => {
  const image = metadata('a', identity.tag, identity.fingerprint)
  image.RepoTags.push('local/hep_standard_image:retained')
  const f = fixture(t, [image, metadata('b', 'other/runtime:v1', identity.fingerprint, 'arm64'), metadata('c')])
  const report = f.call('runtime-image-list', ['--arch', 'amd64'])
  assert.equal(report.items.length, 1)
  const [standard] = report.items
  assert.equal(standard.standard, true)
  assert.equal(standard.exportable, false)
  assert.equal(standard.size, 123456)
  assert.equal(standard.created, '2026-11-15T00:00:00Z')
  assert.equal(standard.source.kind, 'current-build')
  assert.deepEqual(standard.tags, image.RepoTags)
  assert.deepEqual(f.calls().filter(args => args[0] === 'image' && args[1] === 'inspect').map(args => args[2]),
    [image.Id, id('b'), id('c')])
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
  const proof = join(f.root, '.hep/state/artifacts/runtime-images/proofs', 'b'.repeat(64) + '.json')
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

function deployWithoutPython(fixture, args, program = fileRegistryProgram) {
  const missingPython = join(fixture.root, 'missing-python')
  return spawnSync(join(repo, 'packages/tooling/hep-deploy/platform-support/dsh-deploy'), [args[0], '--program-root', program, '--data-root', fixture.root, ...args.slice(1)], {
    cwd: fixture.root, encoding: 'utf8', timeout: 25_000,
    env: { ...fixture.environment, HEP_NODE: process.execPath, HEP_PYTHON: missingPython, HARNESS_PYTHON: missingPython },
  })
}

function trackLockAcquisitions(fixture) {
  const observations = join(fixture.root, 'lock-observations')
  fixture.environment.FIXTURE_LOCK_ACQUISITIONS = observations
  const trackedFlock = [
    '#!' + process.execPath,
    "import { spawnSync } from 'node:child_process'",
    "import { appendFileSync, fstatSync, lstatSync } from 'node:fs'",
    "const held = fstatSync(3)",
    "const hostLock = lstatSync('/run/lock/harness-engineering-platform-dsh-dev-startup.lock', { throwIfNoEntry: false })",
    "const result = spawnSync('/usr/bin/flock', process.argv.slice(2), { stdio: ['ignore', 'ignore', 'pipe', 3] })",
    "if (result.status === 0 && hostLock?.dev === held.dev && hostLock.ino === held.ino) appendFileSync(process.env.FIXTURE_LOCK_ACQUISITIONS, 'acquired\\n')",
    "if (result.stderr) process.stderr.write(result.stderr)",
    "process.exit(result.status ?? 2)",
  ].join('\n') + '\n'
  writeFileSync(join(fixture.root, 'bin/flock'), trackedFlock, { mode: 0o755 })
  return () => readFileSync(observations, 'utf8').trim().split('\n').length
}

test('登记公开入口无需宿主 Python，按完整 ID 执行对应 Runtime 核心检查', t => {
  const managed = metadata('a', 'runtime:managed-fixture')
  managed.Config.Labels['io.hep.runtime-role'] = 'managed'
  const historical = metadata('b', 'hep_standard_image:historical-fixture')
  const f = fixture(t, [managed, historical])
  f.state({ selected: { id: id('c') }, previousByInstance: { sample: { id: id('d') } } })
  const before = readFileSync(f.registry)
  for (const image of [managed, historical]) {
    const result = deployWithoutPython(f, ['runtime-image-register', '--image', image.Id])
    assert.equal(result.status, 0, result.stderr)
    const { image: observed } = JSON.parse(result.stdout)
    assert.equal(observed.id, image.Id)
    assert.ok(Number.isFinite(Date.parse(observed.compatibility.checkedAt)))
    const proof = join(f.root, '.hep/state/artifacts/runtime-images/proofs', image.Id.slice(7) + '.json')
    assert.deepEqual(JSON.parse(readFileSync(proof, 'utf8')).compatibility, observed.compatibility)
  }
  const calls = f.calls()
  assert.deepEqual(calls.filter(([action]) => action === 'image'), [
    ['image', 'inspect', managed.Id], ['image', 'inspect', historical.Id],
  ])
  const probes = calls.filter(([action]) => action === 'run')
  assert.deepEqual(probes.map(args => [args.at(-4), args.at(-1)]), [[managed.Id, 'managed'], [historical.Id, 'standard']])
  for (const args of probes) {
    assert.deepEqual(args.slice(0, 7), ['run', '--rm', '--network', 'none', '--pull', 'never', '--read-only'])
    assert.match(args.at(-2), /python3/)
    assert.match(args.at(-2), /standalone-bootstrap\.js/)
  }
  assert.deepEqual(readFileSync(f.registry), before)
})

test('锁损坏、核心缺件或 DSH 版本不匹配时拒绝兼容登记并保留原状态', t => {
  const badVersion = { ...metadata('a', 'hep_standard_image:wrong-version'), ProbeVersion: '0.0.1' }
  const missingCore = { ...metadata('b', 'hep_standard_image:missing-core'), ProbeError: 'chromium missing; token=fixture-private-probe' }
  const invalidRole = metadata('c', 'hep_standard_image:empty-role')
  invalidRole.Config.Labels['io.hep.runtime-role'] = ''
  const f = fixture(t, [badVersion, missingCore, invalidRole])
  f.state({ selected: { id: id('d') }, previousByInstance: { sample: { id: id('e') } } })
  const before = readFileSync(f.registry)
  for (const [image, message] of [[badVersion, /DSH 版本不匹配/], [missingCore, /chromium missing/], [invalidRole, /Runtime 镜像用途无效/]]) {
    const result = deployWithoutPython(f, ['runtime-image-register', '--image', image.Id])
    assert.equal(result.status, 1, result.stdout)
    assert.match(result.stderr, message)
    assert.doesNotMatch(result.stderr, /fixture-private-probe/)
  }
  const program = join(f.root, 'duplicate-lock')
  const lock = join(program, 'packages/runtime/hep-business-runtime/adapter/source.lock.json')
  mkdirSync(join(lock, '..'), { recursive: true })
  writeFileSync(lock, '{"cli_version":"0.0.1","cli_version":"0.0.1"}')
  const result = deployWithoutPython(f, ['runtime-image-register', '--image', badVersion.Id], program)
  assert.equal(result.status, 1, result.stdout)
  assert.match(result.stderr, /无法读取锁定的 DSH 版本/)
  assert.deepEqual(f.calls().filter(([action]) => action === 'run').map(args => args.at(-4)), [badVersion.Id, missingCore.Id])
  assert.equal(existsSync(join(f.root, '.hep/state/artifacts/runtime-images/proofs')), false)
  assert.deepEqual(readFileSync(f.registry), before)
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
  writeFileSync(join(f.root, '.hep/state/artifacts/runtime-images/proofs'), 'blocked')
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
  const f = fixture(t, [metadata('b', identity.tag, identity.fingerprint),
    metadata('c', 'runtime:arm', identity.fingerprint, 'arm64'),
    { ...metadata('d', 'runtime:windows', identity.fingerprint), Os: 'windows' }], { noPython: true })
  const selection = { id: id('a'), tag: identity.tag, arch: 'amd64', fingerprint: identity.fingerprint }
  f.state({ selected: selection })
  const before = readFileSync(f.registry, 'utf8')

  const missing = f.call('runtime-image-readiness')
  assert.equal(missing.state, 'missing')
  assert.equal(missing.reference, id('a'))
  assert.equal(missing.target_platform, 'linux/amd64')
  assert.equal(readFileSync(f.registry, 'utf8'), before)
  assert.deepEqual(f.calls().filter(args => args[0] === 'image').map(args => args.slice(1, 3)), [['inspect', id('a')]])

  f.state({ selected: { ...selection, id: id('b') } })
  const ready = f.call('runtime-image-readiness')
  assert.equal(ready.state, 'ready')
  assert.equal(ready.image_id, id('b'))

  f.state({ selected: { ...selection, id: id('c') } })
  const mismatch = f.call('runtime-image-readiness')
  assert.equal(mismatch.state, 'unavailable')
  assert.match(mismatch.message, /架构不符/)
  f.state({ selected: { ...selection, id: id('d') } })
  assert.match(f.call('runtime-image-readiness').message, /实际 windows\/amd64/)
  f.state({ selected: { ...selection, id: id('b'), fingerprint: id('a') } })
  const wrongFingerprint = f.call('runtime-image-readiness')
  assert.equal(wrongFingerprint.state, 'unavailable')
  assert.match(wrongFingerprint.message, /构建指纹与工作区登记不符/)
  f.state({ verifiedById: { [id('b')]: { id: id('b'), source: { kind: 'build-evidence' } } } })
  const standard = f.call('runtime-image-readiness')
  assert.equal(standard.state, 'ready')
  assert.equal(standard.reference, identity.tag)
  writeFileSync(f.registry, '{')
  const damagedRegistry = f.call('runtime-image-readiness')
  assert.equal(damagedRegistry.state, 'unavailable')
  assert.match(damagedRegistry.message, /无法读取工作区 Runtime 镜像登记/)
  assert.equal(readFileSync(f.registry, 'utf8'), '{')
  assert.equal(existsSync(join(f.root, '.hep/state/artifacts/runtime-images/proofs')), false)
})

test('Docker 权限、连接及代理故障保持不可用状态', t => {
  for (const [inspectError, message] of [
    ['permission denied while trying to connect to the Docker daemon socket', /没有访问 Docker 的权限/],
    ['failed to connect to the docker API: dial unix socket: connect: no such file or directory', /无法连接 Docker 服务/],
    ['proxy error while reading Docker response: No such image', /无法读取默认镜像信息/],
  ]) {
    const f = fixture(t, [], { noPython: true, inspectError })
    f.state({ selected: { id: id('a'), arch: 'amd64', fingerprint: identity.fingerprint } })
    const readiness = f.call('runtime-image-readiness')
    assert.equal(readiness.state, 'unavailable')
    assert.equal(readiness.reference, id('a'))
    assert.match(readiness.message, message)
    assert.deepEqual(f.calls().map(args => args.slice(0, 3)), [['image', 'inspect', id('a')]])
  }
})

test('实例镜像检查从 hep 和产品 CLI 直接进入 Node，支持选定数据根', t => {
  const f = fixture(t, [metadata('b', identity.tag, identity.fingerprint)])
  f.state({ selected: { id: id('b'), tag: identity.tag, arch: 'amd64', fingerprint: identity.fingerprint } })
  const alternate = join(f.root, 'alternate')
  mkdirSync(join(alternate, '.hep/state/artifacts/runtime-images'), { recursive: true })
  writeFileSync(join(alternate, '.hep/state/artifacts/runtime-images/registry.json'), JSON.stringify({
    schemaVersion: 1, selected: { id: id('a'), arch: 'amd64', fingerprint: identity.fingerprint },
  }))
  const unavailable = join(f.root, 'missing-python')
  const call = (entry, args) => spawnSync(join(repo, entry), ['instance', ...args], {
    cwd: f.root, encoding: 'utf8', env: { ...f.environment, HEP_NODE: process.execPath, HEP_PYTHON: unavailable, HARNESS_PYTHON: unavailable },
  })
  for (const entry of ['packages/tooling/hep-deploy/platform-support/hep', 'apps/cli/hep']) {
    const ready = call(entry, ['runtime-image-readiness'])
    assert.equal(ready.status, 0, ready.error?.message ?? ready.stderr)
    assert.equal(JSON.parse(ready.stdout).image_id, id('b'))
    for (const repoArgs of [['--repo', alternate], [`--repo=${alternate}`]]) {
      const missing = call(entry, [...repoArgs, 'runtime-image-readiness'])
      assert.equal(missing.status, 0, missing.error?.message ?? missing.stderr)
      assert.equal(JSON.parse(missing.stdout).reference, id('a'))
    }
    const help = call(entry, ['runtime-image-readiness', '--help'])
    assert.equal(help.status, 0, help.stderr)
    assert.match(help.stdout, /hep instance .*runtime-image-readiness/)
  }
  assert.ok(f.calls().every(([domain, action]) => domain === 'image' && action === 'inspect'))
})

test('Docker 镜像预检以同一截止时间终止迟到的查询', t => {
  const f = fixture(t, [metadata('a', identity.tag, identity.fingerprint)], { noPython: true, inspectDelay: 9000 })
  f.state({ selected: { id: id('a'), arch: 'amd64', fingerprint: identity.fingerprint } })
  const readiness = f.call('runtime-image-readiness')
  assert.equal(readiness.state, 'unavailable')
  assert.equal(readiness.reference, id('a'))
  assert.match(readiness.message, /超时/)
  assert.deepEqual(f.calls().map(args => args.slice(0, 3)), [['image', 'inspect', id('a')]])
})

test('其他dataRoot无容器的默认、登记、pending和回退引用保护同宿主镜像', t => {
  for (const mode of ['default', 'registered', 'pending', 'rollback']) {
    const images = 'abc'.split('').map(char => metadata(char, `hep_standard_image:${char}`, identity.fingerprint))
    const f = fixture(t, images), other = join(f.root, 'workspace-b'), directory = join(other, '.hep/state/instances/other-instance')
    mkdirSync(join(other, '.hep/state/artifacts/runtime-images'), { recursive: true })
    const registry = { schemaVersion: 1, environment: 'lab', previousByInstance: {} }
    if (mode === 'default') registry.selected = { id: id('b') }
    else {
      mkdirSync(directory, { recursive: true })
      writeFileSync(join(directory, 'instance.json'), JSON.stringify({ name: 'other-instance', asset_root: other, source_id: 'business:test01', image_id: mode === 'registered' ? id('b') : id('a') }))
      if (mode === 'rollback') registry.previousByInstance['other-instance'] = { id: id('b') }
      if (mode === 'pending') writeFileSync(join(directory, 'runtime-image-switch.json'), JSON.stringify({ status: 'switching', previous: { image_id: id('a') }, image: { image_id: id('b') } }))
    }
    writeFileSync(join(other, '.hep/state/artifacts/runtime-images/registry.json'), JSON.stringify(registry))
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

test('无通用 Python 时部署入口仍在实例锁内同步真实数据根并缓存旧引用', t => {
  const images = 'abcdef1'.split('').map(char => metadata(char, 'hep_standard_image:' + char))
  const f = fixture(t, images, { checkLock: true })
  const state = JSON.parse(readFileSync(f.docker, 'utf8'))
  const staleTag = workspaceTag(f.root, id('f'))
  const outsideTag = workspaceTag(join(f.root, 'other'), id('1'))
  state.images.find(image => image.Id === id('f')).RepoTags = [staleTag]
  state.images.find(image => image.Id === id('1')).RepoTags = [outsideTag]
  writeFileSync(f.docker, JSON.stringify(state))
  f.state({ selected: { id: id('a') }, previousByInstance: { example: { id: id('c') } } })
  const original = readFileSync(f.registry)
  const directory = join(f.root, '.hep/state/instances/example')
  mkdirSync(directory, { recursive: true })
  writeFileSync(join(directory, 'instance.json'), JSON.stringify({ image_id: id('b') }))
  writeFileSync(join(directory, 'runtime-image-switch.json'), JSON.stringify({
    previous: { image_id: id('c') }, status: 'recovery_required', image: { image_id: id('d') }, previous_manifest: { image_id: id('e') },
  }))
  const alternate = join(f.root, 'alternate')
  symlinkSync(f.root, alternate, 'dir')
  const missingPython = join(f.root, 'missing-python')
  const deploy = () => {
    const result = spawnSync(join(repo, 'packages/tooling/hep-deploy/platform-support/dsh-deploy'), ['runtime-image-sync', '--program-root', fileRegistryProgram, '--data-root', alternate], {
      cwd: f.root, encoding: 'utf8', env: { ...f.environment, HEP_NODE: process.execPath, HEP_PYTHON: missingPython, HARNESS_PYTHON: missingPython },
    })
    assert.equal(result.status, 0, result.stderr)
    return JSON.parse(result.stdout)
  }
  assert.deepEqual(deploy(), { protected_image_ids: 'abcde'.split('').map(id), warnings: [] })
  assert.deepEqual(readFileSync(f.registry), original)
  const observed = JSON.parse(readFileSync(f.docker, 'utf8')).images
  const cache = 'hep-runtime-cache:' + id('f').slice(7)
  assert.deepEqual(observed.find(image => image.Id === id('f')).RepoTags, [cache])
  assert.deepEqual(observed.find(image => image.Id === id('1')).RepoTags, [outsideTag])
  assert.deepEqual(f.calls().slice(-3), [
    ['image', 'tag', id('f'), cache], ['image', 'inspect', staleTag, '--format', '{{.Id}}'], ['image', 'rm', staleTag],
  ])

  rmSync(f.registry)
  rmSync(directory, { recursive: true })
  assert.deepEqual(deploy(), { protected_image_ids: [], warnings: [] })
  const finalImages = JSON.parse(readFileSync(f.docker, 'utf8')).images
  assert.deepEqual(finalImages.find(image => image.Id === id('1')).RepoTags, [outsideTag])
  for (const image of finalImages.filter(image => image.Id !== id('1'))) {
    assert.ok(image.RepoTags.includes('hep-runtime-cache:' + image.Id.slice(7)))
    assert.ok(!image.RepoTags.includes(workspaceTag(f.root, image.Id)))
  }
})

test('镜像引用输入不完整时只登记已知 ID，保留旧引用和原登记', t => {
  const f = fixture(t, [metadata('a', 'runtime:fixture'), metadata('b')], { noPython: true })
  writeFileSync(f.docker, JSON.stringify({ images: [metadata('a', 'runtime:fixture'), metadata('b', workspaceTag(f.root, id('b')))] }))
  f.state({ selected: { id: id('a') } })
  const broken = join(f.root, '.hep/state/instances/broken')
  mkdirSync(broken, { recursive: true })
  writeFileSync(join(broken, 'instance.json'), '{')
  const original = readFileSync(f.registry)
  const result = f.call('runtime-image-sync')
  assert.deepEqual(result.protected_image_ids, [id('a')])
  assert.match(result.warnings[0], /broken\/instance\.json/)
  assert.deepEqual(f.calls(), [['image', 'tag', id('a'), workspaceTag(f.root, id('a'))]])
  assert.deepEqual(readFileSync(f.registry), original)
  writeFileSync(f.registry, '{')
  assert.match(f.call('runtime-image-sync').warnings[0], /Runtime 镜像登记不可读/)
  assert.equal(readFileSync(f.registry, 'utf8'), '{')
  assert.equal(f.calls().length, 1)
})

test('默认镜像选择无通用 Python，单次持锁更新，旧引用回收失败时保留选择', t => {
  const newImage = metadata('b', 'hep_standard_image:next')
  const f = fixture(t, [metadata('a', 'hep_standard_image:previous'), newImage,
    metadata('c', 'hep_standard_image:rollback'), metadata('d', 'hep_standard_image:pending'), metadata('e', 'unrelated:keep')],
  { checkLock: true, failCacheFor: id('a') })
  const docker = JSON.parse(readFileSync(f.docker, 'utf8'))
  const previousTag = workspaceTag(f.root, id('a'))
  const outsideTag = workspaceTag(join(f.root, 'another-workspace'), id('e'))
  docker.images[0].RepoTags = [previousTag]
  docker.images[4].RepoTags = [outsideTag]
  writeFileSync(f.docker, JSON.stringify(docker))
  const previousByInstance = { example: { id: id('c'), futureField: 'preserved' } }
  const extra = { format: 'future', nested: ['value'] }
  f.state({ selected: { id: id('a'), selectedAt: '2000-01-01T00:00:00Z' }, previousByInstance, extra })
  const instance = join(f.root, '.hep/state/instances/example')
  mkdirSync(instance, { recursive: true })
  writeFileSync(join(instance, 'instance.json'), JSON.stringify({ name: 'example', image_id: id('c') }))
  writeFileSync(join(instance, 'runtime-image-switch.json'), JSON.stringify({ status: 'switching', image: { image_id: id('d') } }))
  const acquisitions = trackLockAcquisitions(f)

  const select = environment => {
    const result = deployWithoutPython(f, ['runtime-image-select', '--image', newImage.Id, '--environment', environment])
    assert.equal(result.status, 0, result.error?.message ?? result.stderr)
    return JSON.parse(result.stdout)
  }
  const selected = select('acceptance-a')
  assert.equal(selected.selected.id, id('b'))
  assert.notEqual(selected.selected.selectedAt, '2000-01-01T00:00:00Z')
  assert.ok(selected.warnings.some(message => message.includes('工作区旧引用尚未解除')))
  const stored = JSON.parse(readFileSync(f.registry, 'utf8'))
  assert.deepEqual(stored.previousByInstance, previousByInstance)
  assert.deepEqual(stored.extra, extra)
  assert.equal(stored.environment, 'acceptance-a')
  assert.equal(stored.selected.id, id('b'))
  assert.ok(existsSync(join(f.root, '.hep/state/artifacts/runtime-images/proofs', id('b').slice(7) + '.json')))
  const beforeRetry = JSON.parse(readFileSync(f.docker, 'utf8'))
  assert.deepEqual(beforeRetry.images[0].RepoTags, [previousTag])
  assert.ok(beforeRetry.images[1].RepoTags.includes(workspaceTag(f.root, id('b'))))
  assert.ok(beforeRetry.images[2].RepoTags.includes(workspaceTag(f.root, id('c'))))
  assert.ok(beforeRetry.images[3].RepoTags.includes(workspaceTag(f.root, id('d'))))
  assert.deepEqual(beforeRetry.images[4].RepoTags, [outsideTag])
  assert.equal(acquisitions(), 1)
  assert.equal(f.calls().filter(([action, operation]) => action === 'image' && operation === 'rm').length, 0)

  delete beforeRetry.failCacheFor
  writeFileSync(f.docker, JSON.stringify(beforeRetry))
  const repeated = select('acceptance-b')
  assert.equal(repeated.selected.selectedAt, selected.selected.selectedAt)
  assert.equal(JSON.parse(readFileSync(f.registry, 'utf8')).environment, 'acceptance-b')
  assert.deepEqual(JSON.parse(readFileSync(f.docker, 'utf8')).images[0].RepoTags, ['hep-runtime-cache:' + id('a').slice(7)])
  assert.equal(acquisitions(), 2)
  assert.deepEqual(f.calls().filter(([action, operation]) => action === 'image' && operation === 'rm'), [['image', 'rm', previousTag]])

  const beforeInvalidRegistry = readFileSync(f.docker)
  writeFileSync(f.registry, '{')
  const rejected = deployWithoutPython(f, ['runtime-image-select', '--image', newImage.Id])
  assert.equal(rejected.status, 1, rejected.stdout)
  assert.match(rejected.stderr, /Runtime 镜像登记不可读/)
  assert.equal(readFileSync(f.registry, 'utf8'), '{')
  assert.deepEqual(readFileSync(f.docker), beforeInvalidRegistry)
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

test('清理公开入口无需 Python，单次持锁保护在快照后新增的其他工作区引用', t => {
  const images = [metadata('b', undefined, identity.fingerprint), metadata('c', 'hep_standard_image:unrequested', identity.fingerprint)]
  const f = fixture(t, images, { lateReference: id('b'), checkLock: 'after-acquire' })
  f.state({ verifiedById: Object.fromEntries(images.map(image => [image.Id, {
    id: image.Id, arch: 'amd64', fingerprint: identity.fingerprint, source: { kind: 'build-evidence' },
  }])) })
  const acquisitions = trackLockAcquisitions(f)
  const command = deployWithoutPython(f, ['runtime-image-prune', '--image-ids-json', JSON.stringify([id('b')])])
  assert.equal(command.status, 0, command.error?.message ?? command.stderr)
  const report = JSON.parse(command.stdout)
  assert.deepEqual(report.deleted, [])
  assert.deepEqual(report.failed, [])
  assert.deepEqual(report.skipped_image_ids, [id('b')])
  assert.equal(acquisitions(), 1)
  assert.ok(report.protected_image_ids.includes(id('b')))
  const after = JSON.parse(readFileSync(f.docker)).images
  assert.deepEqual(after[0].RepoTags, ['hep-runtime-reference:other-workspace-' + id('b').slice(7)])
  assert.deepEqual(after[1], images[1])
  assert.ok(existsSync(join(f.root, '.hep/state/artifacts/runtime-images/proofs', id('b').slice(7) + '.json')))
  const removed = f.calls().filter(([action, operation]) => action === 'image' && operation === 'rm')
  assert.equal(removed.length, 1)
  assert.match(removed[0][2], /^hep-runtime-prune:[0-9a-f]{32}$/)
  assert.equal(removed[0].length, 3)
})

test('清理只在 Docker 确认缺失时删除本地 proof，保留不确定结果', t => {
  const movedAlias = 'hep_standard_image:moving'
  const images = [metadata('a', 'hep_standard_image:deleted'), metadata('b', 'hep_standard_image:unknown'),
    metadata('c', id('c')), metadata('d', movedAlias), metadata('f', 'repo@' + id('f')), metadata('e', 'unrelated:keep')]
  const f = fixture(t, images, {
    missingImageErrors: { [id('b')]: 'proxy error while reading Docker response: No such image token=fixture-private-token' },
    pruneAliasMove: { from: id('d'), to: id('e'), alias: movedAlias },
  })
  const approved = images.slice(0, -1)
  f.state({ verifiedById: Object.fromEntries(approved.map(image => [image.Id, { id: image.Id, source: { kind: 'build-evidence' } }])) })
  const command = deployWithoutPython(f, ['runtime-image-prune', '--image-ids-json', JSON.stringify(approved.map(image => image.Id))])
  assert.equal(command.status, 0, command.error?.message ?? command.stderr)
  assert.doesNotMatch(command.stdout + command.stderr, /fixture-private-token/)
  const report = JSON.parse(command.stdout)
  assert.deepEqual(report.deleted, [id('a')])
  assert.deepEqual(report.failed.map(item => item.id), [id('b'), id('c'), id('d'), id('f')])
  assert.match(report.failed[0].error, /清理后镜像查询失败，结果未知.*REDACTED/)
  assert.match(report.failed[1].error, /镜像别名格式无效/)
  assert.match(report.failed[2].error, /镜像标签归属已变化/)
  assert.match(report.failed[3].error, /镜像别名格式无效/)
  const proofFor = image => join(f.root, '.hep/state/artifacts/runtime-images/proofs', image.Id.slice(7) + '.json')
  assert.equal(existsSync(proofFor(images[0])), false)
  assert.ok(approved.slice(1).every(image => existsSync(proofFor(image))))
  const retainedImages = JSON.parse(readFileSync(f.docker)).images
  assert.ok(retainedImages.find(image => image.Id === id('e')).RepoTags.includes(movedAlias))
  const removed = f.calls().filter(([action, operation]) => action === 'image' && operation === 'rm')
  assert.ok(removed.every(args => args.length === 3 && !args[2].startsWith('sha256:') && !args[2].startsWith('-')))
  assert.ok(!removed.some(args => args[2] === movedAlias))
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
      const child = spawn(process.execPath, [join(repo, 'packages/tooling/hep-deploy/cli.mts'), 'runtime-image-validate', '--data-root', f.root, '--image', id(char), '--evidence', evidence],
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
  const proofs = join(f.root, '.hep/state/artifacts/runtime-images/proofs')
  assert.ok(existsSync(join(proofs, 'b'.repeat(64) + '.json')))
  assert.ok(existsSync(join(proofs, 'c'.repeat(64) + '.json')))
  assert.equal(JSON.parse(readFileSync(f.registry)).previousByInstance.instance.id, id('b'))
  const listed = f.call('runtime-image-list')
  for (const char of ['b', 'c']) assert.equal(listed.items.find(image => image.id === id(char)).standard, true)
})

test('显式构建证据固定旧标准版本，选择不受当前源码指纹变化影响', t => {
  const old = metadata('b', 'hep_standard_image:old')
  old.Id = runtimeArchiveFixture(undefined, old.Config)
  const f = fixture(t, [old], { load: old.RepoTags })
  const upload = join(f.root, 'runtime.tar')
  assert.equal(runtimeArchiveFixture(upload, old.Config, old.RepoTags), old.Id)
  const evidence = join(f.root, 'build.json')
  writeFileSync(evidence, JSON.stringify({ build_status: 'pass', local_image_id: old.Id, platform: 'linux/amd64', image_build_fingerprint: id('b'),
    source_commit: '1'.repeat(40), source_tree: '2'.repeat(40), image_input_digests: { Dockerfile: id('c') } }))
  const imported = f.call('runtime-image-import', ['--archive', join(f.root, 'runtime.tar'), '--evidence', evidence, '--arch', 'amd64'])
  assert.equal(imported.imported.id, old.Id)
  assert.equal(imported.imported.source.kind, 'build-evidence')
  const repeated = f.call('runtime-image-import', ['--archive', upload, '--evidence', evidence, '--arch', 'amd64'])
  assert.equal(repeated.imported.id, old.Id)
  const dir = join(f.root, '.hep/state/artifacts/runtime-images/archives', old.Id.slice(7))
  const proof = JSON.parse(readFileSync(join(dir, 'archive.json'), 'utf8'))
  const retained = join(dir, proof.sha256 + '.tar')
  assert.deepEqual(readFileSync(retained), readFileSync(upload))
  unlinkSync(upload)
  const selected = f.call('runtime-image-select', ['--image', old.Id, '--arch', 'amd64'])
  assert.equal(selected.selected.id, old.Id)
  const report = f.call('runtime-image-list', ['--arch', 'amd64'])
  assert.equal(report.selected.id, old.Id)
  assert.equal(report.items[0].standard, true)
  assert.equal(report.items[0].exportable, true)
  assert.equal(report.items[0].source.commit, '1'.repeat(40))
  assert.equal(JSON.parse(readFileSync(f.registry)).selected.id, old.Id)
  const dockerState = JSON.parse(readFileSync(f.docker))
  writeFileSync(f.docker, JSON.stringify({ ...dockerState, images: [] }))
  const cold = f.call('runtime-image-list', ['--arch', 'amd64'])
  assert.equal(cold.selected.local, false)
  assert.equal(cold.selected.exportable, true)
  writeFileSync(f.docker, JSON.stringify(dockerState))
  writeFileSync(retained, 'broken')
  assert.equal(f.call('runtime-image-list', ['--arch', 'amd64']).selected.exportable, false)
  unlinkSync(retained)
  assert.equal(f.call('runtime-image-list', ['--arch', 'amd64']).items[0].exportable, false)
})

test('按镜像 ID 交付的离线 Runtime 通过原始归档验证来源', t => {
  const image = metadata('a', undefined, identity.fingerprint)
  image.Id = runtimeArchiveFixture(undefined, image.Config)
  const f = fixture(t, [image])
  const args = ['--image', image.Id, '--arch', 'amd64']
  const inspect = () => f.call('runtime-image-inspect', args).image
  assert.equal(inspect().standard, false)
  const archive = join(f.root, 'runtime.tar')
  runtimeArchiveFixture(archive, image.Config)
  const retained = retainPlatformRuntimeArchive(f.root, { id: image.Id, arch: 'amd64', fingerprint: identity.fingerprint }, archive)
  writeFileSync(retained.path, 'tampered')
  assert.equal(inspect().standard, false)
  copyFileSync(archive, retained.path)
  assert.equal(inspect().standard, true)
  const { selected } = f.call('runtime-image-select', args)
  assert.equal(selected.source.kind, 'current-build')
  assert.equal(f.call('runtime-image-list').items[0].standard, true)
  assert.equal(f.calls().some(args => args[0] === 'image' && args[1] === 'tag' && args.at(-1) === identity.tag), false)
})

test('错误架构、历史用途镜像和缺少基础物件都拒绝替换既有默认值', t => {
  const managed = metadata('e', 'runtime:managed-fixture')
  managed.Config.Labels['io.hep.runtime-role'] = 'managed'
  const standalone = metadata('f', 'runtime:standalone-fixture')
  standalone.Config.Labels['io.hep.runtime-role'] = 'standalone'
  const f = fixture(t, [metadata('a', identity.tag, identity.fingerprint, 'arm64'),
    { ...metadata('b', 'hep_standard_image:no-browser'), ProbeError: 'chromium missing' }, managed, standalone])
  f.state({ selected: { id: id('c'), arch: 'amd64' } })
  const before = readFileSync(f.registry, 'utf8')
  assert.throws(() => f.call('runtime-image-select', ['--image', id('a'), '--arch', 'amd64']), /架构不符/)
  assert.throws(() => f.call('runtime-image-select', ['--image', id('b')]), /chromium missing/)
  for (const image of [managed, standalone]) {
    assert.throws(() => f.call('runtime-image-select', ['--image', image.Id]), /须使用共享标准 Runtime 镜像/)
  }
  assert.equal(readFileSync(f.registry, 'utf8'), before)
  assert.equal(f.calls().some(args => args[0] === 'image' && args[1] === 'tag'), false)
  assert.equal(f.calls().some(args => args[0] === 'run' && args.includes(managed.Id)), false)
})

test('缺构建指纹的镜像不能覆盖工作区已登记默认镜像', t => {
  const image = metadata('a', 'local/hep_standard_image:editable'); image.Config.Labels = {}
  const existing = metadata('b', identity.tag, identity.fingerprint)
  const f = fixture(t, [image, existing])
  f.state({ selected: { id: existing.Id, tag: identity.tag, arch: 'amd64', fingerprint: identity.fingerprint } })
  const before = readFileSync(f.registry)
  assert.throws(() => f.call('runtime-image-select', ['--image', image.Id]), /缺少有效的构建指纹/)
  assert.deepEqual(readFileSync(f.registry), before)
  assert.equal(f.call('runtime-image-readiness').image_id, existing.Id)
})

test('构建证据错误只提醒，实际镜像可选择且不伪造已验证来源', t => {
  const image = metadata('b', 'local/hep_standard_image:changed'), f = fixture(t, [image]), evidence = join(f.root, 'evidence.json')
  writeFileSync(evidence, JSON.stringify({ build_status: 'pass', local_image_id: id('c'), source_commit: 'wrong' }))
  const selected = f.call('runtime-image-select', ['--image', image.Id, '--evidence', evidence])
  assert.equal(selected.selected.id, image.Id)
  assert.equal(selected.selected.source, undefined)
  assert.ok(selected.warnings.some(value => value.includes('构建证据与镜像')))
  const record = JSON.parse(readFileSync(join(f.root, '.hep/state/artifacts/runtime-images/proofs', 'b'.repeat(64) + '.json'), 'utf8'))
  assert.equal(record.source, undefined)
  assert.ok(record.compatibility.checkedAt)
})

test('可选来源记录目录不可用时只提醒，仍保存用户默认镜像选择', t => {
  const image = metadata('a', identity.tag, identity.fingerprint), f = fixture(t, [image])
  f.state({})
  const proofs = join(f.root, '.hep/state/artifacts/runtime-images/proofs')
  writeFileSync(proofs, '保留已有文件\n')
  const result = f.call('runtime-image-select', ['--image', image.Id])
  assert.equal(result.selected.id, image.Id)
  assert.equal(readFileSync(proofs, 'utf8'), '保留已有文件\n')
})

test('清理保护默认镜像、实例、停止容器、发布回退和 Run 引用，只删除过期镜像标签', t => {
  const images = 'abcdef12'.split('').map(char => metadata(char, `hep_standard_image:${char}`))
  const runDigest = 'hep_standard_image@' + id('3')
  images.at(-1).RepoDigests = [runDigest]
  const f = fixture(t, images, { containers: [id('c')] })
  const proof = Object.fromEntries(images.filter(image => image.Id !== id('f')).map(image => [image.Id, {
    id: image.Id, arch: 'amd64', fingerprint: image.Config.Labels['org.harness-engineering-platform.dsh.image-build-fingerprint'], source: { kind: 'build-evidence' },
  }]))
  f.state({ selected: { id: id('a') }, previousByInstance: { previous: { id: id('b') } }, verifiedById: proof })
  const program = join(f.root, 'harness-engineering-platform')
  mkdirSync(program)
  prepareFileRegistryProgram(program)
  const release = join(f.root, '.hep', 'releases', 'retained')
  mkdirSync(release, { recursive: true })
  mkdirSync(join(f.root, 'tools'))
  writeFileSync(join(f.root, 'tools/hep-lab'), '')
  writeFileSync(join(f.root, '.hep/sources.json'), '{}')
  writeFileSync(join(release, 'config.snapshot.json'), '{"environment":"lab"}')
  writeFileSync(join(release, 'release.manifest.yaml'), JSON.stringify({
    status: 'completed', finishedAt: new Date().toISOString(), image: { tag: 'hep_standard_image:1' },
  }))
  const run = join(f.root, '.hep/state/mcp/runs/fixture')
  mkdirSync(run, { recursive: true })
  writeFileSync(join(run, 'manifest.json'), JSON.stringify({ image: runDigest }))
  const instance = join(f.root, '.hep/state/instances/stopped')
  mkdirSync(instance, { recursive: true }); writeFileSync(join(instance, 'instance.json'), JSON.stringify({ image_id: id('d') }))
  const prior = join(f.root, '.hep/state/instances/previous')
  mkdirSync(prior, { recursive: true }); writeFileSync(join(prior, 'instance.json'), JSON.stringify({ image_id: id('a') }))
  const preview = f.call('runtime-image-prune', ['--program-root', program, '--dry-run'])
  assert.deepEqual(preview.warnings, [])
  assert.deepEqual(preview.candidates.map(item => item.id), [id('e')])
  assert.equal(preview.dry_run, true)
  assert.deepEqual(preview.deleted, [])
  assert.ok(!f.calls().some(args => args[0] === 'image' && args[1] === 'rm'))
  const actual = f.call('runtime-image-prune', ['--program-root', program])
  assert.deepEqual(actual.deleted, [id('e')])
  assert.equal(actual.dry_run, false)
  assert.ok(f.calls().filter(args => args[0] === 'image' && args[1] === 'rm').every(args => !args[2].startsWith('sha256:')), '只删除精确别名，不用ID抹掉并发引用')
  assert.deepEqual(actual.protected_image_ids.sort(), ['a','b','c','d','1','2'].map(id).sort())
})

test('启用 PostgreSQL 登记后镜像引用采用登记查询，查询失败不回退到旧文件或删除镜像', t => {
  const images = ['a', 'b'].map(char => metadata(char, `hep_standard_image:${char}`))
  const f = fixture(t, images)
  const program = join(f.root, 'program')
  mkdirSync(join(program, 'config'), { recursive: true })
  mkdirSync(join(program, 'packages/tooling/hep-deploy/platform-support/store'), { recursive: true })
  symlinkSync(join(repo, 'packages/tooling/hep-deploy/platform-support/plugin'), join(program, 'packages/tooling/hep-deploy/platform-support/plugin'), 'dir')
  const database = join(program, 'config/database-url')
  writeFileSync(database, 'postgres://fixture@127.0.0.1:1/fixture\n', { mode: 0o600 })
  mkdirSync(join(program, '.hep/state/config'), { recursive: true })
  writeFileSync(join(program, '.hep/state/config/hep-platform.env'), `HEP_INSTANCE_PG_ENABLED=true\nHEP_DATABASE_URL_FILE=${database}\n`)
  const legacy = join(f.root, '.hep/state/instances/legacy')
  mkdirSync(legacy, { recursive: true })
  writeFileSync(join(legacy, 'instance.json'), JSON.stringify({ name: 'legacy', image_id: id('b') }))
  const registry = join(program, 'packages/tooling/hep-deploy/platform-support/store/instances.mts')
  writeFileSync(registry, `export async function listInstances() { return ${JSON.stringify([{ payload: { name: 'registered', image_id: id('b') } }])} }\n`)
  const usage = f.call('runtime-image-usage', ['--program-root', program, '--image-id', id('b')])
  assert.equal(usage.registry, 'postgres')
  assert.deepEqual(usage.instances, [{ name: 'registered', image_id: id('b') }])
  const synced = f.call('runtime-image-sync', ['--program-root', program])
  assert.deepEqual(synced, { protected_image_ids: [id('b')], warnings: [] })
  f.state({ verifiedById: { [id('a')]: { id: id('a'), source: { kind: 'build-evidence' } } } })
  writeFileSync(registry, 'export async function listInstances() { throw new Error("模拟登记不可达") }\n')
  assert.throws(() => f.call('runtime-image-usage', ['--program-root', program, '--image-id', id('b')]), /模拟登记不可达/)
  const preview = f.call('runtime-image-prune', ['--program-root', program])
  assert.deepEqual(preview.deleted, [])
  assert.match(preview.warnings[0], /模拟登记不可达/)
  const failed = f.call('runtime-image-sync', ['--program-root', program])
  assert.deepEqual(failed.protected_image_ids, [])
  assert.match(failed.warnings[0], /模拟登记不可达/)
  assert.ok(!f.calls().some(([kind, operation]) => kind === 'image' && operation === 'rm'))
})

test('Runtime 实例切换拒绝路径穿越名称', async () => {
  await assert.rejects(updateRuntimeInstance(repo, '/tmp/runtime-image-test', '../outside', { id: id('a'), tag: 'fixture/runtime:v1', fingerprint: id('b'), arch: 'amd64' }), /实例名无效/)
})

function switchState(f, before, images) {
  const directory = join(f.root, '.hep/state/instances/runtime-fixture')
  const config = join(f.root, 'config')
  const business = join(f.root, 'business-agents'), asset = join(business, 'agents/runtime-fixture')
  const project = join(asset, 'project'), bundle = join(asset, 'dsh-home/profiles/web/harness-bundle')
  const home = join(directory, 'dsh-home')
  mkdirSync(directory, { recursive: true })
  mkdirSync(config)
  mkdirSync(join(home, 'sessions'), { recursive: true, mode: 0o700 })
  writeFileSync(join(home, 'sessions/session.json'), '{"messages":["保留原生会话"]}\n')
  writeNativeHarnessFixture(business, asset, 'runtime-fixture', { name: 'Runtime Fixture' })
  const declaration = join(asset, 'harness.yaml')
  writeFileSync(declaration, readFileSync(declaration, 'utf8') + 'project_workspace: {path: project}\n')
  mkdirSync(project)
  mkdirSync(join(bundle, 'plugins'))
  writeFileSync(join(config, 'repositories.json'), JSON.stringify({ repositories: [{ id: 'business-agents', path: '../business-agents' }] }))
  const manifest = { name: 'runtime-fixture', source_id: 'business:runtime-fixture', port: 23841,
    asset_root: f.root, home_directory: home, mode: 'verification', session_preset: 'runtime-fixture', harness_schema_version: '3.0',
    mounts: { workspace: project, presets: join(bundle, 'presets'), managed: join(bundle, 'plugins') },
    ...(f.options.previous === undefined ? snapshot(before) : f.options.previous),
  }
  if (f.options.actual) Object.assign(manifest, snapshot(before))
  writeFileSync(join(directory, 'instance.json'), JSON.stringify(manifest))
  writeFileSync(join(directory, 'compose.yaml'), 'name: dsh-dev-runtime-fixture\nservices:\n  dsh:\n    image: ${DSH_IMAGE_TAG}\n')
  const state = JSON.parse(readFileSync(f.docker, 'utf8'))
  const expectedLoad = join(managedRuntimeFileRoot(directory, '3.0'), 'asset-load/expected.json')
  state.instance = { directory, home, expectedLoad, boots: [], ...(f.options.fixtureInstance ?? {}),
    running: f.options.actual && id(f.options.actual), container: '1'.repeat(64), startedAt: '2026-11-15T00:00:00Z' }
  writeFileSync(f.docker, JSON.stringify(state))
  f.environment.HARNESS_BUSINESS_AGENTS_ROOT = join(f.root, 'business-agents')
  f.state({ previousByInstance: { 'runtime-fixture': { id: id('a'), tag: 'hep_standard_image:a', arch: 'amd64', fingerprint: identity.fingerprint } },
    verifiedById: Object.fromEntries(images.map(image => [image.Id, { id: image.Id, arch: 'amd64', fingerprint: identity.fingerprint,
      source: { kind: 'build-evidence', commit: '1'.repeat(40), tree: '2'.repeat(40) } }])) })
  return directory
}
const snapshot = char => ({ image_id: id(char), image_tag: `hep_standard_image:${char}`, image_platform: 'linux/amd64', image_build_fingerprint: identity.fingerprint })

test('切换登记前态来源于锁内运行容器实际镜像', t => {
  const images = 'abc'.split('').map(char => metadata(char, `hep_standard_image:${char}`, identity.fingerprint))
  const f = fixture(t, images, { actual: 'b', checkLock: true, noPython: true })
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
    const f = fixture(t, images, { actual: 'c', noPython: true })
    const directory = switchState(f, 'c', images)
    const manifest = JSON.parse(readFileSync(join(directory, 'instance.json'), 'utf8'))
    writeFileSync(join(directory, 'runtime-image-switch.json'), JSON.stringify({ name: 'runtime-fixture', status, previous: snapshot('b'),
      image: snapshot('c'), previous_manifest: { ...manifest, ...snapshot('b') } }))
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

function setSwitchManifest(directory, changes) {
  const path = join(directory, 'instance.json')
  const value = { ...JSON.parse(readFileSync(path, 'utf8')), ...changes }
  writeFileSync(path, JSON.stringify(value))
  return value
}

function switchArgs(char = 'b') {
  return ['--instance', 'runtime-fixture', '--image-id', id(char)]
}

function readSwitched(f, dir) {
  return { manifest: JSON.parse(readFileSync(join(dir, 'instance.json'), 'utf8')),
    receipt: JSON.parse(readFileSync(join(dir, 'runtime-image-switch.json'), 'utf8')),
    boots: JSON.parse(readFileSync(f.docker, 'utf8')).instance.boots }
}

test('公开 hep instance 切换预览使用 Node 和已应用凭据来源，期间不改登记、不补证明、不显示凭据', t => {
  const images = [metadata('a', 'fixture:a'), metadata('b', 'fixture:b')]
  const f = fixture(t, images, { noPython: true })
  const directory = switchState(f, 'a', images)
  setSwitchManifest(directory, { required_env_names: ['FIXTURE_RUNTIME_TOKEN'], runtime_environment_secret: 'runtime-environment.secret.json',
    runtime_environment_sources: { FIXTURE_RUNTIME_TOKEN: 'instance-override' } })
  const secret = 'fixture-isolated-applied-value'
  writeFileSync(join(directory, 'runtime-environment.secret.json'), JSON.stringify({ FIXTURE_RUNTIME_TOKEN: secret }), { mode: 0o600 })
  writeFileSync(join(f.root, 'config/deployment.yaml'), 'runtimeEnvironment: 无效但已应用环境不应读取\n')
  const registry = readFileSync(f.registry, 'utf8'), manifest = readFileSync(join(directory, 'instance.json'), 'utf8')
  const environment = { ...f.environment, HARNESS_PLATFORM_SERVICE_ROOT: fileRegistryProgram,
    HEP_PYTHON: join(f.root, 'missing-python'), HARNESS_PYTHON: join(f.root, 'missing-python') }
  const command = spawnSync(join(repo, 'apps/cli/hep'), ['instance', '--repo=' + f.root, 'image-switch', 'runtime-fixture', '--image-id', id('b'), '--dry-run'],
    { encoding: 'utf8', env: environment })
  assert.equal(command.status, 0, command.stderr)
  assert.ok(!command.stdout.includes(secret) && !command.stderr.includes(secret))
  assert.deepEqual(JSON.parse(command.stdout).runtime_environment_sources, { FIXTURE_RUNTIME_TOKEN: 'instance-override' })
  const deployment = spawnSync(join(repo, 'packages/tooling/hep-deploy/platform-support/dsh-deploy'), ['runtime-image-update-instance', '--program-root', fileRegistryProgram,
    '--data-root', f.root, ...switchArgs(), '--dry-run'], { encoding: 'utf8', env: environment })
  assert.equal(deployment.status, 0, deployment.stderr)
  const preview = JSON.parse(deployment.stdout)
  assert.equal(preview.target.id, id('b'))
  assert.equal(preview.result.previous_image_id, id('a'))
  assert.deepEqual(preview.result.runtime_environment_sources, { FIXTURE_RUNTIME_TOKEN: 'instance-override' })
  assert.equal(readFileSync(f.registry, 'utf8'), registry)
  assert.equal(readFileSync(join(directory, 'instance.json'), 'utf8'), manifest)
  assert.ok(!existsSync(join(directory, 'runtime-image-switch.json')))
  assert.ok(!existsSync(join(f.root, '.hep/state/artifacts/runtime-images/proofs')))
  assert.ok(!f.calls().some(([kind, operation]) => kind === 'compose' || kind === 'image' && operation === 'tag'))
})

test('缺失已声明环境、非本项目容器以及不兼容角色均在写入与重建前报错', t => {
  const images = [metadata('a', 'fixture:a'), metadata('b', 'fixture:b')]
  images[1].Config.Labels['io.hep.runtime-role'] = 'managed'
  const missing = fixture(t, images, { noPython: true }), foreign = fixture(t, images, { actual: 'a', noPython: true,
    fixtureInstance: { foreignConfig: '/invalid/foreign/compose.yaml' } })
  const required = switchState(missing, 'a', images), denied = switchState(foreign, 'a', images)
  setSwitchManifest(required, { required_env_names: ['FIXTURE_REQUIRED_TOKEN'] })
  assert.throws(() => missing.call('runtime-image-update-instance', switchArgs()), /FIXTURE_REQUIRED_TOKEN/)
  setSwitchManifest(required, { required_env_names: [], native_mcp: true })
  assert.throws(() => missing.call('runtime-image-update-instance', switchArgs()), /原生 MCP 分组须使用支持本地服务的共享标准 Runtime/)
  assert.throws(() => foreign.call('runtime-image-update-instance', switchArgs()), /不属于当前实例登记/)
  for (const [f, directory] of [[missing, required], [foreign, denied]]) {
    assert.ok(!existsSync(join(directory, 'runtime-image-switch.json')))
    assert.ok(!f.calls().some(([kind, operation]) => kind === 'compose' || kind === 'image' && operation === 'tag'))
  }
})

test('目标原生装载失败后核验旧镜像与新装载代次，保留 HOME、会话与其余配置', t => {
  const images = [metadata('a', 'fixture:a'), metadata('b', 'fixture:b')]
  const f = fixture(t, images, { noPython: true, checkLock: true, fixtureInstance: { loadFailures: [id('b')] } })
  const directory = switchState(f, 'a', images)
  const original = setSwitchManifest(directory, { project_workspace_host: join(directory, 'project-workspace'), runtime_image_error: '已退役错误' })
  const home = original.home_directory, session = join(home, 'sessions/session.json')
  const state = readFileSync(session, 'utf8'), mode = statSync(home).mode
  const volume = 'dsh-dev-runtime-fixture-fallback'
  writeFileSync(join(directory, 'compose.yaml'), JSON.stringify({
    name: 'dsh-dev-runtime-fixture', services: { 'home-init': { volumes: [{ target: '/var/lib/dsh/profiles/node_modules', type: 'volume', source: volume }] },
      dsh: { volumes: ['/opt/node_modules', '/var/lib/dsh/profiles/node_modules'].map(target => ({ target, type: 'volume', read_only: true, source: volume })) } },
    volumes: { [volume]: {}, keep: { external: true } },
  }))
  assert.throws(() => f.call('runtime-image-update-instance', switchArgs()), /模拟目标原生装载失败/)
  const { manifest, receipt, boots } = readSwitched(f, directory)
  assert.equal(receipt.status, 'rolled_back')
  assert.equal(receipt.rollback.verified, true)
  assert.deepEqual(boots.map(boot => boot.id), [id('b'), id('a')])
  assert.notEqual(boots[0].nonce, boots[1].nonce)
  assert.notEqual(boots[0].digest, boots[1].digest)
  assert.notEqual(boots[0].fallback, boots[1].fallback)
  assert.equal(boots[1].fallback, 'dsh-dev-runtime-fixture_' + volume)
  assert.match(readFileSync(join(directory, 'compose.yaml'), 'utf8'), /keep:\n\s+external: true/)
  assert.ok(boots.every(boot => boot.home === home))
  assert.equal(readFileSync(session, 'utf8'), state)
  assert.equal(statSync(home).mode, mode)
  assert.equal(statSync(join(directory, 'runtime-image-switch.json')).mode & 0o777, 0o600)
  assert.equal(manifest.image_id, id('a'))
  assert.equal(manifest.project_workspace_host, original.project_workspace_host)
  assert.equal(manifest.runtime_image_error, undefined)
  assert.equal(manifest.asset_load.nonce, boots[1].nonce)
})

test('回滚镜像未通过独立预检时只保存待恢复回执，拒绝第三目标且允许已记录目标重试', t => {
  const images = ['a', 'b', 'c'].map(char => metadata(char, `fixture:${char}`))
  images[0].ProbeVersion = '0.0.1'
  const f = fixture(t, images, { noPython: true, fixtureInstance: { rebuildFailures: [id('b')] } })
  const directory = switchState(f, 'a', images)
  assert.throws(() => f.call('runtime-image-update-instance', switchArgs()), /recovery_required/)
  const failed = readSwitched(f, directory)
  assert.equal(failed.receipt.rollback.verified, false)
  assert.match(failed.receipt.rollback.error, /版本不匹配/)
  assert.deepEqual(failed.boots.map(boot => boot.id), [id('b')])
  assert.throws(() => f.call('runtime-image-update-instance', switchArgs('c')), /前一次切换未完成/)
  const docker = JSON.parse(readFileSync(f.docker, 'utf8'))
  docker.instance.rebuildFailures = []
  writeFileSync(f.docker, JSON.stringify(docker))
  assert.equal(f.call('runtime-image-update-instance', switchArgs()).result.status, 'updated')
  const unchanged = f.call('runtime-image-update-instance', switchArgs())
  assert.equal(unchanged.result.status, 'unchanged')
  assert.deepEqual(readSwitched(f, directory).boots.map(boot => boot.id), [id('b'), id('b')])
})

test('镜像切换使用 PostgreSQL 登记入口提交实际镜像与装载凭证，旧文件原样保留', t => {
  const images = [metadata('a', 'fixture:a'), metadata('b', 'fixture:b')]
  const f = fixture(t, images, { noPython: true })
  const directory = switchState(f, 'a', images), program = join(f.root, 'program')
  prepareResilienceProgram(program, repo)
  symlinkSync(join(repo, 'node_modules'), join(program, 'node_modules'))
  mkdirSync(join(program, 'config'))
  const database = join(program, 'config/database-url')
  writeFileSync(database, 'postgres://fixture@127.0.0.1:1/fixture\n', { mode: 0o600 })
  mkdirSync(join(program, '.hep/state/config'), { recursive: true })
  writeFileSync(join(program, '.hep/state/config/hep-platform.env'), `HEP_INSTANCE_PG_ENABLED=true\nHEP_DATABASE_URL_FILE=${database}\n`)
  const legacy = readFileSync(join(directory, 'instance.json'), 'utf8'), record = join(directory, 'fixture-pg-row.json')
  writeFileSync(record, JSON.stringify({ ...JSON.parse(legacy), source_authority: 'fixture-pg' }))
  const readEntry = join(program, 'packages/host/hep-persistence-postgres/contracts/instance-database.ts')
  const writeEntry = join(program, 'packages/host/hep-instances/contracts/postgres-registry.ts')
  unlinkSync(readEntry)
  unlinkSync(writeEntry)
  writeFileSync(readEntry, `
import { readFileSync } from 'node:fs'
const path = ${JSON.stringify(record)}
export async function listInstances(data, url, name) {
  if (data !== ${JSON.stringify(f.root)} || url !== ${JSON.stringify(database)} || name && name !== 'runtime-fixture') throw new Error('invalid fixture authority')
  return [{ payload: JSON.parse(readFileSync(path, 'utf8')) }]
}
export async function checkInstanceDatabase() {}
`)
  writeFileSync(writeEntry, `
import { writeFileSync } from 'node:fs'
export function createPostgresRegistry() {
  return { async saveInstance(data, url, payload) {
    if (data !== ${JSON.stringify(f.root)} || url !== ${JSON.stringify(database)} || payload.source_authority !== 'fixture-pg') throw new Error('invalid fixture registration')
    writeFileSync(${JSON.stringify(record)}, JSON.stringify(payload))
    return { status: 'saved' }
  } }
}
`)
  const result = f.call('runtime-image-update-instance', [...switchArgs(), '--program-root', program])
  const effective = JSON.parse(readFileSync(record, 'utf8'))
  assert.equal(effective.image_id, id('b'))
  assert.equal(effective.asset_load.container_id, result.result.asset_status.loaded.container_id)
  assert.equal(effective.source_authority, 'fixture-pg')
  assert.equal(readFileSync(join(directory, 'instance.json'), 'utf8'), legacy)
})

test('实际回环原生会话仍在运行时拒绝镜像切换且不写入回执或标签', async t => {
  const requests = []
  const server = createServer((request, response) => {
    let body = ''
    request.setEncoding('utf8')
    request.on('data', chunk => { body += chunk })
    request.on('end', () => {
      requests.push({ method: request.method, path: request.url, origin: request.headers.origin, body: JSON.parse(body) })
      response.end(JSON.stringify({ result: { ok: true, value: { items: [{ sessionId: 'fixture-session', running: true }] } } }))
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  const { port } = server.address()
  const images = [metadata('a', 'fixture:a'), metadata('b', 'fixture:b')]
  const f = fixture(t, images, { actual: 'a', noPython: true })
  const directory = switchState(f, 'a', images)
  setSwitchManifest(directory, { port, web_base_path: '/assistant/' })
  const child = spawn(join(repo, 'apps/cli/hep'), ['instance', '--repo', f.root, 'image-switch', 'runtime-fixture', '--image-id', id('b')], {
    env: { ...f.environment, HARNESS_PLATFORM_SERVICE_ROOT: fileRegistryProgram, HEP_PYTHON: join(f.root, 'missing-python') },
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  let stderr = ''
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', text => { stderr += text })
  const [code] = await once(child, 'close')
  assert.equal(code, 1, stderr)
  assert.match(stderr, /1 个在途会话/)
  assert.deepEqual(requests, [{ method: 'POST', path: '/assistant/api/session/list', origin: `http://127.0.0.1:${port}`,
    body: { type: 'client-request', rpcId: 'runtime-image-preflight', method: 'session/list', payload: { args: { _request: {} } } } }])
  assert.ok(!existsSync(join(directory, 'runtime-image-switch.json')))
  assert.ok(!f.calls().some(([kind, operation]) => kind === 'compose' || kind === 'image' && operation === 'tag'))
})
