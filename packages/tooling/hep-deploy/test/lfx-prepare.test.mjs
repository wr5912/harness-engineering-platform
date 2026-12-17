import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import { prepareLfxRuntime, validateLfxPython } from '../prepare.mts'
import { sha256File } from '../manifest.mts'

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'lfx-lock-')), program = join(root, 'program'), log = join(root, 'calls.jsonl')
  const original = { PATH: process.env.PATH, HEP_LFX_PYTHON: process.env.HEP_LFX_PYTHON }
  t.after(() => {
    for (const [key, value] of Object.entries(original)) { if (value === undefined) delete process.env[key]; else process.env[key] = value }
    rmSync(root, { recursive: true, force: true })
  })
  const write = (path, text, mode = 0o600) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text, { mode }) }
  const requirements = join(program, 'packages/host/hep-mcp/resources/lfx/requirements.txt')
  write(requirements, '# 固定完整依赖\nlfx==1.13.1\nhttpx==0.28.1\n')
  write(join(program, 'packages/host/hep-mcp/resources/lfx/python-runtime.json'), JSON.stringify({ version: '3.12.11' }))
  const stdlib = join(root, 'stdlib')
  write(join(stdlib, 'fixture.py'), '# 外部解释器/下载边界夹具\n')
  const config = join(root, 'configuration.json')
  write(config, JSON.stringify({ installed: { lfx: '1.13.1', httpx: '0.28.1' } }))
  const binary = join(root, 'bin')
  write(join(binary, 'ldd'), '#!/bin/sh\nexit 0\n', 0o755)
  process.env.PATH = binary + ':' + original.PATH
  delete process.env.HEP_LFX_PYTHON
  const python = directory => {
    const executable = join(directory, 'bin/python3')
    write(executable, `#!${process.execPath}
const fs=require('node:fs'), args=process.argv.slice(2), settings=JSON.parse(fs.readFileSync(${JSON.stringify(config)}));
const append=value=>fs.appendFileSync(${JSON.stringify(log)},JSON.stringify(value)+'\\n');
if(args[0]==='-m'&&args[1]==='venv') { append({action:'installer'}); const target=args[2]+'/bin/python3';fs.mkdirSync(args[2]+'/bin',{recursive:true});fs.copyFileSync(process.argv[1],target);fs.chmodSync(target,0o755);process.exit(0) }
if(args[0]==='-m'&&args[1]==='pip'&&args[2]==='--version') { if(settings.pipMissing)process.exit(1);console.log('pip-fixture');process.exit(0) }
if(args[0]==='-m'&&args[1]==='pip') {
 append({action:'pip',args,executable:process.argv[1]}); if(settings.pipFailure) { console.error('fixture-pip-failure'); process.exit(17) }
 for(const line of fs.readFileSync(args[args.indexOf('-r')+1],'utf8').split('\\n')) { const pin=line.match(/^([A-Za-z0-9_.-]+)==([^\\s]+)$/); if(pin) settings.installed[pin[1]]=pin[2] }
 fs.writeFileSync(${JSON.stringify(config)},JSON.stringify(settings));
 if(settings.progressFile) {
  console.log('Collecting pinned-package https://example.test/wheel?token=fixture-private-value');
  setTimeout(()=>{fs.writeFileSync(settings.progressFile,'finished');process.exit(0)},150)
 } else process.exit(0)
 return
}

const code=args[1]||'', executable=process.argv[1], userSite=process.env.PYTHONNOUSERSITE;
if(code.includes('from importlib.metadata import')) {
 const names=args.slice(2), cache=settings.cacheRuntime||{};
 append({action:'lfx-metadata',executable,names,userSite});
 if(settings.metadataFailure) { console.error('fixture-metadata-error'); process.exit(21); }
 console.log(JSON.stringify(settings.metadata ?? { version:cache.version||'3.12.11', versionInfo:settings.pythonVersion||[3,12],
  implementation:cache.implementation||'CPython', machine:cache.machine||'x86_64',
  packages:Object.fromEntries(names.map(name=>[name,settings.installed?.[name]??null])) }));
 return
}
if(code==='import lfx,fastapi') {
 append({action:'lfx-import',executable,userSite});
 const relocated=executable.includes('/.tmp/work/operation-lfx-runtime-')&&executable.endsWith('/python/bin/python3');
 if(settings.importFailure||settings.cacheRuntime?.relocationFailure&&relocated) { console.error('fixture-import-error'); process.exit(22); }
 return
}
append({action:'probe',executable,code,userSite});
if(code.includes('sysconfig.get_path("purelib")')) console.log(JSON.stringify(settings.purelib||require('node:path').join(require('node:path').dirname(require('node:path').dirname(process.argv[1])),'lib/python3.12/site-packages')));
else if(code.includes('sysconfig.get_path')) console.log(JSON.stringify({executable:process.argv[1],stdlib:${JSON.stringify(stdlib)},version:'3.12'}));
else if(code.includes('sys.version_info')&&code.includes('json.dumps')) console.log(JSON.stringify({executable:fs.realpathSync(process.argv[1]),version:settings.pythonVersion||[3,12]}));
`, 0o755)
    return executable
  }
  const managed = join(program, '.hep/state/lfx-runtime/amd64/python')
  const source = python(join(root, 'source-python'))
  return { root, program, managed, source, python, write, config, requirements,
    defaultPython: executable => symlinkSync(executable, join(binary, 'python3.12')),
    marker: directory => join(directory, '.hep-requirements-sha256'),
    calls: () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [],
    prepare: options => prepareLfxRuntime({ programRoot: program, arch: 'amd64', python: source, ...options }) }
}

