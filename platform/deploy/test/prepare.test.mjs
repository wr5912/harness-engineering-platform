import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { execFileSync, spawnSync } from 'node:child_process'
import test from 'node:test'
import { collectPnpm, collectPython, prepareLfxRuntime, preparePlatformResources, prepareRuntimeImage, replacePlatformResources, selectRuntimePython } from '../prepare.mts'
import { releasePlan } from '../release-config.mts'
import { bundledGlibcWarnings } from '../fsutil.mts'
import { command, fixture, write } from './agent-fixture.mjs'
import { collectEntries, sha256File } from '../manifest.mts'
import { inspectImageArchive } from '../image.mts'
import { collectKnowledge } from '../knowledge/index.mts'
import { preparePlatformBusinessBuilds, restoreWorkspaceBusinessOutputs, runtimeBusinessOutputs, verifyWorkspaceBusinessOutputs } from '../business-build.mts'
import { bundlePaths } from '../bundle-layout.mts'

test('预制业务制品核对实际介质输入，完整准备复用已安装回执并忽略无 Harness 的插件', async t => {
  const f = fixture(t), packagePath = 'agents/alpha/dsh/managed/weather/package.json'
  const plugin = join(f.candidate, 'dsh/managed/weather')
  const declaration = JSON.stringify({ scripts: { build: 'node build.mjs' }, hep: { build: {
    inputs: ['package.json', 'package-lock.json', 'build.mjs'], outputs: ['lib/client.js'],
  } } })
  write(join(plugin, 'package.json'), declaration)
  write(join(plugin, 'package-lock.json'), '{}')
  write(join(plugin, 'build.mjs'), 'process.exit(97)\n')
  write(join(f.business, 'agents/orphan/dsh/managed/no-harness/package.json'), '{invalid')
  command('git', ['add', '.'], f.business)
  command('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', '固定业务天气制品'], f.business)
  const commit = command('git', ['rev-parse', 'HEAD'], f.business)
  const verify = () => preparePlatformBusinessBuilds(f.data, {}, { offline: true, verifyOnly: true })
  await assert.rejects(verify(), /业务插件构建产物尚未准备/)
  assert.equal(existsSync(join(f.data, '.local/business-sources')), false)

  const mediaRoot = join(f.root, 'media'), media = join(mediaRoot, bundlePaths.business)
  const restore = (pkg, output) => {
    write(join(media, 'agents/alpha/harness.yaml'), readFileSync(join(f.candidate, 'harness.yaml')))
    write(join(media, packagePath), pkg)
    write(join(media, 'agents/alpha/dsh/managed/weather/package-lock.json'), '{}')
    write(join(media, 'agents/alpha/dsh/managed/weather/build.mjs'), 'process.exit(97)\n')
    write(join(media, 'agents/alpha/dsh/managed/weather/lib/client.js'), output)
    const manifest = { workspace: { repositories: [{ name: 'business' }] }, files: collectEntries(mediaRoot) }
    restoreWorkspaceBusinessOutputs(f.data, commit, verifyWorkspaceBusinessOutputs(mediaRoot, manifest))
  }
  restore(declaration, 'export const weather = "固定准备结果"\n')
  await verify()
  assert.equal(existsSync(join(f.data, '.local/business-sources')), false)
  await preparePlatformBusinessBuilds(f.data, { onProgress() { assert.fail('已安装制品不能重新构建') } }, { offline: true })
  assert.equal(existsSync(join(f.data, '.local/build-cache/business-plugins')), false)

  const packagedWorkingTree = declaration + '\n'
  write(join(plugin, 'package.json'), packagedWorkingTree)
  await assert.rejects(verify(), /业务插件构建产物尚未准备/)
  restore(packagedWorkingTree, 'export const weather = "实际介质工作树"\n')
  await verify()
  assert.equal(command('git', ['rev-parse', 'HEAD'], f.business), commit)
  assert.equal(readFileSync(join(plugin, 'package.json'), 'utf8'), packagedWorkingTree)
})

