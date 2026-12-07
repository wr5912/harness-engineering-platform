import assert from 'node:assert/strict'
import { copyFileSync, existsSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { command, fixture, write } from './agent-fixture.mjs'
import { assertAgentRuntimeStillSelected, defaultAgentResourcesDir, inspectAgentResources, prepareAgentResources, selectAgentRuntime } from '../agent/prepare.mts'
import { packAgent, previewAgentPackage } from '../agent/pack.mts'
import { inspectAgentSnapshot } from '../agent/snapshot.mts'
import { spawnSync } from 'node:child_process'

test('在线独立准备拦截异架构和不同 ID 的归档，缺少平台默认时不触发替代构建', async t => {
  const f = fixture(t), registry = join(f.data, '.local/runtime-images/registry.json')
  const state = JSON.parse(readFileSync(registry, 'utf8'))
  const cli = new URL('../cli.mts', import.meta.url)
  const args = ['agent-prepare', '--program-root', f.program, '--data-root', f.data, '--agent-id', 'alpha', '--source', f.id]
  const wrongArch = spawnSync(process.execPath, [cli.pathname, ...args, '--arch', 'arm64'], { encoding: 'utf8' })
  assert.equal(wrongArch.status, 1)
  assert.match(wrongArch.stderr, /平台默认.*amd64.*arm64/)

  write(registry, JSON.stringify({ ...state, selected: { ...state.selected, id: `sha256:${'0'.repeat(64)}` } }))
  await assert.rejects(prepareAgentResources({ ...f.input, expectedImageId: state.selected.id }), /默认标准 Runtime 镜像已更换/)
  await assert.rejects(prepareAgentResources({ ...f.input, imageArchive: join(f.resources, state.selected.archive) }), /镜像 ID 不符/)

  rmSync(registry)
  const noDefault = spawnSync(process.execPath, [cli.pathname, ...args], { encoding: 'utf8' })
  assert.equal(noDefault.status, 1)
  assert.match(noDefault.stderr, /尚未设置默认标准 Runtime 镜像/)
  assert.equal(existsSync(f.trace), false)
})

test('Web 插件复用原生客户端 React，服务端与其他必需依赖仍须准备', t => {
  const f = fixture(t), manifest = join(f.candidate, 'dsh/managed/web-plugin/package.json')
  const pkg = { dsh: { client: { platform: 'web' } }, peerDependencies: { react: '^18.2.0' } }
  write(manifest, JSON.stringify(pkg))
  assert.deepEqual(inspectAgentSnapshot(f.input).dependencies, [])
  write(manifest, JSON.stringify({ ...pkg, dependencies: { react: '^18.2.0' }, peerDependencies: { fixture: '1.0.0' } }))
  assert.deepEqual(inspectAgentSnapshot(f.input).dependencies[0].dependencies, ['react', 'fixture'])
  write(manifest, JSON.stringify({ peerDependencies: pkg.peerDependencies }))
  assert.deepEqual(inspectAgentSnapshot(f.input).dependencies[0].dependencies, ['react'])
})

test('平台同架构的默认 Runtime 归档可用于独立准备', async t => {
  const f = fixture(t), target = join(f.root, 'imported-native'), stages = []
  const result = await prepareAgentResources({ ...f.input, resourcesDir: target,
    imageArchive: join(f.resources, 'images/dsh-runtime.tar'), dockerAssetsDir: join(f.resources, 'docker') }, { onProgress: item => stages.push(item.stage) })
  assert.equal(result.manifest.arch, f.input.arch)
  assert.equal(result.manifest.image.arch, f.input.arch)
  assert.ok(existsSync(join(target, 'images/dsh-runtime.tar')))
  assert.equal(inspectAgentResources({ ...f.input, resourcesDir: target }).issues.length, 0)
  assert.ok(stages.includes('resources'))
})

test('资源架构不符、离线组件缺失会在导出前呈现明确缺口', t => {
  const f = fixture(t)
  assert.equal(defaultAgentResourcesDir(f.input), join(f.program, '.local/deploy-assets/amd64'))
  const target = join(f.root, 'not-prepared')
  assert.equal(inspectAgentResources({ ...f.input, resourcesDir: target }).issues[0].code, 'resources_missing')
  const manifest = JSON.parse(readFileSync(join(f.resources, 'resources.json'), 'utf8'))
  manifest.arch = 'arm64'
  write(join(f.resources, 'resources.json'), JSON.stringify(manifest))
  assert.match(inspectAgentResources(f.input).issues[0].message, /resources.json 的 arch 期望 amd64，实际 arm64/)
})

test('资源身份差异仅诊断并保留可用资源清单', t => {
  const f = fixture(t), path = join(f.resources, 'resources.json')
  const original = JSON.parse(readFileSync(path, 'utf8'))
  for (const key of ['tag', 'fingerprint']) {
    const changed = structuredClone(original)
    changed.image[key] = key === 'tag' ? 'custom/runtime:latest' : 'sha256:' + '0'.repeat(64)
    write(path, JSON.stringify(changed))
    const message = inspectAgentResources(f.input).issues[0].message
    assert.ok(message.includes(`image.${key} 与标准 Runtime 记录不同`), message)
    assert.ok(message.includes(`期望 ${original.image[key]}，实际 ${changed.image[key]}`), message)
  }
})

test('准备中止保持既有运行资源，临时结果不替换当前缓存', async t => {
  const f = fixture(t), controller = new AbortController()
  const previous = readFileSync(join(f.resources, 'resources.json'), 'utf8')
  controller.abort(new Error('取消资源准备'))
  await assert.rejects(prepareAgentResources({ ...f.input, imageArchive: join(f.resources, 'images/dsh-runtime.tar'), dockerAssetsDir: join(f.resources, 'docker') }, { signal: controller.signal }), /取消资源准备/)
  assert.equal(readFileSync(join(f.resources, 'resources.json'), 'utf8'), previous)
})

test('按不可变 ID 导出本地镜像，并离线校验归档与依赖', async t => {
  const f = fixture(t), saved = join(f.root, 'saved-runtime.tar'), docker = join(f.root, 'audit-bin/docker')
  const manifest = JSON.parse(readFileSync(join(f.resources, 'resources.json'), 'utf8'))
  copyFileSync(join(f.resources, manifest.image.archive), saved)
  rmSync(join(f.resources, manifest.image.archive))
  const original = readFileSync(docker, 'utf8')
  const mockSave = `if (args[0] === 'save') {
  fs.copyFileSync(${JSON.stringify(saved)}, args[args.indexOf('-o') + 1])
  process.exit(0)
}
`
  write(docker, original.replace("if (args[0] === 'image'", mockSave + "if (args[0] === 'image'"), 0o755)
  const result = await prepareAgentResources(f.input)
  const calls = readFileSync(f.trace, 'utf8').trim().split('\n').map(JSON.parse)
  assert.equal(calls.find(args => args[0] === 'save').at(-1), manifest.image.id)
  assert.equal(result.manifest.image.tag, manifest.image.tag)
  assert.equal(result.manifest.image.id, manifest.image.id)
  assert.ok(calls.some(args => args[0] === 'run' && args.includes(manifest.image.id) && args.includes('none')))
})

test('主机 Docker 无法执行时拒绝跳过标准镜像离线验证', async t => {
  const f = fixture(t), bin = join(f.root, 'bin'), previousPath = process.env.PATH
  process.env.PATH = `${bin}:${previousPath}`
  t.after(() => { process.env.PATH = previousPath })
  for (const name of ['docker', 'curl']) write(join(bin, name), '#!/bin/sh\nexit 90\n', 0o755)
  const target = join(f.root, 'image-only')
  await assert.rejects(prepareAgentResources({ ...f.input, resourcesDir: target, imageArchive: join(f.resources, 'images/dsh-runtime.tar') }), /docker|90|Command/i)
})

test('离线缺少兼容 Runtime 时在构建和写入前硬失败', async t => {
  const f = fixture(t), target = join(f.root, 'offline-missing'), bin = join(f.root, 'offline-bin')
  write(join(bin, 'docker'), `#!${process.execPath}\nrequire('node:fs').appendFileSync(${JSON.stringify(join(f.root, 'offline-calls'))}, process.argv.slice(2).join(' ') + '\\n'); process.exit(91)\n`, 0o755)
  const before = process.env.PATH
  process.env.PATH = `${bin}:${before}`
  t.after(() => { process.env.PATH = before })
  await assert.rejects(prepareAgentResources({ ...f.input, resourcesDir: target, mode: 'offline' }, { offline: true }), /平台默认标准 Runtime 镜像.*不可用于导出/)
  assert.equal(existsSync(join(target, 'resources.json')), false)
  assert.equal(existsSync(join(target, 'images/dsh-runtime.tar')), false)
  assert.equal(readdirSync(f.root).some(name => name.startsWith('.prepare-')), false)
})

test('本地默认镜像仅按不可变 ID 查找，允许本地标签变化', t => {
  const f = fixture(t), docker = join(f.root, 'audit-bin/docker'), target = join(f.root, 'new-resources')
  const { image } = JSON.parse(readFileSync(join(f.resources, 'resources.json'), 'utf8'))
  const tag = 'local/runtime:retagged'
  const script = readFileSync(docker, 'utf8')
    .replace("args[1] === 'inspect'", `args[1] === 'inspect' && args[2] === ${JSON.stringify(image.id)}`)
    .replace(JSON.stringify(image.tag), JSON.stringify(tag))
  write(docker, script, 0o755)
  const result = selectAgentRuntime({ ...f.input, resourcesDir: target, mode: 'offline' })
  assert.deepEqual(readFileSync(f.trace, 'utf8').trim().split('\n').map(JSON.parse), [['image', 'inspect', image.id]])
  assert.equal(result.image.id, image.id)
  assert.deepEqual(result.image.repoTags, [tag])
  assert.equal(result.archive, undefined)
  assert.equal(existsSync(target), false)
})

test('托管默认下独立交付按当前源码身份预览，拒绝错误角色、指纹和过期镜像 ID', t => {
  const f = fixture(t, 'amd64', 'business:alpha', { role: 'standalone' })
  const registry = join(f.data, '.local/runtime-images/registry.json')
  const state = JSON.parse(readFileSync(registry, 'utf8'))
  const standalone = state.selected
  const managed = { ...standalone, id: 'sha256:' + 'b'.repeat(64), role: 'managed' }
  write(registry, JSON.stringify({ ...state, selected: managed }))
  const lookup = { ...f.input, resourcesDir: join(f.root, 'no-archive') }
  const preview = previewAgentPackage(lookup)
  assert.equal(preview.image.id, standalone.id)
  assert.equal(preview.image.role, 'standalone')
  assert.equal(preview.resourceReady, true)
  assert.deepEqual(preview.issues, [])
  assert.equal(selectAgentRuntime(f.input).archive, join(f.resources, 'images/dsh-runtime.tar'))
  assert.doesNotThrow(() => assertAgentRuntimeStillSelected(lookup, standalone.id))
  assert.throws(() => assertAgentRuntimeStillSelected(lookup, managed.id), /镜像已更换/)
  assert.throws(() => selectAgentRuntime({ ...lookup, expectedImageId: managed.id }), /镜像 ID 不符/)
  const script = join(f.program, 'runtime/adapters/dsh-container/image-identity.mts')
  write(script, `console.log(JSON.stringify(${JSON.stringify({ tag: standalone.tag, fingerprint: 'sha256:' + 'c'.repeat(64) })}))\n`)
  assert.throws(() => selectAgentRuntime(lookup), /镜像构建指纹不符/)
  assert.equal(JSON.parse(readFileSync(registry, 'utf8')).selected.id, managed.id)
})

test('另一 Agent 同路径但不同锁文件的缓存不被预览当成当前版本依赖', t => {
  const f = fixture(t)
  write(join(f.candidate, 'dsh/managed/local-provider/package.json'), JSON.stringify({ name: 'local-provider', dependencies: { fixture: '1.0.0' } }))
  write(join(f.resources, 'dependencies/managed/local-provider/node_modules/fixture/index.js'), 'export default true')
  const manifest = JSON.parse(readFileSync(join(f.resources, 'resources.json'), 'utf8'))
  manifest.dependencies.push({ path: 'managed/local-provider', lockSha256: 'a'.repeat(64), files: [] })
  write(join(f.resources, 'resources.json'), JSON.stringify(manifest))
  const preview = previewAgentPackage(f.input)
  assert.equal(preview.resourceReady, true)
  assert.ok(preview.issues.some(item => item.code === 'dependencies_missing'))
})

test('来源指纹变化时仍可导出通过实测的默认镜像', async t => {
  const f = fixture(t), previous = JSON.parse(readFileSync(join(f.resources, 'resources.json'), 'utf8'))
  write(join(f.program, 'runtime/adapters/dsh-container/image-identity.mts'), `console.log(JSON.stringify(${JSON.stringify({ tag: 'source-edited:new', fingerprint: 'sha256:' + '0'.repeat(64) })}))\n`)
  const preview = previewAgentPackage(f.input)
  assert.ok(preview.image.warnings.some(warning => warning.includes('构建指纹不符')))
  assert.ok(!preview.issues.some(issue => issue.code === 'dependencies_missing'))
  const result = await prepareAgentResources(f.input)
  assert.equal(result.manifest.image.id, previous.image.id)
  assert.equal(result.manifest.image.fingerprint, previous.image.fingerprint)
})

for (const [label, metadata] of [['未生成', undefined], ['JSON 损坏', '{invalid-json'], ['不是对象', 'null']]) {
  test(`已有实际镜像归档在资源清单${label}时可直接完成首次或中断后准备`, async t => {
    const f = fixture(t), target = join(f.root, 'archive-only'), archive = join(target, 'images/dsh-runtime.tar')
    write(archive, readFileSync(join(f.resources, 'images/dsh-runtime.tar')))
    if (metadata) write(join(target, 'resources.json'), metadata)
    const before = readFileSync(archive), bin = join(f.root, 'no-host-docker'), beforePath = process.env.PATH
    copyFileSync(join(f.root, 'audit-bin/docker'), join(f.root, 'audit-bin/docker-copy'))
    write(join(bin, 'docker'), readFileSync(join(f.root, 'audit-bin/docker-copy')), 0o755)
    process.env.PATH = bin + ':' + beforePath
    t.after(() => { process.env.PATH = beforePath })
    const prepared = await prepareAgentResources({ ...f.input, resourcesDir: target })
    assert.equal(prepared.manifest.arch, f.input.arch)
    assert.equal(prepared.manifest.image.id, JSON.parse(readFileSync(join(f.resources, 'resources.json'), 'utf8')).image.id)
    assert.equal(prepared.manifest.image.arch, f.input.arch)
    assert.deepEqual(readFileSync(archive), before)
    assert.deepEqual(JSON.parse(readFileSync(join(target, 'resources.json'), 'utf8')), prepared.manifest)
    assert.ok(readdirSync(f.root).every(name => !name.startsWith('.prepare-') && !name.includes('.previous-')))
  })
}

test('只有损坏实际归档时报告原始归档错误并保留现场，不伪造资源清单', async t => {
  const f = fixture(t), target = join(f.root, 'broken-archive'), archive = join(target, 'images/dsh-runtime.tar')
  write(archive, 'this is not a Docker archive')
  await assert.rejects(prepareAgentResources({ ...f.input, resourcesDir: target, imageArchive: archive }), /tar|archive|归档/i)
  assert.equal(readFileSync(archive, 'utf8'), 'this is not a Docker archive')
  assert.equal(existsSync(join(target, 'resources.json')), false)
  assert.ok(readdirSync(f.root).every(name => !name.startsWith('.prepare-') && !name.includes('.previous-')))
})

test('实际归档首次准备中取消时保留已下载归档且不留下清单或临时目录', async t => {
  const f = fixture(t), target = join(f.root, 'cancelled-archive'), archive = join(target, 'images/dsh-runtime.tar'), controller = new AbortController()
  write(archive, readFileSync(join(f.resources, 'images/dsh-runtime.tar')))
  const before = readFileSync(archive)
  await assert.rejects(prepareAgentResources({ ...f.input, resourcesDir: target }, { signal: controller.signal, onProgress: () => controller.abort(new Error('取消首次归档准备')) }), /取消首次归档准备/)
  assert.deepEqual(readFileSync(archive), before)
  assert.equal(existsSync(join(target, 'resources.json')), false)
  assert.ok(readdirSync(f.root).every(name => !name.startsWith('.prepare-') && !name.includes('.previous-')))
})

test('实际ID归档没有RepoTags时准备与独立包仅记录实际ID，不冒用来源或缓存tag', async t => {
  const f = fixture(t), resourceFile = join(f.resources, 'resources.json'), image = JSON.parse(readFileSync(resourceFile, 'utf8')).image
  const config = image.id.slice('sha256:'.length) + '.json'
  write(join(f.root, 'image/manifest.json'), JSON.stringify([{ Config: config, RepoTags: [], Layers: [] }]))
  command('tar', ['-C', join(f.root, 'image'), '-cf', join(f.resources, image.archive), 'manifest.json', config])
  const prepared = await prepareAgentResources(f.input)
  assert.equal(prepared.manifest.image.id, image.id)
  assert.equal(prepared.manifest.image.tag, image.id)
  const stale = JSON.parse(readFileSync(resourceFile, 'utf8'))
  stale.image.tag = 'source-edited:does-not-exist'
  write(resourceFile, JSON.stringify(stale))
  const packed = await packAgent(f.input)
  assert.equal(packed.manifest.image.id, image.id)
  assert.equal(packed.manifest.image.tag, image.id)
})