function isolatedPython(f) {
  const executable = process.env.HEP_PYTHON || process.env.HARNESS_PYTHON
  assert.ok(executable, '真实解释器回归通过统一环境入口执行')
  const env = { ...process.env, PYTHONHOME: undefined, PYTHONPATH: undefined, PYTHONNOUSERSITE: '1' }
  const execute = (python, args) => {
    const result = spawnSync(python, args, { env, encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
    return result.stdout.trim()
  }
  const version = JSON.parse(execute(executable, ['-c', 'import json,sys; print(json.dumps(list(sys.version_info[:2])))']))
  const directory = join(f.root, 'real-external-python')
  execute(executable, ['-m', 'venv', '--without-pip', directory])
  const python = join(directory, 'bin/python3')
  const site = execute(python, ['-c', 'import sysconfig; print(sysconfig.get_path("purelib"))'])
  const metadata = (name, version) => f.write(join(site, `${name}-1.0.dist-info/METADATA`), `Metadata-Version: 2.1\nName: ${name}\nVersion: ${version}\n`)
  for (const [name, version] of [['lfx', '1.13.1'], ['httpx', '0.28.1'], ['fastapi', '1.0']]) {
    f.write(join(site, name, '__init__.py'), '# 固定无外部副作用的导入边界\n')
    metadata(name, version)
  }
  assert.equal(execute(python, ['-c', "from importlib.metadata import version; import lfx,fastapi; print(version('httpx'))"]), '0.28.1')
  return { directory, python, version, metadata, configuration: join(directory, 'pyvenv.cfg') }
}

test('LFX 元数据预检在 TypeScript 判定锁、版本和架构，兼容时才导入原生模块', t => {
  const f = fixture(t)
  const installed = { lfx: '1.13.1', httpx: '0.28.1' }
  const pins = Object.entries(installed)
  const options = { minimum: [3, 12], locked: { version: '3.12.11', arch: 'amd64' } }
  const validate = (settings, expected, contract = options) => {
    const previousCalls = f.calls().length
    f.write(f.config, JSON.stringify({ installed, ...settings }))
    const problem = validateLfxPython(f.source, pins, contract)
    if (expected) assert.match(problem, expected)
    else assert.equal(problem, undefined)
    const calls = f.calls().slice(previousCalls)
    assert.deepEqual(calls[0].names, ['lfx', 'httpx'])
    assert.ok(calls.every(call => call.userSite === '1'))
    return calls.map(call => call.action)
  }

  assert.deepEqual(validate({}, undefined), ['lfx-metadata', 'lfx-import'])
  assert.deepEqual(validate({ cacheRuntime: { machine: 'arm64' } }, /declared version and architecture/), ['lfx-metadata'])
  assert.deepEqual(validate({ cacheRuntime: { machine: 'arm64' } }, undefined,
    { ...options, locked: { ...options.locked, arch: 'arm64' } }), ['lfx-metadata', 'lfx-import'])
  assert.deepEqual(validate({ cacheRuntime: { version: '3.12.10' } }, /declared version and architecture/), ['lfx-metadata'])
  assert.deepEqual(validate({ cacheRuntime: { implementation: 'PyPy' } }, /declared version and architecture/), ['lfx-metadata'])
  assert.deepEqual(validate({ pythonVersion: [3, 11] }, /Python 3\.11 is below required 3\.12/, { minimum: [3, 12] }), ['lfx-metadata'])
  assert.deepEqual(validate({ installed: { lfx: '1.13.0' } }, /lfx==1\.13\.1 \(actual 1\.13\.0\); httpx==0\.28\.1 \(actual missing\)/), ['lfx-metadata'])
  assert.deepEqual(validate({ metadata: {} }, /LFX .*元数据/), ['lfx-metadata'])
  assert.deepEqual(validate({ metadataFailure: true }, /退出码 21.*fixture-metadata-error/), ['lfx-metadata'])
  assert.deepEqual(validate({ importFailure: true }, /退出码 22.*fixture-import-error/), ['lfx-metadata', 'lfx-import'])
})

test('依赖锁只改transitive版本时提醒差异，继续使用已有环境并保留标记', async t => {
  const f = fixture(t), selected = f.python(f.managed)
  f.write(f.marker(f.managed), sha256File(f.requirements))
  process.env.HEP_LFX_PYTHON = selected
  assert.equal((await f.prepare({ offline: true })).python, selected)
  assert.ok(f.calls().every(call => call.userSite === '1'))
  assert.equal(f.calls().some(call => call.action === 'pip'), false)
  f.write(f.requirements, '# lfx 顶级版本相同，仅 transitive 固定版本变化\nlfx==1.13.1\nhttpx==0.28.2\n')
  const result = await f.prepare({})
  assert.equal(result.python, selected)
  assert.equal(f.calls().filter(call => call.action === 'pip').length, 0)
  assert.ok(result.warnings.some(value => value.includes('httpx==0.28.2')))
  assert.notEqual(readFileSync(f.marker(f.managed), 'utf8'), sha256File(f.requirements))
})

test('LFX 安装 stdout 在子命令结束前回显到 stderr，凭据脱敏且装配结果保持可解析', async t => {
  const f = fixture(t), completed = join(f.root, 'pip-finished'), write = process.stderr.write
  f.write(f.config, JSON.stringify({ installed: {}, progressFile: completed }))
  let output = '', visibleBeforeExit = false
  process.stderr.write = function(chunk, ...args) {
    const text = String(chunk)
    output += text
    if (text.includes('Collecting pinned-package')) visibleBeforeExit = !existsSync(completed)
    return write.call(this, chunk, ...args)
  }
  try {
    const result = await f.prepare({})
    assert.equal(result.python, join(f.managed, 'bin/python3'))
    assert.equal(visibleBeforeExit, true)
    assert.equal(existsSync(completed), true)
    assert.match(output, /Collecting pinned-package/)
    assert.equal(output.includes('fixture-private-value'), false)
    assert.match(output, /REDACTED/)
  } finally { process.stderr.write = write }
})

test('旧完整平台资源按prepared.json真实contracts SHA复用，不补写新marker', async t => {
  const f = fixture(t), directory = join(f.program, '.hep/state/deploy-platform-assets/amd64/python'), selected = f.python(directory)
  f.write(join(dirname(directory), 'prepared.json'), JSON.stringify({ format: 2, arch: 'amd64', contracts: [sha256File(f.requirements)] }))
  process.env.HEP_LFX_PYTHON = selected
  assert.equal((await f.prepare({ offline: true })).python, selected)
  assert.equal(existsSync(f.marker(directory)), false)
  assert.equal(f.calls().some(call => call.action === 'pip'), false)
})

test('管理环境依赖差异离线也可继续使用，另行准备的真实安装失败保留原环境', async t => {
  const f = fixture(t), selected = f.python(f.managed), before = readFileSync(selected)
  f.write(f.marker(f.managed), 'previous-requirements-sha')
  f.write(f.config, JSON.stringify({ installed: { lfx: '1.13.1', httpx: '0.27.0' } }))
  process.env.HEP_LFX_PYTHON = selected
  const reused = await f.prepare({ offline: true })
  assert.equal(reused.python, selected)
  assert.ok(reused.warnings.some(value => value.includes('httpx==0.28.1')))
  assert.equal(f.calls().some(call => call.action === 'pip'), false)
  f.write(f.config, JSON.stringify({ pipFailure: true }))
  await assert.rejects(f.prepare({ target: join(f.root, 'new-environment') }), /执行失败（17）.*fixture-pip-failure/)
  assert.deepEqual(readFileSync(selected), before)
  assert.equal(readFileSync(f.marker(f.managed), 'utf8'), 'previous-requirements-sha')
})

test('离线安装后的完整环境没有缓存标记也可使用，不联网、不伪造装配标记', async t => {
  const f = fixture(t), directory = join(f.program, '.hep/toolchain/installed/python'), selected = f.python(directory), before = readFileSync(selected)
  process.env.HEP_LFX_PYTHON = selected
  assert.equal((await f.prepare({ offline: true })).python, selected)
  assert.ok(f.calls().some(call => call.action === 'lfx-metadata' && call.names.includes('httpx')))
  assert.equal(f.calls().some(call => call.action === 'pip'), false)
  assert.equal(existsSync(f.marker(directory)), false)
  assert.deepEqual(readFileSync(selected), before)
})

test('外部未带标记的解释器逐个核对完整固定版本，成功复用不改写外部环境', async t => {
  const f = fixture(t), directory = join(f.root, 'external-python'), selected = f.python(directory), before = readFileSync(selected)
  process.env.HEP_LFX_PYTHON = selected
  assert.equal((await f.prepare({ offline: true })).python, selected)
  assert.ok(f.calls().some(call => call.action === 'lfx-metadata' && call.names.includes('httpx')))
  assert.equal(existsSync(f.marker(directory)), false)
  assert.deepEqual(readFileSync(selected), before)
})

test('外部环境transitive不同只报告差异，继续使用且不覆盖用户环境', async t => {
  const f = fixture(t), directory = join(f.root, 'external-python'), selected = f.python(directory), before = readFileSync(selected)
  process.env.HEP_LFX_PYTHON = selected
  f.write(f.config, JSON.stringify({ installed: { lfx: '1.13.1', httpx: '0.27.0' } }))
  const result = await f.prepare({})
  assert.equal(result.python, selected)
  assert.match(result.warnings.join('\n'), /httpx==0\.28\.1 \(actual 0\.27\.0\)/)
  assert.deepEqual(readFileSync(selected), before)
  assert.equal(f.calls().some(call => call.action === 'pip'), false)
  assert.equal(existsSync(f.marker(directory)), false)
})

test('离线缺少 LFX 运行资源时明确失败，无需探测通用 Python', async t => {
  const f = fixture(t)
  await assert.rejects(f.prepare({ offline: true, python: undefined }), /离线资源缺少与当前 requirements SHA .* 对应的 LFX 环境/)
  assert.deepEqual(f.calls(), [])
  assert.equal(existsSync(f.managed), false)
})

test('缺少依赖或版本声明时已有LFX仍可离线使用，不修改用户环境', async t => {
  const f = fixture(t), selected = f.python(join(f.root, 'external')), before = readFileSync(selected)
  process.env.HEP_LFX_PYTHON = selected
  rmSync(f.requirements)
  f.write(join(f.program, 'packages/host/hep-mcp/resources/lfx/python-runtime.json'), '{invalid-json')
  const result = await f.prepare({ offline: true })
  assert.equal(result.python, selected)
  assert.ok(result.warnings.some(value => value.includes('依赖声明无法读取')))
  assert.ok(result.warnings.some(value => value.includes('版本声明无法读取')))
  assert.deepEqual(readFileSync(selected), before)
  assert.equal(f.calls().some(call => call.action === 'pip'), false)
})

test('真实隔离venv的Python版本低于声明也只提醒，有无标记均保留并继续使用', async t => {
  const f = fixture(t), runtime = isolatedPython(f)
  const minimum = [runtime.version[0], Math.max(12, runtime.version[1] + 1)]
  f.write(join(f.program, 'packages/host/hep-mcp/resources/lfx/python-runtime.json'), JSON.stringify({ version: minimum.join('.') + '.0' }))
  process.env.HEP_LFX_PYTHON = runtime.python
  const before = readFileSync(runtime.configuration)
  for (const marked of [false, true]) {
    if (marked) f.write(f.marker(runtime.directory), sha256File(f.requirements))
    const result = await f.prepare({ offline: true })
    assert.equal(result.python, runtime.python)
    assert.ok(result.warnings.some(value => value.includes(`Python ${runtime.version.join('.')} is below required ${minimum.join('.')}`)))
    assert.deepEqual(readFileSync(runtime.configuration), before)
    assert.equal(existsSync(f.marker(runtime.directory)), marked)
  }
})

test('真实外部venv即使持有同SHA标记，也从importlib.metadata核对每个固定依赖', async t => {
  const f = fixture(t), runtime = isolatedPython(f)
  // 用当前真实解释器作为本夹具的最低版本，单独验证依赖分支，不依赖宿主安装特定Python小版本。
  f.write(join(f.program, 'packages/host/hep-mcp/resources/lfx/python-runtime.json'), JSON.stringify({ version: runtime.version.join('.') + '.0' }))
  f.write(f.marker(runtime.directory), sha256File(f.requirements))
  process.env.HEP_LFX_PYTHON = runtime.python
  assert.equal((await f.prepare({ offline: true })).python, runtime.python)
  const before = readFileSync(runtime.configuration), marker = readFileSync(f.marker(runtime.directory))
  runtime.metadata('httpx', '0.27.0')
  const result = await f.prepare({ offline: true })
  assert.equal(result.python, runtime.python)
  assert.match(result.warnings.join('\n'), /httpx==0\.28\.1 \(actual 0\.27\.0\)/)
  assert.deepEqual(readFileSync(runtime.configuration), before)
  assert.deepEqual(readFileSync(f.marker(runtime.directory)), marker)
})

test('重新收集资源复用完整已管理LFX，不要求运行环境携带pip且不修改来源', async t => {
  const f = fixture(t), source = f.python(f.managed), target = join(f.root, 'export/python')
  f.write(f.marker(f.managed), sha256File(f.requirements))
  f.write(f.config, JSON.stringify({ installed: { lfx: '1.13.1', httpx: '0.28.1' }, pipMissing: true }))
  const before = readFileSync(source)
  const prepared = await f.prepare({ python: source, target })
  assert.equal(prepared.python, join(target, 'bin/python3'))
  assert.deepEqual(readFileSync(prepared.python), before)
  assert.deepEqual(readFileSync(source), before)
  assert.equal(f.calls().some(call => ['installer', 'pip'].includes(call.action)), false)
  assert.ok(f.calls().some(call => call.action === 'lfx-metadata'))
})

function platformCache(f, overrides = {}) {
  const assets = join(f.program, '.hep/state/deploy-platform-assets/amd64'), directory = join(assets, 'python')
  const python = f.python(directory), target = join(f.root, 'export/python'), proof = 'share/cache-origin'
  f.write(join(directory, proof), 'existing offline runtime')
  f.write(f.marker(directory), overrides.marker ?? sha256File(f.requirements))
  f.write(join(assets, 'prepared.json'), JSON.stringify({ format: 3, arch: overrides.arch ?? 'amd64',
    image: 'old-runtime-image', contracts: [sha256File(f.requirements), overrides.runtime ?? sha256File(join(f.program, 'packages/host/hep-mcp/resources/lfx/python-runtime.json'))] }))
  return { assets, directory, python, target, proof }
}

test('空打包目录先复用与 Python 和依赖声明匹配的上批 LFX，免于探测基础解释器和运行 pip', async t => {
  const f = fixture(t), cache = platformCache(f)
  f.defaultPython(f.source)
  const messages = []
  const result = await prepareLfxRuntime({ programRoot: f.program, arch: 'amd64', target: cache.target, cachedAssetsDir: cache.assets },
    { onProgress: event => messages.push(event.message) })
  assert.equal(result.python, join(cache.target, 'bin/python3'))
  assert.equal(readFileSync(join(cache.target, cache.proof), 'utf8'), 'existing offline runtime')
  assert.equal(readFileSync(f.marker(cache.target), 'utf8'), sha256File(f.requirements))
  assert.equal(readFileSync(join(cache.directory, cache.proof), 'utf8'), 'existing offline runtime')
  assert.ok(messages.some(message => message.includes('复用已校验的 LFX')))
  assert.deepEqual(f.calls().map(call => call.action), ['lfx-metadata', 'lfx-import', 'lfx-metadata', 'lfx-import'])
})

test('同时提供显式解释器与打包缓存时优先显式解释器', async t => {
  const f = fixture(t), cache = platformCache(f)
  const result = await f.prepare({ target: cache.target, cachedAssetsDir: cache.assets })
  assert.equal(result.python, join(cache.target, 'bin/python3'))
  assert.equal(existsSync(join(cache.target, cache.proof)), false)
  assert.equal(f.calls().find(call => call.action === 'pip').executable, f.source)
})

test('打包缓存的合同、实际运行环境或迁移校验失败时重新装配', async t => {
  for (const [name, overrides, settings] of [
    ['依赖摘要', { marker: 'old-requirements-digest' }, {}],
    ['回执架构', { arch: 'arm64' }, {}],
    ['Python 声明摘要', { runtime: 'old-python-digest' }, {}],
    ['实际架构', {}, { cacheRuntime: { machine: 'aarch64' } }],
    ['实际 Python 版本', {}, { cacheRuntime: { version: '3.12.1' } }],
    ['实际依赖版本', {}, { installed: { lfx: '1.13.1', httpx: '0.27.0' } }],
    ['迁移后导入失败', {}, { cacheRuntime: { relocationFailure: true } }],
  ]) await t.test(name, async subtest => {
    const f = fixture(subtest), cache = platformCache(f, overrides)
    f.defaultPython(cache.python)
    f.write(f.config, JSON.stringify({ installed: { lfx: '1.13.1', httpx: '0.28.1' }, ...settings }))
    // 基础解释器选中刚被拒绝的托管目录时，依然重新装配依赖。
    const result = await f.prepare({ python: undefined, target: cache.target, cachedAssetsDir: cache.assets })
    assert.equal(result.python, join(cache.target, 'bin/python3'))
    assert.equal(f.calls().filter(call => call.action === 'pip').length, 1)
    assert.equal(existsSync(join(cache.target, cache.proof)), false)
    assert.equal(readFileSync(join(cache.directory, cache.proof), 'utf8'), 'existing offline runtime')
  })
})

test('兼容Python缺pip时使用私有venv安装，完成后不携带安装环境或改写基础解释器', async t => {
  const f = fixture(t), before = readFileSync(f.source)
  f.write(f.config, JSON.stringify({ installed: {}, pipMissing: true }))
  const prepared = await f.prepare({})
  assert.equal(existsSync(prepared.python), true)
  assert.equal(f.calls().filter(call => call.action === 'installer').length, 1)
  const installed = f.calls().find(call => call.action === 'pip')
  assert.ok(installed.executable.includes('/.installer/bin/python3'))
  assert.deepEqual(readFileSync(f.source), before)
  assert.equal(existsSync(join(f.managed, '.installer')), false)
})

test('解释器声明的纯库路径超出装配目录时在运行pip前退出，保留来源环境', async t => {
  const f = fixture(t), before = readFileSync(f.source), outside = join(f.root, 'external-site')
  f.write(f.config, JSON.stringify({ installed: {}, purelib: outside }))
  await assert.rejects(f.prepare({}), error => error.message.includes('Python 依赖目录不在装配环境内') && error.message.includes(outside))
  assert.equal(f.calls().some(call => ['installer', 'pip'].includes(call.action)), false)
  assert.equal(existsSync(outside), false)
  assert.deepEqual(readFileSync(f.source), before)
})