test('按输入编址的业务插件可跨无关提交复用，开发准备使用实际工作树', async t => {
  const f = fixture(t), directory = 'dsh/managed/weather', plugin = join(f.candidate, directory)
  const pkg = { name: 'weather-fixture', version: '1.0.0' }
  write(join(plugin, 'package.json'), JSON.stringify({ ...pkg, scripts: { build: 'node build.mjs' }, hep: { build: {
    identity: 'inputs', inputs: ['package.json', 'package-lock.json', 'build.mjs', 'weather.txt'], outputs: ['lib/client.js'],
  } } }))
  write(join(plugin, 'package-lock.json'), JSON.stringify({ ...pkg, lockfileVersion: 3, packages: { '': pkg } }))
  write(join(plugin, 'build.mjs'), `
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
assert.match(process.env.HEP_BUSINESS_BUILD_INPUT_SHA256, /^[a-f0-9]{64}$/)
assert.equal(process.env.HEP_BUSINESS_BUILD_COMMIT, undefined)
mkdirSync('lib')
writeFileSync('lib/client.js', 'export default ' + JSON.stringify(readFileSync('weather.txt', 'utf8')))
`)
  write(join(plugin, 'weather.txt'), '晴')
  const commit = message => {
    command('git', ['add', '.'], f.business)
    command('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', message], f.business)
  }
  commit('声明可复用业务制品')
  const output = `${directory}/lib/client.js`, resolve = () => runtimeBusinessOutputs(f.candidate, f.data, f.business)
  const prepare = (workingTree, hooks = {}) => preparePlatformBusinessBuilds(f.data, hooks, { offline: true, workingTree })
  assert.ok(resolve().missing.has(output))
  await prepare(false)
  const first = resolve().files.get(output)
  assert.equal(readFileSync(first.sourcePath, 'utf8'), 'export default "晴"')

  write(join(f.candidate, 'evaluation.md'), '# 修改无关的评测用例\n')
  commit('更新业务用例')
  assert.deepEqual(resolve().files.get(output), first)
  const noRebuild = { onProgress() { assert.fail('构建输入相同应复用制品') } }
  await prepare(true, noRebuild)

  write(join(plugin, 'weather.txt'), '阴')
  await prepare(false, noRebuild)
  assert.ok(resolve().missing.has(output), '固定来源依然使用原提交输入')
  await prepare(true)
  const changed = resolve().files.get(output)
  assert.notEqual(changed.sha256, first.sha256)
  assert.equal(readFileSync(changed.sourcePath, 'utf8'), 'export default "阴"')
})

test('平台资源镜像更新保留知识原始index与正文，新资源提交后现有知识消费者仍离线复用', async t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-platform-knowledge-refresh-')), assets = join(root, 'assets'), staging = join(root, 'staging')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const cache = join(assets, 'knowledge'), body = join(cache, 'sources/guide/body.txt'), url = 'https://docs.fixture.test/manual.txt'
  write(body, '固定原始知识字节\n保留换行与正文。\n')
  const source = { url, finalUrl: url, path: 'sources/guide/body.txt', sha256: sha256File(body), format: 'text', representation: 'original-bytes', acquiredAt: '2026-11-15T00:00:00Z' }
  const index = JSON.stringify({ schemaVersion: 1, kind: 'harness-offline-knowledge', mode: 'offline', indexPath: 'index.json', sources: [source], references: [], missing: [], warnings: [] }, null, 2) + '\n'
  write(join(cache, 'index.json'), index)
  const bytes = readFileSync(body)
  write(join(assets, 'prepared.json'), '{"image":"old-image"}')
  write(join(assets, 'node/bin/node'), '旧运行时')
  write(join(staging, 'prepared.json'), '{"image":"new-image"}')
  write(join(staging, 'node/bin/node'), '新运行时')
  replacePlatformResources(assets, staging)
  assert.equal(readFileSync(join(assets, 'prepared.json'), 'utf8'), '{"image":"new-image"}')
  assert.equal(readFileSync(join(assets, 'node/bin/node'), 'utf8'), '新运行时')
  assert.equal(readFileSync(join(cache, 'index.json'), 'utf8'), index)
  assert.deepEqual(readFileSync(body), bytes)
  write(join(root, 'source/README.md'), `[原有资料](${url})\n`)
  let fetched = 0
  const result = await collectKnowledge({ roots: [{ root: join(root, 'source'), label: 'source' }, { root: cache, label: 'prepared-knowledge', include: [] }], mode: 'offline', outDir: join(root, 'collected'), fetcher: async () => { fetched++; throw new Error('不应重新联网') } })
  assert.equal(fetched, 0)
  assert.equal(result.sources.length, 1)
  assert.equal(result.sources[0].sha256, source.sha256)
  assert.deepEqual(readFileSync(join(root, 'collected', result.sources[0].path)), bytes)
})

test('平台资源交换实际失败时恢复旧运行时与完整知识缓存', t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-platform-knowledge-rollback-')), assets = join(root, 'assets'), staging = join(assets, 'incoming')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  write(join(assets, 'prepared.json'), '{"image":"original-image"}')
  write(join(assets, 'knowledge/index.json'), '{"kind":"harness-offline-knowledge"}\n')
  write(join(assets, 'knowledge/sources/body.txt'), '原始资料，不丢失\n')
  write(join(staging, 'prepared.json'), '{"image":"new-image"}')
  // 将原目录移走后，嵌入式 staging 原路径真实消失，触发第二次 rename 的系统错误。
  assert.throws(() => replacePlatformResources(assets, staging), error => error.code === 'ENOENT')
  assert.equal(readFileSync(join(assets, 'prepared.json'), 'utf8'), '{"image":"original-image"}')
  assert.equal(readFileSync(join(assets, 'knowledge/index.json'), 'utf8'), '{"kind":"harness-offline-knowledge"}\n')
  assert.equal(readFileSync(join(assets, 'knowledge/sources/body.txt'), 'utf8'), '原始资料，不丢失\n')
})

