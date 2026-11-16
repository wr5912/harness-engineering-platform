import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { execFileSync } from 'node:child_process'
import test from 'node:test'
import { collectPnpm, collectPython, prepareLfxRuntime, prepareRuntimeImage, replacePlatformResources, selectRuntimePython } from '../prepare.mts'
import { releasePlan } from '../release-config.mts'
import { bundledGlibcWarnings } from '../fsutil.mts'
import { fixture, write } from './agent-fixture.mjs'
import { sha256File } from '../manifest.mts'
import { inspectImageArchive } from '../image.mts'
import { collectKnowledge } from '../knowledge/index.mts'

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

test('资源未准备或旧镜像缓存不阻断部署计划，当前归档复用时不执行 Docker', async t => {
  const f = fixture(t)
  write(join(f.program, 'runtime/adapters/dsh-container/source.lock.json'), '{}')
  write(join(f.data, 'config/deployment.yaml'), `schemaVersion: 1\nenvironments:\n  test:\n    arch: amd64\n    platform:\n      assetsDir: program:../resources\n      imageArchive: program:../resources/images/dsh-runtime.tar\n    agent:\n      resourcesDir: program:../resources\n      mode: offline\n`)
  const plan = () => releasePlan(f.program, f.data, 'test')
  assert.match(plan().image.id, /^sha256:/)
  const image = await prepareRuntimeImage(f.program, 'amd64', plan().platform.imageArchive)
  assert.equal(image.id, plan().image.id)
  rmSync(plan().platform.imageArchive)
  assert.equal(plan().image.id, undefined)
  write(plan().platform.imageArchive, 'outdated archive')
  assert.equal(plan().image.id, undefined)
})

test('源码标签和指纹变化时复用已有镜像归档，计划记录实际身份，不执行Docker或强制重建', async t => {
  const f = fixture(t), archive = join(f.resources, 'images/dsh-runtime.tar'), bin = join(f.root, 'bin'), originalPath = process.env.PATH
  t.after(() => { process.env.PATH = originalPath })
  write(join(bin, 'docker'), '#!/bin/sh\necho "不应执行Docker" >&2\nexit 91\n', 0o755)
  process.env.PATH = bin + ':' + originalPath
  write(join(f.program, 'runtime/adapters/dsh-container/source.lock.json'), '{}')
  write(join(f.program, 'runtime/adapters/dsh-container/source_contract.py'), 'import json\nprint(json.dumps({"tag":"runtime:new-source","fingerprint":"sha256:new-source"}))\n')
  write(join(f.data, 'config/deployment.yaml'), `schemaVersion: 4\nenvironments:\n  test:\n    arch: amd64\n    platform:\n      assetsDir: program:../resources\n      imageArchive: program:../resources/images/dsh-runtime.tar\n    agent:\n      resourcesDir: program:../resources\n`)
  const messages = [], image = await prepareRuntimeImage(f.program, 'amd64', archive, undefined, { onProgress: value => messages.push(value.message) }, f.data)
  assert.equal(image.labels['org.harness-engineering-platform.dsh.image-build-fingerprint'], 'sha256:' + 'f'.repeat(64))
  assert.ok(messages.some(value => value.includes('指纹不符')))
  const plan = releasePlan(f.program, f.data, 'test')
  assert.equal(plan.image.id, image.id)
  assert.equal(plan.image.tag, 'dsh:fixture-amd64')
  assert.equal(plan.image.fingerprint, image.labels['org.harness-engineering-platform.dsh.image-build-fingerprint'])
  assert.ok(plan.warnings.some(value => value.includes('配置版本')))
})

