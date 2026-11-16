import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { execFileSync } from 'node:child_process'
import test from 'node:test'
import { collectPnpm, collectPython, preparePip, prepareRuntimeImage, selectRuntimePython } from '../prepare.mts'
import { releasePlan } from '../release-config.mts'
import { assertNoBundledGlibc } from '../fsutil.mts'
import { fixture, write } from './agent-fixture.mjs'
import { sha256File } from '../manifest.mts'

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

test('部署解释器依据 LFX 声明选择，缺失时获取便携资源；显式旧版本与损坏下载给出具体错误', async t => {
  const f = fixture(t), bin = join(f.root, 'bin'), originalPath = process.env.PATH, originalPython = process.env.HEP_PYTHON
  t.after(() => { process.env.PATH = originalPath; if (originalPython === undefined) delete process.env.HEP_PYTHON; else process.env.HEP_PYTHON = originalPython })
  for (const name of ['python3', 'python3.12']) write(join(bin, name), '#!/bin/sh\nexit 1\n', 0o755)
  const old = join(bin, 'python3.10')
  write(old, `#!${process.execPath}\nconsole.log(JSON.stringify({executable:process.argv[1],version:[3,10]}))\n`, 0o755)
  process.env.HEP_PYTHON = old
  const payload = join(f.root, 'payload'), archive = join(f.root, 'python.tar.gz')
  write(join(payload, 'python/bin/python3'), `#!${process.execPath}\nconsole.log(JSON.stringify({executable:process.argv[1],version:[3,12]}))\n`, 0o755)
  execFileSync('tar', ['-czf', archive, '-C', payload, 'python'])
  const declaration = join(f.program, 'platform/mcp/lfx/python-runtime.json')
  const metadata = { version: '3.12.11', release: 'fixture', sha256: { amd64: sha256File(archive) } }
  write(declaration, JSON.stringify(metadata))
  write(join(bin, 'curl'), `#!${process.execPath}\nconst fs=require('fs');fs.copyFileSync(${JSON.stringify(archive)},process.argv[process.argv.indexOf('--output')+1])\n`, 0o755)
  process.env.PATH = bin + ':' + originalPath
  await assert.rejects(selectRuntimePython(f.program, 'amd64', old), /实际版本为 3\.10.*需要 Python 3\.12/)
  const python = await selectRuntimePython(f.program, 'amd64')
  assert.ok(python.startsWith(join(f.program, '.local/python-runtimes')))
  assert.ok(existsSync(python))
  rmSync(join(bin, 'curl'))
  assert.equal(await selectRuntimePython(f.program, 'amd64'), python, '已下载资源无需重新联网')
  rmSync(join(f.program, '.local/python-runtimes'), { recursive: true })
  metadata.sha256.amd64 = '0'.repeat(64)
  write(declaration, JSON.stringify(metadata))
  write(join(bin, 'curl'), `#!${process.execPath}\nconst fs=require('fs');fs.copyFileSync(${JSON.stringify(archive)},process.argv[process.argv.indexOf('--output')+1])\n`, 0o755)
  await assert.rejects(selectRuntimePython(f.program, 'amd64'), /摘要不符/)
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

test('收集的 Python 使用包内标准库及附加共享库，保留目标系统 glibc', { skip: process.platform !== 'linux' || !process.env.HEP_PYTHON }, t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-python-portable-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  collectPython(process.env.HEP_PYTHON, root)
  assertNoBundledGlibc(root)
  assert.ok(existsSync(join(root, 'bin/python3')))
  const result = execFileSync(join(root, 'bin/python3'), ['-c', 'import bz2,json,lzma,sqlite3,ssl,sys; print(json.dumps({"prefix":sys.prefix,"json":json.__file__}))'], {
    encoding: 'utf8', env: { ...process.env, PYTHONHOME: root, PYTHONPATH: '', LD_LIBRARY_PATH: join(root, 'lib') },
  })
  const actual = JSON.parse(result)
  assert.equal(actual.prefix, root)
  assert.ok(actual.json.startsWith(root + '/'))
})

test('无 pip 的已安装解释器在打包副本中恢复 pip，源环境保持不变且副本可离线安装 wheel', { skip: !process.env.HEP_PYTHON }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-python-repack-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const env = { ...process.env, PYTHONHOME: undefined, PYTHONPATH: undefined, PYTHONNOUSERSITE: '1' }
  const run = (python, args) => execFileSync(python, args, { encoding: 'utf8', env }).trim()
  const source = join(root, 'installed'), target = join(root, 'package'), python = join(source, 'bin/python3')
  collectPython(process.env.HEP_PYTHON, source)
  assert.equal(run(python, ['-c', "import importlib.util; print(importlib.util.find_spec('pip'))"]), 'None')
  collectPython(python, target)
  const installer = await preparePip(python, join(target, 'bin/python3'))
  assert.equal(installer, join(target, 'bin/python3'))
  assert.equal(run(python, ['-c', "import importlib.util; print(importlib.util.find_spec('pip'))"]), 'None')
  assert.ok(run(installer, ['-m', 'pip', '--version']).includes(target))
  const wheel = join(root, 'hep_probe-1.0-py3-none-any.whl')
  run(installer, ['-c', `import zipfile,sys
with zipfile.ZipFile(sys.argv[1], 'w') as wheel:
 wheel.writestr('hep_probe.py', 'VALUE=42\\n')
 wheel.writestr('hep_probe-1.0.dist-info/METADATA', 'Metadata-Version: 2.1\\nName: hep-probe\\nVersion: 1.0\\n')
 wheel.writestr('hep_probe-1.0.dist-info/WHEEL', 'Wheel-Version: 1.0\\nGenerator: hep-test\\nRoot-Is-Purelib: true\\nTag: py3-none-any\\n')
 wheel.writestr('hep_probe-1.0.dist-info/RECORD', '')`, wheel])
  run(installer, ['-m', 'pip', 'install', '--no-index', '--disable-pip-version-check', wheel])
  assert.equal(run(installer, ['-c', 'import hep_probe; print(hep_probe.VALUE)']), '42')
})