test('pnpm 资源收集支持 npm 符号入口和安装包启动器，并依据实际声明生成可迁移入口', t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-pnpm-portable-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const [kind, entry] of [['symlink', 'bin/pnpm.cjs'], ['launcher', 'bin/pnpm.mjs']]) {
    const prefix = join(root, kind), source = join(prefix, 'lib/node_modules/pnpm')
    write(join(source, 'package.json'), JSON.stringify({ name: 'pnpm', bin: { pnpm: entry } }))
    write(join(source, entry), `console.log('pnpm-${kind}')\n`)
    const executable = join(prefix, 'bin/pnpm')
    write(executable, '#!/bin/sh\nexit 1\n', 0o755)
    if (kind === 'symlink') { rmSync(executable); symlinkSync(join(source, entry), executable) }
    const target = join(root, 'relocated', kind)
    collectPnpm(executable, target)
    rmSync(prefix, { recursive: true })
    assert.equal(execFileSync(join(target, 'bin/pnpm'), ['--version'], { encoding: 'utf8' }).trim(), `pnpm-${kind}`)
  }
})

test('本架构平台资源离线缺原生锁定 pnpm 时在 Docker 前停止', async t => {
  const f = fixture(t)
  const envPatch = { HEP_OFFLINE: '1', HEP_PNPM: '', COREPACK_HOME: join(f.root, 'empty-corepack'), PATH: join(f.root, 'audit-bin') }
  const previous = Object.fromEntries(Object.keys(envPatch).map(name => [name, process.env[name]]))
  Object.assign(process.env, envPatch)
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
  const sourceLock = join(f.program, 'runtime/adapters/dsh-container/source.lock.json')
  write(sourceLock, JSON.stringify({ package_manager: 'pnpm@11.28.5' }))
  const arch = process.arch === 'arm64' ? 'arm64' : 'amd64'
  const assetsDir = join(f.root, 'native-assets')
  await assert.rejects(preparePlatformResources({ programRoot: f.program, dataRoot: f.data, arch, assetsDir,
    imageArchive: join(f.root, 'cold-image.tar') }), /离线环境缺少锁定的 pnpm@11\.28\.5/)
  assert.equal(existsSync(assetsDir), false)
  assert.equal(existsSync(join(f.root, 'audit-calls.jsonl')), false)
})

function writePreparedPnpm(assets, version, executable) {
  const distribution = join(assets, 'pnpm/lib/node_modules/pnpm')
  write(join(distribution, 'package.json'), JSON.stringify({ name: 'pnpm', version, bin: { pnpm: 'bin/pnpm.cjs' } }))
  write(join(distribution, 'bin/pnpm.cjs'), executable, 0o755)
  write(join(assets, 'pnpm/bin/pnpm'), executable, 0o755)
}

test('跨架构复用已准备平台资产须匹配 DSH 锁定 pnpm，不运行目标机入口', async t => {
  const arch = process.arch === 'arm64' ? 'amd64' : 'arm64'
  const f = fixture(t, arch)
  const assetsDir = join(f.root, 'cross-platform'), imageArchive = join(f.resources, 'images/dsh-runtime.tar')
  write(join(f.program, 'runtime/adapters/dsh-container/source.lock.json'), JSON.stringify({ package_manager: 'pnpm@11.28.5' }))
  for (const path of ['node', 'python', 'dsh', 'standard-node/node_modules']) write(join(assetsDir, path, 'fixture'), '')
  for (const directory of ['platform/plugin', 'runtime/adapters/dsh-web']) {
    const source = join(f.program, directory), asset = join(assetsDir, 'program', directory)
    for (const [name, text] of [['package.json', '{"dependencies":{}}'], ['pnpm-lock.yaml', 'lockfileVersion: 9.0\n']]) {
      write(join(source, name), text)
      write(join(asset, name), text)
    }
    write(join(asset, 'node_modules/.pnpm/lock.yaml'), readFileSync(join(source, 'pnpm-lock.yaml')))
  }
  const executed = join(f.root, 'target-pnpm-executed')
  const poison = `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(executed)}, 'executed');process.exit(99)\n`
  const input = { programRoot: f.program, dataRoot: f.data, arch, assetsDir, imageArchive }
  writePreparedPnpm(assetsDir, '10.30.3', poison)
  await assert.rejects(preparePlatformResources(input), /已准备平台资源的 pnpm 缺失或与来源锁 pnpm@11\.28\.5 不一致/)
  assert.equal(existsSync(f.trace), false, '错误版本在镜像守卫之前拒绝')
  writePreparedPnpm(assetsDir, '11.28.5', poison)
  rmSync(join(assetsDir, 'pnpm/bin/pnpm'))
  await assert.rejects(preparePlatformResources(input), /已准备平台资源的 pnpm 缺失或与来源锁 pnpm@11\.28\.5 不一致/)
  writePreparedPnpm(assetsDir, '11.28.5', poison)
  await preparePlatformResources(input)
  assert.ok(readFileSync(f.trace, 'utf8').split('\n').filter(Boolean).some(line => JSON.parse(line)[0] === 'run'))
  assert.equal(existsSync(executed), false, '两种版本检查均仅检查发行清单和实际文件')
})

