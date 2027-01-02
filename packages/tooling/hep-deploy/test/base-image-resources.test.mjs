import assert from 'node:assert/strict'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import test from 'node:test'
import { baseImageSource, cachedBaseImage, prepareBaseImageResources } from '../base-image-resources.mts'
import { inspectImageArchive } from '../image.mts'
import { prepareRuntimeImage } from '../prepare.mts'
import { baseArchiveFixture } from './base-image-fixture.mjs'
import { catalog, writeRuntimeProjection } from './agent-fixture.mjs'

const write = (path, value, mode) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, value, mode ? { mode } : {}) }
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'hep-base-image-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const input = baseArchiveFixture(join(root, 'source')), program = join(root, 'program')
  write(join(program, 'packages/runtime/hep-business-runtime/adapter/source.lock.json'), JSON.stringify({ node_base: input.reference }))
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

test('镜像打包入口可读取没有 Docker 兼容清单的 OCI 归档', t => {
  const f = fixture(t)
  rmSync(join(f.input.directory, 'manifest.json'))
  execFileSync('tar', ['-cf', f.input.archive, '-C', f.input.directory, ...readdirSync(f.input.directory)])
  const image = inspectImageArchive(f.input.archive, '', 'amd64')
  assert.equal(image.id, f.input.digest)
  assert.equal(image.arch, 'amd64')
  assert.equal(image.os, 'linux')
})

