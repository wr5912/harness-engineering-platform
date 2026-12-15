import assert from 'node:assert/strict'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { execFileSync } from 'node:child_process'
import test from 'node:test'
import { baseImageSource, cachedBaseImage, prepareBaseImageResources } from '../base-image-resources.mts'
import { inspectImageArchive } from '../image.mts'
import { prepareRuntimeImage } from '../prepare.mts'
import { fixture as agentFixture } from './agent-fixture.mjs'
import { baseArchiveFixture } from './base-image-fixture.mjs'

const write = (path, value, mode) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, value, mode ? { mode } : {}) }
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'hep-base-image-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const input = baseArchiveFixture(join(root, 'source')), program = join(root, 'program')
  write(join(program, 'runtime/adapters/dsh-container/source.lock.json'), JSON.stringify({ node_base: input.reference }))
  return { root, input, program, cache: baseImageSource(program, 'arm64').cache }
}

test('多架构归档按真实 config 选平台并保留官方根摘要，离线导入和缓存复用不访问 Docker', async t => {
  const f = fixture(t), command = async () => { throw Error('离线准备不得执行外部 Docker') }
  assert.equal(inspectImageArchive(f.input.archive, f.input.reference, 'arm64').arch, 'arm64')
  assert.equal(inspectImageArchive(f.input.archive, f.input.reference, 'amd64').arch, 'amd64')
  const imported = await prepareBaseImageResources(f.program, 'arm64', f.cache, { sourceDirectory: dirname(f.input.archive), offline: true, command })
  assert.equal(imported.id, f.input.digest)
  assert.equal(cachedBaseImage(f.program, 'arm64'), imported.archive)
  rmSync(dirname(f.input.archive), { recursive: true })
  assert.deepEqual(await prepareBaseImageResources(f.program, 'arm64', f.cache, { offline: true, command }), imported)
  assert.deepEqual(readdirSync(f.cache), ['node-base.tar'])
})

test('Docker 导出的空 manifest.json 兼容桥不影响纯 OCI 固定根摘要和平台解析', async t => {
  const f = fixture(t), input = baseArchiveFixture(join(f.root, 'pure-oci'), { pureOci: true })
  assert.deepEqual(JSON.parse(readFileSync(join(input.directory, 'manifest.json'), 'utf8')), [])
  assert.equal(inspectImageArchive(input.archive, input.reference, 'arm64').id, input.digest)
  assert.equal(inspectImageArchive(input.archive, input.reference, 'amd64').arch, 'amd64')
  const result = await prepareBaseImageResources(f.program, 'arm64', f.cache, { sourceDirectory: dirname(input.archive), offline: true })
  assert.equal(result.id, input.digest)
})

test('基础镜像的架构、摘要和来源登记差异只提醒，回执使用实际归档身份', async t => {
  const f = fixture(t), command = async () => { throw Error('提供资源不能回退联网') }
  const warnings = []
  t.mock.method(console, 'warn', message => warnings.push(message))
  for (const [name, options] of [['arch', { available: ['amd64'] }], ['config', { corruptConfig: 'arm64' }], ['legacy', { legacy: true }]]) {
    const input = baseArchiveFixture(join(f.root, name), options), output = join(f.root, name + '-output')
    write(join(output, 'node-base.tar'), '保留原缓存')
    const result = await prepareBaseImageResources(f.program, 'arm64', output, { sourceDirectory: dirname(input.archive), offline: true, command })
    const actual = inspectImageArchive(input.archive, input.reference, 'arm64')
    assert.equal(result.id, actual.id)
    assert.equal(result.arch, actual.arch)
    assert.deepEqual(readFileSync(join(output, 'node-base.tar')), readFileSync(input.archive))
    assert.deepEqual(readdirSync(output), ['node-base.tar'])
    if (options.legacy) assert.equal(inspectImageArchive(input.archive, 'node:fixture', 'arm64').arch, 'arm64')
  }
  write(join(f.program, 'runtime/adapters/dsh-container/source.lock.json'), JSON.stringify({ node_base: 'node:fixture@sha256:' + 'e'.repeat(64) }))
  const result = await prepareBaseImageResources(f.program, 'arm64', f.cache, { sourceDirectory: dirname(f.input.archive), offline: true, command })
  assert.equal(result.id, f.input.digest)
  assert.ok(warnings.some(message => /摘要不同|摘要.*不同|来源记录.*不同/.test(message)))
  write(join(f.program, 'runtime/adapters/dsh-container/source.lock.json'), JSON.stringify({ node_base: 'node:fixture' }))
  assert.equal(baseImageSource(f.program, 'arm64').reference, 'node:fixture')
})