test('部署解释器尊重已有选择，版本和资源摘要差异只提醒；确实缺失时获取便携资源', async t => {
  const f = fixture(t), bin = join(f.root, 'bin'), originalPath = process.env.PATH
  const originalPython = { HEP_PYTHON: process.env.HEP_PYTHON, HARNESS_PYTHON: process.env.HARNESS_PYTHON }
  t.after(() => {
    process.env.PATH = originalPath
    for (const [name, value] of Object.entries(originalPython)) { if (value === undefined) delete process.env[name]; else process.env[name] = value }
  })
  for (const name of ['python3', 'python3.12']) write(join(bin, name), '#!/bin/sh\nexit 1\n', 0o755)
  const old = join(bin, 'python3.10')
  write(old, `#!${process.execPath}\nconsole.log(JSON.stringify({executable:process.argv[1],version:[3,10]}))\n`, 0o755)
  process.env.HEP_PYTHON = old
  process.env.HARNESS_PYTHON = old
  const payload = join(f.root, 'payload'), archive = join(f.root, 'python.tar.gz')
  write(join(payload, 'python/bin/python3'), `#!${process.execPath}\nconsole.log(JSON.stringify({executable:process.argv[1],version:[3,12]}))\n`, 0o755)
  execFileSync('tar', ['-czf', archive, '-C', payload, 'python'])
  const declaration = join(f.program, 'platform/mcp/lfx/python-runtime.json')
  const metadata = { version: '3.12.11', release: 'fixture', sha256: { amd64: sha256File(archive) } }
  write(declaration, JSON.stringify(metadata))
  const portableCurl = `#!${process.execPath}\nif(process.argv.includes('--retry-all-errors'))process.exit(2);const fs=require('fs');fs.copyFileSync(${JSON.stringify(archive)},process.argv[process.argv.indexOf('--output')+1])\n`
  write(join(bin, 'curl'), portableCurl, 0o755)
  process.env.PATH = bin + ':' + originalPath
  const progress = [], hooks = { onProgress: value => progress.push(value.message) }
  assert.equal(await selectRuntimePython(f.program, 'amd64', old, hooks), old)
  assert.ok(progress.some(value => value.includes('实际版本为 3.10')))
  delete process.env.HEP_PYTHON; delete process.env.HARNESS_PYTHON
  const python = await selectRuntimePython(f.program, 'amd64')
  assert.ok(python.startsWith(join(f.program, '.local/python-runtimes')))
  assert.ok(existsSync(python))
  rmSync(join(bin, 'curl'))
  assert.equal(await selectRuntimePython(f.program, 'amd64'), python, '已下载资源无需重新联网')
  rmSync(join(f.program, '.local/python-runtimes'), { recursive: true })
  metadata.sha256.amd64 = '0'.repeat(64)
  write(declaration, JSON.stringify(metadata))
  write(join(bin, 'curl'), portableCurl, 0o755)
  assert.ok(await selectRuntimePython(f.program, 'amd64', undefined, hooks))
  assert.ok(progress.some(value => value.includes('摘要与声明不同')))
})

test('资源未准备或旧镜像缓存不阻断部署计划，当前归档复用仍执行断网检查', async t => {
  const f = fixture(t)
  rmSync(join(f.data, '.local/runtime-images/registry.json'))
  write(join(f.program, 'runtime/adapters/dsh-container/source.lock.json'), '{}')
  const configuration = join(f.data, 'config/deployment.yaml')
  const yaml = `schemaVersion: 1\nenvironments:\n  test:\n    arch: amd64\n    platform:\n      assetsDir: program:../resources\n      imageArchive: program:../resources/images/dsh-runtime.tar\n    agent:\n      resourcesDir: program:../resources\n      mode: offline\n`
  write(configuration, yaml)
  const plan = () => releasePlan(f.program, f.data, 'test')
  assert.equal(Object.hasOwn(plan().agent, 'platformUrl'), false)
  write(configuration, yaml + '      platformUrl: https://target.example/invalid/\n')
  assert.throws(plan, /站点基址不一致/)
  write(configuration, yaml + '      platformUrl: https://target.example/hep/\n')
  assert.equal(plan().agent.platformUrl, 'https://target.example/hep/')
  assert.match(plan().image.id, /^sha256:/)
  const image = await prepareRuntimeImage(f.program, 'amd64', plan().platform.imageArchive, undefined, {}, f.data)
  assert.equal(image.id, plan().image.id)
  rmSync(plan().platform.imageArchive)
  assert.equal(plan().image.id, undefined)
  write(plan().platform.imageArchive, 'outdated archive')
  assert.equal(plan().image.id, undefined)
})

