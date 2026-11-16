import assert from 'node:assert/strict'
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import { run, writeZipInstaller, zipCreate, zipExtract } from '../fsutil.mts'
import { collectEntries } from '../manifest.mts'
import { bundlePaths } from '../bundle-layout.mts'

test('ZIP交付保留原生链接、空目录与Unix执行权限，并拒绝越界路径', t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-zip-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const source = join(root, 'source'), archive = join(root, 'bundle.zip'), target = join(root, 'target')
  mkdirSync(join(source, 'bin'), { recursive: true }); mkdirSync(join(source, 'empty'))
  writeFileSync(join(source, 'bin/launcher'), '#!/bin/sh\nexit 0\n'); chmodSync(join(source, 'bin/launcher'), 0o750)
  symlinkSync('bin/launcher', join(source, '入口'))
  zipCreate(source, archive)
  assert.deepEqual([...readFileSync(archive).subarray(0, 4)], [80, 75, 3, 4])
  zipExtract(archive, target)
  assert.equal(lstatSync(join(target, 'bin/launcher')).mode & 0o777, 0o750)
  assert.equal(readlinkSync(join(target, '入口')), 'bin/launcher')
  assert.equal(lstatSync(join(target, 'empty')).isDirectory(), true)
  const bad = join(root, 'bad.zip')
  run(process.env.HEP_PYTHON, ['-c', 'import sys,zipfile; z=zipfile.ZipFile(sys.argv[1],"w"); z.writestr("../escaped","bad");z.close()', bad])
  assert.throws(() => zipExtract(bad, join(root, 'bad-target')), /越界路径/)
})

test('ZIP外层安装直接解压并执行，摘要侧文件过期不阻止平台或独立包安装', t => {
  const root = mkdtempSync(join(tmpdir(), 'hep zip install-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const source = join(root, 'source'), archive = join(root, 'platform.zip'), receipt = join(root, 'receipt')
  mkdirSync(join(source, 'install'), { recursive: true })
  writeFileSync(join(source, 'install/install.sh'), `#!/bin/sh\nprintf '%s\\n' "$@" > '${receipt}'\n`); chmodSync(join(source, 'install/install.sh'), 0o755)
  zipCreate(source, archive)
  writeFileSync(archive + '.sha256', `${'0'.repeat(64)}  platform.zip\n`)
  writeZipInstaller(root, 'platform')
  run(join(root, 'install.sh'), ['--archive', archive, '--port', '18125'])
  assert.equal(readFileSync(receipt, 'utf8'), '--port\n18125\n')
  rmSync(join(source, 'install'), { recursive: true })
  writeFileSync(join(source, 'standalone_agent_launcher'), `#!/bin/sh\nprintf '%s\\n' "$@" > '${receipt}'\n`); chmodSync(join(source, 'standalone_agent_launcher'), 0o755)
  const agent = join(root, 'agent.zip')
  zipCreate(source, agent)
  writeFileSync(agent + '.sha256', `${'0'.repeat(64)}  agent.zip\n`)
  const wrongProduct = spawnSync(join(root, 'install.sh'), ['--archive', agent], { encoding: 'utf8' })
  assert.notEqual(wrongProduct.status, 0, '平台引导只调用已声明的install入口，不猜测其他产品或旧布局')
  assert.equal(readFileSync(receipt, 'utf8'), '--port\n18125\n', '缺失平台入口时不运行独立包launcher')
  writeZipInstaller(root, 'agent')
  run(join(root, 'install.sh'), ['--archive', agent, '--port', '18552'], { cwd: root })
  assert.equal(readFileSync(receipt, 'utf8'), `install\n--prefix\n${root}/agent\n--port\n18552\n`)
})

test('非默认带空格的程序安装路径自动采用同级五仓数据目录', t => {
  const root = mkdtempSync(join(tmpdir(), 'hep zip target '))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const bundle = join(root, 'media'), prefix = join(root, '自选安装目录 with spaces', bundlePaths.program)
  mkdirSync(join(bundle, bundlePaths.install), { recursive: true })
  mkdirSync(join(bundle, bundlePaths.program), { recursive: true })
  writeFileSync(join(bundle, bundlePaths.program, 'asset'), 'current source')
  const manifest = { schemaVersion: 1, package: { arch: process.arch === 'arm64' ? 'arm64' : 'amd64', commit: 'fixture' },
    source: { home: root, programRoot: prefix }, runtime: {}, files: collectEntries(bundle) }
  writeFileSync(join(bundle, bundlePaths.manifest), JSON.stringify(manifest))
  const result = spawnSync(process.execPath, [new URL('../cli.mts', import.meta.url).pathname, 'install', '--bundle-root', bundle,
    '--prefix', prefix, '--dry-run', '--json'], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  const report = JSON.parse(result.stdout)
  assert.equal(report.status, 'planned')
  assert.equal(report.prefix, prefix)
  assert.equal(report.dataRoot, join(root, '自选安装目录 with spaces', bundlePaths.data))
  assert.equal(lstatSync(bundle).isDirectory(), true)
})

test('超过65535项的完整平台资源写入ZIP64中央目录并可解压', t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-zip64-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const source = join(root, 'source'), archive = join(root, 'large.zip')
  mkdirSync(source)
  for (let index = 0; index < 65536; index++) writeFileSync(join(source, String(index)), '')
  zipCreate(source, archive)
  assert.ok(readFileSync(archive).includes(Buffer.from([80, 75, 6, 6])), '包含ZIP64 end of central directory')
  const count = run(process.env.HEP_PYTHON, ['-c', 'import sys,zipfile; z=zipfile.ZipFile(sys.argv[1]);print(len(z.infolist()));assert z.testzip() is None', archive])
  assert.equal(Number(count.trim()), 65536)
  zipExtract(archive, join(root, 'extracted'))
  assert.equal(lstatSync(join(root, 'extracted/65535')).isFile(), true)
})