test('基础镜像拒绝缺失或损坏的内容，来源标签差异保留真实身份', async t => {
  const f = fixture(t), command = async () => { throw Error('提供资源不能回退联网') }
  const warnings = []
  t.mock.method(console, 'warn', message => warnings.push(message))
  for (const [name, options] of [['dangling', { dangling: true }], ['arch', { available: ['amd64'] }], ['config', { corruptConfig: 'arm64' }], ['legacy', { legacy: true }]]) {
    const input = baseArchiveFixture(join(f.root, name), options), output = join(f.root, name + '-output')
    write(join(output, 'node-base.tar'), '保留原缓存')
    if (!options.legacy) {
      await assert.rejects(prepareBaseImageResources(f.program, 'arm64', output, {
        sourceDirectory: dirname(input.archive), offline: true, command }), /镜像归档/)
      assert.equal(readFileSync(join(output, 'node-base.tar'), 'utf8'), '保留原缓存')
      continue
    }
    const result = await prepareBaseImageResources(f.program, 'arm64', output, { sourceDirectory: dirname(input.archive), offline: true, command })
    const actual = inspectImageArchive(input.archive, input.reference, 'arm64')
    assert.equal(result.id, actual.id)
    assert.equal(result.arch, actual.arch)
    assert.deepEqual(readFileSync(join(output, 'node-base.tar')), readFileSync(input.archive))
    assert.deepEqual(readdirSync(output), ['node-base.tar'])
    if (options.legacy) assert.equal(inspectImageArchive(input.archive, 'node:fixture', 'arm64').arch, 'arm64')
  }
  write(join(f.program, 'packages/runtime/hep-business-runtime/adapter/source.lock.json'), JSON.stringify({ node_base: 'node:fixture@sha256:' + 'e'.repeat(64) }))
  const result = await prepareBaseImageResources(f.program, 'arm64', f.cache, { sourceDirectory: dirname(f.input.archive), offline: true, command })
  assert.equal(result.id, f.input.digest)
  assert.ok(warnings.some(message => /摘要不同|摘要.*不同|来源记录.*不同/.test(message)))
  write(join(f.program, 'packages/runtime/hep-business-runtime/adapter/source.lock.json'), JSON.stringify({ node_base: 'node:fixture' }))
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

test('OCI 索引内容变化后拒绝交付', t => {
  const f = fixture(t), input = baseArchiveFixture(join(f.root, 'index.json-path'))
  const manifest = JSON.parse(readFileSync(join(input.directory, 'manifest.json'), 'utf8')).map(entry => ({ ...entry, RepoTags: ['node:fixture'] }))
  writeFileSync(join(input.directory, 'manifest.json'), JSON.stringify(manifest))
  const rootBlob = join(input.directory, 'blobs/sha256', input.digest.slice(7))
  writeFileSync(rootBlob, readFileSync(rootBlob, 'utf8') + ' ')
  execFileSync('tar', ['-cf', input.archive, '-C', input.directory, ...readdirSync(input.directory)])
  assert.throws(() => inspectImageArchive(input.archive, 'node:fixture', 'arm64'), /镜像归档.*长度不符/)
})

test('Runtime 冷构建沿用固定基础镜像并只传递部署配置中的下载源', async t => {
  const f = fixture(t), bin = join(f.root, 'bin'), originalPath = process.env.PATH, built = join(f.root, 'built'), argsFile = join(f.root, 'build-args')
  const data = join(f.root, 'data'), business = join(f.root, 'business-agents'), sourcesFile = join(f.root, 'build-sources')
  const previousEnv = process.env
  process.env = { ...previousEnv, HEP_APT_MIRROR: 'http://deb.debian.org/debian', HEP_PIP_INDEX_URL: 'https://inherited.example/simple' }
  delete process.env.UNRELATED_BUILD_ENV_FIXTURE
  t.after(() => { process.env = previousEnv })
  await prepareBaseImageResources(f.program, 'arm64', f.cache, { sourceDirectory: dirname(f.input.archive), offline: true })
  write(join(business, 'manifest.yaml'), 'agents:\n- {agent_id: alpha, path: agents/alpha, status: active}\n')
  write(join(business, 'agents/alpha/harness.yaml'), "schema_version: '3.0'\nagent: {id: alpha}\nloadable_assets: {home: dsh-home, profile: web, preset_id: alpha}\n")
  write(join(data, 'config/deployment.yaml'), `buildEnvironment:
  HEP_APT_MIRROR: http://mirrors.tuna.tsinghua.edu.cn/debian
  HEP_NPM_REGISTRY: https://registry.npmjs.org
  UNRELATED_BUILD_ENV_FIXTURE: do-not-export
runtimeEnvironment:
  HEP_PIP_INDEX_URL: https://business-only.example/simple
`)
  write(join(f.program, 'packages/tooling/hep-deploy/platform-support/plugin/package.json'), '{}')
  symlinkSync(new URL('../platform-support/plugin/node_modules', import.meta.url), join(f.program, 'packages/tooling/hep-deploy/platform-support/plugin/node_modules'), 'dir')
  write(join(f.program, 'packages/tooling/hep-deploy/platform-support/plugin/lib/mcp-manager.js'), 'export {}\n')
  writeRuntimeProjection(f.program)
  catalog(f)
  const fingerprint = 'sha256:' + 'a'.repeat(64), tag = 'fixture/runtime:fixed'
  const config = JSON.stringify({ architecture: 'arm64', os: 'linux', rootfs: { type: 'layers', diff_ids: [] }, config: { Labels: { 'org.harness-engineering-platform.dsh.image-build-fingerprint': fingerprint } } })
  const digest = createHash('sha256').update(config).digest('hex'), runtimeFiles = join(f.root, 'runtime-files'), runtimeArchive = join(f.root, 'runtime.tar')
  write(join(runtimeFiles, digest + '.json'), config)
  write(join(runtimeFiles, 'manifest.json'), JSON.stringify([{ Config: digest + '.json', RepoTags: [tag], Layers: [] }]))
  execFileSync('tar', ['-cf', runtimeArchive, '-C', runtimeFiles, 'manifest.json', digest + '.json'])
  write(join(f.program, 'packages/runtime/hep-business-runtime/adapter/image-identity.mts'), `console.log(JSON.stringify(${JSON.stringify({ tag, fingerprint })}))\n`)
  write(join(f.program, 'packages/tooling/hep-deploy/bootstrap-docker.sh'), '#!/bin/sh\nexit 0\n', 0o755)
  write(join(f.program, 'packages/runtime/hep-business-runtime/adapter/build-image.sh'), `#!/bin/sh\nprintf '%s\\n' "$@" > '${argsFile}'\nprintf '%s\\n' "$HEP_APT_MIRROR" "$HEP_NPM_REGISTRY" "$HEP_PIP_INDEX_URL" "\${UNRELATED_BUILD_ENV_FIXTURE:-unset}" > '${sourcesFile}'\ntouch '${built}'\n`, 0o755)
  const metadata = { Id: 'sha256:' + digest, Architecture: 'arm64', Os: 'linux', Config: { Labels: { 'org.harness-engineering-platform.dsh.image-build-fingerprint': fingerprint } } }
  write(join(bin, 'docker'), `#!${process.execPath}\nconst fs=require('node:fs');const args=process.argv.slice(2);if(args[0]==='image'){if(!fs.existsSync(${JSON.stringify(built)}))process.exit(1);console.log(JSON.stringify([${JSON.stringify(metadata)}]));}else if(args[0]==='save')fs.copyFileSync(${JSON.stringify(runtimeArchive)},args[2]);else if(args[0]==='run')console.log(JSON.stringify({status:'passed'}));\n`, 0o755)
  process.env.PATH = bin + ':' + originalPath
  await prepareRuntimeImage(f.program, 'arm64', join(f.root, 'published/runtime.tar'), undefined, {}, data)
  const args = readFileSync(argsFile, 'utf8').trim().split('\n')
  assert.equal(args[args.indexOf('--base-image-archive') + 1], join(f.cache, 'node-base.tar'))
  assert.equal(args.includes('--source'), false)
  assert.deepEqual(readFileSync(sourcesFile, 'utf8').trim().split('\n'), [
    'http://mirrors.tuna.tsinghua.edu.cn/debian', 'https://registry.npmjs.org', 'https://inherited.example/simple', 'unset',
  ])
  assert.equal(process.env.HEP_APT_MIRROR, 'http://deb.debian.org/debian')
  assert.ok(existsSync(join(f.root, 'published/runtime.tar')))
})