test('冷构建标准 Runtime 在进入构建主机前已准备同提交的业务生成文件', async t => {
  const f = fixture(t)
  const plugin = join(f.candidate, 'dsh/managed/label')
  const metadata = { name: 'fixture-label', version: '1.0.0' }
  write(join(plugin, 'package.json'), JSON.stringify({ ...metadata, scripts: { build: 'node build.mjs' },
    hep: { build: { inputs: ['package.json', 'package-lock.json', 'build.mjs'], outputs: ['lib/revision.js'] } } }))
  write(join(plugin, 'package-lock.json'), JSON.stringify({ ...metadata, lockfileVersion: 3, packages: { '': metadata } }))
  write(join(plugin, 'build.mjs'), `import { mkdirSync, writeFileSync } from 'node:fs'
mkdirSync('lib')
writeFileSync('lib/revision.js', 'export default ' + JSON.stringify(process.env.HEP_BUSINESS_BUILD_COMMIT))
`)
  command('git', ['add', '.'], f.business)
  command('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', '固定镜像插件输入'], f.business)
  const commit = command('git', ['rev-parse', 'HEAD'], f.business)
  write(join(f.root, 'audit-bin/docker'), '#!/bin/sh\nexit 1\n', 0o755)
  const user = join(f.root, 'user.npmrc'), global = join(f.root, 'global.npmrc')
  write(user, '')
  write(global, '')
  const npm = { npm_config_cache: join(f.root, 'npm-cache'), npm_config_offline: 'true',
    npm_config_userconfig: user, npm_config_globalconfig: global }
  const previous = Object.fromEntries(Object.keys(npm).map(name => [name, process.env[name]]))
  Object.assign(process.env, npm)
  t.after(() => {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  })

  const controller = new AbortController(), stopped = Error('固定构建主机边界')
  const cache = join(f.data, '.local/build-cache/business-plugins')
  let host
  assert.equal(existsSync(cache), false)
  await assert.rejects(prepareRuntimeImage(f.program, 'amd64', join(f.root, 'cold-runtime.tar'), undefined, {
    signal: controller.signal,
    command: async (executable, args) => {
      host = { executable, args, ready: existsSync(cache) }
      controller.abort(stopped)
      throw stopped
    },
  }, f.data), error => error === stopped)
  assert.deepEqual(host, { executable: 'docker', args: ['info'], ready: true })
  const build = join(cache, readdirSync(cache)[0])
  assert.equal(JSON.parse(readFileSync(join(build, 'receipt.json'), 'utf8')).commit, commit)
  assert.equal(readFileSync(join(build, 'files/lib/revision.js'), 'utf8'), 'export default ' + JSON.stringify(commit))
  assert.equal(existsSync(join(plugin, 'lib')), false)
})

function releaseFixture(t, arch, role) {
  const f = fixture(t, arch, 'business:alpha', { role })
  const plugin = join(f.program, 'platform/plugin'), assets = join(f.root, 'platform-assets')
  write(join(f.program, 'runtime/adapters/dsh-container/source.lock.json'), '{"package_manager":"pnpm@11.28.5"}')
  write(join(plugin, 'pnpm-lock.yaml'), readFileSync(join(plugin, 'node_modules/.pnpm/lock.yaml')))
  write(join(plugin, 'build.mjs'), 'export {}')
  write(join(f.data, 'config/deployment.yaml'), `schemaVersion: 1\nenvironments:\n  test:\n    arch: ${arch}\n    platform:\n      assetsDir: program:../platform-assets\n      imageArchive: program:../resources/images/dsh-runtime.tar\n    agent:\n      resourcesDir: program:../resources\n      mode: offline\n`)
  const pnpm = join(f.root, 'bin/pnpm')
  write(pnpm, '#!/bin/sh\n[ "$1" = "--version" ] || exit 1\necho 11.28.5\n', 0o755)
  const invoke = (...args) => spawnSync(process.execPath, [new URL('../cli.mts', import.meta.url).pathname,
    ...args, '--program-root', f.program, '--data-root', f.data, '--environment', 'test'], {
    encoding: 'utf8', env: { ...process.env, HEP_PYTHON: process.env.HEP_PYTHON || 'python3', HEP_NODE: process.execPath, HEP_PNPM: pnpm, HEP_OFFLINE: '1' },
  })
  const run = (...args) => {
    const result = invoke(...args)
    assert.equal(result.status, 0, result.stderr)
    return JSON.parse(result.stdout)
  }
  return { ...f, assets, invoke, run }
}