test('归档缺失时平台默认的无proof镜像可作兜底，归档命令使用实际ImageID', async t => {
  const f = fixture(t), archive = join(f.resources, 'images/dsh-runtime.tar'), selectedArchive = join(f.root, 'selected.tar'), selectedRoot = join(f.root, 'selected'), bin = join(f.root, 'bin'), originalPath = process.env.PATH
  t.after(() => { process.env.PATH = originalPath })
  const config = JSON.stringify({ architecture: 'amd64', os: 'linux', config: { Labels: {} } }), id = 'sha256:' + (await import('node:crypto')).createHash('sha256').update(config).digest('hex')
  write(join(selectedRoot, `${id.slice(7)}.json`), config)
  write(join(selectedRoot, 'manifest.json'), JSON.stringify([{ Config: `${id.slice(7)}.json`, RepoTags: ['runtime:chosen'], Layers: [] }]))
  execFileSync('tar', ['-C', selectedRoot, '-cf', selectedArchive, 'manifest.json', `${id.slice(7)}.json`])
  write(join(f.data, '.local/runtime-images/registry.json'), JSON.stringify({ schemaVersion: 8, selected: { id, tag: 'runtime:chosen', arch: 'amd64' }, previousByInstance: {} }))
  const calls = join(f.root, 'docker-calls.jsonl'), metadata = { Id: id, Architecture: 'amd64', Os: 'linux', Config: { Labels: {} }, RepoTags: ['runtime:chosen'] }
  write(join(bin, 'docker'), `#!${process.execPath}\nconst fs=require('node:fs'),args=process.argv.slice(2);fs.appendFileSync(${JSON.stringify(calls)},JSON.stringify(args)+'\\n');if(args[0]==='image')console.log(JSON.stringify([${JSON.stringify(metadata)}]));else if(args[0]==='save')fs.copyFileSync(${JSON.stringify(selectedArchive)},args[args.indexOf('-o')+1]);else process.exit(92)\n`, 0o755)
  process.env.PATH = bin + ':' + originalPath
  rmSync(archive)
  const image = await prepareRuntimeImage(f.program, 'amd64', archive, undefined, {}, f.data)
  assert.equal(image.id, id)
  assert.equal(inspectImageArchive(archive, 'runtime:chosen').id, id)
  const executed = readFileSync(calls, 'utf8').trim().split('\n').map(JSON.parse)
  assert.ok(executed.some(args => args[0] === 'save' && args.at(-1) === id))
  assert.equal(executed.some(args => args.includes('build')), false)
})

test('部署显式ARM归档优先于平台AMD默认镜像，计划和准备保留归档及默认选择', async t => {
  const f = fixture(t, 'arm64'), amd = fixture(t, 'amd64'), archive = join(f.resources, 'images/dsh-runtime.tar'), amdArchive = join(amd.resources, 'images/dsh-runtime.tar')
  const originalPath = process.env.PATH, actual = inspectImageArchive(archive, 'dsh:fixture-arm64'), other = inspectImageArchive(amdArchive, 'dsh:fixture-amd64'), checksum = sha256File(archive)
  t.after(() => { process.env.PATH = originalPath })
  write(join(f.program, 'runtime/adapters/dsh-container/source.lock.json'), '{}')
  write(join(f.data, 'config/deployment.yaml'), `schemaVersion: 1\nenvironments:\n  lab:\n    arch: arm64\n    platform:\n      assetsDir: program:../resources\n      imageArchive: program:../resources/images/dsh-runtime.tar\n    agent:\n      resourcesDir: program:../resources\n`)
  const registry = join(f.data, '.local/runtime-images/registry.json'), selected = { id: other.id, tag: 'dsh:fixture-amd64', arch: 'amd64' }
  write(registry, JSON.stringify({ schemaVersion: 1, selected, previousByInstance: {} }))
  const calls = join(f.root, 'docker-calls.jsonl'), metadata = { Id: other.id, Architecture: 'amd64', Os: 'linux', Config: { Labels: {} }, RepoTags: [selected.tag] }
  write(join(f.root, 'bin/docker'), `#!${process.execPath}\nconst fs=require('node:fs'),args=process.argv.slice(2);fs.appendFileSync(${JSON.stringify(calls)},JSON.stringify(args)+'\\n');if(args[0]==='image')console.log(JSON.stringify([${JSON.stringify(metadata)}]));else if(args[0]==='save')fs.copyFileSync(${JSON.stringify(amdArchive)},args[args.indexOf('-o')+1]);else process.exit(92)\n`, 0o755)
  process.env.PATH = join(f.root, 'bin') + ':' + originalPath
  const plan = releasePlan(f.program, f.data, 'lab'), image = await prepareRuntimeImage(f.program, 'arm64', archive, undefined, {}, f.data)
  assert.equal(plan.image.id, actual.id)
  assert.equal(plan.image.arch, 'arm64')
  assert.equal(image.id, actual.id)
  assert.equal(image.arch, 'arm64')
  assert.equal(sha256File(archive), checksum)
  assert.deepEqual(JSON.parse(readFileSync(registry, 'utf8')).selected, selected)
  assert.equal(existsSync(calls), false, '显式归档可读时无需查询或导出平台默认镜像')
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