test('正式资源准备使用旧 Docker save 参数，仅原生 save 失败时拉取固定 digest', async t => {
  const f = fixture(t), calls = []
  let pulled = false
  const command = async (name, args) => {
    calls.push([name, ...args]); assert.equal(name, 'docker')
    if (args[0] === 'pull') { assert.deepEqual(args, ['pull', '--platform', 'linux/arm64', f.input.reference]); pulled = true }
    else { assert.equal(args[0], 'save'); assert.equal(args.includes('--platform'), false); if (!pulled) throw Error('native docker save failed'); copyFileSync(f.input.archive, args[2]) }
    return ''
  }
  await prepareBaseImageResources(f.program, 'arm64', f.cache, { command })
  assert.deepEqual(calls.map(call => call[1]), ['save', 'pull', 'save'])
  assert.equal(cachedBaseImage(f.program, 'arm64'), join(f.cache, 'node-base.tar'))
  const missing = join(f.root, 'missing')
  await assert.rejects(prepareBaseImageResources(f.program, 'arm64', missing, { offline: true, command }), /离线准备缺少/)
  assert.equal(existsSync(missing), false)
})

test('OCI 索引摘要差异只提醒，仍返回归档实际可读的镜像', t => {
  const f = fixture(t), input = baseArchiveFixture(join(f.root, 'index.json-path'))
  const manifest = JSON.parse(readFileSync(join(input.directory, 'manifest.json'), 'utf8')).map(entry => ({ ...entry, RepoTags: ['node:fixture'] }))
  writeFileSync(join(input.directory, 'manifest.json'), JSON.stringify(manifest))
  const rootBlob = join(input.directory, 'blobs/sha256', input.digest.slice(7))
  writeFileSync(rootBlob, readFileSync(rootBlob, 'utf8') + ' ')
  execFileSync('tar', ['-cf', input.archive, '-C', input.directory, ...readdirSync(input.directory)])
  const warnings = []
  t.mock.method(console, 'warn', message => warnings.push(message))
  assert.equal(inspectImageArchive(input.archive, 'node:fixture', 'arm64').arch, 'arm64')
  assert.ok(warnings.some(message => message.includes('摘要不同')))
})

test('原 Runtime 准备入口自动使用已核验的固定 base cache，把导入交给已有构建工具', async t => {
  const f = agentFixture(t, 'arm64')
  const base = baseArchiveFixture(join(f.root, 'base')), bin = join(f.root, 'bin')
  const built = join(f.root, 'built'), argsFile = join(f.root, 'build-args'), archive = join(f.root, 'published/runtime.tar')
  write(join(f.program, 'runtime/adapters/dsh-container/source.lock.json'), JSON.stringify({ node_base: base.reference }))
  const cache = baseImageSource(f.program, 'arm64').cache
  await prepareBaseImageResources(f.program, 'arm64', cache, { sourceDirectory: dirname(base.archive), offline: true })
  const { image } = JSON.parse(readFileSync(join(f.resources, 'resources.json'), 'utf8'))
  const runtimeArchive = join(f.resources, image.archive)
  const metadata = { Id: image.id, Architecture: image.arch, Os: 'linux', RepoTags: [image.tag], Config: { Labels: { 'org.harness-engineering-platform.dsh.image-build-fingerprint': image.fingerprint } } }
  write(join(f.program, 'platform/deploy/bootstrap-docker.sh'), '#!/bin/sh\nexit 0\n', 0o755)
  write(join(f.program, 'runtime/adapters/dsh-container/build-image.sh'), `#!/bin/sh\nprintf '%s\\n' "$@" > '${argsFile}'\ntouch '${built}'\n`, 0o755)
  write(join(bin, 'docker'), `#!${process.execPath}
const fs = require('node:fs')
const args = process.argv.slice(2)
if (args[0] === 'info' || args[0] === 'buildx') process.exit(0)
if (!fs.existsSync(${JSON.stringify(built)})) process.exit(1)
if (args[0] === 'image') console.log(JSON.stringify([${JSON.stringify(metadata)}]))
else if (args[0] === 'run' && args.includes('none') && fs.readFileSync(0, 'utf8').includes('const contract = ')) console.log(JSON.stringify({ status: 'passed' }))
else if (args[0] === 'save') fs.copyFileSync(${JSON.stringify(runtimeArchive)}, args[2])
else process.exit(1)
`, 0o755)
  process.env.PATH = bin + ':' + process.env.PATH
  await prepareRuntimeImage(f.program, 'arm64', archive, undefined, {}, f.data)
  const args = readFileSync(argsFile, 'utf8').trim().split('\n')
  assert.equal(args[args.indexOf('--base-image-archive') + 1], join(cache, 'node-base.tar'))
  assert.equal(inspectImageArchive(archive, image.tag, 'arm64').id, image.id)
})