test('统一准备要求平台与独立包共享默认镜像，拒绝 managed 默认和另一 ID 的归档', t => {
  // 模拟目标架构的离线平台资产已经准备，依然通过正常 CLI 和 Docker 契约进行校验。
  const arch = process.arch === 'arm64' ? 'amd64' : 'arm64'
  const f = releaseFixture(t, arch, 'managed'), platformArchive = join(f.resources, 'images/dsh-runtime.tar')
  const fingerprints = { managed: 'sha256:' + 'f'.repeat(64), standalone: 'sha256:' + 'a'.repeat(64) }
  const tags = { managed: `dsh:fixture-${arch}`, standalone: `dsh:standalone-${arch}` }
  const digest = sha256File(platformArchive)
  const managed = inspectImageArchive(platformArchive, tags.managed, arch)
  for (const path of ['node', 'pnpm', 'python', 'dsh', 'standard-node/node_modules', 'program/platform/plugin/node_modules', 'program/runtime/adapters/dsh-web/node_modules']) {
    write(join(f.assets, path, '.fixture'), '预备平台资源')
  }
  const sourceLock = JSON.parse(readFileSync(join(f.program, 'runtime/adapters/dsh-container/source.lock.json'), 'utf8'))
  writePreparedPnpm(f.assets, sourceLock.package_manager.slice('pnpm@'.length), readFileSync(join(f.root, 'bin/pnpm')))
  const web = 'runtime/adapters/dsh-web'
  write(join(f.program, web, 'package.json'), '{}')
  write(join(f.program, web, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n')
  for (const directory of ['platform/plugin', web]) {
    const offline = join(f.assets, 'program', directory)
    for (const name of ['package.json', 'pnpm-lock.yaml']) write(join(offline, name), readFileSync(join(f.program, directory, name)))
    write(join(offline, 'node_modules/.pnpm/lock.yaml'), readFileSync(join(f.program, directory, 'pnpm-lock.yaml')))
  }
  write(join(f.program, 'runtime/adapters/dsh-container/image-identity.mts'), `const role = process.argv.includes('managed') ? 'managed' : 'standalone'\nconsole.log(JSON.stringify({ tag: ${JSON.stringify(tags)}[role], fingerprint: ${JSON.stringify(fingerprints)}[role] }))\n`)
  const standaloneRoot = join(f.root, 'standalone-fixture'), standaloneArchive = join(f.root, 'standalone-fixture.tar')
  const labels = { 'io.hep.runtime-role': 'standalone', 'org.harness-engineering-platform.dsh.image-build-fingerprint': fingerprints.standalone }
  const standaloneConfig = join(standaloneRoot, 'config.json')
  write(standaloneConfig, JSON.stringify({ architecture: arch, os: 'linux', config: { Labels: labels } }))
  const configFilename = `${sha256File(standaloneConfig)}.json`
  renameSync(standaloneConfig, join(standaloneRoot, configFilename))
  write(join(standaloneRoot, 'manifest.json'), JSON.stringify([{ Config: configFilename, RepoTags: [tags.standalone], Layers: [] }]))
  execFileSync('tar', ['-C', standaloneRoot, '-cf', standaloneArchive, 'manifest.json', configFilename])
  const standalone = inspectImageArchive(standaloneArchive, tags.standalone, arch)
  const localImages = Object.fromEntries([managed, standalone].flatMap(info => [info.id, ...info.repoTags].map(ref => [ref, {
    Id: info.id, Architecture: arch, Os: 'linux', Config: { Labels: info.labels }, RepoTags: info.repoTags,
  }])))
  write(join(f.root, 'audit-bin/docker'), `#!${process.execPath}
const fs = require('node:fs'), args = process.argv.slice(2);
const images = ${JSON.stringify(localImages)};
fs.appendFileSync(${JSON.stringify(f.trace)}, JSON.stringify(args) + '\\n');
if (args[0] === 'image' && args[1] === 'inspect' && images[args[2]]) console.log(JSON.stringify([images[args[2]]]));
else if (args[0] === 'run' && args.includes('none') && args.includes('--read-only')) console.log(JSON.stringify({ status: 'passed' }));
else if (args[0] === 'save' && args.at(-1) === ${JSON.stringify(tags.standalone)}) fs.copyFileSync(${JSON.stringify(standaloneArchive)}, args[args.indexOf('-o') + 1]);
else process.exit(91);
`, 0o755)

  const plan = f.run('release-plan')
  assert.equal(plan.image.role, 'managed')
  assert.deepEqual(plan.agent, { mode: 'offline', resourcesDir: f.resources, imageArchive: platformArchive })
  for (const kind of ['agent', 'all']) {
    const refused = f.invoke('release-prepare', '--kind', kind, '--agent-id', 'alpha')
    assert.equal(refused.status, 1, refused.stderr)
    assert.match(refused.stderr, /默认标准 Runtime 为 managed.*设为默认/)
  }
  assert.equal(sha256File(platformArchive), digest)
  assert.equal(existsSync(f.trace), false)

  const registry = join(f.data, '.local/runtime-images/registry.json')
  const state = JSON.parse(readFileSync(registry, 'utf8'))
  write(registry, JSON.stringify({ ...state, selected: { id: standalone.id, arch, role: 'standalone', tag: tags.standalone } }))
  const conflicting = f.invoke('release-prepare', '--kind', 'all', '--agent-id', 'alpha')
  assert.equal(conflicting.status, 1, conflicting.stderr)
  assert.match(conflicting.stderr, /镜像 ID 不符/)
  assert.equal(sha256File(platformArchive), digest)
  assert.equal(existsSync(f.trace), false)

  write(platformArchive, readFileSync(standaloneArchive))
  const prepared = f.run('release-prepare', '--kind', 'all', '--agent-id', 'alpha')
  const manifest = JSON.parse(readFileSync(join(f.resources, 'resources.json'), 'utf8'))
  assert.equal(prepared.image.id, standalone.id)
  assert.equal(manifest.image.id, standalone.id)
  assert.equal(sha256File(platformArchive), sha256File(standaloneArchive))
  assert.ok(existsSync(join(f.assets, 'node/.fixture')))
  const calls = readFileSync(f.trace, 'utf8').trim().split('\n').map(JSON.parse)
  assert.ok(calls.every(args => !['save', 'build', 'pull'].includes(args[0])))

  rmSync(join(f.assets, 'program/platform/plugin/node_modules/.pnpm/lock.yaml'))
  const incomplete = f.invoke('release-prepare', '--kind', 'platform')
  assert.equal(incomplete.status, 1, incomplete.stderr)
  assert.match(incomplete.stderr, /离线程序依赖与冻结源码不一致.*node_modules\/\.pnpm\/lock.yaml/)
  assert.equal(sha256File(platformArchive), sha256File(standaloneArchive))
  assert.ok(existsSync(join(f.assets, 'node/.fixture')))
})

test('旧 standalone 环境继续共享原归档，独立准备原位刷新资源清单', t => {
  const f = releaseFixture(t, 'amd64'), archive = join(f.resources, 'images/dsh-runtime.tar'), digest = sha256File(archive)
  rmSync(join(f.resources, 'resources.json'))
  const plan = f.run('release-plan')
  assert.deepEqual(plan.agent, { mode: 'offline', resourcesDir: f.resources, imageArchive: archive })
  assert.equal(f.run('release-prepare', '--kind', 'agent', '--agent-id', 'alpha').agent.resourcesDir, f.resources)
  assert.equal(sha256File(archive), digest)
  const manifest = JSON.parse(readFileSync(join(f.resources, 'resources.json'), 'utf8'))
  assert.equal(manifest.image.id, plan.image.id)
  assert.ok(readFileSync(f.trace, 'utf8').trim().split('\n').map(JSON.parse).every(args => args[0] !== 'save'))
})

test('源码指纹不一致的归档不可绕过校验复用', async t => {
  const f = fixture(t), archive = join(f.resources, 'images/dsh-runtime.tar')
  write(join(f.program, 'runtime/adapters/dsh-container/image-identity.mts'), 'console.log(JSON.stringify({ tag: "new:source", fingerprint: "sha256:new" }))\n')
  await assert.rejects(prepareRuntimeImage(f.program, 'amd64', archive, undefined, {}, f.data))
})

test('没有业务数据根时拒绝打包标准镜像', async t => {
  const f = fixture(t)
  await assert.rejects(prepareRuntimeImage(f.program, 'amd64', join(f.resources, 'images/dsh-runtime.tar')), /数据根/)
})

test('部署显式ARM归档优先于平台AMD默认镜像，计划和准备保留归档及默认选择', async t => {
  const f = fixture(t, 'arm64'), amd = fixture(t, 'amd64'), archive = join(f.resources, 'images/dsh-runtime.tar'), amdArchive = join(amd.resources, 'images/dsh-runtime.tar')
  const originalPath = process.env.PATH, actual = inspectImageArchive(archive, 'dsh:fixture-arm64'), other = inspectImageArchive(amdArchive, 'dsh:fixture-amd64'), checksum = sha256File(archive)
  t.after(() => { process.env.PATH = originalPath })
  write(join(f.program, 'runtime/adapters/dsh-container/source.lock.json'), '{}')
  write(join(f.data, 'config/deployment.yaml'), `schemaVersion: 1\nenvironments:\n  lab:\n    arch: arm64\n    platform:\n      assetsDir: program:../resources\n      imageArchive: program:../resources/images/dsh-runtime.tar\n    agent:\n      resourcesDir: program:../resources\n`)
  const registry = join(f.data, '.local/runtime-images/registry.json'), selected = { id: other.id, tag: 'dsh:fixture-amd64', arch: 'amd64' }
  write(registry, JSON.stringify({ schemaVersion: 1, selected, previousByInstance: {} }))
  const calls = join(f.root, 'docker-calls.jsonl'), metadata = { Id: actual.id, Architecture: 'arm64', Os: 'linux', Config: { Labels: actual.labels }, RepoTags: ['dsh:fixture-arm64'] }
  write(join(f.root, 'bin/docker'), `#!${process.execPath}\nconst fs=require('node:fs'),args=process.argv.slice(2);fs.appendFileSync(${JSON.stringify(calls)},JSON.stringify(args)+'\\n');if(args[0]==='image')console.log(JSON.stringify([${JSON.stringify(metadata)}]));else if(args[0]==='run')console.log(JSON.stringify({status:'passed'}));else if(args[0]==='save')fs.copyFileSync(${JSON.stringify(amdArchive)},args[args.indexOf('-o')+1]);else process.exit(92)\n`, 0o755)
  process.env.PATH = join(f.root, 'bin') + ':' + originalPath
  const plan = releasePlan(f.program, f.data, 'lab'), image = await prepareRuntimeImage(f.program, 'arm64', archive, undefined, {}, f.data)
  assert.equal(plan.image.id, actual.id)
  assert.equal(plan.image.arch, 'arm64')
  assert.equal(image.id, actual.id)
  assert.equal(image.arch, 'arm64')
  assert.equal(sha256File(archive), checksum)
  assert.deepEqual(JSON.parse(readFileSync(registry, 'utf8')).selected, selected)
  const audited = readFileSync(calls, 'utf8').trim().split('\n').map(JSON.parse)
  assert.ok(audited.some(args => args[0] === 'run' && args.includes('none')))
  assert.ok(audited.every(args => args[0] !== 'save'))
})

test('收集的 Python 使用包内标准库及附加共享库，保留目标系统 glibc', { skip: process.platform !== 'linux' || !process.env.HEP_PYTHON }, t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-python-portable-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  collectPython(process.env.HEP_PYTHON, root)
  assert.deepEqual(bundledGlibcWarnings(root), [])
  assert.ok(existsSync(join(root, 'bin/python3')))
  const result = execFileSync(join(root, 'bin/python3'), ['-c', 'import bz2,json,lzma,sqlite3,ssl,sys; print(json.dumps({"prefix":sys.prefix,"json":json.__file__}))'], {
    encoding: 'utf8', env: { ...process.env, PYTHONHOME: root, PYTHONPATH: '', LD_LIBRARY_PATH: join(root, 'lib') },
  })
  const actual = JSON.parse(result)
  assert.equal(actual.prefix, root)
  assert.ok(actual.json.startsWith(root + '/'))
})

test('无 pip 的解释器按自身 purelib 离线装配并迁移，兼容发行版 dist-packages', { skip: !process.env.HEP_PYTHON }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-python-repack-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const original = Object.fromEntries(['PIP_NO_INDEX', 'PIP_FIND_LINKS', 'HEP_LFX_PYTHON'].map(name => [name, process.env[name]]))
  t.after(() => { for (const [name, value] of Object.entries(original)) { if (value === undefined) delete process.env[name]; else process.env[name] = value } })
  const env = { ...process.env, PYTHONHOME: undefined, PYTHONPATH: undefined, PYTHONNOUSERSITE: '1' }
  const run = (python, args) => execFileSync(python, args, { encoding: 'utf8', env }).trim()
  const source = join(root, 'installed'), target = join(root, 'package'), python = join(source, 'bin/python3'), program = join(root, 'program')
  collectPython(process.env.HEP_PYTHON, source)
  const noPip = () => run(python, ['-c', "import importlib.util; print(importlib.util.find_spec('pip'))"])
  assert.equal(noPip(), 'None')
  const version = run(python, ['-c', "import sys; print('.'.join(map(str,sys.version_info[:3])))"])
  const pins = { lfx: '1.13.1', fastapi: '1.0', httpx: '0.28.1' }
  write(join(program, 'platform/mcp/lfx/requirements.txt'), Object.entries(pins).map(([name, version]) => `${name}==${version}\n`).join(''))
  write(join(program, 'platform/mcp/lfx/python-runtime.json'), JSON.stringify({ version }))
  for (const [name, version] of Object.entries(pins)) {
    const wheel = join(root, `${name}-${version}-py3-none-any.whl`)
    run(python, ['-c', `import zipfile,sys
name,version=sys.argv[2:]
with zipfile.ZipFile(sys.argv[1], 'w') as wheel:
 wheel.writestr(name+'.py', 'VALUE=42\\n')
 wheel.writestr(name+'-'+version+'.dist-info/METADATA', 'Metadata-Version: 2.1\\nName: '+name+'\\nVersion: '+version+'\\n')
 wheel.writestr(name+'-'+version+'.dist-info/WHEEL', 'Wheel-Version: 1.0\\nGenerator: hep-test\\nRoot-Is-Purelib: true\\nTag: py3-none-any\\n')
 wheel.writestr(name+'-'+version+'.dist-info/RECORD', '')`, wheel, name, version])
  }
  process.env.PIP_NO_INDEX = '1'
  process.env.PIP_FIND_LINKS = root
  delete process.env.HEP_LFX_PYTHON
  const result = await prepareLfxRuntime({ programRoot: program, arch: process.arch === 'arm64' ? 'arm64' : 'amd64', python, target })
  assert.equal(result.python, join(target, 'bin/python3'))
  assert.equal(noPip(), 'None')
  assert.equal(existsSync(join(target, '.installer')), false)
  assert.equal(run(result.python, ['-c', "import lfx,fastapi,httpx; print(lfx.VALUE+fastapi.VALUE+httpx.VALUE)"]), '126')
  const packages = run(result.python, ['-c', 'import sysconfig; print(sysconfig.get_path("purelib"))'])
  assert.ok(packages.startsWith(target + '/'), packages)
  assert.equal(run(result.python, ['-c', 'import lfx; print(lfx.__file__)']), join(packages, 'lfx.py'))
  assert.equal(run(result.python, ['-c', "import importlib.util; print(importlib.util.find_spec('pip'))"]), 'None')
  const relocated = join(root, 'relocated')
  renameSync(target, relocated)
  rmSync(source, { recursive: true })
  const movedPython = join(relocated, 'bin/python3')
  assert.equal(run(movedPython, ['-c', "import lfx,fastapi,httpx; print(lfx.VALUE+fastapi.VALUE+httpx.VALUE)"]), '126')
  assert.ok(run(movedPython, ['-c', 'import lfx; print(lfx.__file__)']).startsWith(relocated + '/'))
  assert.equal(existsSync(join(relocated, '.installer')), false)
  rmSync(join(relocated, '.hep-requirements-sha256'))
  const reused = await prepareLfxRuntime({ programRoot: program, arch: process.arch === 'arm64' ? 'arm64' : 'amd64', python, target: relocated, offline: true })
  assert.equal(reused.python, movedPython)
  assert.equal(existsSync(join(relocated, '.hep-requirements-sha256')), false)
})
